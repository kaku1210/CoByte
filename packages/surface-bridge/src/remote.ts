// @effect-diagnostics globalDate:off cryptoRandomUUID:off -- Browser WebCrypto protocol binds proofs to wall-clock time without an Effect runtime.
import {
  isSafeUiModuleAssetPath,
  verifyUiModuleAssetSha256,
  type UiModuleManifest,
} from "@cobyte/plugin-ui-renderer/moduleProtocol";

export type RemoteCryptoKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;
export interface RemoteJsonWebKey {
  alg?: string;
  crv?: string;
  d?: string;
  dp?: string;
  dq?: string;
  e?: string;
  ext?: boolean;
  k?: string;
  key_ops?: string[];
  kty?: string;
  n?: string;
  p?: string;
  q?: string;
  qi?: string;
  use?: string;
  x?: string;
  y?: string;
}
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const curve = { namedCurve: "P-256" };
const signatureAlgorithm = { name: "ECDSA", hash: "SHA-256" };
const moduleSignatureAlgorithm = { name: "Ed25519" };
const encode = (value: unknown) => encoder.encode(JSON.stringify(value));

export function base64url(bytes: ArrayBuffer | Uint8Array): string {
  const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let text = "";
  for (let offset = 0; offset < input.length; offset += 8192) {
    text += String.fromCharCode(...input.subarray(offset, offset + 8192));
  }
  return btoa(text).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}
