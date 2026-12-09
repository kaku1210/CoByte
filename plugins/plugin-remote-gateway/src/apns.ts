// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off -- Direct Apple APNs HTTP/2 client with ES256 JWT auth, E2EE payload sealing, and one-time action tokens.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp2 from "node:http2";
import * as NodeNet from "node:net";
import * as NodeTls from "node:tls";
import { base64url, fromBase64url, type RemoteCryptoKey } from "@cobyte/surface-bridge/remote";

export type ApnsEnvironment = "production" | "sandbox";

export type ApnsPushEventType =
  | "approval_request"
  | "task_completed"
  | "task_failed"
  | "question_pending"
  | "session_message";

export type ApnsTokenStatus = "registered" | "push_token_invalid" | "none";

export interface ApnsProviderConfig {
  readonly teamId: string;
  readonly keyId: string;
  readonly bundleId: string;
  readonly environment: ApnsEnvironment;
  readonly privateKeyPem: string;
}

export interface ApnsDeviceRegistration {
  readonly deviceId: string;
  readonly apnsToken: string;
  readonly apnsEnv: ApnsEnvironment;
  readonly bundleId: string;
  readonly registeredAt: number;
  readonly status: "registered" | "push_token_invalid";
}

export interface ApnsPushDetail {
  readonly threadId?: string | undefined;
  readonly projectId?: string | undefined;
  readonly requestId?: string | undefined;
  readonly summary?: string | undefined;
  readonly eventType: ApnsPushEventType;
  readonly actionToken?: string | undefined;
}

export interface ApnsPushEventInput {
  readonly eventId: string;
  readonly eventType: ApnsPushEventType;
  readonly title: string;
  readonly body: string;
  readonly detail: ApnsPushDetail;
  readonly actionToken?: string | undefined;
  readonly expirationSeconds?: number | undefined;
}

export interface ApnsWirePayload {
  readonly aps: {
    readonly alert: {
      readonly title: string;
      readonly body: string;
    };
    readonly "mutable-content": 1;
    readonly sound: "default";
    readonly category: ApnsPushEventType;
  };
  readonly c: {
    readonly v: 1;
    readonly eventId: string;
    readonly eventType: ApnsPushEventType;
    /** AES-256-GCM ciphertext (`base64url(iv(12B) || ciphertext || tag(16B))`) decryptable only by device NSE. */
    readonly d: string;
    readonly actionToken?: string | undefined;
  };
}

export interface ApnsHttp2Request {
  readonly origin: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly lookup?: NodeNet.LookupFunction | undefined;
  readonly timeoutMs: number;
}

export interface ApnsHttp2Response {
  readonly status: number;
  readonly body: string;
  readonly apnsId?: string | undefined;
}

export type ApnsHttp2Transport = (request: ApnsHttp2Request) => Promise<ApnsHttp2Response>;

export interface ApnsDeliveryResult {
  readonly ok: boolean;
  readonly status: number;
  readonly eventId: string;
  readonly invalidToken: boolean;
  readonly reason?: string | undefined;
  readonly apnsId?: string | undefined;
}

const APNS_ORIGINS: Readonly<Record<ApnsEnvironment, string>> = {
  production: "https://api.push.apple.com",
  sandbox: "https://api.sandbox.push.apple.com",
};
const PUSH_CIPHER_VERSION = "cobyte.push.v1";
const JWT_CACHE_WINDOW_SECONDS = 50 * 60;
const DEFAULT_APNS_TIMEOUT_MS = 10_000;
const ACTION_TOKEN_DEFAULT_TTL_MS = 5 * 60_000;
const MAX_ACTION_TOKENS = 2_048;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

export function apnsOriginForEnvironment(environment: ApnsEnvironment): string {
  return APNS_ORIGINS[environment];
}

export function validateApnsDeviceToken(raw: unknown): string {
  if (typeof raw !== "string") throw new Error("APNs device token must be a string.");
  const normalized = raw.trim().toLowerCase();
  if (!/^[0-9a-f]{64,256}$/u.test(normalized) || normalized.length % 2 !== 0) {
    throw new Error("APNs device token must be an even-length hex string (64–256 chars).");
  }
  return normalized;
}

