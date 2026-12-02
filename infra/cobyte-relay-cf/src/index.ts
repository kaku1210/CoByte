import { RelayHub, type RelayEnv } from "./relayHub.ts";
import {
  APP_CSP,
  EVENTS_PATH,
  EXCHANGE_PATH,
  FRAME_CSP,
  HEALTHZ_PATH,
  HOST_PATH,
  INTERNAL_PEER_HEADER,
  applyCorsToRecord,
  baseSecurityHeaders,
  emptyResponse,
  extractEdgePeerIp,
  hasDisallowedUrlSyntax,
  isSafeStaticPath,
  matchAllowedOrigin,
  parseAllowedOrigins,
} from "./security.ts";

export { RelayHub };

const HUB_INSTANCE_NAME = "cobyte-relay-v1";

function isStaticFramePath(pathname: string): boolean {
  return (
    pathname === "/module.html" ||
    pathname === "/module" ||
    pathname === "/remote/module.html" ||
    pathname === "/remote/module"
  );
}

async function serveStaticAsset(request: Request, url: URL, env: RelayEnv): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return emptyResponse(405);
  }
  if (!env.ASSETS || !isSafeStaticPath(url.pathname)) {
    return emptyResponse(404);
  }

  const assetResponse = await env.ASSETS.fetch(request);
  if (assetResponse.status === 404) {
    return emptyResponse(404);
  }

  const csp = isStaticFramePath(url.pathname) ? FRAME_CSP : APP_CSP;
  const headers = new Headers(assetResponse.headers);
  const security = baseSecurityHeaders(csp);
  security.forEach((value, key) => {
    headers.set(key, value);
  });
  return new Response(request.method === "HEAD" ? null : assetResponse.body, {
    status: assetResponse.status,
    headers,
  });
}

function forwardToHub(request: Request, env: RelayEnv): Promise<Response> {
  const headers = new Headers(request.headers);
  headers.set(INTERNAL_PEER_HEADER, extractEdgePeerIp(request));
  const forwarded = new Request(request, { headers, signal: request.signal });
  const stub = env.RELAY_HUB.get(env.RELAY_HUB.idFromName(HUB_INSTANCE_NAME));
  return stub.fetch(forwarded);
}

const worker: ExportedHandler<RelayEnv> = {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    if (hasDisallowedUrlSyntax(request.url, url)) {
      return emptyResponse(400);
    }

    if (url.pathname === HEALTHZ_PATH) {
      if (request.method !== "GET") {
        return emptyResponse(405);
      }
      const headers = baseSecurityHeaders(APP_CSP);
      headers.set("Content-Type", "text/plain; charset=utf-8");
      headers.set("X-CoByte-Relay-Impl", "cloudflare-worker");
      return new Response("ok\n", { status: 200, headers });
    }

    if (url.pathname === HOST_PATH) {
      return forwardToHub(request, env);
    }

    if (url.pathname === EXCHANGE_PATH || url.pathname === EVENTS_PATH) {
      if (request.method === "OPTIONS") {
        const allowedOrigins = parseAllowedOrigins(env.ALLOWED_ORIGINS);
        const corsOrigin = matchAllowedOrigin(request, allowedOrigins);
        if (!corsOrigin) {
          return emptyResponse(405);
        }
        const extra: Record<string, string> = {};
        applyCorsToRecord(extra, corsOrigin);
        return emptyResponse(204, extra);
      }
      return forwardToHub(request, env);
    }

    return serveStaticAsset(request, url, env);
  },
};

export default worker;
