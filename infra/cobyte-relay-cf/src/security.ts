export const HOST_PATH = "/v1/host/connect";
export const EXCHANGE_PATH = "/v1/remote/exchange";
export const EVENTS_PATH = "/v1/remote/events";
export const HEALTHZ_PATH = "/healthz";
export const INTERNAL_PEER_HEADER = "X-CoByte-Internal-Peer";

export const APP_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; frame-src 'self'; frame-ancestors 'none'; connect-src 'self'; img-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none'";

export const FRAME_CSP =
  "default-src 'none'; script-src 'self' blob:; connect-src 'none'; img-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'; sandbox allow-scripts";

const UTF8 = new TextEncoder();
// Strict 32-byte unpadded base64url digest: final 2 trailing bits must be zero.
const STRICT_SHA256_BASE64URL = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u;

export function baseSecurityHeaders(csp: string = APP_CSP): Headers {
  const headers = new Headers();
  headers.set("Cache-Control", "no-store");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Content-Security-Policy", csp);
  return headers;
}

export function emptyResponse(
  status: number,
  extra?: Readonly<Record<string, string>>,
  csp: string = APP_CSP,
): Response {
  const headers = baseSecurityHeaders(csp);
  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      headers.set(key, value);
    }
  }
  return new Response(null, { status, headers });
}

export function rateLimitedResponse(corsOrigin?: string): Response {
  const extra: Record<string, string> = { "Retry-After": "60" };
  if (corsOrigin) applyCorsToRecord(extra, corsOrigin);
  return emptyResponse(429, extra);
}

export function applyCorsToRecord(target: Record<string, string>, origin: string): void {
  target["Access-Control-Allow-Origin"] = origin;
  target["Vary"] = "Origin";
  target["Access-Control-Allow-Methods"] = "POST, OPTIONS";
  target["Access-Control-Allow-Headers"] = "Authorization, Content-Type, X-CoByte-Device";
  target["Access-Control-Max-Age"] = "600";
}

export function applyCorsHeaders(headers: Headers, origin: string): void {
  headers.set("Access-Control-Allow-Origin", origin);
  headers.set("Vary", "Origin");
  headers.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  headers.set("Access-Control-Allow-Headers", "Authorization, Content-Type, X-CoByte-Device");
  headers.set("Access-Control-Max-Age", "600");
}

export function parseAllowedOrigins(raw: string | undefined): ReadonlySet<string> {
  const allowed = new Set<string>();
  if (!raw) return allowed;
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      continue;
    }
    if (
      parsed.protocol !== "https:" ||
      parsed.username ||
      parsed.password ||
      parsed.pathname !== "/" ||
      parsed.search ||
      parsed.hash
    ) {
      continue;
    }
    allowed.add(parsed.origin);
  }
  return allowed;
}

export function matchAllowedOrigin(
  request: Request,
  allowedOrigins: ReadonlySet<string>,
): string | undefined {
  if (allowedOrigins.size === 0) return undefined;
  const origin = request.headers.get("Origin");
  if (!origin) return undefined;
  return allowedOrigins.has(origin) ? origin : undefined;
}

export function extractBearer(request: Request): string {
  const raw = request.headers.get("Authorization");
  if (!raw || !raw.startsWith("Bearer ")) return "";
  const token = raw.slice("Bearer ".length);
  if (token.length === 0 || token.length > 256) return "";
  return token;
}

export function isValidOperatorToken(token: string | undefined): token is string {
  if (!token) return false;
  const byteLength = UTF8.encode(token).byteLength;
  return byteLength >= 32 && byteLength <= 256;
}

export function isValidRouteDigest(route: string | null): route is string {
  return route !== null && STRICT_SHA256_BASE64URL.test(route);
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

export async function sha256Bytes(input: string): Promise<Uint8Array<ArrayBuffer>> {
  const digest = await crypto.subtle.digest("SHA-256", UTF8.encode(input));
  return new Uint8Array(digest);
}

export async function sha256Base64Url(input: string): Promise<string> {
  return toBase64Url(await sha256Bytes(input));
}

export function timingSafeEqualBytes(
  a: Uint8Array<ArrayBuffer>,
  b: Uint8Array<ArrayBuffer>,
): boolean {
  if (a.byteLength !== b.byteLength) return false;
  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (left: ArrayBufferView, right: ArrayBufferView) => boolean;
  };
  if (typeof subtle.timingSafeEqual === "function") {
    return subtle.timingSafeEqual(a, b);
  }
  let diff = 0;
  for (let i = 0; i < a.byteLength; i += 1) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

export function hasDisallowedUrlSyntax(rawUrl: string, parsed: URL): boolean {
  if (parsed.search !== "" || rawUrl.includes("?")) return true;
  const afterOrigin = rawUrl.slice(parsed.origin.length);
  if (afterOrigin.includes("%") || afterOrigin.includes("\\")) return true;
  return false;
}

export function isSafeStaticPath(pathname: string): boolean {
  if (!pathname.startsWith("/") || pathname.includes("\\") || pathname.includes(":")) {
    return false;
  }
  const relative = pathname === "/" ? "index.html" : pathname.slice(1);
  if (relative.length === 0 || relative.endsWith("/")) return false;
  if (relative === "_headers" || relative === "_redirects") return false;
  for (const segment of relative.split("/")) {
    if (segment.length === 0 || segment === "." || segment === ".." || segment.startsWith(".")) {
      return false;
    }
  }
  return true;
}

export function extractEdgePeerIp(request: Request): string {
  const cfIp = request.headers.get("CF-Connecting-IP")?.trim();
  if (cfIp) return cfIp;
  const forwarded = request.headers.get("X-Forwarded-For");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }
  return "127.0.0.1";
}
