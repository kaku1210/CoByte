// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off -- Read-only host network probe with bounded timeouts and egress-validated DNS/IP checks.
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
import { isAllowedRemoteOrigin } from "@cobyte/surface-bridge/remote";
import type { RemoteGateway } from "./index.ts";
import type { RelayTunnelState } from "./relay.ts";

export type RemoteDiagnosticTransportKind =
  | "lan-direct"
  | "go-relay"
  | "cloudflare-relay"
  | "tailscale";

export type RemoteDiagnosticChannelStatus =
  | "ready"
  | "degraded"
  | "unreachable"
  | "unconfigured"
  | "unavailable";

export interface RemoteDiagnosticTransportCheck {
  readonly kind: RemoteDiagnosticTransportKind;
  readonly configured: boolean;
  readonly reachable: boolean;
  readonly status: RemoteDiagnosticChannelStatus;
  readonly endpoint: string | null;
  readonly rttMs: number | null;
  readonly tlsRequired: boolean;
  readonly originPolicyCompliant: boolean;
  readonly wssHandshakeCompliant: boolean | null;
  readonly detail?: string;
}

export interface RemoteDiagnosticSecurityStatus {
  readonly e2eeReady: boolean;
  readonly popReady: boolean;
  readonly killSwitchReady: boolean;
  readonly originPolicyCompliant: boolean;
  readonly egressGuardEnforced: boolean;
  readonly zeroPlaintextSecrets: true;
}

export interface RemoteGatewayDiagnosticsReport {
  readonly checkedAt: number;
  readonly gatewayEnabled: boolean;
  readonly activeTunnelCount: number;
  readonly pairedDeviceCount: number;
  readonly pendingDeviceCount: number;
  readonly activeStreamCount: number;
  readonly security: RemoteDiagnosticSecurityStatus;
  readonly transports: ReadonlyArray<RemoteDiagnosticTransportCheck>;
}

export interface DiagnosticHttpProbeRequest {
  readonly url: string;
  readonly method: "GET" | "POST" | "OPTIONS";
  readonly headers?: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly channel?: RemoteDiagnosticTransportKind;
}

export interface DiagnosticHttpProbeResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly bodyText: string;
  readonly rttMs: number;
  readonly error?: string;
}

export type DiagnosticHttpProbe = (
  request: DiagnosticHttpProbeRequest,
) => Promise<DiagnosticHttpProbeResponse>;

export interface TailscaleDiagnosticSnapshot {
  readonly available: boolean;
  readonly running: boolean | null;
  readonly magicDnsName: string | null;
  readonly httpsServeEnabled: boolean | null;
  readonly serveEndpoint?: string | null;
  readonly detail?: string;
}

export type DiagnosticAddressValidator = (
  hostname: string,
  address: string,
  family: 4 | 6,
  channel: RemoteDiagnosticTransportKind | undefined,
) => { readonly allowed: boolean; readonly reason?: string };

export interface RemoteDiagnosticsInput {
  readonly gateway: RemoteGateway | undefined;
  readonly baseOrigin: string;
  readonly expectedEnvironmentId?: string | undefined;
  readonly lanEndpoints?: ReadonlyArray<string>;
  readonly clientOriginOverride?: string | undefined;
  readonly relay?: {
    readonly url?: string | undefined;
    readonly hasHostToken: boolean;
    readonly state?: RelayTunnelState["state"] | undefined;
    readonly connected?: boolean | undefined;
  };
  readonly tailscale?: TailscaleDiagnosticSnapshot | undefined;
  readonly authorizeEgress: (
    url: string,
    channel?: RemoteDiagnosticTransportKind,
  ) => Promise<{ readonly allowed: boolean; readonly reason?: string }>;
  /** Whether the active host Egress Guard policy is currently enforcing (not audit-only). */
  readonly egressGuardEnforced?: boolean | undefined;
  readonly lookup?: NodeNet.LookupFunction | undefined;
  readonly lookupForChannel?: (
    channel: RemoteDiagnosticTransportKind,
  ) => NodeNet.LookupFunction | undefined;
  readonly validateAddress?: DiagnosticAddressValidator | undefined;
  readonly probeHttp?: DiagnosticHttpProbe | undefined;
  readonly probeTimeoutMs?: number | undefined;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const DEFAULT_PROBE_TIMEOUT_MS = 2_000;
const MAX_PROBE_BODY_BYTES = 4_096;

function roundRtt(ms: number): number {
  return Math.max(0, Math.round(ms * 10) / 10);
}

function unbracketHostname(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

function isLoopbackHostname(hostname: string): boolean {
  const bare = unbracketHostname(hostname).toLowerCase();
  return bare === "localhost" || bare === "::1" || bare === "127.0.0.1" || bare.startsWith("127.");
}

function isMetadataAddress(rawIp: string): boolean {
  const lower = rawIp.toLowerCase();
  if (lower.startsWith("169.254.") || lower.startsWith("::ffff:169.254.")) return true;
  if (lower.startsWith("fe80:")) return true;
  return false;
}

/** Return strictly protocol + host (no path, query, hash, or embedded credentials). */
export function sanitizeDiagnosticEndpoint(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw.trim());
    if (!["http:", "https:", "ws:", "wss:"].includes(parsed.protocol)) return null;
    if (!parsed.host) return null;
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return null;
  }
}