export function validateApnsBundleId(raw: unknown): string {
  if (typeof raw !== "string") throw new Error("APNs bundle ID must be a string.");
  const trimmed = raw.trim();
  if (
    trimmed.length < 3 ||
    trimmed.length > 128 ||
    !/^[A-Za-z0-9][A-Za-z0-9.-]*[A-Za-z0-9]$/u.test(trimmed)
  ) {
    throw new Error("Invalid Apple bundle ID.");
  }
  return trimmed;
}

export function validateApnsTeamOrKeyId(raw: unknown, label: "Team ID" | "Key ID"): string {
  if (typeof raw !== "string") throw new Error(`Apple ${label} must be a string.`);
  const trimmed = raw.trim().toUpperCase();
  if (!/^[A-Z0-9]{10}$/u.test(trimmed)) {
    throw new Error(`Apple ${label} must be 10 alphanumeric characters.`);
  }
  return trimmed;
}

export function validateApnsPrivateKeyPem(raw: unknown): string {
  if (typeof raw !== "string") throw new Error("APNs .p8 private key must be a PEM string.");
  const trimmed = raw.trim();
  if (
    trimmed.length < 64 ||
    trimmed.length > 4096 ||
    !trimmed.includes("BEGIN PRIVATE KEY") ||
    !trimmed.includes("END PRIVATE KEY")
  ) {
    throw new Error("Invalid APNs .p8 PKCS#8 private key PEM.");
  }
  let key: NodeCrypto.KeyObject;
  try {
    key = NodeCrypto.createPrivateKey({ key: trimmed, format: "pem" });
  } catch {
    throw new Error("Failed to parse APNs .p8 private key PEM.");
  }
  if (key.asymmetricKeyType !== "ec") {
    throw new Error("APNs .p8 private key must be an ECDSA P-256 key.");
  }
  const details = key.asymmetricKeyDetails;
  if (details?.namedCurve !== "prime256v1") {
    throw new Error("APNs .p8 private key must use the P-256 (prime256v1) curve.");
  }
  return trimmed;
}

export function validateApnsProviderConfig(input: {
  readonly teamId: unknown;
  readonly keyId: unknown;
  readonly bundleId: unknown;
  readonly environment: unknown;
  readonly privateKeyPem: unknown;
}): ApnsProviderConfig {
  const environment: ApnsEnvironment =
    input.environment === "sandbox"
      ? "sandbox"
      : input.environment === "production"
        ? "production"
        : (() => {
            throw new Error("APNs environment must be 'production' or 'sandbox'.");
          })();
  return {
    teamId: validateApnsTeamOrKeyId(input.teamId, "Team ID"),
    keyId: validateApnsTeamOrKeyId(input.keyId, "Key ID"),
    bundleId: validateApnsBundleId(input.bundleId),
    environment,
    privateKeyPem: validateApnsPrivateKeyPem(input.privateKeyPem),
  };
}

