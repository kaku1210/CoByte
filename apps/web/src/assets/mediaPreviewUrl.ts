import type { AssetResource, EnvironmentId } from "@cobyte/contracts";

const ASSET_PATH_PREFIX = "/api/assets/";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const NON_THUMBNAILABLE_PATH_SUFFIX = /\.(?:svg|gif)$/i;

export function isLoopbackOriginUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url, "http://127.0.0.1");
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return true;
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function isCoByteAssetUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  if (url.startsWith("blob:") || url.startsWith("data:")) return false;
  try {
    const parsed = new URL(url, "http://127.0.0.1");
    return parsed.pathname.startsWith(ASSET_PATH_PREFIX);
  } catch {
    return false;
  }
}

export function buildAssetThumbnailUrl(url: string, width: 480 | 960 = 960): string {
  if (!isCoByteAssetUrl(url)) return url;
  try {
    const isAbsolute = /^https?:\/\//i.test(url);
    const parsed = new URL(url, "http://127.0.0.1");
    if (NON_THUMBNAILABLE_PATH_SUFFIX.test(parsed.pathname)) return url;
    parsed.searchParams.set("variant", "thumb");
    parsed.searchParams.set("w", String(width));
    return isAbsolute ? parsed.toString() : `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return url;
  }
}

export function buildAssetPosterUrl(url: string | null | undefined): string | null {
  if (!url || !isCoByteAssetUrl(url)) return null;
  try {
    const isAbsolute = /^https?:\/\//i.test(url);
    const parsed = new URL(url, "http://127.0.0.1");
    parsed.hash = "";
    parsed.searchParams.set("variant", "poster");
    return isAbsolute ? parsed.toString() : `${parsed.pathname}${parsed.search}`;
  } catch {
    return null;
  }
}

export function buildStableAssetCacheKey(input: {
  readonly environmentId: EnvironmentId | null;
  readonly resource: AssetResource | null;
  readonly variant: "thumb-480" | "thumb-960" | "poster";
  readonly fileRevision?: string | null | undefined;
}): string | null {
  const { environmentId, resource, variant, fileRevision } = input;
  if (environmentId === null || resource === null) return null;
  let identity: string | null = null;
  switch (resource._tag) {
    case "attachment":
      identity = `att:${resource.attachmentId}`;
      break;
    case "tool-output-image":
      identity = `tool:${resource.threadId}:${resource.itemId}:${resource.index}`;
      break;
    case "media-file":
      if (fileRevision) identity = `media:${resource.path}:${fileRevision}`;
      break;
    case "workspace-file":
      if (fileRevision) identity = `ws:${resource.threadId}:${resource.path}:${fileRevision}`;
      break;
    default:
      identity = null;
  }
  if (identity === null) return null;
  return `${environmentId}|${variant}|${identity}`;
}