export function validateRelayUrlPolicy(raw: string | undefined): {
  readonly valid: boolean;
  readonly wsOrigin: string | null;
  readonly httpOrigin: string | null;
  readonly wssConnectUrl: string | null;
  readonly tlsRequired: boolean;
} {
  if (!raw) {
    return {
      valid: false,
      wsOrigin: null,
      httpOrigin: null,
      wssConnectUrl: null,
      tlsRequired: true,
    };
  }
  try {
    const parsed = new URL(raw.trim());
    const loopback = LOOPBACK_HOSTS.has(parsed.hostname);
    const valid =
      (parsed.protocol === "wss:" || (loopback && parsed.protocol === "ws:")) &&
      !parsed.username &&
      !parsed.password &&
      !parsed.search &&
      !parsed.hash &&
      ["/", "/v1/host/connect"].includes(parsed.pathname);
    const wsOrigin = `${parsed.protocol}//${parsed.host}`;
    const httpProtocol = parsed.protocol === "wss:" ? "https:" : "http:";
    const httpOrigin = `${httpProtocol}//${parsed.host}`;
    const wssConnectUrl = `${wsOrigin}/v1/host/connect`;
    return {
      valid,
      wsOrigin: valid ? wsOrigin : sanitizeDiagnosticEndpoint(raw),
      httpOrigin: valid ? httpOrigin : null,
      wssConnectUrl: valid ? wssConnectUrl : null,
      tlsRequired: !loopback,
    };
  } catch {
    return {
      valid: false,
      wsOrigin: null,
      httpOrigin: null,
      wssConnectUrl: null,
      tlsRequired: true,
    };
  }
}

/**
 * Classify whether a relay endpoint is a Cloudflare Workers Relay or self-hosted Go cobyte-relay.
 * Uses the implementation-specific `X-CoByte-Relay-Impl` marker first (so a Go relay behind
 * Cloudflare proxy headers is never misidentified as a Workers relay), then Workers hostnames.
 */
export function classifyRelayTransportKind(
  relayUrl: string,
  healthHeaders?: Readonly<Record<string, string>>,
): "cloudflare-relay" | "go-relay" {
  const impl = healthHeaders?.["x-cobyte-relay-impl"]?.trim().toLowerCase();
  if (impl === "cloudflare-worker") return "cloudflare-relay";
  if (impl === "go") return "go-relay";
  try {
    const hostname = new URL(relayUrl).hostname.toLowerCase();
    if (hostname.endsWith(".workers.dev") || hostname.endsWith(".pages.dev")) {
      return "cloudflare-relay";
    }
  } catch {
    // Fall through to default self-hosted Go classification.
  }
  return "go-relay";
}

/**
 * Safe, redirect-free, wall-clock-bounded HTTP(S) probe enforcing both literal IP and DNS
 * address validation before connecting.
 */