export function fromBase64url(text: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/u.test(text)) throw new Error("Invalid binary field");
  return Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (c) =>
    c.charCodeAt(0),
  );
}
export async function publicKey(key: RemoteCryptoKey): Promise<string> {
  return base64url(await crypto.subtle.exportKey("spki", key));
}
export function identityKeys(extractable = false) {
  return crypto.subtle.generateKey({ name: "ECDSA", ...curve }, extractable, ["sign", "verify"]);
}
export async function moduleSigningKeys(extractable = false): Promise<{
  readonly publicKey: RemoteCryptoKey;
  readonly privateKey: RemoteCryptoKey;
}> {
  const pair = await crypto.subtle.generateKey(moduleSignatureAlgorithm, extractable, [
    "sign",
    "verify",
  ]);
  if (!("publicKey" in pair) || !("privateKey" in pair)) {
    throw new Error("Ed25519 key pair generation failed");
  }
  return pair;
}
export function exchangeKeys() {
  return crypto.subtle.generateKey({ name: "ECDH", ...curve }, false, ["deriveBits"]);
}
export type RemoteAccessLevel = "read" | "chat";
export interface RemoteInvite {
  code: string;
  hostKey: string;
  signingKey: string;
  expiresAt: number;
}
export interface ParsedRemoteInvitation {
  endpointOrigin: string;
  invite: RemoteInvite;
  routeToken: string;
  hostLabel?: string;
  environmentId?: string;
}
export interface RemoteSession {
  deviceId: string;
  signingKey: string;
  writeKey: RemoteCryptoKey;
  readKey: RemoteCryptoKey;
  identity: RemoteCryptoKey;
}
export interface SerializedRemoteSession {
  deviceId: string;
  signingKey: string;
  writeKeyJwk: RemoteJsonWebKey;
  readKeyJwk: RemoteJsonWebKey;
  identityJwk: RemoteJsonWebKey;
}
export interface SerializedHostRemoteSession {
  readonly deviceId: string;
  readonly signingKey: string;
  readonly writeKeyJwk: RemoteJsonWebKey;
  readonly readKeyJwk: RemoteJsonWebKey;
  readonly identitySpki: string;
}
export interface SerializedModuleSigningKeys {
  readonly privateKeyJwk: RemoteJsonWebKey;
  readonly publicKeySpki: string;
}
export interface RelayModelSummary {
  providerInstanceId: string;
  providerLabel: string;
  model: string;
  reasoningEffort?: string;
}
export interface RelayCoordinatorTierSummary {
  tier: "L0" | "L1" | "L2";
  providerLabel: string;
  model: string;
  source: string;
}
export interface RelayCoordinatorSummary {
  enabled: boolean;
  strategy: string;
  templateId?: string;
  templateName?: string;
  planReview?: string;
  deliveryReview?: string;
  tiers?: RelayCoordinatorTierSummary[];
}
export interface RelayHostDefaults {
  defaultModel?: RelayModelSummary;
  defaultCoordinatorTemplateName?: string;
  defaultRuntimeMode?: string;
}
export interface RelayHostApproval {
  requestId: string;
  kind: string;
  pluginId: string;
  riskLevel: string;
  reasons: string[];
  summary: string;
  diffPreview: {
    before: unknown;
    after: unknown;
  };
  status: "pending" | "approved" | "rejected" | "expired";
  createdAt: string;
  expiresAt: string;
}
export interface RelayHostInfo {
  environmentId: string;
  label: string;
  serverVersion?: string;
  access?: RemoteAccessLevel;
  hostDefaults?: RelayHostDefaults;
}
export interface RelayProjectRow {
  id: string;
  title: string;
}
export interface RelayThreadRow {
  id: string;
  projectId: string;
  title: string;
  running: boolean;
  updatedAtMs?: number;
  preview?: string;
  parentThreadId?: string;
  rootThreadId?: string;
  relationshipToParent?: "fork" | "subagent" | "subtask";
  sideChat?: boolean;
  workflowStep?: boolean;
  archived?: boolean;
  isChild?: boolean;
  model?: RelayModelSummary;
  coordinator?: RelayCoordinatorSummary;
  runtimeMode?: string;
  interactionMode?: string;
}
export interface RelayShellSnapshot {
  seq: number;
  unchanged?: boolean;
  delta?: boolean;
  projects: RelayProjectRow[];
  threads: RelayThreadRow[];
  removedThreadIds?: string[];
  hostDefaults?: RelayHostDefaults;
  hostApprovals?: RelayHostApproval[];
  approvalVersion?: number;
}
export interface RelayMessageAttachment {
  id: string;
  name?: string;
  mimeType: string;
}
export interface RelayThreadMessage {
  id: string;
  role: string;
  text: string;
  attachments?: RelayMessageAttachment[];
}
export interface RelayThreadCard {
  id: string;
  kind: "approval" | "question";
  text: string;
  questions?: { id: string; text: string; options: string[] }[];
}
export interface RelayThreadSnapshot {
  seq: number;
  unchanged?: boolean;
  delta?: boolean;
  running?: boolean;
  historyCursor?: string | null;
  messages: RelayThreadMessage[];
  cards?: RelayThreadCard[];
  model?: RelayModelSummary;
  coordinator?: RelayCoordinatorSummary;
  runtimeMode?: string;
  interactionMode?: string;
}
export interface RelayHeartbeatReply {
  seq: number;
  av?: number;
}
export interface RelayCommandReply {
  seq: number;
  queued?: boolean;
  commandId?: string;
}
export interface RelayThreadCreateReply {
  threadId: string;
  seq: number;
  queued?: boolean;
  commandId?: string;
}
export interface RelayMediaChunk {
  data: string;
  index: number;
  total: number;
  mimeType: string;
}
export interface RelayStreamEvent {
  seq: number;
}
export interface PairHello {
  kind: "hello";
  clientKey: string;
  deviceKey: string;
  deviceId: string;
  proof: string;
}
export interface RemoteRequest {
  kind: "req";
  deviceId: string;
  nonce: string;
  time: number;
  body: string;
  proof: string;
}
interface RemoteReply {
  iv: string;
  body: string;
}
export interface SignedModule {
  algorithm?: "Ed25519";
  manifest: UiModuleManifest;
  signature: string;
  asset: string;
}

const ROUTE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,128}$/u;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function isAllowedRemoteOrigin(url: URL): boolean {
  if (url.username || url.password) return false;
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
}