/** Sanitizes plaintext APNs alert metadata so lock-screen alerts never expose multiline secrets or huge payloads. */
function sanitizeAlertField(raw: string, maxLen: number): string {
  const collapsed = raw
    .replace(/[\r\n\t]+/gu, " ")
    .replace(/\s{2,}/gu, " ")
    .trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxLen - 1))}…`;
}

/**
 * Encrypts sensitive notification details (`c.d`) with the paired session's `toClient` AES-256-GCM key.
 * AAD is canonical JSON `["cobyte.push.v1", deviceId, eventId]`; wire format is `base64url(iv(12B) || ct || tag(16B))`.
 */
export async function sealPushDetail(
  toClientKey: RemoteCryptoKey,
  deviceId: string,
  eventId: string,
  detail: ApnsPushDetail,
  fixedIv?: Uint8Array<ArrayBuffer>,
): Promise<string> {
  const iv = fixedIv ?? crypto.getRandomValues(new Uint8Array(12));
  if (iv.byteLength !== 12) throw new Error("Push cipher IV must be 12 bytes.");
  const aad = textEncoder.encode(JSON.stringify([PUSH_CIPHER_VERSION, deviceId, eventId]));
  const plaintext = textEncoder.encode(JSON.stringify(detail));
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: aad },
      toClientKey,
      plaintext,
    ),
  );
  const combined = new Uint8Array(12 + sealed.byteLength);
  combined.set(iv, 0);
  combined.set(sealed, 12);
  return base64url(combined);
}

/** Decrypts a `cobyte.push.v1` `c.d` payload using the shared `toClient` AES-256-GCM key. */
export async function openPushDetail(
  toClientKey: RemoteCryptoKey,
  deviceId: string,
  eventId: string,
  encoded: string,
): Promise<ApnsPushDetail> {
  const combined = fromBase64url(encoded);
  if (combined.byteLength <= 12 + 16) {
    throw new Error("Push ciphertext payload is too short.");
  }
  const iv = combined.subarray(0, 12);
  const ciphertext = combined.subarray(12);
  const aad = textEncoder.encode(JSON.stringify([PUSH_CIPHER_VERSION, deviceId, eventId]));
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv, additionalData: aad },
    toClientKey,
    ciphertext,
  );
  return JSON.parse(textDecoder.decode(plaintext)) as ApnsPushDetail;
}

/** Constructs an Apple APNs payload with strictly redacted alert metadata and encrypted `c.d` detail. */
export async function buildApnsWirePayload(
  toClientKey: RemoteCryptoKey,
  deviceId: string,
  event: ApnsPushEventInput,
): Promise<ApnsWirePayload> {
  const detailToSeal: ApnsPushDetail = event.actionToken
    ? { ...event.detail, actionToken: event.actionToken }
    : event.detail;
  const encryptedDetail = await sealPushDetail(toClientKey, deviceId, event.eventId, detailToSeal);
  return {
    aps: {
      alert: {
        title: sanitizeAlertField(event.title, 64),
        body: sanitizeAlertField(event.body, 140),
      },
      "mutable-content": 1,
      sound: "default",
      category: event.eventType,
    },
    c: {
      v: 1,
      eventId: event.eventId,
      eventType: event.eventType,
      d: encryptedDetail,
      ...(event.actionToken ? { actionToken: event.actionToken } : {}),
    },
  };
}

/** Signs an Apple APNs ES256 provider JWT using IEEE P1363 64-byte raw signature encoding. */
export function signApnsProviderJwt(
  config: Pick<ApnsProviderConfig, "teamId" | "keyId" | "privateKeyPem">,
  nowSeconds = Math.floor(Date.now() / 1000),
): string {
  const header = Buffer.from(JSON.stringify({ alg: "ES256", kid: config.keyId }), "utf8").toString(
    "base64url",
  );
  const payload = Buffer.from(
    JSON.stringify({ iss: config.teamId, iat: Math.floor(nowSeconds) }),
    "utf8",
  ).toString("base64url");
  const signingInput = `${header}.${payload}`;
  const key = NodeCrypto.createPrivateKey({ key: config.privateKeyPem, format: "pem" });
  const signature = NodeCrypto.sign("sha256", Buffer.from(signingInput, "utf8"), {
    key,
    dsaEncoding: "ieee-p1363",
  });
  return `${signingInput}.${signature.toString("base64url")}`;
}

const APNS_ALTERNATE_PORT = 2197;

function isLoopbackHostname(hostname: string): boolean {
  const bare = hostname.toLowerCase().replace(/^\[|\]$/gu, "");
  return bare === "localhost" || bare === "127.0.0.1" || bare === "::1";
}

function isHostExcludedByNoProxy(hostname: string, noProxyRaw: string | undefined): boolean {
  if (!noProxyRaw) return false;
  const target = hostname.toLowerCase();
  for (const rawEntry of noProxyRaw.split(",")) {
    const entry = rawEntry.trim().toLowerCase().replace(/:\d+$/u, "");
    if (!entry) continue;
    if (entry === "*") return true;
    const normalized = entry.startsWith(".") ? entry.slice(1) : entry;
    if (target === normalized || target.endsWith(`.${normalized}`)) return true;
  }
  return false;
}

function resolveHttpsProxyForApns(hostname: string): URL | null {
  if (isHostExcludedByNoProxy(hostname, process.env.NO_PROXY ?? process.env.no_proxy)) {
    return null;
  }
  const raw = (process.env.HTTPS_PROXY ?? process.env.https_proxy)?.trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" || !parsed.hostname) return null;
    return parsed;
  } catch {
    return null;
  }
}

function openProxyConnectTlsSocket(input: {
  readonly proxy: URL;
  readonly targetHost: string;
  readonly targetPort: number;
  readonly timeoutMs: number;
  readonly lookup?: NodeNet.LookupFunction | undefined;
}): Promise<NodeTls.TLSSocket> {
  return new Promise<NodeTls.TLSSocket>((resolve, reject) => {
    const proxyHost = input.proxy.hostname.replace(/^\[|\]$/gu, "");
    const proxyPort = input.proxy.port ? Number.parseInt(input.proxy.port, 10) : 80;
    const socket = NodeNet.connect({
      host: proxyHost,
      port: proxyPort,
      ...(!isLoopbackHostname(proxyHost) && input.lookup ? { lookup: input.lookup } : {}),
    });
    let settled = false;
    let tlsSocket: NodeTls.TLSSocket | undefined;
    let responseBuffer = "";

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      tlsSocket?.destroy();
      socket.destroy();
      reject(error);
    };

    const timer = setTimeout(() => {
      fail(new Error("APNs HTTPS proxy CONNECT timed out."));
    }, input.timeoutMs);

    const onSocketError = (error: Error) => fail(error);
    const onSocketClose = () => fail(new Error("APNs HTTPS proxy closed before tunnel ready."));

    const onData = (chunk: Buffer) => {
      responseBuffer += chunk.toString("latin1");
      if (responseBuffer.length > 8192) {
        fail(new Error("APNs HTTPS proxy CONNECT headers too large."));
        return;
      }
      const headerEnd = responseBuffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) return;
      socket.off("data", onData);
      const statusLine = responseBuffer.slice(0, responseBuffer.indexOf("\r\n"));
      if (!/^HTTP\/1\.[01] 200\b/u.test(statusLine)) {
        fail(new Error(`APNs HTTPS proxy CONNECT refused (${statusLine.slice(0, 64)}).`));
        return;
      }
      const upgraded = NodeTls.connect({
        socket,
        servername: input.targetHost,
        ALPNProtocols: ["h2"],
        rejectUnauthorized: true,
      });
      tlsSocket = upgraded;
      const onTlsError = (error: Error) => fail(error);
      upgraded.once("error", onTlsError);
      upgraded.once("secureConnect", () => {
        if (settled) {
          upgraded.destroy();
          return;
        }
        settled = true;
        clearTimeout(timer);
        upgraded.off("error", onTlsError);
        socket.off("error", onSocketError);
        socket.off("close", onSocketClose);
        resolve(upgraded);
      });
    };

    socket.once("error", onSocketError);
    socket.once("close", onSocketClose);
    socket.on("data", onData);
    socket.once("connect", () => {
      const target = `${input.targetHost}:${input.targetPort}`;
      const headerLines = [
        `CONNECT ${target} HTTP/1.1`,
        `Host: ${target}`,
        "Proxy-Connection: Keep-Alive",
      ];
      if (input.proxy.username || input.proxy.password) {
        const creds = Buffer.from(
          `${decodeURIComponent(input.proxy.username)}:${decodeURIComponent(input.proxy.password)}`,
          "utf8",
        ).toString("base64");
        headerLines.push(`Proxy-Authorization: Basic ${creds}`);
      }
      socket.write(`${headerLines.join("\r\n")}\r\n\r\n`);
    });
  });
}

function sendOverHttp2Session(input: {
  readonly client: NodeHttp2.ClientHttp2Session;
  readonly request: ApnsHttp2Request;
  readonly timeoutMs: number;
}): Promise<ApnsHttp2Response> {
  return new Promise<ApnsHttp2Response>((resolve, reject) => {
    const { client, request } = input;
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.close();
      fn();
    };
    const timer = setTimeout(() => {
      client.destroy();
      finish(() => reject(new Error("APNs HTTP/2 request timed out.")));
    }, input.timeoutMs);

    client.on("error", (error) => {
      finish(() => reject(error));
    });

    const req = client.request({
      ":method": "POST",
      ":path": request.path,
      ...request.headers,
    });
    let status = 0;
    let apnsId: string | undefined;
    const chunks: Buffer[] = [];
    req.setEncoding("utf8");
    req.on("response", (responseHeaders) => {
      const rawStatus = responseHeaders[":status"];
      status = typeof rawStatus === "number" ? rawStatus : Number(rawStatus ?? 0);
      const rawApnsId = responseHeaders["apns-id"];
      if (typeof rawApnsId === "string" && rawApnsId.length > 0) {
        apnsId = rawApnsId;
      }
      // Explicitly ignore Set-Cookie / Location headers; never follow redirects.
    });
    req.on("data", (chunk: string | Buffer) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
    });
    req.on("end", () => {
      if (status <= 0) {
        finish(() => reject(new Error("APNs HTTP/2 stream ended without response status.")));
        return;
      }
      finish(() =>
        resolve({
          status,
          body: Buffer.concat(chunks).toString("utf8"),
          ...(apnsId ? { apnsId } : {}),
        }),
      );
    });
    req.on("error", (error) => {
      finish(() => reject(error));
    });
    req.end(request.body);
  });
}

/**
 * Default zero-dependency Node HTTP/2 transport directly to Apple APNs (never follows redirects or stores cookies).
 * Supports HTTPS_PROXY CONNECT tunnels and falls back to Apple's official port 2197 when port 443 resets.
 */
export const defaultApnsHttp2Transport: ApnsHttp2Transport = async (request) => {
  const parsed = new URL(request.origin);
  if (
    parsed.protocol !== "https:" ||
    (parsed.hostname !== "api.push.apple.com" && parsed.hostname !== "api.sandbox.push.apple.com")
  ) {
    throw new Error("Refused non-Apple APNs destination.");
  }
  const hostname = parsed.hostname;
  const proxy = resolveHttpsProxyForApns(hostname);
  const attempts: Array<(attemptTimeoutMs: number) => Promise<ApnsHttp2Response>> = [];

  if (proxy) {
    attempts.push(async (attemptTimeoutMs) => {
      const startedAt = Date.now();
      const tlsSocket = await openProxyConnectTlsSocket({
        proxy,
        targetHost: hostname,
        targetPort: 443,
        timeoutMs: attemptTimeoutMs,
        lookup: request.lookup,
      });
      const remaining = Math.max(1_000, attemptTimeoutMs - (Date.now() - startedAt));
      const client = NodeHttp2.connect(request.origin, {
        createConnection: () => tlsSocket,
      });
      return sendOverHttp2Session({ client, request, timeoutMs: remaining });
    });
  }

  attempts.push((attemptTimeoutMs) => {
    const client = request.lookup
      ? NodeHttp2.connect(request.origin, { lookup: request.lookup })
      : NodeHttp2.connect(request.origin);
    return sendOverHttp2Session({ client, request, timeoutMs: attemptTimeoutMs });
  });

  attempts.push((attemptTimeoutMs) => {
    const altOrigin = `https://${hostname}:${APNS_ALTERNATE_PORT}`;
    const client = NodeHttp2.connect(altOrigin, {
      servername: hostname,
      ...(request.lookup ? { lookup: request.lookup } : {}),
    });
    return sendOverHttp2Session({ client, request, timeoutMs: attemptTimeoutMs });
  });

  const deadline = Date.now() + Math.max(1_500, request.timeoutMs);
  let lastError: unknown;
  for (let i = 0; i < attempts.length; i++) {
    const attemptsLeft = attempts.length - i;
    const remaining = Math.max(1_000, deadline - Date.now());
    const attemptTimeoutMs =
      attemptsLeft > 1
        ? Math.min(remaining, Math.max(2_500, Math.floor(remaining / attemptsLeft)))
        : remaining;
    try {
      return await attempts[i]!(attemptTimeoutMs);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("APNs HTTP/2 request failed.");
};

export interface ApnsDirectClientOptions {
  readonly getConfig: () => Promise<ApnsProviderConfig | null>;
  readonly authorizeEgress: (url: string) => Promise<void>;
  readonly lookup?: NodeNet.LookupFunction | undefined;
  readonly transport?: ApnsHttp2Transport | undefined;
  readonly timeoutMs?: number | undefined;
}

/** Direct PC-host Apple APNs HTTP/2 sender enforcing Egress Guard and caching ES256 JWTs for 50 minutes. */
export class ApnsDirectClient {
  private readonly options: ApnsDirectClientOptions;
  private cachedJwt: {
    readonly cacheKey: string;
    readonly token: string;
    readonly issuedAtSec: number;
  } | null = null;

  constructor(options: ApnsDirectClientOptions) {
    this.options = options;
  }

  invalidateJwtCache(): void {
    this.cachedJwt = null;
  }

  private getProviderJwt(config: ApnsProviderConfig): string {
    const nowSec = Math.floor(Date.now() / 1000);
    const keyFingerprint = NodeCrypto.createHash("sha256")
      .update(`${config.teamId}:${config.keyId}:${config.privateKeyPem}`)
      .digest("base64url");
    if (
      this.cachedJwt &&
      this.cachedJwt.cacheKey === keyFingerprint &&
      nowSec - this.cachedJwt.issuedAtSec < JWT_CACHE_WINDOW_SECONDS
    ) {
      return this.cachedJwt.token;
    }
    const token = signApnsProviderJwt(config, nowSec);
    this.cachedJwt = { cacheKey: keyFingerprint, token, issuedAtSec: nowSec };
    return token;
  }

  async send(input: {
    readonly device: ApnsDeviceRegistration;
    readonly toClientKey: RemoteCryptoKey;
    readonly event: ApnsPushEventInput;
  }): Promise<ApnsDeliveryResult> {
    const config = await this.options.getConfig();
    if (!config) {
      return {
        ok: false,
        status: 503,
        eventId: input.event.eventId,
        invalidToken: false,
        reason: "apns_not_configured",
      };
    }

    const origin = apnsOriginForEnvironment(input.device.apnsEnv);
    const token = validateApnsDeviceToken(input.device.apnsToken);
    const path = `/3/device/${token}`;
    // Enforce host Egress Guard BEFORE opening any network connection; never include the device token in the checked URL.
    await this.options.authorizeEgress(`${origin}/3/device`);

    const wirePayload = await buildApnsWirePayload(
      input.toClientKey,
      input.device.deviceId,
      input.event,
    );
    const jwt = this.getProviderJwt(config);
    const expiration =
      input.event.expirationSeconds !== undefined
        ? Math.max(0, Math.floor(input.event.expirationSeconds))
        : Math.floor(Date.now() / 1000) + 300;
    const topic = input.device.bundleId || config.bundleId;
    const transport = this.options.transport ?? defaultApnsHttp2Transport;
    let response: ApnsHttp2Response;
    try {
      response = await transport({
        origin,
        path,
        headers: {
          authorization: `bearer ${jwt}`,
          "apns-topic": topic,
          "apns-push-type": "alert",
          "apns-priority": "10",
          "apns-expiration": String(expiration),
          "content-type": "application/json",
        },
        body: JSON.stringify(wirePayload),
        lookup: this.options.lookup,
        timeoutMs: this.options.timeoutMs ?? DEFAULT_APNS_TIMEOUT_MS,
      });
    } catch (error) {
      const rawReason = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        status: 502,
        eventId: input.event.eventId,
        invalidToken: false,
        reason: rawReason.replace(/[\r\n]+/gu, " ").slice(0, 120) || "apns_transport_error",
      };
    }

    if (response.status >= 300 && response.status < 400) {
      return {
        ok: false,
        status: response.status,
        eventId: input.event.eventId,
        invalidToken: false,
        reason: "apns_redirect_refused",
      };
    }

    if (response.status === 200) {
      return {
        ok: true,
        status: 200,
        eventId: input.event.eventId,
        invalidToken: false,
        ...(response.apnsId ? { apnsId: response.apnsId } : {}),
      };
    }

    let parsedReason: string | undefined;
    try {
      const parsed = JSON.parse(response.body) as { readonly reason?: unknown };
      if (
        typeof parsed.reason === "string" &&
        parsed.reason.length > 0 &&
        parsed.reason.length <= 64
      ) {
        parsedReason = parsed.reason;
      }
    } catch {
      parsedReason = undefined;
    }

    const invalidToken =
      response.status === 410 ||
      response.status === 403 ||
      (response.status === 400 && parsedReason === "BadDeviceToken");
    return {
      ok: false,
      status: response.status,
      eventId: input.event.eventId,
      invalidToken,
      reason: parsedReason ?? `http_${response.status}`,
    };
  }
}