export function createDefaultDiagnosticProbe(
  lookup?: NodeNet.LookupFunction,
  options?: {
    readonly lookupForChannel?: (
      channel: RemoteDiagnosticTransportKind,
    ) => NodeNet.LookupFunction | undefined;
    readonly validateAddress?: DiagnosticAddressValidator | undefined;
  },
): DiagnosticHttpProbe {
  return (request) =>
    new Promise<DiagnosticHttpProbeResponse>((resolve) => {
      let parsed: URL;
      try {
        parsed = new URL(request.url);
      } catch {
        resolve({
          ok: false,
          status: 0,
          headers: {},
          bodyText: "",
          rttMs: 0,
          error: "Invalid probe URL",
        });
        return;
      }

      const start = performance.now();
      const bareHost = unbracketHostname(parsed.hostname);
      const literalFamily = NodeNet.isIP(bareHost);
      // Validate literal IP destinations BEFORE opening a socket (Node skips custom lookup for literal IPs).
      if (literalFamily === 4 || literalFamily === 6) {
        if (isMetadataAddress(bareHost)) {
          resolve({
            ok: false,
            status: 0,
            headers: {},
            bodyText: "",
            rttMs: roundRtt(performance.now() - start),
            error: "Blocked link-local/metadata IP destination",
          });
          return;
        }
        if (options?.validateAddress) {
          const verdict = options.validateAddress(
            parsed.hostname,
            bareHost,
            literalFamily,
            request.channel,
          );
          if (!verdict.allowed) {
            resolve({
              ok: false,
              status: 0,
              headers: {},
              bodyText: "",
              rttMs: roundRtt(performance.now() - start),
              error: verdict.reason
                ? `Probe destination denied by host policy (${verdict.reason})`
                : "Probe destination denied by host policy",
            });
            return;
          }
        }
      }

      const channelLookup =
        (request.channel ? options?.lookupForChannel?.(request.channel) : undefined) ?? lookup;
      const transport = parsed.protocol === "https:" ? NodeHttps : NodeHttp;
      const controller = new AbortController();
      let settled = false;
      let req: NodeHttp.ClientRequest | undefined;

      const deadlineTimer = setTimeout(
        () => {
          controller.abort();
          req?.destroy(new Error("Probe wall-clock deadline exceeded"));
          finish({
            ok: false,
            status: 0,
            headers: {},
            bodyText: "",
            rttMs: roundRtt(performance.now() - start),
            error: "Probe timed out",
          });
        },
        Math.max(50, request.timeoutMs),
      );

      const finish = (response: DiagnosticHttpProbeResponse) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadlineTimer);
        resolve(response);
      };

      req = transport.request(
        parsed,
        {
          method: request.method,
          agent: false,
          signal: controller.signal,
          headers: {
            "Cache-Control": "no-store",
            Connection: "close",
            ...request.headers,
          },
          timeout: request.timeoutMs,
          ...(channelLookup && !LOOPBACK_HOSTS.has(parsed.hostname)
            ? { lookup: channelLookup }
            : {}),
        },
        (res) => {
          const chunks: Buffer[] = [];
          let totalBytes = 0;
          const headers: Record<string, string> = {};
          for (const [key, value] of Object.entries(res.headers)) {
            if (typeof value === "string") headers[key.toLowerCase()] = value;
            else if (Array.isArray(value)) headers[key.toLowerCase()] = value.join(", ");
          }
          const status = res.statusCode ?? 0;
          const completeResponse = () => {
            finish({
              ok: status >= 200 && status < 300,
              status,
              headers,
              bodyText: Buffer.concat(chunks).toString("utf8"),
              rttMs: roundRtt(performance.now() - start),
            });
          };
          res.on("data", (chunk: Buffer) => {
            if (totalBytes >= MAX_PROBE_BODY_BYTES) return;
            const remaining = MAX_PROBE_BODY_BYTES - totalBytes;
            chunks.push(chunk.subarray(0, remaining));
            totalBytes += Math.min(chunk.byteLength, remaining);
            if (totalBytes >= MAX_PROBE_BODY_BYTES) {
              completeResponse();
              res.destroy();
            }
          });
          res.on("end", completeResponse);
          res.on("error", (error) => {
            finish({
              ok: false,
              status: 0,
              headers: {},
              bodyText: "",
              rttMs: roundRtt(performance.now() - start),
              error: error.message || "Probe response failed",
            });
          });
        },
      );

      req.on("timeout", () => {
        req?.destroy(new Error("Probe timed out"));
      });
      req.on("error", (error) => {
        finish({
          ok: false,
          status: 0,
          headers: {},
          bodyText: "",
          rttMs: roundRtt(performance.now() - start),
          error: error.message || "Probe connection failed",
        });
      });
      req.end();
    });
}

