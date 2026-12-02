// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off -- Read-only host network probe with bounded timeouts and egress-validated DNS lookup.
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import type * as NodeNet from "node:net";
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

export interface RemoteDiagnosticsInput {
  readonly gateway: RemoteGateway | undefined;
  readonly baseOrigin: string;
  readonly lanEndpoints?: ReadonlyArray<string>;
  readonly clientOriginOverride?: string | undefined;
  readonly relay: {
    readonly url?: string | undefined;
    readonly hasHostToken: boolean;
    readonly state?: RelayTunnelState["state"] | undefined;
    readonly connected?: boolean | undefined;
  };
  readonly tailscale?: TailscaleDiagnosticSnapshot | undefined;
  readonly authorizeEgress: (
    url: string,
  ) => Promise<{ readonly allowed: boolean; readonly reason?: string }>;
  readonly lookup?: NodeNet.LookupFunction | undefined;
  readonly probeHttp?: DiagnosticHttpProbe | undefined;
  readonly probeTimeoutMs?: number | undefined;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const DEFAULT_PROBE_TIMEOUT_MS = 2_000;
const MAX_PROBE_BODY_BYTES = 1_024;

function roundRtt(ms: number): number {
  return Math.max(0, Math.round(ms * 10) / 10);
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

/** Classify whether a relay endpoint is a Cloudflare Workers Relay or self-hosted Go cobyte-relay. */
export function classifyRelayTransportKind(
  relayUrl: string,
  healthHeaders?: Readonly<Record<string, string>>,
): "cloudflare-relay" | "go-relay" {
  try {
    const hostname = new URL(relayUrl).hostname.toLowerCase();
    if (hostname.endsWith(".workers.dev") || hostname.endsWith(".pages.dev")) {
      return "cloudflare-relay";
    }
  } catch {
    // Fall back to response headers when URL parsing fails.
  }
  if (healthHeaders) {
    if (healthHeaders["cf-ray"]) return "cloudflare-relay";
    const server = healthHeaders["server"]?.toLowerCase() ?? "";
    if (server.includes("cloudflare")) return "cloudflare-relay";
  }
  return "go-relay";
}

/** Safe, redirect-free, bounded HTTP(S) probe honoring optional egress-validated DNS lookup. */
export function createDefaultDiagnosticProbe(lookup?: NodeNet.LookupFunction): DiagnosticHttpProbe {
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
      const transport = parsed.protocol === "https:" ? NodeHttps : NodeHttp;
      let settled = false;
      const finish = (response: DiagnosticHttpProbeResponse) => {
        if (settled) return;
        settled = true;
        resolve(response);
      };

      const req = transport.request(
        parsed,
        {
          method: request.method,
          agent: false,
          headers: {
            "Cache-Control": "no-store",
            Connection: "close",
            ...request.headers,
          },
          timeout: request.timeoutMs,
          ...(lookup && !LOOPBACK_HOSTS.has(parsed.hostname) ? { lookup } : {}),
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
        req.destroy(new Error("Probe timed out"));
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
  let baseOriginValid = false;
  try {
    baseOriginValid = isAllowedRemoteOrigin(new URL(input.baseOrigin));
  } catch {
    baseOriginValid = false;
  }
  let overrideValid = true;
  if (input.clientOriginOverride) {
    try {
      overrideValid = isAllowedRemoteOrigin(new URL(input.clientOriginOverride));
    } catch {
      overrideValid = false;
    }
  }

  const probeUrl = endpoint
    ? `${sanitizeDiagnosticEndpoint(input.baseOrigin) ?? endpoint}/remote/`
    : "";
  if (!probeUrl) {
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

  const res = await probeHttp({
    url: probeUrl,
    method: "GET",
    timeoutMs,
  });

  if (res.status === 0) {
    return {
      kind: "lan-direct",
      configured: true,
      reachable: false,
      status: "unreachable",
      endpoint,
      rttMs: null,
      tlsRequired: false,
      originPolicyCompliant: baseOriginValid && overrideValid,
      wssHandshakeCompliant: null,
      detail: res.error ?? "Local host HTTP probe failed",
    };
  }

  const csp = res.headers["content-security-policy"] ?? "";
  const hasStrictCsp = csp.includes("default-src 'self'") && csp.includes("frame-ancestors 'none'");
  const originPolicyCompliant =
    baseOriginValid && overrideValid && (!gatewayEnabled || res.status !== 200 || hasStrictCsp);

  if (!gatewayEnabled) {
    const failClosed = res.status === 404;
    return {
      kind: "lan-direct",
      configured: true,
      reachable: true,
      status: "degraded",
      endpoint,
      rttMs: res.rttMs,
      tlsRequired: false,
      originPolicyCompliant: originPolicyCompliant && failClosed,
      wssHandshakeCompliant: null,
      detail: failClosed
        ? "Host listener reachable; remote gateway paused (default-off)"
        : `Unexpected HTTP ${res.status} while gateway is paused`,
    };
  }

  if (res.status === 200 && hasStrictCsp) {
    return {
      kind: "lan-direct",
      configured: true,
      reachable: true,
      status: originPolicyCompliant ? "ready" : "degraded",
      endpoint,
      rttMs: res.rttMs,
      tlsRequired: false,
      originPolicyCompliant,
      wssHandshakeCompliant: null,
      detail: advertisedLan
        ? "LAN direct /remote/ PWA ready with strict CSP"
        : "Loopback direct /remote/ PWA ready with strict CSP",
    };
  }

  return {
    kind: "lan-direct",
    configured: true,
    reachable: true,
    status: "degraded",
    endpoint,
    rttMs: res.rttMs,
    tlsRequired: false,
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
  const rawRelayUrl = input.relay.url?.trim();
  if (!rawRelayUrl) {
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

  const egress = await input.authorizeEgress(policy.wssConnectUrl);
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

  // Run read-only zero-breaker probes in parallel; never transmit operator secrets or trigger auth failure counters.
  const [healthRes, queryRes, corsRes, methodRes] = await Promise.all([
    probeHttp({ url: `${policy.httpOrigin}/healthz`, method: "GET", timeoutMs }),
    probeHttp({ url: `${policy.httpOrigin}/healthz?probe=1`, method: "GET", timeoutMs }),
    probeHttp({
      url: `${policy.httpOrigin}/v1/remote/exchange`,
      method: "OPTIONS",
      headers: { Origin: "https://untrusted.cobyte.invalid" },
      timeoutMs,
    }),
    probeHttp({ url: `${policy.httpOrigin}/v1/host/connect`, method: "POST", timeoutMs }),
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
  const wssHandshakeCompliant = reachable ? hostMethodEnforced && healthBodyClean : false;

  let status: RemoteDiagnosticChannelStatus;
  let detail: string;
  if (!reachable) {
    status = "unreachable";
    detail = healthRes.error ?? "Relay /healthz unreachable";
  } else if (!healthBodyClean) {
    status = "degraded";
    detail = `Relay /healthz returned HTTP ${healthRes.status} (expected clean "ok")`;
  } else if (!originPolicyCompliant || !wssHandshakeCompliant) {
    status = "degraded";
    detail = !queryRejected
      ? "Relay did not reject query parameters (expected 400)"
      : !untrustedOriginRejected
        ? "Relay did not reject untrusted CORS origin (expected 405)"
        : "Relay /v1/host/connect did not enforce GET WSS upgrade policy";
  } else if (!input.relay.hasHostToken) {
    status = "degraded";
    detail = "Relay reachable and policy-compliant; operator host token not configured";
  } else if (!healthHeadersClean) {
    status = "degraded";
    detail = "Relay reachable; /healthz missing Cache-Control: no-store or CSP header";
  } else if (gatewayEnabled && input.relay.connected) {
    status = "ready";
    detail = "WSS tunnel connected; /healthz and origin policies verified";
  } else if (gatewayEnabled && input.relay.state === "error") {
    status = "degraded";
    detail = "Relay /healthz reachable; active WSS tunnel reported an error";
  } else {
    status = "ready";
    detail = "Relay /healthz, query rejection, and WSS/origin policies verified";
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
    const probe = await probeHttp({
      url: `${serveOrigin}/.well-known/cobyte/environment`,
      method: "GET",
      timeoutMs,
    });
    const reachable = probe.status >= 200 && probe.status < 500;
    return {
      kind: "tailscale",
      configured: true,
      reachable,
      status: reachable && httpsCompliant ? "ready" : reachable ? "degraded" : "unreachable",
      endpoint: serveOrigin,
      rttMs: reachable ? probe.rttMs : null,
      tlsRequired: true,
      originPolicyCompliant: httpsCompliant,
      wssHandshakeCompliant: null,
      detail: reachable
        ? httpsCompliant
          ? "Tailscale HTTPS Serve endpoint reachable"
          : "Tailscale endpoint is not using HTTPS"
        : (probe.error ?? "Tailscale Serve endpoint unreachable"),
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
  const probeHttp = input.probeHttp ?? createDefaultDiagnosticProbe(input.lookup);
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
      egressGuardEnforced: true,
      zeroPlaintextSecrets: true,
    },
    transports,
  };
}