/** Parse and validate a pairing URL or fragment without retaining the one-time secret in logs. */
export function parseRemoteInvitation(
  rawInput: string,
  fallbackOrigin?: string,
): ParsedRemoteInvitation {
  const trimmed = rawInput.trim();
  if (!trimmed) throw new Error("Pairing link is required.");

  let endpointOrigin: string;
  let fragmentText: string;

  if (trimmed.startsWith("#") || (!trimmed.includes("://") && trimmed.includes("code="))) {
    if (!fallbackOrigin)
      throw new Error("Pairing link must include an https:// or loopback origin.");
    const parsedOrigin = new URL(fallbackOrigin);
    if (!isAllowedRemoteOrigin(parsedOrigin)) {
      throw new Error("Remote relay origin must use HTTPS or loopback HTTP.");
    }
    endpointOrigin = parsedOrigin.origin;
    fragmentText = trimmed.startsWith("#") ? trimmed.slice(1) : trimmed;
  } else {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(trimmed);
    } catch {
      throw new Error("Invalid pairing link URL.");
    }
    if (!isAllowedRemoteOrigin(parsedUrl)) {
      throw new Error("Pairing link must use HTTPS or loopback HTTP without embedded credentials.");
    }
    endpointOrigin = parsedUrl.origin;
    fragmentText = parsedUrl.hash.startsWith("#") ? parsedUrl.hash.slice(1) : parsedUrl.hash;
  }

  if (!fragmentText) throw new Error("Pairing link is missing its security fragment.");
  const params = new URLSearchParams(fragmentText);
  const code = params.get("code")?.trim() ?? "";
  const hostKey = params.get("hostKey")?.trim() ?? "";
  const signingKey = params.get("signingKey")?.trim() ?? "";
  const expiresAt = Number(params.get("expiresAt"));
  const routeToken = params.get("routeToken")?.trim() ?? "";
  const hostLabel = params.get("hostLabel")?.trim();
  const environmentId = params.get("environmentId")?.trim();

  if (
    !code ||
    code.length > 256 ||
    !hostKey ||
    hostKey.length > 256 ||
    !signingKey ||
    signingKey.length > 256 ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt <= 0
  ) {
    throw new Error("Pairing link is incomplete or malformed.");
  }
  if (routeToken && !ROUTE_TOKEN_PATTERN.test(routeToken)) {
    throw new Error("Pairing link contains an invalid relay route token.");
  }

  return {
    endpointOrigin,
    invite: { code, hostKey, signingKey, expiresAt },
    routeToken,
    ...(hostLabel ? { hostLabel } : {}),
    ...(environmentId ? { environmentId } : {}),
  };
}

async function derivePair(
  invite: RemoteInvite,
  hello: Omit<PairHello, "proof">,
  localKey: RemoteCryptoKey,
  remoteKey: string,
  extractable = false,
) {
  const pub = await crypto.subtle.importKey(
    "spki",
    fromBase64url(remoteKey),
    { name: "ECDH", ...curve },
    false,
    [],
  );
  const secret = await crypto.subtle.deriveBits({ name: "ECDH", public: pub }, localKey, 256);
  const material = await crypto.subtle.importKey("raw", secret, "HKDF", false, [
    "deriveBits",
    "deriveKey",
  ]);
  new Uint8Array(secret).fill(0);
  const transcript = encode([
    "cobyte.pair.v1",
    invite.hostKey,
    invite.signingKey,
    hello.clientKey,
    hello.deviceKey,
    hello.deviceId,
  ]);
  const salt = await crypto.subtle.digest(
    "SHA-256",
    encode([invite.code, base64url(await crypto.subtle.digest("SHA-256", transcript))]),
  );
  const kdf = (domain: string) => ({
    name: "HKDF",
    hash: "SHA-256",
    salt,
    info: encoder.encode(domain),
  });
  const key = (label: string) =>
    crypto.subtle.deriveKey(kdf(label), material, { name: "AES-GCM", length: 256 }, extractable, [
      "encrypt",
      "decrypt",
    ]);
  const [toHost, toClient, bits] = await Promise.all([
    key("request"),
    key("reply"),
    crypto.subtle.deriveBits(kdf("sas"), material, 32),
  ]);
  const sas = (new DataView(bits).getUint32(0) % 1_000_000).toString().padStart(6, "0");
  return { toHost, toClient, sas, transcript };
}