export interface IssuedActionTokenRecord {
  readonly deviceId: string;
  readonly eventId: string;
  readonly actionOp:
    | "approval.respond"
    | "question.respond"
    | "message.send"
    | "host.approval.respond";
  readonly targetId: string;
  readonly expiresAt: number;
}

/** Single-use short-lived lock-screen action token store preventing replay and cross-device forgery. */
export class OneTimeActionTokenStore {
  private readonly tokens = new Map<string, IssuedActionTokenRecord>();

  issue(input: {
    readonly deviceId: string;
    readonly eventId: string;
    readonly actionOp: IssuedActionTokenRecord["actionOp"];
    readonly targetId: string;
    readonly ttlMs?: number | undefined;
    readonly now?: number | undefined;
  }): { readonly actionToken: string; readonly expiresAt: number } {
    const now = input.now ?? Date.now();
    this.prune(now);
    if (this.tokens.size >= MAX_ACTION_TOKENS) {
      const oldest = this.tokens.keys().next().value;
      if (oldest !== undefined) this.tokens.delete(oldest);
    }
    const actionToken = NodeCrypto.randomBytes(24).toString("base64url");
    const ttlMs = Math.min(
      10 * 60_000,
      Math.max(5_000, input.ttlMs ?? ACTION_TOKEN_DEFAULT_TTL_MS),
    );
    const expiresAt = now + ttlMs;
    const digest = this.hash(actionToken);
    this.tokens.set(digest, {
      deviceId: input.deviceId,
      eventId: input.eventId,
      actionOp: input.actionOp,
      targetId: input.targetId,
      expiresAt,
    });
    return { actionToken, expiresAt };
  }

  /** Atomically verifies and consumes a one-time action token; returns null on missing, expired, or mismatched claims. */
  consume(
    deviceId: string,
    eventId: string,
    actionToken: string,
    now = Date.now(),
  ): IssuedActionTokenRecord | null {
    this.prune(now);
    if (!actionToken || actionToken.length > 128) return null;
    const digest = this.hash(actionToken);
    const record = this.tokens.get(digest);
    if (!record) return null;
    if (record.expiresAt <= now) {
      this.tokens.delete(digest);
      return null;
    }
    if (record.deviceId !== deviceId || record.eventId !== eventId) {
      return null;
    }
    this.tokens.delete(digest);
    return record;
  }

  revokeForDevice(deviceId: string): void {
    for (const [key, record] of this.tokens) {
      if (record.deviceId === deviceId) {
        this.tokens.delete(key);
      }
    }
  }

  clear(): void {
    this.tokens.clear();
  }

  private prune(now: number): void {
    for (const [key, record] of this.tokens) {
      if (record.expiresAt <= now) {
        this.tokens.delete(key);
      }
    }
  }

  private hash(token: string): string {
    return NodeCrypto.createHash("sha256").update(token, "utf8").digest("base64url");
  }
}