/** Verify live WebCrypto E2EE (ECDH P-256 + HKDF + AES-256-GCM) and non-extractable ECDSA P-256 PoP readiness. */
export async function probeWebCryptoReadiness(): Promise<{
  readonly e2eeReady: boolean;
  readonly popReady: boolean;
}> {
  let e2eeReady = false;
  let popReady = false;

  try {
    const subtle = crypto?.subtle;
    if (subtle) {
      const [alice, bob] = await Promise.all([
        subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]),
        subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]),
      ]);
      const bits = await subtle.deriveBits(
        { name: "ECDH", public: bob.publicKey },
        alice.privateKey,
        256,
      );
      const material = await subtle.importKey("raw", bits, "HKDF", false, ["deriveKey"]);
      const aesKey = await subtle.deriveKey(
        {
          name: "HKDF",
          hash: "SHA-256",
          salt: new Uint8Array(32),
          info: new TextEncoder().encode("cobyte.diag.v1"),
        },
        material,
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt", "decrypt"],
      );
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const probe = new TextEncoder().encode("cobyte-e2ee-probe");
      const sealed = await subtle.encrypt({ name: "AES-GCM", iv }, aesKey, probe);
      const opened = new Uint8Array(await subtle.decrypt({ name: "AES-GCM", iv }, aesKey, sealed));
      e2eeReady = new TextDecoder().decode(opened) === "cobyte-e2ee-probe";
    }
  } catch {
    e2eeReady = false;
  }

  try {
    const subtle = crypto?.subtle;
    if (subtle) {
      const keyPair = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, [
        "sign",
        "verify",
      ]);
      const msg = new TextEncoder().encode("cobyte-pop-probe");
      const sig = await subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keyPair.privateKey, msg);
      const verified = await subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        keyPair.publicKey,
        sig,
        msg,
      );
      let nonExtractable = false;
      try {
        await subtle.exportKey("pkcs8", keyPair.privateKey);
      } catch {
        nonExtractable = true;
      }
      popReady = verified && nonExtractable;
    }
  } catch {
    popReady = false;
  }

  return { e2eeReady, popReady };
}

function makeUnconfiguredRelayCheck(
  kind: "go-relay" | "cloudflare-relay",
): RemoteDiagnosticTransportCheck {
  return {
    kind,
    configured: false,
    reachable: false,
    status: "unconfigured",
    endpoint: null,
    rttMs: null,
    tlsRequired: true,
    originPolicyCompliant: true,
    wssHandshakeCompliant: null,
  };
}