/** Bind both public identities, exchange keys and the undisclosed fragment secret into the SAS. */
export async function beginPair(
  invite: RemoteInvite,
  options?: { readonly extractable?: boolean },
) {
  const extractable = options?.extractable === true;
  const [exchange, identity] = await Promise.all([exchangeKeys(), identityKeys(extractable)]);
  const hello = {
    kind: "hello" as const,
    deviceId: crypto.randomUUID(),
    clientKey: await publicKey(exchange.publicKey),
    deviceKey: await publicKey(identity.publicKey),
  };
  const { toHost, toClient, sas, transcript } = await derivePair(
    invite,
    hello,
    exchange.privateKey,
    invite.hostKey,
    extractable,
  );
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const tag = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: transcript },
      toHost,
      new Uint8Array(),
    ),
  );
  const session: RemoteSession = {
    deviceId: hello.deviceId,
    signingKey: invite.signingKey,
    writeKey: toHost,
    readKey: toClient,
    identity: identity.privateKey,
  };
  return { session, hello: { ...hello, proof: base64url(new Uint8Array([...iv, ...tag])) }, sas };
}

/** Export a paired session for encryption by an OS-level secret store (e.g. Electron safeStorage). */
export async function exportRemoteSession(
  session: RemoteSession,
): Promise<SerializedRemoteSession> {
  const [writeKeyJwk, readKeyJwk, identityJwk] = await Promise.all([
    crypto.subtle.exportKey("jwk", session.writeKey),
    crypto.subtle.exportKey("jwk", session.readKey),
    crypto.subtle.exportKey("jwk", session.identity),
  ]);
  return {
    deviceId: session.deviceId,
    signingKey: session.signingKey,
    writeKeyJwk,
    readKeyJwk,
    identityJwk,
  };
}

/** Re-import a persisted session as non-extractable runtime keys by default. */
export async function importRemoteSession(
  serialized: SerializedRemoteSession,
  options?: { readonly extractable?: boolean },
): Promise<RemoteSession> {
  const extractable = options?.extractable === true;
  const [writeKey, readKey, identity] = await Promise.all([
    crypto.subtle.importKey(
      "jwk",
      serialized.writeKeyJwk,
      { name: "AES-GCM", length: 256 },
      extractable,
      ["encrypt", "decrypt"],
    ),
    crypto.subtle.importKey(
      "jwk",
      serialized.readKeyJwk,
      { name: "AES-GCM", length: 256 },
      extractable,
      ["encrypt", "decrypt"],
    ),
    crypto.subtle.importKey(
      "jwk",
      serialized.identityJwk,
      { name: "ECDSA", ...curve },
      extractable,
      ["sign"],
    ),
  ]);
  return {
    deviceId: serialized.deviceId,
    signingKey: serialized.signingKey,
    writeKey,
    readKey,
    identity,
  };
}
export async function receivePair(
  invite: RemoteInvite,
  hello: PairHello,
  privateKey: RemoteCryptoKey,
  options?: { readonly extractable?: boolean },
) {
  const extractable = options?.extractable === true;
  const { toHost, toClient, sas, transcript } = await derivePair(
    invite,
    hello,
    privateKey,
    hello.clientKey,
    extractable,
  );
  const proof = fromBase64url(hello.proof);
  if (proof.length !== 28) throw new Error("Invalid pairing proof");
  await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: proof.subarray(0, 12), additionalData: transcript },
    toHost,
    proof.subarray(12),
  );
  const identity = await crypto.subtle.importKey(
    "spki",
    fromBase64url(hello.deviceKey),
    { name: "ECDSA", ...curve },
    extractable,
    ["verify"],
  );
  return {
    sas,
    session: {
      deviceId: hello.deviceId,
      signingKey: invite.signingKey,
      readKey: toHost,
      writeKey: toClient,
      identity,
    } satisfies RemoteSession,
  };
}

/**
 * Derive an already-authenticated host-side remote session from a 1-step `/v1/remote/pair`
 * handshake using the exact same `cobyte.pair.v1` transcript & HKDF-SHA256 derivation as `receivePair`.
 */
