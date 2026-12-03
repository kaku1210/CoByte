import { useEffect, useState } from "react";

const REMOTE_MEDIA_CACHE_NAME = "cobyte-remote-media-v1";
const SYNTHETIC_CACHE_ORIGIN = "https://cobyte-local-cache.invalid/v1/";
const MAX_CACHEABLE_BYTES = 10 * 1024 * 1024;
const MAX_STORED_ENTRIES = 300;
const MAX_STORED_BYTES = 120 * 1024 * 1024;
const MAX_MEMORY_OBJECT_URLS = 250;
const PRUNE_EVERY_WRITES = 25;

const memoryObjectUrls = new Map<string, string>();
const inFlightFetches = new Map<string, Promise<string | null>>();
let writesSincePrune = 0;

function syntheticCacheUrl(cacheKey: string): string {
  return `${SYNTHETIC_CACHE_ORIGIN}${encodeURIComponent(cacheKey)}`;
}

function getCacheStorage(): CacheStorage | null {
  try {
    return typeof globalThis !== "undefined" && "caches" in globalThis && globalThis.caches
      ? globalThis.caches
      : null;
  } catch {
    return null;
  }
}

function rememberMemoryObjectUrl(cacheKey: string, objectUrl: string): string {
  const existing = memoryObjectUrls.get(cacheKey);
  if (existing && existing !== objectUrl) {
    URL.revokeObjectURL(existing);
  }
  memoryObjectUrls.delete(cacheKey);
  memoryObjectUrls.set(cacheKey, objectUrl);
  while (memoryObjectUrls.size > MAX_MEMORY_OBJECT_URLS) {
    const oldest = memoryObjectUrls.entries().next().value as [string, string] | undefined;
    if (!oldest) break;
    memoryObjectUrls.delete(oldest[0]);
    URL.revokeObjectURL(oldest[1]);
  }
  return objectUrl;
}

async function pruneRemoteMediaCache(cache: Cache): Promise<void> {
  const requests = await cache.keys();
  if (requests.length <= MAX_STORED_ENTRIES) {
    let totalBytes = 0;
    const entries: Array<{
      readonly request: Request;
      readonly cachedAt: number;
      readonly size: number;
    }> = [];
    for (const req of requests) {
      const res = await cache.match(req);
      if (!res) continue;
      const size = Number(res.headers.get("x-cobyte-size") ?? 0) || 0;
      const cachedAt = Number(res.headers.get("x-cobyte-cached-at") ?? 0) || 0;
      totalBytes += size;
      entries.push({ request: req, cachedAt, size });
    }
    if (totalBytes <= MAX_STORED_BYTES) return;
    entries.sort((a, b) => a.cachedAt - b.cachedAt);
    for (const entry of entries) {
      if (totalBytes <= MAX_STORED_BYTES * 0.85) break;
      await cache.delete(entry.request);
      totalBytes -= entry.size;
    }
    return;
  }

  const entries: Array<{
    readonly request: Request;
    readonly cachedAt: number;
    readonly size: number;
  }> = [];
  let totalBytes = 0;
  for (const req of requests) {
    const res = await cache.match(req);
    const size = Number(res?.headers.get("x-cobyte-size") ?? 0) || 0;
    const cachedAt = Number(res?.headers.get("x-cobyte-cached-at") ?? 0) || 0;
    totalBytes += size;
    entries.push({ request: req, cachedAt, size });
  }
  entries.sort((a, b) => a.cachedAt - b.cachedAt);
  let remainingCount = entries.length;
  for (const entry of entries) {
    if (remainingCount <= MAX_STORED_ENTRIES * 0.85 && totalBytes <= MAX_STORED_BYTES * 0.85) {
      break;
    }
    await cache.delete(entry.request);
    remainingCount -= 1;
    totalBytes -= entry.size;
  }
}

export async function readLocalMediaCacheObjectUrl(cacheKey: string): Promise<string | null> {
  const inMem = memoryObjectUrls.get(cacheKey);
  if (inMem) {
    memoryObjectUrls.delete(cacheKey);
    memoryObjectUrls.set(cacheKey, inMem);
    return inMem;
  }
  const storage = getCacheStorage();
  if (!storage) return null;
  try {
    const cache = await storage.open(REMOTE_MEDIA_CACHE_NAME);
    const matched = await cache.match(syntheticCacheUrl(cacheKey));
    if (!matched) return null;
    const blob = await matched.blob();
    if (blob.size === 0) return null;
    return rememberMemoryObjectUrl(cacheKey, URL.createObjectURL(blob));
  } catch {
    return null;
  }
}

