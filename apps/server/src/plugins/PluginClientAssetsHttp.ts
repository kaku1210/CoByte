// @effect-diagnostics nodeBuiltinImport:off -- Serves verified static client ESM/WASM assets from active plugin directories.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { requestUrl } from "../requestUrl.ts";
import * as PluginControlPlane from "./PluginControlPlane.ts";

const CLIENT_ASSET_ROUTE_REGEX = /^\/api\/plugins\/([^/]+)\/([^/]+)\/client\/(.+)$/;

const ALLOWED_CLIENT_MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".wasm": "application/wasm",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".otf": "font/otf",
  ".ttf": "font/ttf",
  ".pfb": "application/octet-stream",
  ".bcmap": "application/octet-stream",
  ".icc": "application/octet-stream",
};

const SVG_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

function decodeSegmentSafe(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

export function parsePluginClientAssetRoute(pathname: string): {
  readonly pluginId: string;
  readonly version: string;
  readonly relativeAssetPath: string;
} | null {
  const match = CLIENT_ASSET_ROUTE_REGEX.exec(pathname);
  if (!match) return null;
  const pluginId = decodeSegmentSafe(match[1] ?? "");
  const version = decodeSegmentSafe(match[2] ?? "");
  const relativeAssetPath = decodeSegmentSafe(match[3] ?? "");
  if (!pluginId || !version || !relativeAssetPath) return null;
  return { pluginId, version, relativeAssetPath };
}

export const handlePluginClientAssetRequest = Effect.fn(
  "PluginClientAssetsHttp.handlePluginClientAssetRequest",
)(function* (
  controlPlane: PluginControlPlane.PluginControlPlaneService,
  pathname: string,
): Effect.fn.Return<HttpServerResponse.HttpServerResponse> {
  const parsed = parsePluginClientAssetRoute(pathname);
  if (!parsed) {
    return HttpServerResponse.text("Invalid plugin client asset path.", { status: 400 });
  }

  const resolved = yield* controlPlane.resolveClientAssetFile(parsed);
  if (!resolved.ok) {
    return HttpServerResponse.text(resolved.message, {
      status: resolved.status,
      headers: { "X-Content-Type-Options": "nosniff" },
    });
  }

  const ext = NodePath.extname(resolved.filePath).toLowerCase();
  const contentType = ALLOWED_CLIENT_MIME_BY_EXT[ext];
  if (!contentType) {
    return HttpServerResponse.text(`Unsupported plugin client asset extension "${ext}".`, {
      status: 403,
      headers: { "X-Content-Type-Options": "nosniff" },
    });
  }

  if (!resolved.expectedSha256) {
    return HttpServerResponse.text("Undeclared plugin client asset.", { status: 403 });
  }
  const bytesResult = yield* Effect.tryPromise({
    try: () => NodeFSP.readFile(resolved.filePath),
    catch: () => null,
  }).pipe(Effect.result);

  if (bytesResult._tag === "Failure") {
    return HttpServerResponse.text("Failed reading plugin client asset.", {
      status: 500,
      headers: { "X-Content-Type-Options": "nosniff" },
    });
  }

  if (
    NodeCrypto.createHash("sha256").update(bytesResult.success).digest("hex") !==
    resolved.expectedSha256
  ) {
    return HttpServerResponse.text("Plugin client asset failed integrity verification.", {
      status: 409,
    });
  }
  const headers: Record<string, string> = {
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "private, no-cache",
    ...(ext === ".svg" ? { "Content-Security-Policy": SVG_CSP } : {}),
    ...(resolved.expectedSha256 ? { "X-CoByte-Asset-Sha256": resolved.expectedSha256 } : {}),
  };

  return HttpServerResponse.uint8Array(new Uint8Array(bytesResult.success), {
    status: 200,
    contentType,
    headers,
  });
});

export const routeLayer = HttpRouter.add(
  "GET",
  "/api/plugins/:pluginId/:version/client/*",
  Effect.gen(function* () {
    const controlPlane = yield* PluginControlPlane.PluginControlPlane;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = requestUrl(request);
    if (Option.isNone(url)) {
      return HttpServerResponse.text("Bad Request", { status: 400 });
    }
    return yield* handlePluginClientAssetRequest(controlPlane, url.value.pathname);
  }),
);
