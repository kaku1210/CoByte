// @effect-diagnostics nodeBuiltinImport:off -- The host owns relay configuration and serves its local PWA build.
import * as NodeCrypto from "node:crypto";
import * as NodeDns from "node:dns";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthStandardClientScopes,
  isListedThreadLineage,
  type AuthSessionId,
  type ServerSettingsPatch,
} from "@cobyte/contracts";
import { DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS } from "@cobyte/shared/desktopBootstrapToken";
import { verifyResolvedAddresses } from "@cobyte/plugin-kernel/egressGuard";
import type {
  ApnsDeviceRegistration,
  ApnsDirectClient,
  BootstrapProofReceipt,
  ApnsEnvironment,
  ApnsPushEventInput,
  GatewaySessionPersistenceAdapter,
  LanDirectRawEndpoint,
  PersistedRemoteDeviceRecord,
  RemoteDeviceAccess,
  RemoteDeviceCommitState,
  RemoteDeviceRollbackResult,
  RemoteDiagnosticTransportKind,
  RemoteGateway,
  TailscaleDiagnosticSnapshot,
} from "@cobyte/plugin-remote-gateway";
import {
  exportModuleSigningKeys,
  importModuleSigningKeys,
  moduleSigningKeys,
  type SerializedHostRemoteSession,
  type SerializedModuleSigningKeys,
} from "@cobyte/surface-bridge/remote";
import { decodeRemoteBody, encodeRemoteReply } from "@cobyte/surface-bridge/transport";
import { buildTailscaleHttpsBaseUrl, readTailscaleStatus } from "@cobyte/tailscale";
import * as ByteSize from "effect/ByteSize";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as Response from "effect/http/HttpServerResponse";
import * as NetAddress from "effect/net/NetAddress";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { DESKTOP_RENDERER_ORIGINS } from "../httpCors.ts";
import {
  CLOUD_CONNECT_SUBJECT,
  EnvironmentAuth,
  parseBearerToken,
} from "../auth/EnvironmentAuth.ts";
import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { SessionStore } from "../auth/SessionStore.ts";
import { deriveAuthClientMetadata } from "../auth/utils.ts";
import { ServerConfig } from "../config.ts";
import { DirectEndpoints } from "../environment/DirectEndpoints.ts";
import { ServerEnvironment, ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import { OrchestrationEventStore } from "../persistence/OrchestrationEventStore.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import { requestUrl } from "../requestUrl.ts";
import { PluginControlPlane } from "./PluginControlPlane.ts";
import { checkLoopbackOriginAndProxy } from "./PluginWebhookHttp.ts";
import type { TrustedLoopbackTarget } from "./RemoteBridgeServices.ts";
import { makeRemoteOrchestration } from "./RemoteOrchestration.ts";
import { RemoteThumbnailCache } from "./RemoteThumbnailCache.ts";

const RELAY_URL_SECRET_NAME = "remote-gateway-relay-url";
const LEGACY_RELAY_HOST_TOKEN_SECRET_NAME = "remote-gateway-relay-host-token";
const LAN_DIRECT_ENABLED_SECRET_NAME = "remote-gateway-lan-direct-enabled";
const APNS_CONFIG_SECRET_NAME = "remote-gateway-apns-config";
const APNS_DEVICES_META_SECRET_NAME = "remote-gateway-apns-devices-meta";
const REMOTE_DEVICES_META_SECRET_NAME = "remote-gateway-devices-meta";
const REMOTE_LIFECYCLE_STATE_SECRET_NAME = "remote-gateway-lifecycle-state";
const REMOTE_PENDING_REVOCATION_SECRET_NAME = "remote-gateway-pending-revocation";
const REMOTE_VAULT_SECRET_NAME = "remote-gateway-vault";
const REMOTE_VAULT_KEY_SECRET_NAME = "remote-gateway-vault-key";
const REMOTE_VAULT_MAGIC = new Uint8Array([0x43, 0x42, 0x52, 0x56, 0x31]); // "CBRV1"
const REMOTE_VAULT_IV_BYTES = 12;
const REMOTE_VAULT_TAG_BYTES = 16;
const RUNTIME_VAULT_KEY_PREFIXES = [
  "device-session:",
  "apns-device-token:",
  "apns-device:",
  "signing-key:",
  "route-token:",
] as const;
const isRuntimeVaultKey = (key: string) =>
  RUNTIME_VAULT_KEY_PREFIXES.some((prefix) => key.startsWith(prefix));
const RELAY_KEYRING_SERVICE = "cobyte-remote-relay";
const ROUTE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,128}$/u;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });
const REMOTE_VAULT_AAD = textEncoder.encode("cobyte.remote-vault.v1");
const testRelayKeyring = new Map<string, string>();

type VaultDeviceSession = SerializedHostRemoteSession &
  Pick<PersistedRemoteDeviceRecord, "transactionId" | "bootstrapClaim">;

function matchingTransactionId(stored: unknown, expected: string | undefined): boolean {
  return (
    stored === expected &&
    (stored === undefined || (typeof stored === "string" && stored.trim().length > 0))
  );
}

function verifyBootstrapProof(
  raw: unknown,
  exchange: string,
  identity: string,
  now: number,
): BootstrapProofReceipt | undefined {
  if (!raw || typeof raw !== "object") return;
  const { nonce, timestamp, signature } = raw as Record<string, unknown>;
  if (
    typeof timestamp !== "number" ||
    !Number.isSafeInteger(timestamp) ||
    Math.abs(now - timestamp) > 30_000 ||
    typeof nonce !== "string" ||
    !/^[A-Za-z0-9_-]{16,128}$/u.test(nonce) ||
    typeof signature !== "string" ||
    !/^[A-Za-z0-9_-]{86}$/u.test(signature)
  )
    return;
  try {
    const key = NodeCrypto.createPublicKey({
      key: Buffer.from(identity, "base64url"),
      format: "der",
      type: "spki",
    });
    if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1")
      return;
    const message = ["cobyte.bootstrap.pair.v1", exchange, identity, timestamp, nonce].join("\n");
    if (
      NodeCrypto.verify(
        "sha256",
        Buffer.from(message),
        { key, dsaEncoding: "ieee-p1363" },
        Buffer.from(signature, "base64url"),
      )
    )
      return { nonce, timestamp };
  } catch {
    // Malformed SPKI is an invalid proof.
  }
}

interface StoredRemoteDeviceMeta {
  readonly sas?: string;
  readonly access: RemoteDeviceAccess;
  readonly lastSeen: number;
  readonly commitState?: RemoteDeviceCommitState;
  readonly transactionId?: string;
  readonly commitToken?: string;
}

interface StoredApnsConfigMeta {
  readonly enabled: boolean;
  readonly environment: ApnsEnvironment;
  readonly teamId: string | null;
  readonly keyId: string | null;
  readonly bundleId: string | null;
}

interface StoredApnsDeviceMeta {
  readonly apnsEnv: ApnsEnvironment;
  readonly bundleId: string;
  readonly registeredAt: number;
  readonly status: "registered" | "push_token_invalid";
}

function apnsProviderKeyringAccount(environmentId: string): string {
  const digest = NodeCrypto.createHash("sha256").update(environmentId).digest("base64url");
  return `apns-p8:${digest}`;
}

function apnsDeviceKeyringAccount(environmentId: string, deviceId: string): string {
  const digest = NodeCrypto.createHash("sha256")
    .update(`${environmentId}\0${deviceId}`)
    .digest("base64url");
  return `apns-device-token:${digest}`;
}

function deviceSessionKeyringAccount(environmentId: string, deviceId: string): string {
  const digest = NodeCrypto.createHash("sha256")
    .update(`${environmentId}\0${deviceId}`)
    .digest("base64url");
  return `device-session:${digest}`;
}

function hostSigningKeyKeyringAccount(environmentId: string): string {
  const digest = NodeCrypto.createHash("sha256").update(environmentId).digest("base64url");
  return `signing-key:${digest}`;
}

function relayRouteTokenKeyringAccount(environmentId: string, origin: string): string {
  const digest = NodeCrypto.createHash("sha256")
    .update(`${environmentId}\0${origin}`)
    .digest("base64url");
  return `route-token:${digest}`;
}

function normalizeRelayWebSocketUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) throw new Error("Invalid secure relay URL.");
  const url = new URL(trimmed);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    (url.protocol !== "wss:" && !(loopback && url.protocol === "ws:")) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !["/", "/v1/host/connect"].includes(url.pathname)
  ) {
    throw new Error("Invalid secure relay URL.");
  }
  return url.origin;
}

function tryNormalizeRelayWebSocketUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    return normalizeRelayWebSocketUrl(raw);
  } catch {
    return undefined;
  }
}

function validateRelayHostToken(raw: string): string {
  const token = raw.trim();
  if (token.length < 32 || token.length > 256 || /\s/u.test(token)) {
    throw new Error("Relay host token must be 32-256 non-whitespace characters.");
  }
  return token;
}

function relayKeyringAccount(environmentId: string, origin: string): string {
  const digest = NodeCrypto.createHash("sha256")
    .update(`${environmentId}\0${origin}`)
    .digest("base64url");
  return `host-token:${digest}`;
}

function sealVaultMap(key: Uint8Array, entries: Readonly<Record<string, string>>): Uint8Array {
  const iv = NodeCrypto.randomBytes(REMOTE_VAULT_IV_BYTES);
  const cipher = NodeCrypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(REMOTE_VAULT_AAD);
  const plaintext = textEncoder.encode(JSON.stringify(entries));
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  const out = new Uint8Array(
    REMOTE_VAULT_MAGIC.byteLength +
      REMOTE_VAULT_IV_BYTES +
      REMOTE_VAULT_TAG_BYTES +
      encrypted.byteLength,
  );
  let offset = 0;
  out.set(REMOTE_VAULT_MAGIC, offset);
  offset += REMOTE_VAULT_MAGIC.byteLength;
  out.set(iv, offset);
  offset += REMOTE_VAULT_IV_BYTES;
  out.set(tag, offset);
  offset += REMOTE_VAULT_TAG_BYTES;
  out.set(encrypted, offset);
  return out;
}

function openVaultMap(key: Uint8Array, bytes: Uint8Array): Record<string, string> {
  const headerLength =
    REMOTE_VAULT_MAGIC.byteLength + REMOTE_VAULT_IV_BYTES + REMOTE_VAULT_TAG_BYTES;
  if (bytes.byteLength < headerLength) {
    throw new Error("Corrupted remote vault header.");
  }
  for (let i = 0; i < REMOTE_VAULT_MAGIC.byteLength; i++) {
    if (bytes[i] !== REMOTE_VAULT_MAGIC[i]) {
      throw new Error("Unsupported remote vault format.");
    }
  }
  const ivStart = REMOTE_VAULT_MAGIC.byteLength;
  const tagStart = ivStart + REMOTE_VAULT_IV_BYTES;
  const bodyStart = tagStart + REMOTE_VAULT_TAG_BYTES;
  const iv = bytes.subarray(ivStart, tagStart);
  const tag = bytes.subarray(tagStart, bodyStart);
  const ciphertext = bytes.subarray(bodyStart);
  const decipher = NodeCrypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(REMOTE_VAULT_AAD);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  const parsed: unknown = JSON.parse(textDecoder.decode(plaintext));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Corrupted remote vault map.");
  }
  const out: Record<string, string> = Object.create(null);
  for (const [entryKey, entryValue] of Object.entries(parsed)) {
    if (typeof entryValue !== "string" || !entryValue.length) {
      throw new Error("Corrupted remote vault entry.");
    }
    out[entryKey] = entryValue;
  }
  return out;
}

// A single-executable server resolves native packages on disk only through `require`.
const requireExternal = NodeModule.createRequire(import.meta.url);

async function readKeyringTokenStrict(account: string): Promise<string | undefined> {
  if (process.env.VITEST !== undefined) {
    if (process.env.COBYTE_TEST_FAIL_KEYRING === "1")
      throw new Error("OS credential store unavailable.");
    return testRelayKeyring.get(account);
  }
  const { AsyncEntry } = requireExternal("@napi-rs/keyring") as typeof import("@napi-rs/keyring");
  const value = await new AsyncEntry(RELAY_KEYRING_SERVICE, account).getPassword();
  return value && value.trim().length > 0 ? value.trim() : undefined;
}

function readKeyringToken(account: string): Promise<string | undefined> {
  return readKeyringTokenStrict(account).catch(() => undefined);
}

async function writeKeyringToken(account: string, token: string | null): Promise<void> {
  if (process.env.VITEST !== undefined) {
    if (process.env.COBYTE_TEST_FAIL_KEYRING === "1") {
      throw new Error(
        "OS credential store is unavailable. Configure COBYTE_RELAY_HOST_TOKEN via your environment instead of writing plaintext credentials to disk.",
      );
    }
    if (token === null) {
      testRelayKeyring.delete(account);
    } else {
      testRelayKeyring.set(account, token);
    }
    return;
  }
  try {
    const { AsyncEntry } = requireExternal("@napi-rs/keyring") as typeof import("@napi-rs/keyring");
    const entry = new AsyncEntry(RELAY_KEYRING_SERVICE, account);
    if (token === null) {
      await entry.deletePassword().catch(() => undefined);
      return;
    }
    await entry.setPassword(token);
  } catch {
    throw new Error(
      "OS credential store is unavailable. Configure COBYTE_RELAY_HOST_TOKEN via your environment instead of writing plaintext credentials to disk.",
    );
  }
}

const headers = {
  "Cache-Control": "no-store, no-transform",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};
const json = (value: unknown, status = 200) => Response.jsonUnsafe(value, { status, headers });
const publicPolicy =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; frame-src 'self'; frame-ancestors 'none'; connect-src 'self'; img-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none'";
const framePolicy =
  "default-src 'none'; script-src 'self' blob:; style-src 'self'; connect-src 'none'; img-src blob:; frame-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'; sandbox allow-scripts";
const mime: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

function storageUnavailable(cause: unknown) {
  return Object.assign(new Error("Remote device storage unavailable.", { cause }), { status: 503 });
}

function responseError(error: unknown) {
  const status =
    error instanceof Error &&
    "status" in error &&
    typeof error.status === "number" &&
    [400, 401, 403, 404, 409, 410, 413, 422, 429, 503].includes(error.status)
      ? error.status
      : 400;
  const safeMessage =
    error instanceof Error &&
    "status" in error &&
    (status === 400 || status === 409 || status === 422) &&
    error.message.trim().length > 0
      ? error.message.replace(/[\r\n]+/gu, " ").slice(0, 256)
      : "Remote request refused.";
  return json({ error: safeMessage }, status);
}

function distDirectory(configured: string | undefined) {
  const root = process.env.COBYTE_REMOTE_DIST;
  if (root) return NodePath.resolve(root);
  if (configured && NodePath.basename(configured) === "client")
    return NodePath.join(configured, "remote");
  return NodePath.resolve(import.meta.dirname, "../../../remote/dist");
}

export function resolveTrustedLoopbackTarget(
  address: HttpServer.HttpServer["Service"]["address"] | undefined,
): TrustedLoopbackTarget | undefined {
  if (!address) return undefined;
  if (address._tag === "InetAddressV4") {
    const port = address.port;
    if (!Number.isInteger(port) || port < 1 || port > 65_535) return undefined;
    const host = NetAddress.formatIp(address.address).trim().toLowerCase();
    if (host === "127.0.0.1") {
      return { hostname: "127.0.0.1", port, origin: new URL(`http://127.0.0.1:${port}`).origin };
    }
    return undefined;
  }
  if (address._tag === "InetAddressV6") {
    const port = address.port;
    if (!Number.isInteger(port) || port < 1 || port > 65_535) return undefined;
    const host = NetAddress.formatIp(address.address).trim().toLowerCase();
    if (host === "::1") {
      return { hostname: "[::1]", port, origin: new URL(`http://[::1]:${port}`).origin };
    }
    return undefined;
  }
  return undefined;
}