async function probeLanDirectChannel(
  input: RemoteDiagnosticsInput,
  probeHttp: DiagnosticHttpProbe,
  timeoutMs: number,
  gatewayEnabled: boolean,
): Promise<RemoteDiagnosticTransportCheck> {
  const advertisedLan = input.lanEndpoints?.[0];
  const endpoint = sanitizeDiagnosticEndpoint(advertisedLan ?? input.baseOrigin);
  if (!endpoint) {
    return {
      kind: "lan-direct",
      configured: false,
      reachable: false,
      status: "unreachable",
      endpoint: null,
      rttMs: null,
      tlsRequired: false,
      originPolicyCompliant: false,
      wssHandshakeCompliant: null,
      detail: "Invalid host base origin",
    };
  }

  let targetOriginValid = false;
  let targetIsLoopback = false;
  try {
    const parsedTarget = new URL(endpoint);
    targetIsLoopback = isLoopbackHostname(parsedTarget.hostname);
    targetOriginValid = isAllowedRemoteOrigin(parsedTarget);
  } catch {
    targetOriginValid = false;
  }
  const tlsRequired = !targetIsLoopback;

  let overrideValid = true;
  if (input.clientOriginOverride) {
    try {
      overrideValid = isAllowedRemoteOrigin(new URL(input.clientOriginOverride));
    } catch {
      overrideValid = false;
    }
  }

  const probeUrl = `${endpoint}/remote/`;
  const auth = await input.authorizeEgress(probeUrl, "lan-direct");
  if (!auth.allowed) {
    return {
      kind: "lan-direct",
      configured: true,
      reachable: false,
      status: "unreachable",
      endpoint,
      rttMs: null,
      tlsRequired,
      originPolicyCompliant: targetOriginValid && overrideValid,
      wssHandshakeCompliant: null,
      detail: auth.reason
        ? `Blocked by host Egress Guard (${auth.reason})`
        : "Blocked by host Egress Guard policy",
    };
  }

  const res = await probeHttp({
    url: probeUrl,
    method: "GET",
    timeoutMs,
    channel: "lan-direct",
  });

  if (res.status === 0) {
    return {
      kind: "lan-direct",
      configured: true,
      reachable: false,
      status: "unreachable",
      endpoint,
      rttMs: null,
      tlsRequired,
      originPolicyCompliant: targetOriginValid && overrideValid,
      wssHandshakeCompliant: null,
      detail: res.error ?? "Direct host HTTP probe failed",
    };
  }

  const csp = res.headers["content-security-policy"] ?? "";
  const hasStrictCsp = csp.includes("default-src 'self'") && csp.includes("frame-ancestors 'none'");
  const originPolicyCompliant =
    targetOriginValid && overrideValid && (!gatewayEnabled || res.status !== 200 || hasStrictCsp);

  if (!gatewayEnabled) {
    const failClosed = res.status === 404;
    return {
      kind: "lan-direct",
      configured: true,
      reachable: true,
      status: "degraded",
      endpoint,
      rttMs: res.rttMs,
      tlsRequired,
      originPolicyCompliant: originPolicyCompliant && failClosed,
      wssHandshakeCompliant: null,
      detail: failClosed
        ? targetIsLoopback
          ? "Loopback listener reachable; remote gateway paused (default-off)"
          : targetOriginValid
            ? "LAN listener reachable; remote gateway paused (default-off)"
            : "LAN listener reachable over plain HTTP (HTTPS required for non-loopback pairing); remote gateway paused"
        : `Unexpected HTTP ${res.status} while gateway is paused`,
    };
  }

  if (res.status === 200 && hasStrictCsp) {
    if (!targetOriginValid) {
      return {
        kind: "lan-direct",
        configured: true,
        reachable: true,
        status: "degraded",
        endpoint,
        rttMs: res.rttMs,
        tlsRequired,
        originPolicyCompliant: false,
        wssHandshakeCompliant: null,
        detail:
          "LAN /remote/ reachable over plain HTTP, but non-loopback origins require HTTPS for WebCrypto pairing",
      };
    }
    return {
      kind: "lan-direct",
      configured: true,
      reachable: true,
      status: originPolicyCompliant ? "ready" : "degraded",
      endpoint,
      rttMs: res.rttMs,
      tlsRequired,
      originPolicyCompliant,
      wssHandshakeCompliant: null,
      detail: targetIsLoopback
        ? "Loopback-only direct /remote/ PWA ready with strict CSP (no LAN endpoint advertised)"
        : "LAN HTTPS direct /remote/ PWA ready with strict CSP",
    };
  }

  return {
    kind: "lan-direct",
    configured: true,
    reachable: true,
    status: "degraded",
    endpoint,
    rttMs: res.rttMs,
    tlsRequired,
    originPolicyCompliant,
    wssHandshakeCompliant: null,
    detail:
      res.status === 404
        ? "Gateway enabled; local /remote/ static bundle not staged"
        : `Direct /remote/ returned HTTP ${res.status}`,
  };
}