export async function fetchAndCacheRemoteMedia(
  cacheKey: string,
  remoteUrl: string,
): Promise<string | null> {
  const existing = memoryObjectUrls.get(cacheKey);
  if (existing) return existing;
  const pending = inFlightFetches.get(cacheKey);
  if (pending) return pending;

  const task = (async (): Promise<string | null> => {
    const cachedUrl = await readLocalMediaCacheObjectUrl(cacheKey);
    if (cachedUrl) return cachedUrl;

    const response = await fetch(remoteUrl, { credentials: "omit" });
    if (!response.ok) return null;
    const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.trim() ?? "";
    if (!contentType.toLowerCase().startsWith("image/")) return null;
    const declaredLength = Number(response.headers.get("content-length"));
    if (Number.isFinite(declaredLength) && declaredLength > MAX_CACHEABLE_BYTES) return null;

    const blob = await response.blob();
    if (blob.size === 0 || blob.size > MAX_CACHEABLE_BYTES) return null;

    const storage = getCacheStorage();
    if (storage) {
      try {
        const cache = await storage.open(REMOTE_MEDIA_CACHE_NAME);
        const storedResponse = new Response(blob, {
          status: 200,
          headers: {
            "content-type": contentType,
            "x-cobyte-cached-at": String(Date.now()),
            "x-cobyte-size": String(blob.size),
          },
        });
        await cache.put(syntheticCacheUrl(cacheKey), storedResponse);
        writesSincePrune += 1;
        if (writesSincePrune >= PRUNE_EVERY_WRITES) {
          writesSincePrune = 0;
          void pruneRemoteMediaCache(cache).catch(() => {});
        }
      } catch {
        // Quota or private-mode CacheStorage errors must not break rendering.
      }
    }
    return rememberMemoryObjectUrl(cacheKey, URL.createObjectURL(blob));
  })()
    .catch(() => null)
    .finally(() => {
      if (inFlightFetches.get(cacheKey) === task) {
        inFlightFetches.delete(cacheKey);
      }
    });

  inFlightFetches.set(cacheKey, task);
  return task;
}

export function resetLocalMediaCacheMemoryForTest(): void {
  for (const url of memoryObjectUrls.values()) {
    URL.revokeObjectURL(url);
  }
  memoryObjectUrls.clear();
  inFlightFetches.clear();
  writesSincePrune = 0;
}

/**
 * Resolves a remote media preview through the persistent local CacheStorage layer so
 * received images and video posters render offline/instantly even after signed URL tokens rotate.
 * Loopback/local environments bypass this hook and use their direct URL with zero overhead.
 */
export function useCachedRemoteMediaUrl(input: {
  readonly enabled: boolean;
  readonly cacheKey: string | null;
  readonly remoteUrl: string | null;
  /** When true (video posters), returns null on 404/failure instead of falling back to the raw URL. */
  readonly failClosed?: boolean;
}): { readonly url: string | null; readonly failed: boolean } {
  const { enabled, cacheKey, remoteUrl, failClosed = false } = input;
  const active = enabled && cacheKey !== null;
  const memoryHit = active ? (memoryObjectUrls.get(cacheKey) ?? null) : null;
  const [resolved, setResolved] = useState<{
    readonly key: string;
    readonly url: string | null;
    readonly failed: boolean;
  } | null>(null);

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- syncs with async browser CacheStorage and network fetch for remote media previews
  useEffect(() => {
    if (!active || memoryHit !== null) return;
    let cancelled = false;
    const key = cacheKey;
    void (async () => {
      const cached = await readLocalMediaCacheObjectUrl(key);
      if (cancelled) return;
      if (cached !== null) {
        setResolved({ key, url: cached, failed: false });
        return;
      }
      if (remoteUrl === null) return;
      const fetched = await fetchAndCacheRemoteMedia(key, remoteUrl);
      if (cancelled) return;
      if (fetched !== null) {
        setResolved({ key, url: fetched, failed: false });
      } else {
        setResolved({ key, url: failClosed ? null : remoteUrl, failed: failClosed });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [active, cacheKey, failClosed, memoryHit, remoteUrl]);

  if (!active) {
    return { url: remoteUrl, failed: false };
  }
  if (memoryHit !== null) {
    return { url: memoryHit, failed: false };
  }
  if (resolved !== null && resolved.key === cacheKey) {
    return { url: resolved.url, failed: resolved.failed };
  }
  // Wait for local cache lookup before issuing a redundant uncached image request on remote hosts.
  return { url: null, failed: false };
}