export async function receiveBootstrapPair(
  invite: RemoteInvite,
  client: {
    readonly deviceId: string;
    readonly clientKey: string;
    readonly deviceKey: string;
  },
  privateKey: RemoteCryptoKey,
  options?: { readonly extractable?: boolean },
) {
  const extractable = options?.extractable === true;
  const { toHost, toClient, sas } = await derivePair(
    invite,
    {
      kind: "hello",
      deviceId: client.deviceId,
      clientKey: client.clientKey,
      deviceKey: client.deviceKey,
    },
    privateKey,
    client.clientKey,
    extractable,
  );
  const identity = await crypto.subtle.importKey(
    "spki",
    fromBase64url(client.deviceKey),
    { name: "ECDSA", ...curve },
    extractable,
    ["verify"],
  );
  return {
    sas,
    session: {
      deviceId: client.deviceId,
      signingKey: invite.signingKey,
      readKey: toHost,
      writeKey: toClient,
      identity,
    } satisfies RemoteSession,
  };
}

/** Export a host-side paired device session for OS keyring storage. */
export async function exportHostRemoteSession(
  session: RemoteSession,
): Promise<SerializedHostRemoteSession> {
  const [writeKeyJwk, readKeyJwk, identitySpki] = await Promise.all([
    crypto.subtle.exportKey("jwk", session.writeKey),
    crypto.subtle.exportKey("jwk", session.readKey),
    publicKey(session.identity),
  ]);
  return {
    deviceId: session.deviceId,
    signingKey: session.signingKey,
    writeKeyJwk,
    readKeyJwk,
    identitySpki,
  };
}

/** Re-import a persisted host-side device session as non-extractable runtime keys by default. */
export async function importHostRemoteSession(
  serialized: SerializedHostRemoteSession,
  options?: { readonly extractable?: boolean },
): Promise<RemoteSession> {
  const extractable = options?.extractable === true;
  const [writeKey, readKey, identity] = await Promise.all([
    crypto.subtle.importKey(
      "jwk",
      serialized.writeKeyJwk,
      { name: "AES-GCM", length: 256 },
      extractable,
      ["encrypt", "decrypt"],
    ),
    crypto.subtle.importKey(
      "jwk",
      serialized.readKeyJwk,
      { name: "AES-GCM", length: 256 },
      extractable,
      ["encrypt", "decrypt"],
    ),
    crypto.subtle.importKey(
      "spki",
      fromBase64url(serialized.identitySpki),
      { name: "ECDSA", ...curve },
      extractable,
      ["verify"],
    ),
  ]);
  return {
    deviceId: serialized.deviceId,
    signingKey: serialized.signingKey,
    writeKey,
    readKey,
    identity,
  };
}

/** Export the host Ed25519 module/LAN-fingerprint keypair for OS keyring storage. */
export async function exportModuleSigningKeys(pair: {
  readonly publicKey: RemoteCryptoKey;
  readonly privateKey: RemoteCryptoKey;
}): Promise<SerializedModuleSigningKeys> {
  const [privateKeyJwk, publicKeySpki] = await Promise.all([
    crypto.subtle.exportKey("jwk", pair.privateKey),
    publicKey(pair.publicKey),
  ]);
  return { privateKeyJwk, publicKeySpki };
}