async function probeRelayChannels(
  input: RemoteDiagnosticsInput,
  probeHttp: DiagnosticHttpProbe,
  timeoutMs: number,
  gatewayEnabled: boolean,
): Promise<readonly [RemoteDiagnosticTransportCheck, RemoteDiagnosticTransportCheck]> {
  const relay = input.relay;
  const rawRelayUrl = relay?.url?.trim();
  if (!relay || !rawRelayUrl) {
    return [makeUnconfiguredRelayCheck("go-relay"), makeUnconfiguredRelayCheck("cloudflare-relay")];
  }

  const policy = validateRelayUrlPolicy(rawRelayUrl);
  const initialKind = classifyRelayTransportKind(rawRelayUrl);

  if (!policy.valid || !policy.httpOrigin || !policy.wssConnectUrl) {
    const failedCheck: RemoteDiagnosticTransportCheck = {
      kind: initialKind,
      configured: true,
      reachable: false,
      status: "degraded",
      endpoint: policy.wsOrigin,
      rttMs: null,
      tlsRequired: policy.tlsRequired,
      originPolicyCompliant: false,
      wssHandshakeCompliant: false,
      detail: "Relay URL must use wss:// (or loopback ws://) without query or credentials",
    };
    return initialKind === "go-relay"
      ? [failedCheck, makeUnconfiguredRelayCheck("cloudflare-relay")]
      : [makeUnconfiguredRelayCheck("go-relay"), failedCheck];
  }

  const probeTargets = [
    policy.wssConnectUrl,
    `${policy.httpOrigin}/healthz`,
    `${policy.httpOrigin}/healthz?probe=1`,
    `${policy.httpOrigin}/v1/remote/exchange`,
    `${policy.httpOrigin}/v1/host/connect`,
  ];
  for (const targetUrl of probeTargets) {
    const egress = await input.authorizeEgress(targetUrl, initialKind);
    if (!egress.allowed) {
      const blockedCheck: RemoteDiagnosticTransportCheck = {
        kind: initialKind,
        configured: true,
        reachable: false,
        status: "unreachable",
        endpoint: policy.wsOrigin,
        rttMs: null,
        tlsRequired: policy.tlsRequired,
        originPolicyCompliant: true,
        wssHandshakeCompliant: false,
        detail: egress.reason
          ? `Blocked by host Egress Guard (${egress.reason})`
          : "Blocked by host Egress Guard policy",
      };
      return initialKind === "go-relay"
        ? [blockedCheck, makeUnconfiguredRelayCheck("cloudflare-relay")]
        : [makeUnconfiguredRelayCheck("go-relay"), blockedCheck];
    }
  }

  // Run read-only zero-breaker probes in parallel; never transmit operator secrets or trigger auth failure counters.
  const [healthRes, queryRes, corsRes, methodRes] = await Promise.all([
    probeHttp({
      url: `${policy.httpOrigin}/healthz`,
      method: "GET",
      timeoutMs,
      channel: initialKind,
    }),
    probeHttp({
      url: `${policy.httpOrigin}/healthz?probe=1`,
      method: "GET",
      timeoutMs,
      channel: initialKind,
    }),
    probeHttp({
      url: `${policy.httpOrigin}/v1/remote/exchange`,
      method: "OPTIONS",
      headers: { Origin: "https://untrusted.cobyte.invalid" },
      timeoutMs,
      channel: initialKind,
    }),
    probeHttp({
      url: `${policy.httpOrigin}/v1/host/connect`,
      method: "POST",
      timeoutMs,
      channel: initialKind,
    }),
  ]);

  const detectedKind = classifyRelayTransportKind(rawRelayUrl, healthRes.headers);
  const reachable = healthRes.status > 0;
  const healthBodyClean = healthRes.status === 200 && healthRes.bodyText.trim() === "ok";
  const healthHeadersClean =
    (healthRes.headers["cache-control"] ?? "").toLowerCase().includes("no-store") &&
    Boolean(healthRes.headers["content-security-policy"]);
  const queryRejected = queryRes.status === 400;
  const untrustedOriginRejected =
    corsRes.status === 405 && !corsRes.headers["access-control-allow-origin"];
  const hostMethodEnforced = methodRes.status === 405;

  const originPolicyCompliant =
    policy.valid && (!reachable || (queryRejected && untrustedOriginRejected));

  // Separate HTTP method enforcement from actual WSS upgrade verification:
  // report `wssHandshakeCompliant: true` ONLY when a live WSS tunnel is observed connected,
  // `false` when HTTP/policy/tunnel failed, and `null` (unverified) when HTTP passes while disconnected.
  const tunnelConnected = gatewayEnabled && relay.connected === true;
  const tunnelErrored = gatewayEnabled && relay.state === "error";
  const wssHandshakeCompliant: boolean | null =
    !reachable || !healthBodyClean || !hostMethodEnforced || tunnelErrored
      ? false
      : tunnelConnected
        ? true
        : null;

  let status: RemoteDiagnosticChannelStatus;
  let detail: string;
  if (!reachable) {
    status = "unreachable";
    detail = healthRes.error ?? "Relay /healthz unreachable";
  } else if (!healthBodyClean) {
    status = "degraded";
    detail = `Relay /healthz returned HTTP ${healthRes.status} (expected clean "ok")`;
  } else if (!originPolicyCompliant || !hostMethodEnforced) {
    status = "degraded";
    detail = !queryRejected
      ? "Relay did not reject query parameters (expected 400)"
      : !untrustedOriginRejected
        ? "Relay did not reject untrusted CORS origin (expected 405)"
        : "Relay /v1/host/connect did not enforce HTTP POST rejection (expected 405)";
  } else if (!relay.hasHostToken) {
    status = "degraded";
    detail = "Relay HTTP checks passed; operator host token not configured (WSS unverified)";
  } else if (!healthHeadersClean) {
    status = "degraded";
    detail = "Relay reachable; /healthz missing Cache-Control: no-store or CSP header";
  } else if (tunnelConnected) {
    status = "ready";
    detail = "WSS tunnel connected; /healthz, HTTP method, and origin policies verified";
  } else if (tunnelErrored) {
    status = "degraded";
    detail = "Relay /healthz reachable; active WSS tunnel reported an error";
  } else {
    status = "degraded";
    detail =
      "Relay HTTP /healthz, query rejection, and POST-405 verified; WSS upgrade unverified until tunnel connects";
  }

  const check: RemoteDiagnosticTransportCheck = {
    kind: detectedKind,
    configured: true,
    reachable,
    status,
    endpoint: policy.wsOrigin,
    rttMs: reachable ? healthRes.rttMs : null,
    tlsRequired: policy.tlsRequired,
    originPolicyCompliant,
    wssHandshakeCompliant,
    detail,
  };

  return detectedKind === "go-relay"
    ? [check, makeUnconfiguredRelayCheck("cloudflare-relay")]
    : [makeUnconfiguredRelayCheck("go-relay"), check];
}