const routes = Effect.gen(function* () {
  const auth = yield* EnvironmentAuth;
  const plane = yield* PluginControlPlane;
  const config = yield* ServerConfig;
  const serverEnvironment = yield* Effect.serviceOption(ServerEnvironment);
  const serverIdentity = yield* Effect.serviceOption(ServerEnvironmentIdentity);
  const secretStore = yield* Effect.serviceOption(ServerSecretStore);
  const directEndpoints = yield* Effect.serviceOption(DirectEndpoints);
  const childProcessSpawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
  const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const providerRegistry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const secretRequests = yield* Effect.serviceOption(SecretRequests.SecretRequests);
  const sessionStore = yield* Effect.serviceOption(SessionStore);
  const httpServer = yield* Effect.serviceOption(HttpServer.HttpServer);
  const run = Effect.runPromiseWith(yield* Effect.context<never>());

  const readSecretString = async (name: string): Promise<string | undefined> => {
    if (Option.isNone(secretStore)) return undefined;
    const raw = await run(
      secretStore.value.get(name).pipe(Effect.orElseSucceed(() => Option.none())),
    );
    if (Option.isNone(raw) || raw.value.byteLength === 0) return undefined;
    try {
      const value = textDecoder.decode(raw.value).trim();
      return value.length > 0 ? value : undefined;
    } catch {
      return undefined;
    }
  };

  const readSecretBytesStrict = async (name: string) => {
    if (Option.isNone(secretStore)) {
      throw new Error("Server secret store unavailable.");
    }
    const raw = await run(secretStore.value.get(name));
    return Option.getOrUndefined(raw);
  };

  const readSecretStringStrict = async (name: string) => {
    const raw = await readSecretBytesStrict(name);
    return raw === undefined ? undefined : textDecoder.decode(raw);
  };

  const writeSecretString = async (name: string, value: string | null) => {
    if (Option.isNone(secretStore)) {
      throw new Error("Server secret store unavailable.");
    }
    if (value === null || value.trim().length === 0) {
      await run(secretStore.value.remove(name));
      return;
    }
    await run(secretStore.value.set(name, textEncoder.encode(value.trim())));
  };

  let persistenceChain: Promise<void> = Promise.resolve();
  const serializePersistence = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = persistenceChain.then(fn, fn);
    persistenceChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const readVaultMapUnlocked = async (
    providedKey?: Uint8Array,
  ): Promise<Record<string, string>> => {
    if (Option.isNone(secretStore)) return {};
    const raw = await run(
      secretStore.value
        .get(REMOTE_VAULT_SECRET_NAME)
        .pipe(Effect.orElseSucceed(() => Option.none())),
    );
    if (Option.isNone(raw) || raw.value.byteLength === 0) return {};
    let key = providedKey;
    if (!key) {
      const keyOpt = await run(
        secretStore.value
          .get(REMOTE_VAULT_KEY_SECRET_NAME)
          .pipe(Effect.orElseSucceed(() => Option.none())),
      );
      if (Option.isNone(keyOpt) || keyOpt.value.byteLength !== 32) return {};
      key = keyOpt.value;
    }
    try {
      return openVaultMap(key, raw.value);
    } catch {
      return {};
    }
  };

  const readVaultSecret = async (account: string): Promise<string | undefined> => {
    if (Option.isNone(secretStore)) return undefined;
    await persistenceChain;
    const entries = await readVaultMapUnlocked();
    const value = entries[account]?.trim();
    return value && value.length > 0 ? value : undefined;
  };

  const readVaultMapStrictUnlocked = async (
    providedKey?: Uint8Array,
  ): Promise<Record<string, string>> => {
    if (Option.isNone(secretStore)) {
      throw new Error("Server secret store unavailable.");
    }
    const raw = await run(secretStore.value.get(REMOTE_VAULT_SECRET_NAME));
    if (Option.isNone(raw)) return {};
    let key = providedKey;
    if (!key) {
      const keyOpt = await run(secretStore.value.get(REMOTE_VAULT_KEY_SECRET_NAME));
      if (Option.isNone(keyOpt) || keyOpt.value.byteLength !== 32) {
        throw new Error("Remote vault key missing or invalid.");
      }
      key = keyOpt.value;
    }
    return openVaultMap(key, raw.value);
  };

  const mutateVaultMap = (mutator: (entries: Record<string, string>) => boolean): Promise<void> =>
    serializePersistence(async () => {
      if (Option.isNone(secretStore)) {
        throw new Error("Server secret store unavailable.");
      }
      const key = await run(secretStore.value.getOrCreateRandom(REMOTE_VAULT_KEY_SECRET_NAME, 32));
      const entries = await readVaultMapStrictUnlocked(key);
      if (!mutator(entries)) return;
      if (Object.keys(entries).length === 0) {
        await run(secretStore.value.remove(REMOTE_VAULT_SECRET_NAME));
        return;
      }
      await run(secretStore.value.set(REMOTE_VAULT_SECRET_NAME, sealVaultMap(key, entries)));
    });

  const writeVaultSecret = (account: string, value: string | null): Promise<void> =>
    mutateVaultMap((entries) => {
      const trimmed = value?.trim();
      if (!trimmed) {
        if (!(account in entries)) return false;
        delete entries[account];
        return true;
      }
      if (entries[account] === trimmed) return false;
      entries[account] = trimmed;
      return true;
    });

  // Runtime gateway secrets (device sessions, route tokens, signing keys, APNs device tokens)
  // live in the AES-256-GCM local vault so OS credential quota limits never break persistence.
  const readRuntimeSecret = async (account: string): Promise<string | undefined> => {
    if (Option.isSome(secretStore)) {
      const fromVault = await readVaultSecret(account);
      if (fromVault !== undefined) return fromVault;
    }
    return readKeyringToken(account);
  };

  const writeRuntimeSecret = async (account: string, value: string | null): Promise<void> => {
    if (Option.isSome(secretStore)) {
      await writeVaultSecret(account, value);
      if (value === null || value.trim().length === 0) {
        await writeKeyringToken(account, null).catch(() => undefined);
      }
      return;
    }
    await writeKeyringToken(account, value);
  };

  // Operator credentials (relay host token, APNs .p8) prefer OS keyring and fall back to the
  // encrypted local vault if the OS credential store is unavailable or full.
  const readOperatorSecret = async (account: string): Promise<string | undefined> => {
    if (Option.isSome(secretStore)) {
      const fromVault = await readVaultSecret(account);
      if (fromVault !== undefined) return fromVault;
    }
    return readKeyringToken(account);
  };

  const writeOperatorSecret = async (account: string, value: string | null): Promise<void> => {
    const trimmed = value?.trim() ?? null;
    if (!trimmed) {
      await writeKeyringToken(account, null).catch(() => undefined);
      if (Option.isSome(secretStore)) {
        await writeVaultSecret(account, null);
      }
      return;
    }
    try {
      await writeKeyringToken(account, trimmed);
      if (Option.isSome(secretStore)) {
        await writeVaultSecret(account, null).catch(() => undefined);
      }
    } catch (error) {
      if (Option.isNone(secretStore)) {
        throw error;
      }
      await writeKeyringToken(account, null).catch(() => undefined);
      await writeVaultSecret(account, trimmed);
      await run(
        Effect.logWarning(
          "OS credential store unavailable; stored remote operator credential in encrypted local vault.",
        ),
      ).catch(() => undefined);
    }
  };

  const resolveHostInfo = async () => {
    if (Option.isSome(serverEnvironment)) {
      const descriptor = await run(serverEnvironment.value.getDescriptor);
      return {
        environmentId: descriptor.environmentId,
        label: descriptor.label,
        serverVersion: descriptor.serverVersion,
      };
    }
    if (Option.isSome(serverIdentity)) {
      const environmentId = await run(serverIdentity.value.getEnvironmentId);
      return { environmentId, label: "CoByte Host" };
    }
    return { environmentId: "local", label: "CoByte Host" };
  };

  const resolveRelayConfig = async (options?: { readonly allowMigration?: boolean }) => {
    const allowMigration = options?.allowMigration === true;
    const host = await resolveHostInfo().catch(() => ({
      environmentId: "local",
      label: "CoByte Host",
    }));
    const storedUrlRaw = await readSecretString(RELAY_URL_SECRET_NAME);
    const storedUrl = tryNormalizeRelayWebSocketUrl(storedUrlRaw);
    const envUrl = tryNormalizeRelayWebSocketUrl(process.env.COBYTE_REMOTE_RELAY_URL);
    const envToken = process.env.COBYTE_RELAY_HOST_TOKEN?.trim() || undefined;

    const legacyPlaintextToken = await readSecretString(LEGACY_RELAY_HOST_TOKEN_SECRET_NAME);
    // Migrate or purge legacy plaintext credentials ONLY on write-authorized paths, never on read-scoped GETs.
    if (allowMigration && legacyPlaintextToken) {
      if (storedUrl) {
        try {
          await writeOperatorSecret(
            relayKeyringAccount(host.environmentId, storedUrl),
            legacyPlaintextToken,
          );
          await writeSecretString(LEGACY_RELAY_HOST_TOKEN_SECRET_NAME, null);
        } catch {
          // Leave migration retryable if storage is locked; do not silently destroy user credential.
        }
      } else {
        await writeSecretString(LEGACY_RELAY_HOST_TOKEN_SECRET_NAME, null).catch(() => undefined);
      }
    }

    if (storedUrl) {
      const account = relayKeyringAccount(host.environmentId, storedUrl);
      const storedToken = await readOperatorSecret(account);
      // Only reuse the process environment token if it was configured for this exact same normalized origin.
      const boundEnvToken = envUrl && envUrl === storedUrl ? envToken : undefined;
      return {
        url: storedUrl,
        hostToken: storedToken ?? legacyPlaintextToken ?? boundEnvToken,
        source: "stored" as const,
        environmentId: host.environmentId,
      };
    }

    if (envUrl) {
      return {
        url: envUrl,
        hostToken: envToken,
        source: "env" as const,
        environmentId: host.environmentId,
      };
    }

    return {
      url: undefined,
      hostToken: undefined,
      source: "none" as const,
      environmentId: host.environmentId,
    };
  };

  const orchestrator = yield* OrchestratorV2;
  let activeBaseOrigin = "";
  const getTrustedLoopbackTarget = async (): Promise<TrustedLoopbackTarget | undefined> => {
    if (Option.isNone(httpServer)) return undefined;
    return resolveTrustedLoopbackTarget(httpServer.value.address);
  };
  let cachedLoopbackToken: string | null = null;
  const getLoopbackAuthToken = async (): Promise<string | null> => {
    if (cachedLoopbackToken) return cachedLoopbackToken;
    if (Option.isNone(sessionStore)) return null;
    const issued = await run(
      sessionStore.value
        .issue({
          subject: "remote-full-device",
          method: "bearer-access-token",
          scopes: [...AuthStandardClientScopes],
        })
        .pipe(Effect.orElseSucceed(() => null)),
    );
    if (issued?.token) {
      cachedLoopbackToken = issued.token;
    }
    return cachedLoopbackToken;
  };
  const adapter = makeRemoteOrchestration(
    orchestrator,
    yield* OrchestrationEventStore,
    yield* ProjectStore.ProjectStoreV2,
    config.attachmentsDir,
    resolveHostInfo,
    {
      controlPlane: plane,
      secretRequests: Option.isSome(secretRequests) ? secretRequests.value : undefined,
      worktreesDir: config.worktreesDir,
      getServerSettings: Option.isSome(serverSettings)
        ? () => run(serverSettings.value.getSettings.pipe(Effect.orElseSucceed(() => null)))
        : undefined,
      updateServerSettings: Option.isSome(serverSettings)
        ? (patch) =>
            run(
              serverSettings.value
                .updateSettings(patch as ServerSettingsPatch)
                .pipe(Effect.orElseSucceed(() => null)),
            )
        : undefined,
      getProviders: Option.isSome(providerRegistry)
        ? () => run(providerRegistry.value.getProviders.pipe(Effect.orElseSucceed(() => [])))
        : undefined,
      getTrustedLoopbackTarget,
      getLoopbackAuthToken,
    },
  );
  const thumbnails = new RemoteThumbnailCache(
    NodePath.join(config.providerStatusCacheDir, "thumbs"),
  );
  let current: RemoteGateway | undefined;
  let pauseRecording: Promise<void> | undefined;
  let apnsClient: ApnsDirectClient | undefined;
  let apnsWatcherAbort: AbortController | undefined;
  let startupRestoreReady: Promise<void> | null = null;
  const lifecycle = yield* Semaphore.make(1);
  const withLifecycle = <T>(work: () => Promise<T>) =>
    run(lifecycle.withPermit(Effect.promise(work)));
  let epoch = 0;
  let routeToken = "";
  let activeRelay: { readonly url: string; readonly hostToken: string } | null = null;
  const audit = (event: string, deviceId?: string) =>
    run(
      plane.approvals.recordAudit({
        event,
        pluginId: "builtin.remote-gateway",
        ...(deviceId ? { deviceId } : {}),
      }),
    );

  type LanDirectConfigState = "true" | "false" | "unset" | "error";

  let lanDirectConfigLockChain: Promise<void> = Promise.resolve();
  const withLanDirectConfigLock = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = lanDirectConfigLockChain.then(fn, fn);
    lanDirectConfigLockChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const readLanDirectStateUnlocked = async (): Promise<LanDirectConfigState> => {
    if (Option.isNone(secretStore)) return "error";
    try {
      const raw = await readSecretStringStrict(LAN_DIRECT_ENABLED_SECRET_NAME);
      if (raw === undefined) return "unset";
      if (raw === "true") return "true";
      if (raw === "false") return "false";
      return "error";
    } catch {
      return "error";
    }
  };

  const readLanDirectState = async (): Promise<LanDirectConfigState> => {
    await lanDirectConfigLockChain;
    return readLanDirectStateUnlocked();
  };

  const readLanDirectEnabled = async (): Promise<boolean> =>
    (await readLanDirectState()) === "true";

  const initializeLanDirectOnPairIfUnset = (): Promise<void> =>
    withLanDirectConfigLock(async () => {
      const lanState = await readLanDirectStateUnlocked();
      if (lanState === "unset") {
        await writeSecretString(LAN_DIRECT_ENABLED_SECRET_NAME, "true").catch(() => undefined);
      }
    });

  const readApnsConfigMeta = async (): Promise<StoredApnsConfigMeta> => {
    const raw = await readSecretString(APNS_CONFIG_SECRET_NAME);
    if (!raw) {
      return {
        enabled: false,
        environment: "production",
        teamId: null,
        keyId: null,
        bundleId: null,
      };
    }
    try {
      const parsed = JSON.parse(raw) as Partial<StoredApnsConfigMeta>;
      return {
        enabled: parsed.enabled === true,
        environment: parsed.environment === "sandbox" ? "sandbox" : "production",
        teamId: typeof parsed.teamId === "string" && parsed.teamId ? parsed.teamId : null,
        keyId: typeof parsed.keyId === "string" && parsed.keyId ? parsed.keyId : null,
        bundleId: typeof parsed.bundleId === "string" && parsed.bundleId ? parsed.bundleId : null,
      };
    } catch {
      return {
        enabled: false,
        environment: "production",
        teamId: null,
        keyId: null,
        bundleId: null,
      };
    }
  };

  const readApnsDevicesMetaUnlocked = async (): Promise<Record<string, StoredApnsDeviceMeta>> => {
    const raw = await readSecretString(APNS_DEVICES_META_SECRET_NAME);
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw) as Record<string, StoredApnsDeviceMeta>;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  };

  const readApnsDevicesMetaStrict = async (): Promise<Record<string, StoredApnsDeviceMeta>> => {
    await persistenceChain;
    const raw = await readSecretStringStrict(APNS_DEVICES_META_SECRET_NAME);
    if (raw === undefined) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Corrupted APNs device metadata: expected JSON object.");
    }
    return parsed as Record<string, StoredApnsDeviceMeta>;
  };

  const readApnsDevicesMeta = async (): Promise<Record<string, StoredApnsDeviceMeta>> => {
    await persistenceChain;
    return readApnsDevicesMetaUnlocked();
  };

  const updateApnsDevicesMeta = (
    mutator: (map: Record<string, StoredApnsDeviceMeta>) => boolean,
  ): Promise<void> =>
    serializePersistence(async () => {
      const map = await readApnsDevicesMetaUnlocked();
      if (!mutator(map)) return;
      if (Object.keys(map).length === 0) {
        await writeSecretString(APNS_DEVICES_META_SECRET_NAME, null).catch(() => undefined);
        return;
      }
      await writeSecretString(APNS_DEVICES_META_SECRET_NAME, JSON.stringify(map));
    });

  const readDevicesMetaStrictUnlocked = async (): Promise<
    Record<string, StoredRemoteDeviceMeta>
  > => {
    const raw = await readSecretStringStrict(REMOTE_DEVICES_META_SECRET_NAME);
    if (raw === undefined) return {};
    if (raw.trim().length === 0) {
      throw new Error("Corrupted remote devices metadata: empty or whitespace-only payload.");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new Error(
        `Corrupted remote devices metadata: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Corrupted remote devices metadata: expected JSON object.");
    }
    const out: Record<string, StoredRemoteDeviceMeta> = {};
    for (const [deviceId, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        throw new Error(`Corrupted remote devices metadata entry for ${deviceId}.`);
      }
      const meta = entry as Partial<StoredRemoteDeviceMeta>;
      if (
        (meta.access !== "read" && meta.access !== "chat" && meta.access !== "full") ||
        typeof meta.lastSeen !== "number" ||
        !Number.isFinite(meta.lastSeen) ||
        (meta.commitState !== undefined &&
          meta.commitState !== "staged" &&
          meta.commitState !== "committed") ||
        (meta.sas !== undefined && typeof meta.sas !== "string") ||
        (meta.transactionId !== undefined &&
          (typeof meta.transactionId !== "string" || !meta.transactionId.trim())) ||
        (meta.commitToken !== undefined && typeof meta.commitToken !== "string")
      ) {
        throw new Error(`Corrupted remote devices metadata entry for ${deviceId}.`);
      }
      out[deviceId] = {
        access: meta.access,
        ...(meta.sas ? { sas: meta.sas } : {}),
        lastSeen: meta.lastSeen,
        ...(meta.commitState ? { commitState: meta.commitState } : {}),
        ...(meta.transactionId !== undefined ? { transactionId: meta.transactionId } : {}),
        ...(meta.commitToken ? { commitToken: meta.commitToken } : {}),
      };
    }
    return out;
  };

  const readDevicesMetaStrict = async (): Promise<Record<string, StoredRemoteDeviceMeta>> => {
    await persistenceChain;
    return readDevicesMetaStrictUnlocked();
  };

  const readDeviceIdsForRevocation = async (name: string): Promise<string[]> => {
    await persistenceChain;
    const raw = await readSecretBytesStrict(name);
    if (raw === undefined) return [];
    // IDs are used for best-effort legacy keyring cleanup. The vault is enumerable independently.
    try {
      const parsed: unknown = JSON.parse(textDecoder.decode(raw));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? Object.keys(parsed)
        : [];
    } catch {
      return [];
    }
  };

  const updateDevicesMeta = (
    mutator: (map: Record<string, StoredRemoteDeviceMeta>) => boolean,
  ): Promise<void> =>
    serializePersistence(async () => {
      const map = await readDevicesMetaStrictUnlocked();
      if (!mutator(map)) return;
      if (Object.keys(map).length === 0) {
        await writeSecretString(REMOTE_DEVICES_META_SECRET_NAME, null);
        return;
      }
      await writeSecretString(REMOTE_DEVICES_META_SECRET_NAME, JSON.stringify(map));
    });

  const loadOrCreateHostSigningKeys = async (environmentId: string) => {
    const account = hostSigningKeyKeyringAccount(environmentId);
    const stored = await readRuntimeSecret(account);
    if (stored) {
      try {
        const parsed = JSON.parse(stored) as Partial<SerializedModuleSigningKeys>;
        if (
          parsed &&
          typeof parsed === "object" &&
          parsed.privateKeyJwk &&
          typeof parsed.publicKeySpki === "string"
        ) {
          return await importModuleSigningKeys(
            {
              privateKeyJwk: parsed.privateKeyJwk,
              publicKeySpki: parsed.publicKeySpki,
            },
            { extractable: false },
          );
        }
      } catch {
        // Fall through to generate fresh host signing keys if stored JWK is unreadable.
      }
    }
    const generated = await moduleSigningKeys(true);
    const serialized = await exportModuleSigningKeys(generated);
    try {
      await writeRuntimeSecret(account, JSON.stringify(serialized));
    } catch (error) {
      await audit("remote.persistence.failed").catch(() => undefined);
      await run(
        Effect.logError("Failed to persist remote host signing keys.", {
          error: error instanceof Error ? error.message : String(error),
        }),
      ).catch(() => undefined);
    }
    return await importModuleSigningKeys(serialized, { extractable: false });
  };

  const resolveOrCreateRouteToken = async (
    environmentId: string,
    relayUrl: string,
    preserve: boolean,
  ): Promise<string> => {
    const account = relayRouteTokenKeyringAccount(environmentId, relayUrl);
    if (preserve) {
      if (activeRelay?.url === relayUrl && ROUTE_TOKEN_PATTERN.test(routeToken)) {
        return routeToken;
      }
      const persisted = await readRuntimeSecret(account);
      if (persisted && ROUTE_TOKEN_PATTERN.test(persisted)) {
        return persisted;
      }
    }
    const generated = NodeCrypto.randomBytes(32).toString("base64url");
    try {
      await writeRuntimeSecret(account, generated);
    } catch (error) {
      await audit("remote.persistence.failed").catch(() => undefined);
      await run(
        Effect.logError("Failed to persist remote relay route token.", {
          error: error instanceof Error ? error.message : String(error),
        }),
      ).catch(() => undefined);
    }
    return generated;
  };

  let storageLockChain: Promise<void> = Promise.resolve();
  const withStorageLock = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = storageLockChain.then(fn, fn);
    storageLockChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const makeSessionPersistenceAdapter = (
    environmentId: string,
    deferredStagedCleanup?: Array<() => Promise<void>>,
  ): GatewaySessionPersistenceAdapter => {
    const readDevicesMetaStrictWithRetry = async (
      maxAttempts = 3,
    ): Promise<Record<string, StoredRemoteDeviceMeta>> => {
      let lastError: unknown;
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        try {
          return await readDevicesMetaStrict();
        } catch (error) {
          lastError = error;
        }
      }
      throw lastError ?? new Error("Failed to read remote device metadata.");
    };

    const readSessionStrict = async (deviceId: string) => {
      const account = deviceSessionKeyringAccount(environmentId, deviceId);
      if (Option.isNone(secretStore)) return readKeyringTokenStrict(account);
      await persistenceChain;
      return (await readVaultMapStrictUnlocked())[account];
    };

    const matchingSession = async (deviceId: string, transactionId: string | undefined) => {
      for (let attempt = 1; ; attempt++) {
        try {
          const raw = await readSessionStrict(deviceId);
          const parsed = raw ? (JSON.parse(raw) as Partial<VaultDeviceSession>) : undefined;
          return (
            parsed?.deviceId === deviceId &&
            matchingTransactionId(parsed.transactionId, transactionId)
          );
        } catch (error) {
          if (attempt === 3) throw error;
        }
      }
    };

    const verifyDevicesMetaStrict = async (
      maxAttempts = 3,
    ): Promise<Record<string, StoredRemoteDeviceMeta> | undefined> => {
      try {
        return await readDevicesMetaStrictWithRetry(maxAttempts);
      } catch {
        return undefined;
      }
    };

    const clearTransactionSessionSecretUnlocked = async (
      deviceId: string,
      transactionId: string | undefined,
      verifiedMetaEntry?: StoredRemoteDeviceMeta | null,
    ): Promise<void> => {
      const account = deviceSessionKeyringAccount(environmentId, deviceId);
      let metaEntry: StoredRemoteDeviceMeta | undefined;
      if (verifiedMetaEntry !== undefined) {
        metaEntry = verifiedMetaEntry ?? undefined;
      } else {
        const currentMeta = await readDevicesMetaStrictWithRetry(3);
        metaEntry = currentMeta[deviceId];
      }
      if (metaEntry) {
        // Never touch a committed device or a staged entry owned by another transaction.
        if (metaEntry.commitState !== "staged" || metaEntry.transactionId !== transactionId) {
          return;
        }
      }
      const isVerifiedStagedOwner =
        metaEntry?.commitState === "staged" && metaEntry.transactionId === transactionId;

      if (Option.isSome(secretStore)) {
        const ownsSecret = (value: string) => {
          let owner: unknown;
          try {
            owner = JSON.parse(value)?.transactionId;
          } catch {
            // Older vault entries rely on staged metadata for ownership.
          }
          return typeof owner === "string" ? owner === transactionId : isVerifiedStagedOwner;
        };
        let mutationError: unknown;
        try {
          await mutateVaultMap((entries) => {
            const value = entries[account];
            if (value === undefined || !ownsSecret(value)) return false;
            delete entries[account];
            return true;
          });
        } catch (error) {
          mutationError = error;
        }
        await persistenceChain;
        const remaining = (await readVaultMapStrictUnlocked())[account];
        if (remaining !== undefined) {
          if (ownsSecret(remaining)) {
            throw mutationError ?? new Error("Remote session secret deletion was not persisted.");
          }
          return;
        }
        await writeKeyringToken(account, null).catch(() => undefined);
        return;
      }
      await writeKeyringToken(account, null);
    };

    const cleanupStagedDeviceUnlocked = async (
      deviceId: string,
      transactionId: string | undefined,
      verifiedMetaEntry?: StoredRemoteDeviceMeta | null,
    ): Promise<void> => {
      // Delete and verify the transaction's vault secret FIRST so staged metadata stays retryable on failure.
      await clearTransactionSessionSecretUnlocked(deviceId, transactionId, verifiedMetaEntry);
      let lastMetaError: unknown;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          await updateDevicesMeta((currentMeta) => {
            const currentEntry = currentMeta[deviceId];
            if (
              currentEntry?.commitState !== "staged" ||
              currentEntry.transactionId !== transactionId
            ) {
              return false;
            }
            delete currentMeta[deviceId];
            return true;
          });
          return;
        } catch (metaError) {
          lastMetaError = metaError;
          const verifiedMeta = await verifyDevicesMetaStrict(attempt === 2 ? 3 : 1);
          if (verifiedMeta !== undefined) {
            const currentEntry = verifiedMeta[deviceId];
            if (
              !currentEntry ||
              currentEntry.commitState !== "staged" ||
              currentEntry.transactionId !== transactionId
            ) {
              return;
            }
          }
        }
      }
      throw lastMetaError;
    };

    return {
      saveDevice: (record) =>
        withStorageLock(async () => {
          const account = deviceSessionKeyringAccount(environmentId, record.session.deviceId);
          const commitState: RemoteDeviceCommitState = record.commitState ?? "committed";
          const transactionId = record.transactionId;
          const commitToken = commitState === "committed" ? NodeCrypto.randomUUID() : undefined;
          let attemptedSessionSecretWrite = false;
          let attemptedMetaWrite = false;
          try {
            const existingMeta = await readDevicesMetaStrict();
            const existing = existingMeta[record.session.deviceId];
            if (
              commitState === "staged" &&
              existing &&
              (existing.commitState !== "staged" ||
                (existing.transactionId !== undefined && existing.transactionId !== transactionId))
            ) {
              throw new Error(
                `Cannot stage over already-committed or active remote device ${record.session.deviceId}.`,
              );
            }
            attemptedSessionSecretWrite = true;
            await writeRuntimeSecret(
              account,
              JSON.stringify({
                ...record.session,
                bootstrapClaim: record.bootstrapClaim,
                ...(transactionId ? { transactionId } : {}),
              }),
            );
            if (!(await matchingSession(record.session.deviceId, transactionId))) {
              throw new Error("Remote device session write could not be verified.");
            }
            attemptedMetaWrite = true;
            await updateDevicesMeta((devicesMeta) => {
              devicesMeta[record.session.deviceId] = {
                access: record.access,
                ...(record.sas ? { sas: record.sas } : {}),
                lastSeen: record.lastSeen,
                commitState,
                ...(transactionId ? { transactionId } : {}),
                ...(commitToken ? { commitToken } : {}),
              };
              return true;
            });
          } catch (error) {
            if (commitToken && attemptedMetaWrite) {
              const verified = await verifyDevicesMetaStrict();
              const persisted = verified?.[record.session.deviceId];
              if (persisted?.commitState === "committed" && persisted.commitToken === commitToken) {
                return;
              }
              if (verified === undefined) {
                await run(
                  Effect.logError("Failed to persist paired remote device session.", {
                    deviceId: record.session.deviceId,
                    error: error instanceof Error ? error.message : String(error),
                  }),
                ).catch(() => undefined);
                throw error;
              }
            }
            const cleanupErrors: unknown[] = [];
            if (
              commitState === "staged" &&
              attemptedSessionSecretWrite &&
              transactionId !== undefined
            ) {
              try {
                if (attemptedMetaWrite) {
                  await cleanupStagedDeviceUnlocked(record.session.deviceId, transactionId);
                } else {
                  await clearTransactionSessionSecretUnlocked(
                    record.session.deviceId,
                    transactionId,
                  );
                }
              } catch (rollbackError) {
                cleanupErrors.push(rollbackError);
              }
            } else if (attemptedSessionSecretWrite) {
              try {
                if (transactionId !== undefined) {
                  await clearTransactionSessionSecretUnlocked(
                    record.session.deviceId,
                    transactionId,
                  );
                } else {
                  await writeRuntimeSecret(account, null);
                }
              } catch (rollbackError) {
                cleanupErrors.push(rollbackError);
              }
            }
            await run(
              Effect.logError("Failed to persist paired remote device session.", {
                deviceId: record.session.deviceId,
                error: error instanceof Error ? error.message : String(error),
              }),
            ).catch(() => undefined);
            if (cleanupErrors.length > 0) {
              throw new AggregateError(
                [error, ...cleanupErrors],
                `Failed to persist remote device ${record.session.deviceId} and failed to clean up staged persistence`,
              );
            }
            throw error;
          }
        }),
      commitDevice: (deviceId, transactionId) =>
        withStorageLock(async () => {
          if (!(await matchingSession(deviceId, transactionId))) {
            throw new Error("Cannot commit without a matching remote device session.");
          }
          const commitToken = NodeCrypto.randomUUID();
          try {
            await updateDevicesMeta((devicesMeta) => {
              const existing = devicesMeta[deviceId];
              if (!existing) {
                throw new Error(`Cannot commit unknown remote device metadata for ${deviceId}.`);
              }
              if (existing.transactionId !== transactionId) {
                throw new Error(`Cannot commit remote device ${deviceId}: transaction mismatch.`);
              }
              if (existing.commitState !== "staged") return false;
              devicesMeta[deviceId] = {
                ...existing,
                commitState: "committed",
                commitToken,
              };
              return true;
            });
          } catch (error) {
            // Re-read inside the storage lock to confirm whether atomic rename already persisted commitToken.
            const verified = await verifyDevicesMetaStrict(3);
            if (verified !== undefined) {
              const persisted = verified[deviceId];
              if (
                persisted?.commitState === "committed" &&
                persisted.commitToken === commitToken &&
                persisted.transactionId === transactionId &&
                (await matchingSession(deviceId, transactionId))
              ) {
                return;
              }
              if (
                transactionId !== undefined &&
                persisted?.commitState === "staged" &&
                persisted.transactionId === transactionId
              ) {
                try {
                  await cleanupStagedDeviceUnlocked(deviceId, transactionId, persisted);
                } catch (cleanupError) {
                  throw new AggregateError(
                    [error, cleanupError],
                    `Failed to commit remote device ${deviceId} and failed to clean up staged state`,
                  );
                }
              }
            }
            throw error;
          }
        }),
      rollbackStagedDevice: (deviceId, transactionId): Promise<RemoteDeviceRollbackResult> =>
        withStorageLock(async () => {
          const devicesMeta = await readDevicesMetaStrictWithRetry(3);
          const existing = devicesMeta[deviceId];
          if (!existing) {
            await clearTransactionSessionSecretUnlocked(deviceId, transactionId, null);
            return "rolled_back";
          }
          if (existing.commitState === "committed" && existing.transactionId === transactionId) {
            return (await matchingSession(deviceId, transactionId))
              ? "already_committed"
              : "rolled_back";
          }
          if (existing.commitState !== "staged" || existing.transactionId !== transactionId) {
            // Never delete a committed device or a record owned by a different staging transaction.
            return "rolled_back";
          }
          await cleanupStagedDeviceUnlocked(deviceId, transactionId, existing);
          return "rolled_back";
        }),
      useBootstrapClaim: (deviceId, transactionId, proof) =>
        withStorageLock(async () => {
          const account = deviceSessionKeyringAccount(environmentId, deviceId);
          const raw = await readSessionStrict(deviceId);
          if (!raw) throw new Error("Missing committed device session");
          const session = JSON.parse(raw) as VaultDeviceSession;
          if (session.deviceId !== deviceId || session.transactionId !== transactionId)
            throw new Error("Device session transaction mismatch");
          const claim = session.bootstrapClaim;
          if (!claim) return false;
          if (claim.transactionId !== transactionId)
            throw new Error("Bootstrap claim transaction mismatch");
          const now = (await run(DateTime.now)).epochMilliseconds;
          const receipts = claim.receipts.filter((r) => r.timestamp + 30_000 >= now);
          if (
            proof &&
            (Math.abs(now - proof.timestamp) > 30_000 ||
              receipts.length >= 256 ||
              receipts.some((r) => r.nonce === proof.nonce))
          )
            return false;
          const updated = JSON.stringify({
            ...session,
            bootstrapClaim: proof ? { ...claim, receipts: [...receipts, proof] } : undefined,
          });
          await writeRuntimeSecret(account, updated);
          if ((await readSessionStrict(deviceId)) !== updated)
            throw new Error("Bootstrap claim update was not persisted");
          return true;
        }),
      updateDeviceMetadata: ({ deviceId, access, lastSeen }) =>
        withStorageLock(async () => {
          await updateDevicesMeta((devicesMeta) => {
            const existing = devicesMeta[deviceId];
            if (!existing) return false;
            devicesMeta[deviceId] = {
              ...existing,
              access,
              lastSeen,
            };
            return true;
          });
        }),
      deleteDevice: (deviceId) =>
        withStorageLock(async () => {
          const cleanupErrors: unknown[] = [];
          try {
            await updateDevicesMeta((devicesMeta) => {
              if (!(deviceId in devicesMeta)) return false;
              delete devicesMeta[deviceId];
              return true;
            });
          } catch (error) {
            cleanupErrors.push(error);
          }
          try {
            await writeRuntimeSecret(deviceSessionKeyringAccount(environmentId, deviceId), null);
          } catch (error) {
            cleanupErrors.push(error);
          }
          if (cleanupErrors.length === 1) {
            throw cleanupErrors[0];
          }
          if (cleanupErrors.length > 1) {
            throw new AggregateError(
              cleanupErrors,
              `Failed to delete persisted metadata and session secret for remote device ${deviceId}`,
            );
          }
        }),
      clearAllDevices: async () => {
        await pauseRecording;
        await withStorageLock(() => clearPersistedDevices(environmentId));
      },
      loadDevices: () =>
        withStorageLock(async () => {
          const [devicesMeta, apnsMeta] = await Promise.all([
            readDevicesMetaStrict(),
            readApnsDevicesMetaStrict(),
          ]);
          const records: PersistedRemoteDeviceRecord[] = [];
          for (const [deviceId, meta] of Object.entries(devicesMeta)) {
            if (meta.commitState === "staged") {
              if (deferredStagedCleanup) {
                deferredStagedCleanup.push(() =>
                  withStorageLock(() => cleanupStagedDeviceUnlocked(deviceId, meta.transactionId)),
                );
                continue;
              }
              try {
                await cleanupStagedDeviceUnlocked(deviceId, meta.transactionId, meta);
              } catch (error) {
                await run(
                  Effect.logError("Failed to clean up staged remote device.", {
                    deviceId,
                    error: String(error),
                  }),
                );
              }
              continue;
            }
            const rawSession =
              (await readSessionStrict(deviceId)) ??
              (meta.transactionId === undefined && Option.isSome(secretStore)
                ? await readKeyringTokenStrict(deviceSessionKeyringAccount(environmentId, deviceId))
                : undefined);
            if (!rawSession) continue;
            let session: SerializedHostRemoteSession;
            let bootstrapClaim: VaultDeviceSession["bootstrapClaim"];
            try {
              const parsed = JSON.parse(rawSession) as Partial<VaultDeviceSession>;
              if (
                !parsed ||
                typeof parsed !== "object" ||
                parsed.deviceId !== deviceId ||
                !matchingTransactionId(parsed.transactionId, meta.transactionId) ||
                typeof parsed.signingKey !== "string" ||
                typeof parsed.identitySpki !== "string" ||
                !parsed.writeKeyJwk ||
                !parsed.readKeyJwk
              ) {
                continue;
              }
              if (parsed.bootstrapClaim?.transactionId === meta.transactionId)
                bootstrapClaim = parsed.bootstrapClaim;
              session = {
                deviceId: parsed.deviceId,
                signingKey: parsed.signingKey,
                writeKeyJwk: parsed.writeKeyJwk,
                readKeyJwk: parsed.readKeyJwk,
                identitySpki: parsed.identitySpki,
              };
            } catch {
              continue;
            }
            let apnsRegistration: ApnsDeviceRegistration | undefined;
            let pushTokenStatus: PersistedRemoteDeviceRecord["pushTokenStatus"] = "none";
            const deviceApnsMeta = apnsMeta[deviceId];
            if (deviceApnsMeta) {
              pushTokenStatus = deviceApnsMeta.status;
              if (deviceApnsMeta.status === "registered") {
                const apnsToken = await readRuntimeSecret(
                  apnsDeviceKeyringAccount(environmentId, deviceId),
                );
                if (apnsToken) {
                  apnsRegistration = {
                    deviceId,
                    apnsToken,
                    apnsEnv: deviceApnsMeta.apnsEnv,
                    bundleId: deviceApnsMeta.bundleId,
                    registeredAt: deviceApnsMeta.registeredAt,
                    status: "registered",
                  };
                } else {
                  pushTokenStatus = "none";
                }
              }
            }
            records.push({
              session,
              sas: meta.sas,
              transactionId: meta.transactionId,
              bootstrapClaim,
              access: meta.access,
              lastSeen: meta.lastSeen,
              commitState: meta.commitState ?? "committed",
              ...(apnsRegistration ? { apnsRegistration } : {}),
              pushTokenStatus,
            });
          }
          return records;
        }),
    };
  };

  const hasPersistedDeviceStateUnlocked = async () => {
    const [devices, apnsDevices, vault] = await Promise.all([
      readSecretBytesStrict(REMOTE_DEVICES_META_SECRET_NAME),
      readSecretBytesStrict(APNS_DEVICES_META_SECRET_NAME),
      readVaultMapStrictUnlocked(),
    ]);
    return (
      devices !== undefined ||
      apnsDevices !== undefined ||
      Object.keys(vault).some(isRuntimeVaultKey)
    );
  };

  const clearPersistedDevices = async (environmentId: string) => {
    const [deviceIds, apnsDeviceIds] = await Promise.all([
      readDeviceIdsForRevocation(REMOTE_DEVICES_META_SECRET_NAME),
      readDeviceIdsForRevocation(APNS_DEVICES_META_SECRET_NAME),
    ]);
    const allDeviceIds = new Set([...deviceIds, ...apnsDeviceIds]);
    if (Option.isSome(secretStore)) {
      // Wipe only runtime session/key/token entries while preserving operator credentials (host-token, apns-p8).
      await mutateVaultMap((entries) => {
        let changed = false;
        for (const key of Object.keys(entries)) {
          if (isRuntimeVaultKey(key)) {
            delete entries[key];
            changed = true;
          }
        }
        return changed;
      });
    }
    for (const deviceId of allDeviceIds) {
      await writeKeyringToken(deviceSessionKeyringAccount(environmentId, deviceId), null).catch(
        () => undefined,
      );
      await writeKeyringToken(apnsDeviceKeyringAccount(environmentId, deviceId), null).catch(
        () => undefined,
      );
    }
    await serializePersistence(async () => {
      await writeSecretString(REMOTE_DEVICES_META_SECRET_NAME, null);
      await writeSecretString(APNS_DEVICES_META_SECRET_NAME, null);
      if (await hasPersistedDeviceStateUnlocked()) {
        throw new Error("Remote device revocation could not be verified.");
      }
    });
  };

  const clearPersistedGatewayState = async (environmentId: string, relayUrl?: string | null) => {
    await clearPersistedDevices(environmentId);
    await writeKeyringToken(hostSigningKeyKeyringAccount(environmentId), null).catch(
      () => undefined,
    );
    if (relayUrl) {
      await writeKeyringToken(relayRouteTokenKeyringAccount(environmentId, relayUrl), null).catch(
        () => undefined,
      );
    }
  };

  const resolveLanDirectEndpoints = async (
    base: string,
  ): Promise<ReadonlyArray<LanDirectRawEndpoint>> => {
    const lanUrls: string[] = [];
    const tailnetUrls: string[] = [];
    if (Option.isSome(directEndpoints)) {
      const discovered = await run(
        directEndpoints.value.resolveAvailable().pipe(Effect.orElseSucceed(() => [])),
      );
      for (const endpoint of discovered) {
        if (endpoint.kind === "lan") {
          lanUrls.push(endpoint.httpBaseUrl);
        } else if (endpoint.kind === "tailnet") {
          tailnetUrls.push(endpoint.httpBaseUrl);
        }
      }
    }
    const rawUrls = [...lanUrls, ...tailnetUrls];
    if (rawUrls.length === 0 && base) {
      rawUrls.push(base);
    }
    const endpoints: LanDirectRawEndpoint[] = [];
    for (const rawUrl of rawUrls) {
      try {
        const parsed = new URL(rawUrl);
        const port = parsed.port
          ? Number.parseInt(parsed.port, 10)
          : parsed.protocol === "https:"
            ? 443
            : 80;
        endpoints.push({
          address: parsed.hostname,
          port,
          scheme: parsed.protocol === "https:" ? "https" : "http",
        });
      } catch {
        // Ignore malformed endpoints.
      }
    }
    return endpoints;
  };

  const buildStatus = async (base = activeBaseOrigin) => {
    const baseStatus = current?.status() ?? { enabled: false, devices: [] };
    const relayConfig = await resolveRelayConfig();
    const tunnel = "relayState" in baseStatus ? baseStatus.relayState : undefined;
    const host = await resolveHostInfo().catch(() => undefined);
    const environmentId = host?.environmentId ?? "local";
    const lanDirectEnabled = await readLanDirectEnabled();
    const lanEndpoints = lanDirectEnabled ? await resolveLanDirectEndpoints(base) : [];
    const fingerprint = (await current?.hostKeyFingerprint()) ?? null;
    const apnsMeta = await readApnsConfigMeta();
    const apnsHasPrivateKey = Boolean(
      await readOperatorSecret(apnsProviderKeyringAccount(environmentId)),
    );
    const apnsDevices = await readApnsDevicesMeta();
    const apnsDeviceList = Object.values(apnsDevices);
    const registeredDeviceCount = apnsDeviceList.filter((d) => d.status === "registered").length;
    const invalidTokenDeviceCount = apnsDeviceList.filter(
      (d) => d.status === "push_token_invalid",
    ).length;
    const relayState = !baseStatus.enabled
      ? "disabled"
      : (tunnel?.state ?? (relayConfig.url ? "disconnected" : "disabled"));
    return {
      enabled: baseStatus.enabled,
      devices: baseStatus.devices,
      relay: {
        configured: Boolean(relayConfig.url),
        hasHostToken: Boolean(relayConfig.hostToken),
        url: relayConfig.url ?? null,
        state: relayState,
        connected: relayState === "connected",
        ...(tunnel?.lastError ? { lastError: tunnel.lastError } : {}),
      },
      lanDirect: {
        enabled: lanDirectEnabled,
        candidateWindowSeconds: 60,
        endpointCount: lanEndpoints.length,
        fingerprint,
      },
      apns: {
        enabled: apnsMeta.enabled,
        configured: Boolean(
          apnsMeta.teamId && apnsMeta.keyId && apnsMeta.bundleId && apnsHasPrivateKey,
        ),
        hasPrivateKey: apnsHasPrivateKey,
        environment: apnsMeta.environment,
        teamId: apnsMeta.teamId,
        keyId: apnsMeta.keyId,
        bundleId: apnsMeta.bundleId,
        registeredDeviceCount,
        invalidTokenDeviceCount,
      },
      ...(host
        ? {
            host: {
              environmentId: host.environmentId,
              label: host.label,
            },
          }
        : {}),
    };
  };

  const resolveTailscaleDiagnostics = async (
    tailnetEndpoints: ReadonlyArray<string>,
  ): Promise<TailscaleDiagnosticSnapshot> => {
    const existingServe = tailnetEndpoints.find((url) => url.startsWith("https://")) ?? null;
    if (existingServe) {
      let magicDnsName: string | null = null;
      try {
        magicDnsName = new URL(existingServe).hostname;
      } catch {
        magicDnsName = null;
      }
      return {
        available: true,
        running: true,
        magicDnsName,
        httpsServeEnabled: true,
        serveEndpoint: existingServe,
      };
    }

    if (Option.isNone(childProcessSpawner) || process.env.VITEST !== undefined) {
      return {
        available: false,
        running: null,
        magicDnsName: null,
        httpsServeEnabled: null,
        detail: "Tailscale CLI probe skipped in current runtime",
      };
    }

    const status = await run(
      readTailscaleStatus.pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner.value),
        Effect.timeoutOption(Duration.millis(2_500)),
        Effect.orElseSucceed(() => Option.none()),
      ),
    );
    if (Option.isNone(status)) {
      return {
        available: false,
        running: null,
        magicDnsName: null,
        httpsServeEnabled: null,
        detail: "Tailscale CLI unavailable or timed out",
      };
    }
    const ts = status.value;
    const serveEndpoint =
      config.tailscaleServeEnabled && ts.running === true && ts.magicDnsName
        ? buildTailscaleHttpsBaseUrl({
            magicDnsName: ts.magicDnsName,
            servePort: config.tailscaleServePort,
          })
        : null;
    return {
      available: true,
      running: ts.running,
      magicDnsName: ts.magicDnsName,
      httpsServeEnabled: ts.httpsServeEnabled,
      ...(serveEndpoint ? { serveEndpoint } : {}),
    };
  };

  const isLoopbackIp = (ip: string): boolean => {
    const lower = ip.toLowerCase();
    return lower === "::1" || lower.startsWith("127.") || lower.startsWith("::ffff:127.");
  };

  const isTailnetIp = (ip: string): boolean => {
    const lower = ip.toLowerCase();
    const v4 = lower.startsWith("::ffff:") ? lower.slice(7) : lower;
    const parts = v4.split(".").map(Number);
    if (parts.length === 4 && parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
      return parts[0] === 100 && parts[1]! >= 64 && parts[1]! <= 127;
    }
    return lower.startsWith("fd7a:115c:a1e0:");
  };

  const isPrivateLanIp = (ip: string): boolean => {
    const lower = ip.toLowerCase();
    const v4 = lower.startsWith("::ffff:") ? lower.slice(7) : lower;
    const parts = v4.split(".").map(Number);
    if (parts.length === 4 && parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
      if (parts[0] === 10) return true;
      if (parts[0] === 172 && parts[1]! >= 16 && parts[1]! <= 31) return true;
      if (parts[0] === 192 && parts[1] === 168) return true;
      return false;
    }
    return lower.startsWith("fc") || lower.startsWith("fd");
  };

  const buildDiagnostics = async (base: string) => {
    const { runRemoteGatewayDiagnostics } = await import("@cobyte/plugin-remote-gateway");
    const host = await resolveHostInfo().catch(() => ({
      environmentId: "local",
      label: "CoByte Host",
    }));
    const relayConfig = await resolveRelayConfig({ allowMigration: false });
    const baseStatus = current?.status() ?? { enabled: false, devices: [] };
    const tunnel = "relayState" in baseStatus ? baseStatus.relayState : undefined;
    const relayState = !baseStatus.enabled
      ? undefined
      : (tunnel?.state ?? (relayConfig.url ? "disconnected" : undefined));

    const advertised = Option.isSome(directEndpoints)
      ? await run(directEndpoints.value.resolveAvailable().pipe(Effect.orElseSucceed(() => [])))
      : [];
    const lanEndpoints = advertised
      .filter((entry) => entry.kind === "lan")
      .map((entry) => entry.httpBaseUrl);
    const tailnetEndpoints = advertised
      .filter((entry) => entry.kind === "tailnet")
      .map((entry) => entry.httpBaseUrl);
    const tailscale = await resolveTailscaleDiagnostics(tailnetEndpoints);

    const allowedLanOrigins = new Set<string>();
    for (const candidate of [base, ...lanEndpoints]) {
      try {
        allowedLanOrigins.add(new URL(candidate).origin);
      } catch {
        // Ignore malformed advertised endpoints.
      }
    }
    let allowedTailscaleOrigin: string | null = null;
    if (tailscale.serveEndpoint) {
      try {
        const parsedServe = new URL(tailscale.serveEndpoint);
        if (parsedServe.protocol === "https:") {
          allowedTailscaleOrigin = parsedServe.origin;
        }
      } catch {
        allowedTailscaleOrigin = null;
      }
    }

    const validateAddressForChannel = (
      hostname: string,
      address: string,
      family: 4 | 6,
      channel: RemoteDiagnosticTransportKind | undefined,
    ): { readonly allowed: boolean; readonly reason?: string } => {
      if (channel === "tailscale") {
        if (isLoopbackIp(address) || isTailnetIp(address)) {
          return { allowed: true };
        }
        return { allowed: false, reason: "tailscale_non_tailnet_address" };
      }
      if (channel === "lan-direct") {
        if (isLoopbackIp(address) || isPrivateLanIp(address)) {
          return { allowed: true };
        }
        return { allowed: false, reason: "lan_non_local_address" };
      }
      const verdict = verifyResolvedAddresses(
        hostname,
        [{ address, family }],
        plane.kernel.egress.getPolicy(),
      );
      return verdict.allowed
        ? { allowed: true }
        : { allowed: false, ...(verdict.reason ? { reason: verdict.reason } : {}) };
    };

    const makeChannelLookup = (channel: RemoteDiagnosticTransportKind): NodeNet.LookupFunction => {
      if (channel !== "tailscale" && channel !== "lan-direct") {
        return makeValidatedLookup();
      }
      return (hostname, options, callback) => {
        const wantAll = typeof options === "object" && options !== null && options.all === true;
        const requestedFamily =
          typeof options === "number"
            ? options
            : typeof options === "object" && options !== null && typeof options.family === "number"
              ? options.family
              : 0;
        NodeDns.lookup(hostname, { all: true, verbatim: true }, (err, addresses) => {
          if (err) {
            callback(err, wantAll ? [] : "", 0);
            return;
          }
          for (const entry of addresses) {
            const verdict = validateAddressForChannel(
              hostname,
              entry.address,
              entry.family === 6 ? 6 : 4,
              channel,
            );
            if (!verdict.allowed) {
              const denied = new Error(
                `Diagnostic ${channel} DNS resolution denied (${verdict.reason ?? "policy"}).`,
              ) as NodeJS.ErrnoException;
              denied.code = "EACCES";
              callback(denied, wantAll ? [] : "", 0);
              return;
            }
          }
          const filtered =
            requestedFamily === 4 || requestedFamily === 6
              ? addresses.filter((addr) => addr.family === requestedFamily)
              : addresses;
          if (filtered.length === 0) {
            const notFound = new Error(
              `No matching address family resolved for ${hostname}.`,
            ) as NodeJS.ErrnoException;
            notFound.code = "ENOTFOUND";
            callback(notFound, wantAll ? [] : "", 0);
            return;
          }
          if (wantAll) {
            callback(null, filtered);
            return;
          }
          const first = filtered[0]!;
          callback(null, first.address, first.family);
        });
      };
    };

    const activeEgressPolicy = plane.kernel.egress.getPolicy();

    return runRemoteGatewayDiagnostics({
      gateway: current,
      baseOrigin: base,
      expectedEnvironmentId: host.environmentId,
      lanEndpoints,
      clientOriginOverride: process.env.COBYTE_REMOTE_CLIENT_URL?.trim() || undefined,
      relay: {
        ...(relayConfig.url ? { url: relayConfig.url } : {}),
        hasHostToken: Boolean(relayConfig.hostToken),
        ...(relayState ? { state: relayState } : {}),
        connected: relayState === "connected",
      },
      tailscale,
      egressGuardEnforced: activeEgressPolicy.mode === "strict",
      lookup: makeValidatedLookup(),
      lookupForChannel: makeChannelLookup,
      validateAddress: validateAddressForChannel,
      authorizeEgress: async (url, channel) => {
        let parsed: URL;
        try {
          parsed = new URL(url);
        } catch {
          return { allowed: false, reason: "invalid_url" };
        }
        if (channel === "lan-direct") {
          if (!allowedLanOrigins.has(parsed.origin)) {
            return { allowed: false, reason: "lan_origin_not_advertised" };
          }
          const bare = parsed.hostname.replace(/^\[|\]$/gu, "");
          const fam = NodeNet.isIP(bare);
          if (fam === 4 || fam === 6) {
            return validateAddressForChannel(parsed.hostname, bare, fam, "lan-direct");
          }
          return { allowed: true };
        }
        if (channel === "tailscale") {
          if (
            !allowedTailscaleOrigin ||
            parsed.origin !== allowedTailscaleOrigin ||
            parsed.pathname !== "/.well-known/cobyte/environment"
          ) {
            return { allowed: false, reason: "tailscale_destination_not_authorized" };
          }
          return { allowed: true };
        }
        const decision = plane.kernel.egress.evaluateRequest({
          pluginId: "builtin.remote-gateway",
          url,
          method: "GET",
        });
        if (!decision.allowed) {
          return { allowed: false, ...(decision.reason ? { reason: decision.reason } : {}) };
        }
        const bare = parsed.hostname.replace(/^\[|\]$/gu, "");
        const fam = NodeNet.isIP(bare);
        if (fam === 4 || fam === 6) {
          return validateAddressForChannel(parsed.hostname, bare, fam, channel);
        }
        return { allowed: true };
      },
    });
  };

  const makeValidatedLookup = (): NodeNet.LookupFunction => (hostname, options, callback) => {
    const wantAll = typeof options === "object" && options !== null && options.all === true;
    const requestedFamily =
      typeof options === "number"
        ? options
        : typeof options === "object" && options !== null && typeof options.family === "number"
          ? options.family
          : 0;
    NodeDns.lookup(hostname, { all: true, verbatim: true }, (err, addresses) => {
      if (err) {
        callback(err, wantAll ? [] : "", 0);
        return;
      }
      const verdict = verifyResolvedAddresses(hostname, addresses, plane.kernel.egress.getPolicy());
      if (!verdict.allowed) {
        void audit("remote.relay.blocked").catch(() => undefined);
        const denied = new Error(
          `Relay DNS resolution denied by host egress policy (${verdict.reason}).`,
        ) as NodeJS.ErrnoException;
        denied.code = "EACCES";
        callback(denied, wantAll ? [] : "", 0);
        return;
      }
      const filtered =
        requestedFamily === 4 || requestedFamily === 6
          ? addresses.filter((addr) => addr.family === requestedFamily)
          : addresses;
      if (filtered.length === 0) {
        const notFound = new Error(
          `No matching address family resolved for ${hostname}.`,
        ) as NodeJS.ErrnoException;
        notFound.code = "ENOTFOUND";
        callback(notFound, wantAll ? [] : "", 0);
        return;
      }
      if (wantAll) {
        callback(null, filtered);
        return;
      }
      const first = filtered[0]!;
      callback(null, first.address, first.family);
    });
  };

  const startRelayTunnel = async (
    gateway: RemoteGateway,
    relayUrl: string,
    hostToken: string,
    options?: {
      readonly environmentId?: string;
      readonly preserveRouteToken?: boolean;
      readonly replaceAfterDial?: boolean;
      readonly retryInitialConnect?: boolean;
    },
  ) => {
    const environmentId =
      options?.environmentId ??
      (await resolveHostInfo().catch(() => ({ environmentId: "local" }))).environmentId;
    const nextRouteToken = await resolveOrCreateRouteToken(
      environmentId,
      relayUrl,
      options?.preserveRouteToken !== false,
    );
    await gateway.startRelay({
      url: relayUrl,
      hostToken,
      routeToken: nextRouteToken,
      replaceAfterDial: options?.replaceAfterDial === true,
      retryInitialConnect: options?.retryInitialConnect === true,
      lookup: makeValidatedLookup(),
      authorizeEgress: async (url) => {
        if (
          !plane.kernel.egress.evaluateRequest({
            pluginId: "builtin.remote-gateway",
            url,
            method: "GET",
          }).allowed
        ) {
          await audit("remote.relay.blocked");
          throw new Error("Relay denied by host policy.");
        }
      },
    });
    routeToken = nextRouteToken;
    activeRelay = { url: relayUrl, hostToken };
  };

  const startApnsEventWatcher = (gateway: RemoteGateway) => {
    apnsWatcherAbort?.abort();
    const controller = new AbortController();
    apnsWatcherAbort = controller;
    const seenEventIds = new Set<string>();
    const rememberEvent = (eventId: string): boolean => {
      if (seenEventIds.has(eventId)) return false;
      seenEventIds.add(eventId);
      if (seenEventIds.size > 256) {
        const oldest = seenEventIds.values().next().value;
        if (oldest !== undefined) seenEventIds.delete(oldest);
      }
      return true;
    };

    const dispatchToRegistered = async (
      buildInput: (deviceId: string, access: RemoteDeviceAccess) => ApnsPushEventInput,
    ) => {
      if (controller.signal.aborted || current !== gateway) return;
      const registered = gateway.listApnsRegisteredDevices();
      if (registered.length === 0) return;
      const meta = await readApnsConfigMeta().catch(() => null);
      if (!meta?.enabled || !meta.teamId || !meta.keyId || !meta.bundleId) return;
      for (const device of registered) {
        if (controller.signal.aborted || current !== gateway) break;
        const input = buildInput(device.deviceId, device.access);
        const delivery = await gateway.notifyDeviceApns(device.deviceId, input).catch((error) => {
          void run(
            Effect.logWarning("APNs notification dispatch threw unexpectedly.", {
              deviceId: device.deviceId,
              eventId: input.eventId,
              error: error instanceof Error ? error.message : String(error),
            }),
          ).catch(() => undefined);
          return null;
        });
        if (delivery && !delivery.ok) {
          void run(
            Effect.logWarning("APNs notification delivery failed.", {
              deviceId: device.deviceId,
              eventId: delivery.eventId,
              status: delivery.status,
              ...(delivery.reason ? { reason: delivery.reason } : {}),
            }),
          ).catch(() => undefined);
        }
      }
    };

    // Subscribe strictly from the latest sequence so restarts never replay historical runs as stale pushes.
    const reader = Stream.toReadableStream(orchestrator.streamDomainEvents).getReader();
    const cancelReader = () => {
      void reader.cancel().catch(() => undefined);
    };
    controller.signal.addEventListener("abort", cancelReader, { once: true });

    void (async () => {
      try {
        while (!controller.signal.aborted && current === gateway) {
          const next = await reader.read();
          if (next.done || controller.signal.aborted || current !== gateway) break;
          const event = next.value;

          if (
            event.type === "run.updated" &&
            (event.payload.status === "completed" || event.payload.status === "failed")
          ) {
            const eventId = `run:${event.payload.id}:${event.payload.status}`;
            if (!rememberEvent(eventId)) continue;
            const shell = await run(
              orchestrator.getThreadShell(event.threadId).pipe(Effect.orElseSucceed(() => null)),
            ).catch(() => null);
            if (shell && !isListedThreadLineage(shell.lineage)) continue;
            const threadTitle = shell?.title?.trim() || "CoByte";
            const latestText =
              shell?.latestVisibleMessage?.text?.trim().replace(/\s+/gu, " ") ?? "";
            const snippet = latestText.length > 100 ? `${latestText.slice(0, 100)}...` : latestText;
            const isCompleted = event.payload.status === "completed";
            const eventType = isCompleted ? "task_completed" : "task_failed";
            const summary = isCompleted
              ? snippet
                ? `${threadTitle}: ${snippet}`
                : `${threadTitle}: Reply ready`
              : `${threadTitle}: Task failed`;
            await dispatchToRegistered(() => ({
              eventId,
              eventType,
              title: "CoByte",
              body: isCompleted ? "Task completed" : "Task failed",
              detail: {
                eventType,
                threadId: event.threadId,
                ...(shell?.projectId ? { projectId: shell.projectId } : {}),
                summary,
              },
            }));
            continue;
          }

          if (event.type === "runtime-request.updated" && event.payload.status === "pending") {
            const eventId = `req:${event.payload.id}`;
            if (!rememberEvent(eventId)) continue;
            const shell = await run(
              orchestrator.getThreadShell(event.threadId).pipe(Effect.orElseSucceed(() => null)),
            ).catch(() => null);
            const threadTitle = shell?.title?.trim() || "CoByte";
            const isQuestion = event.payload.kind === "user_input";
            const eventType = isQuestion ? "question_pending" : "approval_request";
            const summary = isQuestion
              ? `${threadTitle}: Question waiting for your input`
              : `${threadTitle}: Approval required (${event.payload.kind})`;
            await dispatchToRegistered((deviceId, access) => {
              let actionToken: string | undefined;
              const canIssueActionToken =
                !isQuestion &&
                (access === "full" || (access === "chat" && event.payload.kind === "file-read"));
              if (canIssueActionToken) {
                try {
                  actionToken = gateway.issuePushActionToken({
                    deviceId,
                    eventId,
                    actionOp: "approval.respond",
                    targetId: event.payload.id,
                  }).actionToken;
                } catch {
                  actionToken = undefined;
                }
              }
              return {
                eventId,
                eventType,
                title: "CoByte",
                body: isQuestion ? "Question waiting for your reply" : "Approval requested",
                ...(actionToken ? { actionToken } : {}),
                detail: {
                  eventType,
                  threadId: event.threadId,
                  ...(shell?.projectId ? { projectId: shell.projectId } : {}),
                  requestId: event.payload.id,
                  summary,
                },
              };
            });
          }
        }
      } catch (error) {
        if (!controller.signal.aborted && current === gateway) {
          void run(
            Effect.logWarning("APNs event watcher stopped unexpectedly.", {
              error: error instanceof Error ? error.message : String(error),
            }),
          ).catch(() => undefined);
        }
      } finally {
        controller.signal.removeEventListener("abort", cancelReader);
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
    })();
  };

  const shutdown = async () => {
    epoch++;
    const gateway = current;
    current = undefined;
    apnsWatcherAbort?.abort();
    apnsWatcherAbort = undefined;
    apnsClient?.invalidateJwtCache();
    apnsClient = undefined;
    routeToken = "";
    activeRelay = null;
    adapter.dispose();
    if (gateway) await gateway.shutdown();
  };

  let pluginSyncDisabled = false;
  let pendingAutoResume = false;
  let activeLifecyclePendingFirstDisable = false;
  // Accessed only with the lifecycle permit held. A failed wipe must precede any restore.
  let pendingRevocation: { relayUrl: string | null } | undefined;
  const writeVerifiedSecret = async (name: string, value: string | null) => {
    await writeSecretString(name, value);
    if ((await readSecretStringStrict(name)) !== (value ?? undefined)) {
      throw new Error(`Remote gateway secret update could not be verified: ${name}.`);
    }
  };
  const persistRevocation = () =>
    writeVerifiedSecret(REMOTE_PENDING_REVOCATION_SECRET_NAME, "pending");
  const clearRevocation = () => writeVerifiedSecret(REMOTE_PENDING_REVOCATION_SECRET_NAME, null);
  const persistLifecycle = (state: "active" | "paused_clean" | "revoked_recovered") =>
    writeVerifiedSecret(REMOTE_LIFECYCLE_STATE_SECRET_NAME, state);
  let recoveredRevocation = false;
  let disableSignalEpoch = 0;
  let internalPluginDisableDepth = 0;
  const gatewayPauses = new WeakMap<RemoteGateway, Promise<void>>();
  let requestedPause: { disablePlugin: boolean; runUnderPermit: () => Promise<void> } | undefined;
  const finishRevocationCleanup = async (
    options: { forceRevoke?: boolean; recoveringBeforePause?: boolean } = {},
  ) => {
    let disableObserved = options.forceRevoke === true;
    try {
      const marker = await readSecretStringStrict(REMOTE_PENDING_REVOCATION_SECRET_NAME);
      disableObserved ||= marker !== undefined;
      const enabled = await isRemotePluginEnabled();
      disableObserved ||= !enabled;
      if (!enabled) pendingAutoResume = false;
      const hadPendingInMemory = pendingRevocation !== undefined;
      if (!options.forceRevoke && !hadPendingInMemory && marker === undefined) {
        if (enabled) return true;
        const state = await readSecretStringStrict(REMOTE_LIFECYCLE_STATE_SECRET_NAME);
        if (
          !current &&
          !(await serializePersistence(hasPersistedDeviceStateUnlocked)) &&
          (state === undefined || state === "paused_clean" || state === "revoked_recovered")
        ) {
          recoveredRevocation = state === "revoked_recovered";
          activeLifecyclePendingFirstDisable = false;
          return false;
        }
      }
      const recovering =
        options.recoveringBeforePause ??
        (!activeLifecyclePendingFirstDisable || hadPendingInMemory || marker !== undefined);
      activeLifecyclePendingFirstDisable = false;
      pendingAutoResume = false;
      pendingRevocation ??= { relayUrl: activeRelay?.url ?? null };
      if (current) await shutdown();
      if (marker === undefined) await persistRevocation();
      if (enabled) {
        internalPluginDisableDepth++;
        try {
          if ((await setPlugin(false)).status !== "applied") {
            throw new Error("Remote gateway could not be disabled.");
          }
        } finally {
          internalPluginDisableDepth--;
        }
      }
      const host = await resolveHostInfo();
      const relayUrl =
        pendingRevocation.relayUrl ?? (await resolveRelayConfig({ allowMigration: false })).url;
      await withStorageLock(async () => {
        await clearPersistedGatewayState(host.environmentId, relayUrl);
        // Legacy gateways may be paused before startup has written their first active state.
        await persistLifecycle(recovering ? "revoked_recovered" : "active");
        await clearRevocation();
        if (!recovering) {
          try {
            await persistLifecycle("paused_clean");
          } catch (error) {
            // The clean write may already have landed before verification failed.
            await persistLifecycle("revoked_recovered");
            throw error;
          }
        }
      });
      pendingRevocation = undefined;
      recoveredRevocation = recovering;
      return false;
    } catch (error) {
      if (disableObserved || requestedPause || pluginSyncDisabled) {
        activeLifecyclePendingFirstDisable = false;
        pendingRevocation ??= { relayUrl: activeRelay?.url ?? null };
      }
      throw storageUnavailable(error);
    }
  };

  const recordPause = async (disablePlugin: boolean) => {
    try {
      if (disablePlugin && (await setPlugin(false)).status !== "applied") {
        throw new Error("Remote gateway could not be disabled.");
      }
    } finally {
      await persistRevocation();
    }
  };

  const performPause = async (disablePlugin: boolean) => {
    if (!current) {
      try {
        if (
          disablePlugin &&
          (await isRemotePluginEnabled()) &&
          (await setPlugin(false)).status !== "applied"
        ) {
          throw new Error("Remote gateway could not be disabled.");
        }
      } catch (error) {
        activeLifecyclePendingFirstDisable = false;
        pendingRevocation ??= { relayUrl: null };
        await persistRevocation().catch(() => undefined);
        throw storageUnavailable(error);
      }
      await finishRevocationCleanup();
      return;
    }
    epoch++;
    const gateway = current;
    const previousRelayUrl = activeRelay?.url ?? null;
    current = undefined;
    apnsWatcherAbort?.abort();
    apnsWatcherAbort = undefined;
    apnsClient?.invalidateJwtCache();
    apnsClient = undefined;
    routeToken = "";
    activeRelay = null;
    adapter.dispose();
    pendingAutoResume = false;
    try {
      let recovering = false;
      // Abort the gateway immediately, but keep its persistent deletes behind the durable marker.
      pauseRecording = Promise.resolve().then(async () => {
        try {
          recovering =
            pendingRevocation !== undefined ||
            (await readSecretStringStrict(REMOTE_PENDING_REVOCATION_SECRET_NAME)) !== undefined ||
            !activeLifecyclePendingFirstDisable;
        } finally {
          activeLifecyclePendingFirstDisable = false;
          pendingRevocation ??= { relayUrl: previousRelayUrl };
          await recordPause(disablePlugin);
        }
      });
      const [recorded, stopped] = await Promise.allSettled([pauseRecording, gateway.pause()]);
      if (recorded.status === "rejected") throw recorded.reason;
      if (stopped.status === "rejected") throw stopped.reason;
      await finishRevocationCleanup({ recoveringBeforePause: recovering });
    } catch (error) {
      await gateway.shutdown();
      throw storageUnavailable(error);
    } finally {
      pauseRecording = undefined;
      epoch++;
    }
  };
  // A restore holding the permit can finish the same pause that is queued behind it.
  const pause = (disablePlugin = false) => {
    disableSignalEpoch++;
    if (requestedPause) {
      requestedPause.disablePlugin ||= disablePlugin;
      return withLifecycle(requestedPause.runUnderPermit);
    }
    let result: Promise<void> | undefined;
    const request = {
      disablePlugin,
      runUnderPermit: (): Promise<void> => {
        result ??= performPause(request.disablePlugin).finally(() => {
          requestedPause = undefined;
        });
        return result;
      },
    };
    requestedPause = request;
    const gateway = current;
    const completion = withLifecycle(request.runUnderPermit);
    if (gateway) gatewayPauses.set(gateway, completion);
    return completion;
  };
  const id = "builtin.remote-gateway";
  const isRemotePluginEnabled = () => run(plane.isPluginEnabled(id));
  const setPlugin = (enabled: boolean) =>
    run(
      plane.setPluginEnabled({
        pluginId: id,
        enabled,
        actor: { kind: "host-client", actorId: "remote-control" },
      }),
    );

  type InactiveDeviceSnapshot = {
    readonly records: ReadonlyArray<PersistedRemoteDeviceRecord>;
    readonly cleanup: ReadonlyArray<() => Promise<void>>;
  };
  const activateGateway = async (options: {
    readonly base: string;
    readonly isAutoResume?: boolean;
    readonly onLocalReady?: () => void;
    readonly deviceSnapshot?: InactiveDeviceSnapshot;
  }) => {
    if (current) {
      await current.ensurePersistedDevicesRestored().catch((error: unknown) => {
        throw storageUnavailable(error);
      });
      options.onLocalReady?.();
      return;
    }
    const generation = ++epoch;
    const { ApnsDirectClient, RemoteGateway } = await import("@cobyte/plugin-remote-gateway");
    if (generation !== epoch) throw new Error("Superseded.");
    if (!options.isAutoResume) {
      const enabled = await setPlugin(true);
      if (enabled.status !== "applied" || generation !== epoch)
        throw new Error("Activation superseded.");
    }
    const host = await resolveHostInfo().catch(() => ({
      environmentId: "local",
      label: "CoByte Host",
    }));
    const directApnsClient = new ApnsDirectClient({
      getConfig: async () => {
        const meta = await readApnsConfigMeta();
        if (!meta.enabled || !meta.teamId || !meta.keyId || !meta.bundleId) return null;
        const privateKeyPem = await readOperatorSecret(
          apnsProviderKeyringAccount(host.environmentId),
        );
        if (!privateKeyPem) return null;
        return {
          teamId: meta.teamId,
          keyId: meta.keyId,
          bundleId: meta.bundleId,
          environment: meta.environment,
          privateKeyPem,
        };
      },
      authorizeEgress: async (url) => {
        if (
          !plane.kernel.egress.evaluateRequest({
            pluginId: "builtin.remote-gateway",
            url,
            method: "POST",
          }).allowed
        ) {
          await audit("remote.apns.blocked");
          throw new Error("APNs delivery denied by host egress policy.");
        }
      },
      lookup: makeValidatedLookup(),
    });
    const signingKeysPromise = loadOrCreateHostSigningKeys(host.environmentId);
    const gateway = new RemoteGateway({
      ...adapter,
      postConfirmTtlMs: 180_000,
      signingKeys: signingKeysPromise,
      sessions: makeSessionPersistenceAdapter(host.environmentId),
      audit,
      thumbnails,
      lanDirect: {
        isEnabled: () => readLanDirectEnabled(),
        listEndpoints: () => resolveLanDirectEndpoints(activeBaseOrigin || options.base),
      },
      apns: {
        registerDevice: async (registration: ApnsDeviceRegistration) => {
          await writeRuntimeSecret(
            apnsDeviceKeyringAccount(host.environmentId, registration.deviceId),
            registration.apnsToken,
          );
          await updateApnsDevicesMeta((devicesMeta) => {
            devicesMeta[registration.deviceId] = {
              apnsEnv: registration.apnsEnv,
              bundleId: registration.bundleId,
              registeredAt: registration.registeredAt,
              status: "registered",
            };
            return true;
          });
        },
        revokeDevice: async (deviceId: string) => {
          await pauseRecording;
          await writeRuntimeSecret(apnsDeviceKeyringAccount(host.environmentId, deviceId), null);
          await updateApnsDevicesMeta((devicesMeta) => {
            if (!(deviceId in devicesMeta)) return false;
            delete devicesMeta[deviceId];
            return true;
          });
        },
        markTokenInvalid: async (deviceId: string) => {
          await writeRuntimeSecret(apnsDeviceKeyringAccount(host.environmentId, deviceId), null);
          await updateApnsDevicesMeta((devicesMeta) => {
            const existing = devicesMeta[deviceId];
            devicesMeta[deviceId] = {
              apnsEnv: existing?.apnsEnv ?? "production",
              bundleId: existing?.bundleId ?? "eat.didyou.cobyte",
              registeredAt: existing?.registeredAt ?? 0,
              status: "push_token_invalid",
            };
            return true;
          });
        },
        defaultBundleId: "eat.didyou.cobyte",
        client: directApnsClient,
      },
    });
    gateway.enable();
    await signingKeysPromise.catch((error: unknown) => {
      throw storageUnavailable(error);
    });
    for (const cleanup of options.deviceSnapshot?.cleanup ?? []) {
      await cleanup().catch((error: unknown) =>
        run(
          Effect.logWarning("Failed to clean up staged remote device.", { error: String(error) }),
        ),
      );
    }
    await gateway
      .ensurePersistedDevicesRestored(options.deviceSnapshot?.records)
      .catch(async (error: unknown) => {
        if (!options.isAutoResume) {
          await gateway.shutdown();
          throw storageUnavailable(error);
        }
        await run(
          Effect.logWarning("Remote device restore will be retried on request.", {
            error: String(error),
          }),
        );
      });
    try {
      await persistLifecycle("active");
      await clearRevocation();
    } catch (error) {
      await gateway.shutdown();
      throw storageUnavailable(error);
    }
    if (generation !== epoch) {
      await gateway.shutdown();
      throw new Error("Superseded.");
    }
    apnsClient = directApnsClient;
    current = gateway;
    activeLifecyclePendingFirstDisable = true;
    recoveredRevocation = false;
    startApnsEventWatcher(gateway);
    options.onLocalReady?.();
    try {
      await audit(options.isAutoResume ? "remote.resumed" : "remote.enabled");
      if (current !== gateway) throw new Error("Superseded.");
      const relayConfig = await resolveRelayConfig({ allowMigration: true });
      if (relayConfig.url) {
        if (!relayConfig.hostToken) {
          if (options.isAutoResume) return;
          throw new Error("Relay host token required.");
        }
        await startRelayTunnel(gateway, relayConfig.url, relayConfig.hostToken, {
          environmentId: host.environmentId,
          preserveRouteToken: true,
          retryInitialConnect: options.isAutoResume === true,
        });
      }
      if (current !== gateway) throw new Error("Superseded.");
    } catch (error) {
      if (options.isAutoResume) return;
      if (current === gateway) {
        await shutdown();
        await setPlugin(false);
      }
      throw error;
    }
  };

  const resumeGatewayIfPending = async (onLocalReady?: () => void) => {
    if (pendingAutoResume) {
      await activateGateway({
        base: "",
        isAutoResume: true,
        onLocalReady: () => {
          pendingAutoResume = false;
          onLocalReady?.();
        },
      });
    }
  };

  const finishRequestedPause = async () => {
    const pause = requestedPause;
    if (pause) await pause.runUnderPermit();
    return pause !== undefined;
  };
  const restoreGatewayForRequest = async () => {
    if (await finishRequestedPause()) return current;
    if (!(await finishRevocationCleanup())) {
      await finishRequestedPause();
      return current;
    }
    let restoreError: unknown;
    try {
      await resumeGatewayIfPending();
      await current?.ensurePersistedDevicesRestored();
    } catch (error) {
      restoreError = error;
    }
    const enabled = await isRemotePluginEnabled();
    if (await finishRequestedPause()) return current;
    if (pluginSyncDisabled || !enabled) {
      pendingAutoResume = false;
      // Disable raced a live restore, even if activation failed before publishing the gateway.
      await finishRevocationCleanup({ forceRevoke: true });
      await finishRequestedPause();
      return current;
    }
    if (restoreError !== undefined) throw storageUnavailable(restoreError);
    return current;
  };

  const shouldAutoResume = yield* plane.isPluginEnabled(id).pipe(Effect.orElseSucceed(() => false));
  pluginSyncDisabled = !shouldAutoResume;
  // An enabled lifecycle begins before startup storage reads can publish a gateway.
  activeLifecyclePendingFirstDisable = shouldAutoResume;

  const unsubscribe = plane.onPluginsSynced((state) => {
    const nextDisabled = !state.enabledByPlugin[id];
    const transitionedToDisabled = nextDisabled && !pluginSyncDisabled;
    if (transitionedToDisabled && internalPluginDisableDepth === 0) {
      disableSignalEpoch++;
    }
    pluginSyncDisabled = nextDisabled;
    if (!pluginSyncDisabled) return;
    const needsPause = transitionedToDisabled || current !== undefined || pendingAutoResume;
    pendingAutoResume = false;
    if (needsPause && !requestedPause && !pauseRecording)
      void pause().catch(() => run(Effect.logError("Remote gateway audit write failed.")));
  });
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      unsubscribe();
      await shutdown();
    }),
  );

  if (shouldAutoResume) {
    pendingAutoResume = true;
    let resolveLocalReady!: () => void;
    startupRestoreReady = new Promise<void>((resolve) => {
      resolveLocalReady = resolve;
    });
    void withLifecycle(async () => {
      if (await finishRevocationCleanup()) await resumeGatewayIfPending(resolveLocalReady);
    })
      .catch((error: unknown) =>
        run(
          Effect.logError("Failed to auto-resume remote gateway on startup.", {
            error: error instanceof Error ? error.message : String(error),
          }),
        ).catch(() => undefined),
      )
      .finally(() => resolveLocalReady());
  }

  const waitForStartupRestore = async () => {
    if (startupRestoreReady) {
      await startupRestoreReady;
    }
  };

  const timingSafeStringEquals = (left: string, right: string): boolean => {
    const leftBuf = textEncoder.encode(left);
    const rightBuf = textEncoder.encode(right);
    if (leftBuf.byteLength !== rightBuf.byteLength) return false;
    return NodeCrypto.timingSafeEqual(leftBuf, rightBuf);
  };

  const isDesktopBootstrapCredential = (credential: string, nowMs: number): boolean => {
    if (
      config.desktopBootstrapToken &&
      config.desktopBootstrapSecret === undefined &&
      timingSafeStringEquals(config.desktopBootstrapToken, credential)
    ) {
      return true;
    }
    if (config.desktopBootstrapSecret !== undefined) {
      const currentWindow = Math.floor(nowMs / DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS);
      for (const window of [currentWindow - 1, currentWindow, currentWindow + 1]) {
        const derived = NodeCrypto.createHmac("sha256", config.desktopBootstrapSecret)
          .update(`t3-desktop-bootstrap:${window}`)
          .digest("hex");
        if (timingSafeStringEquals(derived, credential)) {
          return true;
        }
      }
    }
    return false;
  };

  const authenticateStrictBearer = (token: string) => {
    const bearerOnlyRequest = HttpServerRequest.fromWeb(
      new Request("http://127.0.0.1/v1/remote/pair", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    return auth.authenticateHttpRequest(bearerOnlyRequest).pipe(Effect.option);
  };

  const mapScopesToRemoteAccess = (scopes: ReadonlyArray<string>): RemoteDeviceAccess | null => {
    const scopeSet = new Set(scopes);
    if (AuthStandardClientScopes.every((scope) => scopeSet.has(scope))) {
      return "full";
    }
    if (scopeSet.has(AuthOrchestrationReadScope) && scopeSet.has(AuthOrchestrationOperateScope)) {
      return "chat";
    }
    if (scopeSet.has(AuthOrchestrationReadScope)) {
      return "read";
    }
    return null;
  };

  async function control(body: unknown, base: string) {
    activeBaseOrigin = base;
    if (!body || typeof body !== "object" || !("action" in body))
      throw new Error("Invalid action.");
    if (body.action === "pause") {
      await pause(true);
      return buildStatus();
    }
    await waitForStartupRestore();
    if (body.action === "status") return buildStatus(base);
    if (body.action === "diagnostics") return buildDiagnostics(base);
    if (body.action === "configure-lan-direct") {
      const recordBody = body as Record<string, unknown>;
      if (typeof recordBody.enabled !== "boolean") {
        throw new Error("LAN direct enabled flag must be a boolean.");
      }
      const enabled = recordBody.enabled;
      await withLanDirectConfigLock(async () => {
        await writeSecretString(LAN_DIRECT_ENABLED_SECRET_NAME, enabled ? "true" : "false");
        if (!enabled) {
          current?.clearLanOffer();
        }
      });
      await audit("remote.lan_direct.configured");
      return buildStatus(base);
    }
    if (body.action === "configure-apns") {
      const { validateApnsBundleId, validateApnsPrivateKeyPem, validateApnsTeamOrKeyId } =
        await import("@cobyte/plugin-remote-gateway");
      const recordBody = body as Record<string, unknown>;
      if (typeof recordBody.enabled !== "boolean") {
        throw new Error("APNs enabled flag must be a boolean.");
      }
      const clearPrivateKey = recordBody.clearPrivateKey === true;
      const rawPem =
        typeof recordBody.privateKeyPem === "string" && recordBody.privateKeyPem.trim().length > 0
          ? validateApnsPrivateKeyPem(recordBody.privateKeyPem)
          : null;
      if (clearPrivateKey && rawPem !== null) {
        throw new Error("Cannot both set and clear the APNs private key.");
      }

      const previous = await readApnsConfigMeta();
      const nextEnvironment: ApnsEnvironment =
        recordBody.environment === "sandbox"
          ? "sandbox"
          : recordBody.environment === "production"
            ? "production"
            : previous.environment;
      const nextTeamId =
        recordBody.teamId === null || recordBody.teamId === ""
          ? null
          : typeof recordBody.teamId === "string"
            ? validateApnsTeamOrKeyId(recordBody.teamId, "Team ID")
            : previous.teamId;
      const nextKeyId =
        recordBody.keyId === null || recordBody.keyId === ""
          ? null
          : typeof recordBody.keyId === "string"
            ? validateApnsTeamOrKeyId(recordBody.keyId, "Key ID")
            : previous.keyId;
      const nextBundleId =
        recordBody.bundleId === null || recordBody.bundleId === ""
          ? null
          : typeof recordBody.bundleId === "string"
            ? validateApnsBundleId(recordBody.bundleId)
            : previous.bundleId;

      const host = await resolveHostInfo().catch(() => ({
        environmentId: "local",
        label: "CoByte Host",
      }));
      const keyringAccount = apnsProviderKeyringAccount(host.environmentId);
      if (clearPrivateKey) {
        await writeOperatorSecret(keyringAccount, null);
      } else if (rawPem !== null) {
        await writeOperatorSecret(keyringAccount, rawPem);
      }
      apnsClient?.invalidateJwtCache();

      const nextMeta: StoredApnsConfigMeta = {
        enabled: recordBody.enabled,
        environment: nextEnvironment,
        teamId: nextTeamId,
        keyId: nextKeyId,
        bundleId: nextBundleId,
      };
      await writeSecretString(APNS_CONFIG_SECRET_NAME, JSON.stringify(nextMeta));
      await audit("remote.apns.configured");
      return buildStatus(base);
    }
    if (body.action === "configure-relay") {
      const recordBody = body as Record<string, unknown>;
      const rawUrl = recordBody.relayUrl;
      const nextUrl =
        rawUrl === null || rawUrl === ""
          ? null
          : typeof rawUrl === "string"
            ? normalizeRelayWebSocketUrl(rawUrl)
            : (() => {
                throw new Error("Invalid relay URL.");
              })();
      const suppliedToken =
        typeof recordBody.hostToken === "string" && recordBody.hostToken.trim().length > 0
          ? validateRelayHostToken(recordBody.hostToken)
          : null;
      const clearHostToken = recordBody.clearHostToken === true;
      if (clearHostToken && suppliedToken !== null) {
        throw new Error("Cannot both set and clear the relay host token.");
      }

      const previousConfig = await resolveRelayConfig({ allowMigration: true });
      const previousUrl = previousConfig.url ?? null;
      const originChanged = nextUrl !== previousUrl;

      // Never carry an existing operator token across relay origins.
      if (nextUrl !== null && originChanged && suppliedToken === null) {
        const envUrl = tryNormalizeRelayWebSocketUrl(process.env.COBYTE_REMOTE_RELAY_URL);
        const envToken = process.env.COBYTE_RELAY_HOST_TOKEN?.trim() || undefined;
        const account = relayKeyringAccount(previousConfig.environmentId, nextUrl);
        const existingForNextOrigin =
          (await readOperatorSecret(account)) ?? (envUrl === nextUrl ? envToken : undefined);
        if (!existingForNextOrigin) {
          throw new Error("A host token is required when switching to a different relay URL.");
        }
      }

      // Validate the effective post-save token before writing anything when gateway is already enabled.
      const envUrl = tryNormalizeRelayWebSocketUrl(process.env.COBYTE_REMOTE_RELAY_URL);
      const envToken = process.env.COBYTE_RELAY_HOST_TOKEN?.trim() || undefined;
      const targetAccount =
        nextUrl !== null ? relayKeyringAccount(previousConfig.environmentId, nextUrl) : null;
      const effectiveToken =
        nextUrl === null
          ? undefined
          : clearHostToken
            ? envUrl === nextUrl
              ? envToken
              : undefined
            : (suppliedToken ??
              (targetAccount ? await readOperatorSecret(targetAccount) : undefined) ??
              (envUrl === nextUrl ? envToken : undefined));

      if (current && nextUrl !== null && !effectiveToken) {
        throw new Error("Relay host token required.");
      }

      // If the gateway is already active and switching to a new relay origin, dial before committing the new URL.
      const gateway = current;
      if (gateway && nextUrl !== null && effectiveToken) {
        const unchanged =
          activeRelay !== null &&
          activeRelay.url === nextUrl &&
          activeRelay.hostToken === effectiveToken;
        if (!unchanged) {
          const sameOrigin = activeRelay !== null && activeRelay.url === nextUrl;
          await startRelayTunnel(gateway, nextUrl, effectiveToken, {
            preserveRouteToken: sameOrigin,
            replaceAfterDial: !sameOrigin && activeRelay !== null,
          });
        }
      }

      // Commit token to secure operator storage first, then persist normalized relay origin metadata.
      if (nextUrl === null) {
        if (previousUrl) {
          await writeOperatorSecret(
            relayKeyringAccount(previousConfig.environmentId, previousUrl),
            null,
          );
          await writeRuntimeSecret(
            relayRouteTokenKeyringAccount(previousConfig.environmentId, previousUrl),
            null,
          ).catch(() => undefined);
        }
        await writeSecretString(LEGACY_RELAY_HOST_TOKEN_SECRET_NAME, null).catch(() => undefined);
        await writeSecretString(RELAY_URL_SECRET_NAME, null);
        if (gateway) {
          routeToken = "";
          activeRelay = null;
          gateway.stopRelay();
        }
      } else {
        if (clearHostToken && targetAccount) {
          await writeOperatorSecret(targetAccount, null);
        } else if (suppliedToken !== null && targetAccount) {
          await writeOperatorSecret(targetAccount, suppliedToken);
        }
        await writeSecretString(LEGACY_RELAY_HOST_TOKEN_SECRET_NAME, null).catch(() => undefined);
        await writeSecretString(RELAY_URL_SECRET_NAME, nextUrl);
      }

      await audit("remote.relay.configured");
      return buildStatus();
    }
    if (body.action === "enable") {
      await withLifecycle(async () => {
        await finishRevocationCleanup();
        await activateGateway({ base, isAutoResume: false });
        pendingAutoResume = false;
      });
      return buildStatus(base);
    }
    const gateway = current;
    if (!gateway) throw new Error("Remote access is disabled.");
    if (body.action === "test-apns") {
      const { RemoteError } = await import("@cobyte/plugin-remote-gateway");
      const meta = await readApnsConfigMeta();
      if (!meta.enabled || !meta.teamId || !meta.keyId || !meta.bundleId) {
        throw new RemoteError(400, "Configure and enable APNs before sending a test push.");
      }
      const host = await resolveHostInfo().catch(() => ({
        environmentId: "local",
        label: "CoByte Host",
      }));
      const requestedDeviceId =
        "deviceId" in body && typeof body.deviceId === "string" ? body.deviceId : undefined;
      const targets = gateway
        .listApnsRegisteredDevices()
        .filter((device) => !requestedDeviceId || device.deviceId === requestedDeviceId);
      const results: Array<{
        deviceId: string;
        ok: boolean;
        status: number;
        invalidToken: boolean;
        reason?: string;
      }> = [];
      for (const target of targets) {
        const eventId = `test:${NodeCrypto.randomUUID()}`;
        const delivery = await gateway.notifyDeviceApns(target.deviceId, {
          eventId,
          eventType: "task_completed",
          title: "CoByte",
          body: "New encrypted notification",
          detail: {
            eventType: "task_completed",
            summary: `Direct E2EE APNs test from ${host.label} decrypted on device.`,
          },
        });
        results.push({
          deviceId: target.deviceId,
          ok: delivery.ok,
          status: delivery.status,
          invalidToken: delivery.invalidToken,
          ...(delivery.reason ? { reason: delivery.reason } : {}),
        });
      }
      await audit("remote.apns.tested", requestedDeviceId);
      const delivered = results.filter((entry) => entry.ok).length;
      return {
        ok: delivered > 0,
        attempted: results.length,
        delivered,
        results,
      };
    }
    if (body.action === "invite") {
      const invite = await gateway.invite();
      const host = await resolveHostInfo().catch(() => undefined);
      const relayConfig = await resolveRelayConfig();
      const fragment = new URLSearchParams({
        code: invite.code,
        hostKey: invite.hostKey,
        signingKey: invite.signingKey,
        expiresAt: String(invite.expiresAt),
      });
      const inviteRouteToken =
        routeToken ||
        (relayConfig.url && host?.environmentId
          ? await readRuntimeSecret(
              relayRouteTokenKeyringAccount(host.environmentId, relayConfig.url),
            )
          : undefined);
      if (inviteRouteToken && ROUTE_TOKEN_PATTERN.test(inviteRouteToken)) {
        fragment.set("routeToken", inviteRouteToken);
      }
      if (host?.label) fragment.set("hostLabel", host.label);
      if (host?.environmentId) fragment.set("environmentId", host.environmentId);
      const relay = relayConfig.url;
      const clientUrl = new URL(
        process.env.COBYTE_REMOTE_CLIENT_URL ??
          (relay
            ? new URL(relay.replace(/^ws/, "http")).origin + "/"
            : new URL("/remote/", base).href),
      );
      if (
        clientUrl.username ||
        clientUrl.password ||
        clientUrl.search ||
        clientUrl.hash ||
        !(
          clientUrl.protocol === "https:" ||
          (clientUrl.protocol === "http:" &&
            ["localhost", "127.0.0.1", "[::1]"].includes(clientUrl.hostname))
        )
      )
        throw new Error("Trusted HTTPS client origin required.");
      return { fragment: fragment.toString(), clientOrigin: clientUrl.href };
    }
    const parseAccess = (raw: unknown): RemoteDeviceAccess | null =>
      raw === "read" || raw === "chat" || raw === "full" ? raw : null;
    if (!("deviceId" in body) || typeof body.deviceId !== "string")
      throw new Error("Device required.");
    if (body.action === "kick") await gateway.kick(body.deviceId);
    else if (body.action === "set-access") {
      const nextAccess = "access" in body ? parseAccess(body.access) : null;
      if (!nextAccess) throw new Error("Invalid device permission.");
      await gateway.setAccess(body.deviceId, nextAccess);
    } else if (
      body.action === "confirm" &&
      "sas" in body &&
      typeof body.sas === "string" &&
      (!("access" in body) || parseAccess(body.access) !== null)
    )
      await gateway.confirm(
        body.deviceId,
        body.sas,
        "access" in body ? (parseAccess(body.access) ?? "chat") : "chat",
      );
    else throw new Error("Invalid action.");
    return buildStatus();
  }

  const admin = HttpRouter.add(
    "POST",
    "/api/remote/control",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      if (!checkLoopbackOriginAndProxy(request, request.headers).ok) return json({}, 403);
      const origin = request.headers.origin;
      const url = requestUrl(request);
      if (
        Option.isNone(url) ||
        (origin &&
          origin !== url.value.origin &&
          !DESKTOP_RENDERER_ORIGINS.some((o) => o === origin))
      )
        return json({}, 403);
      if (!/^Bearer /iu.test(request.headers.authorization ?? "")) return json({}, 403);
      if (request.headers["content-type"]?.split(";")[0]?.toLowerCase() !== "application/json")
        return json({}, 415);
      const session = yield* auth.authenticateHttpRequest(request).pipe(Effect.option);
      if (
        Option.isNone(session) ||
        session.value.subject !== "desktop-bootstrap" ||
        !session.value.scopes.includes(AuthAccessWriteScope)
      )
        return json({}, 403);
      const body = yield* request.json.pipe(
        Effect.option,
        Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(12288)),
      );
      if (Option.isNone(body)) return json({}, 400);
      return yield* Effect.tryPromise({
        try: () => control(body.value, url.value.origin),
        catch: responseError,
      }).pipe(
        Effect.map((v) => json(v)),
        Effect.catch((e) => Effect.succeed(e)),
      );
    }),
  );

  const diagnosticsRoute = HttpRouter.add(
    "GET",
    "/api/remote/diagnostics",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      if (!checkLoopbackOriginAndProxy(request, request.headers).ok) return json({}, 403);
      const origin = request.headers.origin;
      const url = requestUrl(request);
      if (
        Option.isNone(url) ||
        (origin &&
          origin !== url.value.origin &&
          !DESKTOP_RENDERER_ORIGINS.some((o) => o === origin))
      )
        return json({}, 403);
      if (!/^Bearer /iu.test(request.headers.authorization ?? "")) return json({}, 403);
      const session = yield* auth.authenticateHttpRequest(request).pipe(Effect.option);
      if (
        Option.isNone(session) ||
        session.value.subject !== "desktop-bootstrap" ||
        !(
          session.value.scopes.includes(AuthAccessWriteScope) ||
          session.value.scopes.includes(AuthOrchestrationReadScope)
        )
      )
        return json({}, 403);
      return yield* Effect.tryPromise({
        try: async () => {
          await waitForStartupRestore();
          return buildDiagnostics(url.value.origin);
        },
        catch: responseError,
      }).pipe(
        Effect.map((v) => json(v)),
        Effect.catch((e) => Effect.succeed(e)),
      );
    }),
  );

  const ingress = Effect.fn("RemoteGateway.ingress")(function* (stream: boolean) {
    yield* Effect.promise(() => waitForStartupRestore());
    const ready = yield* Effect.tryPromise({
      try: () =>
        withLifecycle(async () => ({
          gateway: await restoreGatewayForRequest(),
          disabledStatus: recoveredRevocation ? 401 : 403,
        })),
      catch: responseError,
    }).pipe(Effect.result);
    if (ready._tag === "Failure") return ready.failure;
    const { gateway, disabledStatus } = ready.success;
    if (!gateway) return json({}, disabledStatus);
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (
      !["application/octet-stream", "application/json"].includes(
        request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() ?? "",
      )
    )
      return json({}, 415);
    const body = yield* request.arrayBuffer.pipe(
      Effect.flatMap((buffer) =>
        Effect.try({ try: () => decodeRemoteBody(new Uint8Array(buffer)), catch: responseError }),
      ),
      Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(4 * 1024 * 1024)),
      Effect.option,
    );
    const pauseCompletion = gatewayPauses.get(gateway);
    if (pauseCompletion || requestedPause || pluginSyncDisabled || current !== gateway) {
      const pause = requestedPause;
      return yield* Effect.tryPromise({
        try: async () => {
          if (pauseCompletion) await pauseCompletion;
          else if (pause) await withLifecycle(pause.runUnderPermit);
          else await withLifecycle(finishRevocationCleanup);
          return json({}, recoveredRevocation ? 401 : 403);
        },
        catch: responseError,
      }).pipe(Effect.catch((e) => Effect.succeed(e)));
    }
    if (Option.isNone(body)) return json({}, 400);
    if (!stream)
      return yield* Effect.tryPromise({
        try: async () => {
          const reply = await gateway.handle(body.value.wire);
          return body.value.compact
            ? Response.uint8Array(encodeRemoteReply(reply), {
                headers,
                contentType: "application/octet-stream",
              })
            : json(reply);
        },
        catch: responseError,
      }).pipe(Effect.catch((e) => Effect.succeed(e)));
    // @effect-diagnostics-next-line abortControllerInEffect:off -- The HTTP response body owns cancellation after the route returns.
    const controller = new AbortController();
    const admitted = yield* Effect.tryPromise({
      try: () => gateway.openEvents(body.value.wire, controller.signal),
      catch: responseError,
    }).pipe(Effect.result);
    if (admitted._tag === "Failure") return admitted.failure;
    const iterator = admitted.success;
    const source = Stream.fromReadableStream({
      evaluate: () => {
        let pendingNext: ReturnType<typeof iterator.next> | null = null;
        return new ReadableStream<Uint8Array>({
          async pull(sink) {
            pendingNext ??= iterator.next();
            let timer: ReturnType<typeof setTimeout> | undefined;
            const raced = await Promise.race([
              pendingNext,
              new Promise<"keepalive">((resolve) => {
                // @effect-diagnostics-next-line globalTimers:off -- Web ReadableStream pull emits a 20s SSE comment keepalive while waiting on AsyncIterator.next().
                timer = setTimeout(() => resolve("keepalive"), 20_000);
              }),
            ]);
            if (timer !== undefined) clearTimeout(timer);
            if (raced === "keepalive") {
              sink.enqueue(textEncoder.encode(": keepalive\n\n"));
              return;
            }
            pendingNext = null;
            if (raced.done) sink.close();
            else sink.enqueue(textEncoder.encode("data: " + JSON.stringify(raced.value) + "\n\n"));
          },
          async cancel() {
            controller.abort();
            await iterator.return?.();
          },
        });
      },
      onError: (error) => error,
    });
    return Response.stream(source, {
      contentType: "text/event-stream",
      headers: { ...headers, "X-Accel-Buffering": "no" },
    });
  });

  const files = HttpRouter.add(
    "GET",
    "/remote/*",
    Effect.gen(function* () {
      yield* Effect.promise(() => waitForStartupRestore());
      if (!current) return Response.empty({ status: 404 });
      const req = yield* HttpServerRequest.HttpServerRequest;
      const url = requestUrl(req);
      if (Option.isNone(url)) return Response.empty({ status: 400 });
      const relative = url.value.pathname.slice("/remote/".length) || "index.html";
      if (
        !/^(?:assets\/[\w.-]+|index\.html|icon\.svg|icon-\d+\.png|manifest\.webmanifest|module\.html|module-frame\.js|module-frame\.css|offline-worker\.js)$/u.test(
          relative,
        )
      )
        return Response.empty({ status: 404 });
      const root = distDirectory(config.staticDir);
      const file = yield* Effect.tryPromise({
        try: () => NodeFSP.readFile(NodePath.join(root, relative)),
        catch: () => "asset_unavailable" as const,
      }).pipe(Effect.option);
      if (Option.isNone(file)) return Response.empty({ status: 404 });
      return Response.uint8Array(file.value, {
        contentType: mime[NodePath.extname(relative)] ?? "application/octet-stream",
        headers: {
          ...headers,
          "Content-Security-Policy": relative === "module.html" ? framePolicy : publicPolicy,
        },
      });
    }),
  );
  const pairResponse = async (
    paired: Awaited<ReturnType<RemoteGateway["bootstrapAuthenticatedPair"]>>,
  ) => {
    const host = await resolveHostInfo().catch(() => ({
      environmentId: "local",
      label: "CoByte Host",
    }));
    return {
      ok: true,
      deviceId: paired.deviceId,
      hostKey: paired.hostKey,
      signingKey: paired.signingKey,
      code: paired.code,
      access: paired.access,
      environmentId: host.environmentId,
      hostLabel: host.label,
    };
  };
  const pairRoute = HttpRouter.add(
    "POST",
    "/v1/remote/pair",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      if (
        request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json"
      ) {
        return json({ error: "Content-Type must be application/json." }, 415);
      }
      const rawBody = yield* request.json.pipe(
        Effect.option,
        Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(16 * 1024)),
      );
      if (
        Option.isNone(rawBody) ||
        !rawBody.value ||
        typeof rawBody.value !== "object" ||
        Array.isArray(rawBody.value)
      ) {
        return json({ error: "Invalid pairing request payload." }, 400);
      }
      const payload = rawBody.value as Record<string, unknown>;
      const clientPublicKey =
        typeof payload.clientPublicKey === "string"
          ? payload.clientPublicKey.trim()
          : typeof payload.clientPublicKeyP256 === "string"
            ? payload.clientPublicKeyP256.trim()
            : "";
      const clientSigningKey =
        typeof payload.clientSigningKey === "string"
          ? payload.clientSigningKey.trim()
          : typeof payload.clientSigningPublicKeyP256 === "string"
            ? payload.clientSigningPublicKeyP256.trim()
            : "";
      if (
        !clientPublicKey ||
        clientPublicKey.length > 160 ||
        !clientSigningKey ||
        clientSigningKey.length > 160
      ) {
        return json({ error: "Valid clientPublicKey and clientSigningKey are required." }, 400);
      }
      const clientLabel =
        typeof payload.clientLabel === "string" && payload.clientLabel.trim().length > 0
          ? payload.clientLabel.trim().slice(0, 120)
          : undefined;
      const pairingCode = typeof payload.pairingCode === "string" ? payload.pairingCode.trim() : "";

      yield* Effect.promise(waitForStartupRestore);
      return yield* lifecycle.withPermit(
        Effect.gen(function* () {
          const entryDisableEpoch = disableSignalEpoch;
          const pauseQueuedAtEntry = requestedPause !== undefined;
          const hasConcurrentPause = () =>
            pauseQueuedAtEntry ||
            requestedPause !== undefined ||
            disableSignalEpoch !== entryDisableEpoch;
          const finishConcurrentPauseIfAny = async () => {
            if (!hasConcurrentPause()) return false;
            await finishRequestedPause();
            if (pluginSyncDisabled || !(await isRemotePluginEnabled())) {
              pendingAutoResume = false;
              await finishRevocationCleanup();
              await finishRequestedPause();
            }
            return true;
          };
          const pausedPairResponse = () =>
            pairingCode.length === 0 && parseBearerToken(request) === null
              ? json({ error: "Invalid or expired pairing code." }, 401)
              : json({ error: "Remote gateway paused during pairing; please retry." }, 503);

          const now = yield* DateTime.now;
          const proof = verifyBootstrapProof(
            payload.clientProof,
            clientPublicKey,
            clientSigningKey,
            now.epochMilliseconds,
          );
          if (payload.clientProof !== undefined && !proof)
            return json({ error: "Invalid bootstrap proof" }, 401);
          const restoreAndReclaim = yield* Effect.tryPromise({
            try: async () => {
              let snapshot: InactiveDeviceSnapshot | undefined;
              let paired: Awaited<ReturnType<RemoteGateway["reclaimBootstrapPair"]>>;
              let opError: unknown;
              try {
                if (!(await restoreGatewayForRequest())) {
                  if (!(await finishConcurrentPauseIfAny())) {
                    // Pause has finished clearing storage. Hold its permit through exchange and activation
                    // so this read stays current and a restore outage leaves the credential unspent.
                    const host = await resolveHostInfo();
                    const cleanup: Array<() => Promise<void>> = [];
                    const records = await makeSessionPersistenceAdapter(
                      host.environmentId,
                      cleanup,
                    ).loadDevices();
                    snapshot = { records, cleanup };
                  }
                }
              } catch (error) {
                opError = storageUnavailable(error);
              }
              if (opError === undefined && !(await finishConcurrentPauseIfAny())) {
                try {
                  paired = await current?.reclaimBootstrapPair(
                    clientPublicKey,
                    clientSigningKey,
                    proof,
                    now.epochMilliseconds,
                  );
                } catch (error) {
                  opError = error;
                }
              }
              if (await finishConcurrentPauseIfAny()) {
                return { paused: true as const };
              }
              if (opError !== undefined) {
                throw opError;
              }
              return { paused: false as const, snapshot, paired };
            },
            catch: responseError,
          }).pipe(Effect.result);
          if (restoreAndReclaim._tag === "Failure") return restoreAndReclaim.failure;
          if (restoreAndReclaim.success.paused) return pausedPairResponse();
          if (restoreAndReclaim.success.paired) {
            const paired = restoreAndReclaim.success.paired;
            yield* Effect.promise(initializeLanDirectOnPairIfUnset);
            return json(yield* Effect.promise(() => pairResponse(paired)));
          }
          let grantedScopes: ReadonlyArray<string>;
          let mintedSessionId: AuthSessionId | undefined;
          if (pairingCode.length > 0) {
            if (isDesktopBootstrapCredential(pairingCode, now.epochMilliseconds)) {
              return json({ error: "Invalid or expired pairing code." }, 401);
            }
            const metadata = deriveAuthClientMetadata({
              request,
              presented: {
                ...(clientLabel ? { label: clientLabel } : {}),
                deviceType: "mobile",
              },
            });
            const exchanged = yield* auth
              .exchangeBootstrapCredentialForAccessToken(pairingCode, undefined, metadata)
              .pipe(Effect.option);
            if (Option.isNone(exchanged)) {
              return json({ error: "Invalid or expired pairing code." }, 401);
            }
            const mintedSession = yield* authenticateStrictBearer(exchanged.value.access_token);
            if (Option.isNone(mintedSession)) {
              return json({ error: "Invalid or expired pairing code." }, 401);
            }
            if (
              mintedSession.value.method !== "bearer-access-token" ||
              mintedSession.value.subject === "desktop-bootstrap" ||
              mintedSession.value.subject === CLOUD_CONNECT_SUBJECT
            ) {
              yield* auth.revokeSession(mintedSession.value.sessionId).pipe(Effect.ignore);
              return json({ error: "Invalid or expired pairing code." }, 401);
            }
            mintedSessionId = mintedSession.value.sessionId;
            grantedScopes = mintedSession.value.scopes;
          } else {
            const bearerToken = parseBearerToken(request);
            if (bearerToken === null) {
              return json({ error: "Invalid or expired pairing code." }, 401);
            }
            const session = yield* authenticateStrictBearer(bearerToken);
            if (
              Option.isNone(session) ||
              session.value.method !== "bearer-access-token" ||
              session.value.subject === "desktop-bootstrap"
            ) {
              return json({ error: "Invalid or expired pairing code." }, 401);
            }
            grantedScopes = session.value.scopes;
          }

          const access = mapScopesToRemoteAccess(grantedScopes);
          if (access === null) {
            if (mintedSessionId !== undefined) {
              yield* auth.revokeSession(mintedSessionId).pipe(Effect.ignore);
            }
            return json({ error: "Insufficient scopes for remote pairing." }, 403);
          }
          const reqUrl = requestUrl(request);
          const baseOrigin = Option.isSome(reqUrl) ? reqUrl.value.origin : activeBaseOrigin;
          if (baseOrigin && !activeBaseOrigin) {
            activeBaseOrigin = baseOrigin;
          }

          return yield* Effect.tryPromise({
            try: async () => {
              try {
                if (!current)
                  await activateGateway({
                    base: baseOrigin,
                    ...(restoreAndReclaim.success.snapshot
                      ? { deviceSnapshot: restoreAndReclaim.success.snapshot }
                      : {}),
                  });
                const gateway = current;
                if (!gateway) throw new Error("Remote gateway unavailable.");
                const paired = await gateway.bootstrapAuthenticatedPair({
                  clientPublicKey,
                  clientSigningKey,
                  proof,
                  access,
                });
                await initializeLanDirectOnPairIfUnset();
                return pairResponse(paired);
              } catch (error) {
                if (mintedSessionId !== undefined) {
                  await run(auth.revokeSession(mintedSessionId).pipe(Effect.ignore)).catch(
                    () => undefined,
                  );
                }
                throw error;
              }
            },
            catch: responseError,
          }).pipe(
            Effect.map((v) => json(v)),
            Effect.catch((e) => Effect.succeed(e)),
          );
        }).pipe(Effect.uninterruptible),
      );
    }),
  );

  return Layer.mergeAll(
    admin,
    diagnosticsRoute,
    files,
    pairRoute,
    HttpRouter.add("POST", "/v1/remote/exchange", ingress(false)),
    HttpRouter.add("POST", "/v1/remote/events", ingress(true)),
  );
});

export const routeLayer = Layer.unwrap(routes).pipe(Layer.provide(ProjectStore.layer));