/** Re-import a persisted host Ed25519 keypair with a non-extractable private key by default. */
export async function importModuleSigningKeys(
  serialized: SerializedModuleSigningKeys,
  options?: { readonly extractable?: boolean },
): Promise<{
  readonly publicKey: RemoteCryptoKey;
  readonly privateKey: RemoteCryptoKey;
}> {
  const extractable = options?.extractable === true;
  const [privateKey, importedPublicKey] = await Promise.all([
    crypto.subtle.importKey(
      "jwk",
      serialized.privateKeyJwk,
      moduleSignatureAlgorithm,
      extractable,
      ["sign"],
    ),
    crypto.subtle.importKey(
      "spki",
      fromBase64url(serialized.publicKeySpki),
      moduleSignatureAlgorithm,
      true,
      ["verify"],
    ),
  ]);
  return { publicKey: importedPublicKey, privateKey };
}
const header = (wire: Pick<RemoteRequest, "deviceId" | "nonce" | "time">) => [
  "cobyte.req.v1",
  wire.deviceId,
  wire.nonce,
  wire.time,
];
export async function sealRequest(
  session: RemoteSession,
  op: string,
  params: unknown,
  now: number = Date.now(),
): Promise<RemoteRequest> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const wire = {
    kind: "req" as const,
    deviceId: session.deviceId,
    nonce: base64url(iv),
    time: now,
  };
  const body = base64url(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: encode(header(wire)) },
      session.writeKey,
      encode({ op, params }),
    ),
  );
  const proof = base64url(
    await crypto.subtle.sign(signatureAlgorithm, session.identity, encode([...header(wire), body])),
  );
  return { ...wire, body, proof };
}
export async function openRequest(
  session: RemoteSession,
  wire: RemoteRequest,
): Promise<{ op: string; params: unknown }> {
  const valid = await crypto.subtle.verify(
    signatureAlgorithm,
    session.identity,
    fromBase64url(wire.proof),
    encode([...header(wire), wire.body]),
  );
  if (!valid) throw new Error("Invalid device signature");
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromBase64url(wire.nonce), additionalData: encode(header(wire)) },
    session.readKey,
    fromBase64url(wire.body),
  );
  const value: unknown = JSON.parse(decoder.decode(plain));
  if (
    !value ||
    typeof value !== "object" ||
    !("op" in value) ||
    typeof value.op !== "string" ||
    !("params" in value)
  )
    throw new Error("Invalid operation");
  return { op: value.op, params: value.params };
}
export async function sealReply(
  session: RemoteSession,
  wire: RemoteRequest,
  value: unknown,
): Promise<RemoteReply> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const body = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encode(["cobyte.reply.v1", ...header(wire)]) },
    session.writeKey,
    encode(value),
  );
  return { iv: base64url(iv), body: base64url(body) };
}
export async function openReply(
  session: RemoteSession,
  wire: RemoteRequest,
  reply: unknown,
): Promise<unknown> {
  if (
    !reply ||
    typeof reply !== "object" ||
    !("iv" in reply) ||
    typeof reply.iv !== "string" ||
    !("body" in reply) ||
    typeof reply.body !== "string"
  )
    throw new Error("Invalid encrypted response");
  return JSON.parse(
    decoder.decode(
      await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: fromBase64url(reply.iv),
          additionalData: encode(["cobyte.reply.v1", ...header(wire)]),
        },
        session.readKey,
        fromBase64url(reply.body),
      ),
    ),
  );
}

export async function signModule(
  identity: RemoteCryptoKey,
  manifest: UiModuleManifest,
  bytes: Uint8Array,
): Promise<SignedModule> {
  if (identity.algorithm.name !== "Ed25519") {
    throw new Error("Host module signing requires an Ed25519 private key");
  }
  const signature = await crypto.subtle.sign(
    moduleSignatureAlgorithm,
    identity,
    encode(["cobyte.module.v1", manifest]),
  );
  return {
    algorithm: "Ed25519",
    manifest,
    signature: base64url(signature),
    asset: base64url(bytes),
  };
}
export async function verifySignedModule(
  signingKey: string,
  bundle: SignedModule,
): Promise<Uint8Array<ArrayBuffer>> {
  const { algorithm, manifest, signature, asset } = bundle;
  const descriptor = manifest.assets[0];
  if (
    (algorithm !== undefined && algorithm !== "Ed25519") ||
    manifest.assets.length !== 1 ||
    !descriptor ||
    descriptor.kind !== "esm" ||
    descriptor.path !== manifest.entryPath ||
    !isSafeUiModuleAssetPath(descriptor.path) ||
    !manifest.surfaces.includes("mobile-pwa")
  )
    throw new Error("Unsupported module manifest");
  let key: RemoteCryptoKey;
  try {
    key = await crypto.subtle.importKey(
      "spki",
      fromBase64url(signingKey),
      moduleSignatureAlgorithm,
      false,
      ["verify"],
    );
  } catch {
    throw new Error("Invalid module signature");
  }
  let valid = false;
  try {
    valid = await crypto.subtle.verify(
      moduleSignatureAlgorithm,
      key,
      fromBase64url(signature),
      encode(["cobyte.module.v1", manifest]),
    );
  } catch {
    valid = false;
  }
  if (!valid) throw new Error("Invalid module signature");
  const bytes = fromBase64url(asset);
  if (!(await verifyUiModuleAssetSha256(bytes, descriptor.sha256)).ok)
    throw new Error("Module digest mismatch");
  return bytes;
}