function verifyTailscaleEnvironmentDescriptor(
  bodyText: string,
  expectedEnvironmentId: string | undefined,
): { readonly ok: boolean; readonly detail?: string } {
  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof parsed.environmentId !== "string" ||
      parsed.environmentId.trim().length === 0
    ) {
      return {
        ok: false,
        detail: "Tailscale Serve endpoint did not return a CoByte environment descriptor",
      };
    }
    if (expectedEnvironmentId && parsed.environmentId !== expectedEnvironmentId) {
      return {
        ok: false,
        detail: "Tailscale Serve endpoint belongs to a different CoByte host environment",
      };
    }
    return { ok: true };
  } catch {
    return { ok: false, detail: "Tailscale Serve endpoint returned non-JSON environment response" };
  }
}

async function probeTailscaleChannel(
  input: RemoteDiagnosticsInput,
  probeHttp: DiagnosticHttpProbe,
  timeoutMs: number,
): Promise<RemoteDiagnosticTransportCheck> {
  const ts = input.tailscale;
  if (!ts || !ts.available) {
    return {
      kind: "tailscale",
      configured: false,
      reachable: false,
      status: "unavailable",
      endpoint: null,
      rttMs: null,
      tlsRequired: true,
      originPolicyCompliant: true,
      wssHandshakeCompliant: null,
      detail: ts?.detail ?? "Tailscale CLI unavailable",
    };
  }

  if (ts.running === false) {
    return {
      kind: "tailscale",
      configured: false,
      reachable: false,
      status: "unavailable",
      endpoint: null,
      rttMs: null,
      tlsRequired: true,
      originPolicyCompliant: true,
      wssHandshakeCompliant: null,
      detail: ts.detail ?? "Tailscale daemon is stopped",
    };
  }

  const serveOrigin = sanitizeDiagnosticEndpoint(ts.serveEndpoint ?? undefined);
  if (serveOrigin) {
    const httpsCompliant = serveOrigin.startsWith("https://");
    const probeUrl = `${serveOrigin}/.well-known/cobyte/environment`;
    const auth = await input.authorizeEgress(probeUrl, "tailscale");
    if (!auth.allowed) {
      return {
        kind: "tailscale",
        configured: true,
        reachable: false,
        status: "unreachable",
        endpoint: serveOrigin,
        rttMs: null,
        tlsRequired: true,
        originPolicyCompliant: httpsCompliant,
        wssHandshakeCompliant: null,
        detail: auth.reason
          ? `Tailscale Serve probe blocked by host policy (${auth.reason})`
          : "Tailscale Serve probe blocked by host policy",
      };
    }
    const probe = await probeHttp({
      url: probeUrl,
      method: "GET",
      timeoutMs,
      channel: "tailscale",
    });
    const reachable = probe.status > 0;
    if (!reachable) {
      return {
        kind: "tailscale",
        configured: true,
        reachable: false,
        status: "unreachable",
        endpoint: serveOrigin,
        rttMs: null,
        tlsRequired: true,
        originPolicyCompliant: httpsCompliant,
        wssHandshakeCompliant: null,
        detail: probe.error ?? "Tailscale Serve endpoint unreachable",
      };
    }
    if (probe.status !== 200) {
      return {
        kind: "tailscale",
        configured: true,
        reachable: true,
        status: "degraded",
        endpoint: serveOrigin,
        rttMs: probe.rttMs,
        tlsRequired: true,
        originPolicyCompliant: httpsCompliant,
        wssHandshakeCompliant: null,
        detail: `Tailscale Serve returned HTTP ${probe.status} on /.well-known/cobyte/environment (expected 200)`,
      };
    }
    const descriptorCheck = verifyTailscaleEnvironmentDescriptor(
      probe.bodyText,
      input.expectedEnvironmentId,
    );
    return {
      kind: "tailscale",
      configured: true,
      reachable: true,
      status: descriptorCheck.ok && httpsCompliant ? "ready" : "degraded",
      endpoint: serveOrigin,
      rttMs: probe.rttMs,
      tlsRequired: true,
      originPolicyCompliant: httpsCompliant,
      wssHandshakeCompliant: null,
      detail: !httpsCompliant
        ? "Tailscale endpoint is not using HTTPS"
        : descriptorCheck.ok
          ? "Tailscale HTTPS Serve endpoint verified for this CoByte environment"
          : (descriptorCheck.detail ?? "Tailscale Serve endpoint verification failed"),
    };
  }

  const magicEndpoint = ts.magicDnsName ? `https://${ts.magicDnsName}` : null;
  return {
    kind: "tailscale",
    configured: false,
    reachable: false,
    status: "degraded",
    endpoint: magicEndpoint,
    rttMs: null,
    tlsRequired: true,
    originPolicyCompliant: true,
    wssHandshakeCompliant: null,
    detail:
      ts.httpsServeEnabled === false
        ? "Tailnet online; Tailscale HTTPS Serve capability disabled"
        : "Tailnet online; Tailscale Serve not configured for this host",
  };
}

