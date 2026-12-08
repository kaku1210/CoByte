// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- Bounded 60s LAN direct candidate exchange and E2EE probe verification.
import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";

export const LAN_CANDIDATE_WINDOW_SECONDS = 60 as const;
export const LAN_CANDIDATE_WINDOW_MS = 60_000 as const;
export const LAN_DIRECT_MAX_RETRIES = 3 as const;
export const LAN_DIRECT_FALLBACK_BUDGET_MS = 5_000 as const;

export type LanAddressFamily = "ipv4" | "ipv6";

/** Sanitized LAN candidate exposed only during the bounded 60s exchange window (no business or secret fields). */
export interface LanCandidateEndpoint {
  readonly hostId: string;
  readonly family: LanAddressFamily;
  readonly address: string;
  readonly port: number;
  readonly scheme: "https" | "http";
  readonly fingerprint: string;
  readonly nonce: string;
  readonly expiresAt: number;
}

export interface LanCandidateExchangePayload {
  readonly enabled: boolean;
  readonly hostId: string;
  readonly windowSeconds: typeof LAN_CANDIDATE_WINDOW_SECONDS;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly nonce: string;
  readonly fingerprint: string;
  readonly candidates: ReadonlyArray<LanCandidateEndpoint>;
}

export interface LanDirectRawEndpoint {
  readonly address: string;
  readonly port: number;
  readonly scheme?: "https" | "http" | undefined;
}

export interface LanProbeReply {
  readonly ok: true;
  readonly hostId: string;
  readonly fingerprint: string;
  readonly nonce: string;
  readonly echoedAt: number;
}

/** Deterministic SHA-256 fingerprint of the host's Ed25519 SPKI signing key (or TLS cert digest). */
export function deriveHostKeyFingerprint(spkiBase64Url: string): string {
  const digest = NodeCrypto.createHash("sha256").update(spkiBase64Url, "utf8").digest("base64url");
  return `sha256:${digest}`;
}

/**
 * Accepts RFC1918 IPv4, Tailscale CGNAT (`100.64.0.0/10`), IPv6 ULA (`fc00::/7`), or loopback
 * addresses; blocks link-local/cloud metadata (`169.254.0.0/16`, `fe80::/10`) and public internet IPs.
 */
export function isPrivateLanAddress(raw: string): boolean {
  const host = raw
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/gu, "");
  if (!host) return false;
  if (host === "localhost" || host === "::1") return true;
  const v4 = host.startsWith("::ffff:") ? host.slice(7) : host;
  if (NodeNet.isIPv4(v4)) {
    const parts = v4.split(".").map(Number);
    if (parts.length !== 4) return false;
    const [a = -1, b = -1] = parts;
    if (a === 127) return true;
    if (a === 10) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    return false;
  }
  if (NodeNet.isIPv6(host)) {
    return host.startsWith("fc") || host.startsWith("fd");
  }
  return false;
}

function resolveAddressFamily(address: string): LanAddressFamily | null {
  const bare = address.trim().replace(/^\[|\]$/gu, "");
  if (bare === "localhost" || NodeNet.isIPv4(bare)) return "ipv4";
  if (NodeNet.isIPv6(bare)) return "ipv6";
  return null;
}

/**
 * Builds a bounded (<= 60s) LAN candidate offer containing exclusively transport-selection metadata.
 * Non-private, link-local, or malformed endpoints are dropped rather than leaked.
 */
export function buildLanCandidateOffer(input: {
  readonly enabled: boolean;
  readonly hostId: string;
  readonly fingerprint: string;
  readonly endpoints: ReadonlyArray<LanDirectRawEndpoint>;
  readonly ttlMs?: number | undefined;
  readonly now?: number | undefined;
}): LanCandidateExchangePayload {
  const now = input.now ?? Date.now();
  const boundedTtl = Math.min(
    LAN_CANDIDATE_WINDOW_MS,
    Math.max(1_000, Math.floor(input.ttlMs ?? LAN_CANDIDATE_WINDOW_MS)),
  );
  const expiresAt = now + boundedTtl;
  const nonce = NodeCrypto.randomBytes(16).toString("base64url");
  if (!input.enabled) {
    return {
      enabled: false,
      hostId: input.hostId,
      windowSeconds: LAN_CANDIDATE_WINDOW_SECONDS,
      issuedAt: now,
      expiresAt,
      nonce,
      fingerprint: input.fingerprint,
      candidates: [],
    };
  }

  const seen = new Set<string>();
  const candidates: LanCandidateEndpoint[] = [];
  for (const endpoint of input.endpoints) {
    const address = endpoint.address.trim().replace(/^\[|\]$/gu, "");
    const family = resolveAddressFamily(address);
    const port = Math.trunc(endpoint.port);
    if (!family || !isPrivateLanAddress(address) || port < 1 || port > 65535) {
      continue;
    }
    const scheme: "https" | "http" = endpoint.scheme === "https" ? "https" : "http";
    const key = `${scheme}|${address}|${port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push({
      hostId: input.hostId,
      family,
      address,
      port,
      scheme,
      fingerprint: input.fingerprint,
      nonce,
      expiresAt,
    });
  }

  return {
    enabled: true,
    hostId: input.hostId,
    windowSeconds: LAN_CANDIDATE_WINDOW_SECONDS,
    issuedAt: now,
    expiresAt,
    nonce,
    fingerprint: input.fingerprint,
    candidates,
  };
}

/** Verifies an authenticated E2EE `lan.probe` request against the active bounded offer window. */
export function verifyLanProbe(
  offer: LanCandidateExchangePayload | undefined,
  params: unknown,
  now = Date.now(),
):
  | { readonly ok: true; readonly reply: LanProbeReply }
  | { readonly ok: false; readonly reason: string } {
  if (!offer || !offer.enabled) {
    return { ok: false, reason: "LAN direct is disabled." };
  }
  if (offer.expiresAt <= now) {
    return { ok: false, reason: "LAN candidate window expired." };
  }
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    return { ok: false, reason: "Invalid LAN probe payload." };
  }
  const body = params as Record<string, unknown>;
  const nonce = typeof body.nonce === "string" ? body.nonce : "";
  const fingerprint = typeof body.fingerprint === "string" ? body.fingerprint : "";
  if (!nonce || !fingerprint) {
    return { ok: false, reason: "Missing LAN probe nonce or fingerprint." };
  }
  const nonceBuf = Buffer.from(nonce, "utf8");
  const expectedNonceBuf = Buffer.from(offer.nonce, "utf8");
  const fpBuf = Buffer.from(fingerprint, "utf8");
  const expectedFpBuf = Buffer.from(offer.fingerprint, "utf8");
  if (
    nonceBuf.length !== expectedNonceBuf.length ||
    !NodeCrypto.timingSafeEqual(nonceBuf, expectedNonceBuf) ||
    fpBuf.length !== expectedFpBuf.length ||
    !NodeCrypto.timingSafeEqual(fpBuf, expectedFpBuf)
  ) {
    return { ok: false, reason: "LAN probe fingerprint or nonce mismatch." };
  }
  return {
    ok: true,
    reply: {
      ok: true,
      hostId: offer.hostId,
      fingerprint: offer.fingerprint,
      nonce: offer.nonce,
      echoedAt: now,
    },
  };
}