/**
 * Run read-only multi-transport connectivity and security diagnostics for the host remote gateway.
 * Strictly returns zero plaintext secrets.
 */
export async function runRemoteGatewayDiagnostics(
  input: RemoteDiagnosticsInput,
): Promise<RemoteGatewayDiagnosticsReport> {
  const timeoutMs = input.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const probeHttp =
    input.probeHttp ??
    createDefaultDiagnosticProbe(input.lookup, {
      ...(input.lookupForChannel ? { lookupForChannel: input.lookupForChannel } : {}),
      ...(input.validateAddress ? { validateAddress: input.validateAddress } : {}),
    });
  const snapshot = input.gateway?.diagnosticsSummary() ?? {
    gatewayEnabled: false,
    activeTunnelCount: 0,
    pairedDeviceCount: 0,
    pendingDeviceCount: 0,
    activeStreamCount: 0,
    killSwitchReady: true,
  };

  const [cryptoReadiness, lanCheck, relayChecks, tailscaleCheck] = await Promise.all([
    probeWebCryptoReadiness(),
    probeLanDirectChannel(input, probeHttp, timeoutMs, snapshot.gatewayEnabled),
    probeRelayChannels(input, probeHttp, timeoutMs, snapshot.gatewayEnabled),
    probeTailscaleChannel(input, probeHttp, timeoutMs),
  ]);

  const transports: ReadonlyArray<RemoteDiagnosticTransportCheck> = [
    lanCheck,
    relayChecks[0],
    relayChecks[1],
    tailscaleCheck,
  ];

  const configuredOriginCompliant = transports
    .filter((entry) => entry.configured)
    .every((entry) => entry.originPolicyCompliant);

  return {
    checkedAt: Date.now(),
    gatewayEnabled: snapshot.gatewayEnabled,
    activeTunnelCount: snapshot.activeTunnelCount,
    pairedDeviceCount: snapshot.pairedDeviceCount,
    pendingDeviceCount: snapshot.pendingDeviceCount,
    activeStreamCount: snapshot.activeStreamCount,
    security: {
      e2eeReady: cryptoReadiness.e2eeReady,
      popReady: cryptoReadiness.popReady,
      killSwitchReady: snapshot.killSwitchReady,
      originPolicyCompliant: configuredOriginCompliant,
      egressGuardEnforced: input.egressGuardEnforced === true,
      zeroPlaintextSecrets: true,
    },
    transports,
  };
}
