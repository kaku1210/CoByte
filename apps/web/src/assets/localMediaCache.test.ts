import { EnvironmentId, ThreadId } from "@cobyte/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  fetchAndCacheRemoteMedia,
  readLocalMediaCacheObjectUrl,
  resetLocalMediaCacheMemoryForTest,
} from "./localMediaCache";
import {
  buildAssetPosterUrl,
  buildAssetThumbnailUrl,
  buildStableAssetCacheKey,
  isLoopbackOriginUrl,
} from "./mediaPreviewUrl";

describe("mediaPreviewUrl", () => {
  it("builds thumbnail and poster URLs only for CoByte /api/assets URLs", () => {
    expect(buildAssetThumbnailUrl("https://t3.didyou.eat/api/assets/tok/photo.png", 480)).toBe(
      "https://t3.didyou.eat/api/assets/tok/photo.png?variant=thumb&w=480",
    );
    expect(buildAssetThumbnailUrl("/api/assets/tok/photo.jpg#hash", 960)).toBe(
      "/api/assets/tok/photo.jpg?variant=thumb&w=960#hash",
    );
    // Preserve animated GIFs and SVGs unchanged.
    expect(buildAssetThumbnailUrl("https://t3.didyou.eat/api/assets/tok/anim.gif", 480)).toBe(
      "https://t3.didyou.eat/api/assets/tok/anim.gif",
    );
    expect(buildAssetThumbnailUrl("https://t3.didyou.eat/api/assets/tok/icon.svg", 480)).toBe(
      "https://t3.didyou.eat/api/assets/tok/icon.svg",
    );
    expect(buildAssetThumbnailUrl("blob:https://t3.didyou.eat/123", 480)).toBe(
      "blob:https://t3.didyou.eat/123",
    );
    expect(buildAssetPosterUrl("https://t3.didyou.eat/api/assets/tok/clip.mp4#t=2")).toBe(
      "https://t3.didyou.eat/api/assets/tok/clip.mp4?variant=poster",
    );
    expect(buildAssetPosterUrl("https://example.com/clip.mp4")).toBeNull();
  });

  it("identifies loopback vs remote origins", () => {
    expect(isLoopbackOriginUrl("http://127.0.0.1:3773/api/assets/tok/a.png")).toBe(true);
    expect(isLoopbackOriginUrl("http://localhost:5173/api/assets/tok/a.png")).toBe(true);
    expect(isLoopbackOriginUrl("https://t3.didyou.eat/api/assets/tok/a.png")).toBe(false);
  });

  it("derives stable cache keys for immutable attachments and revisioned media files", () => {
    const envId = EnvironmentId.make("env-1");
    expect(
      buildStableAssetCacheKey({
        environmentId: envId,
        resource: { _tag: "attachment", attachmentId: "att-1" },
        variant: "thumb-480",
      }),
    ).toBe("env-1|thumb-480|att:att-1");
    expect(
      buildStableAssetCacheKey({
        environmentId: envId,
        resource: { _tag: "media-file", threadId: ThreadId.make("t1"), path: "/a.png" },
        variant: "thumb-960",
        fileRevision: undefined,
      }),
    ).toBeNull();
    expect(
      buildStableAssetCacheKey({
        environmentId: envId,
        resource: { _tag: "media-file", threadId: ThreadId.make("t1"), path: "/a.png" },
        variant: "thumb-960",
        fileRevision: "rev-1",
      }),
    ).toBe("env-1|thumb-960|media:/a.png:rev-1");
  });
});

describe("localMediaCache", () => {
  afterEach(() => {
    resetLocalMediaCacheMemoryForTest();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("stores remote image responses in CacheStorage and reuses them across token rotations", async () => {
    const store = new Map<string, Response>();
    const fakeCache = {
      match: vi.fn(async (req: string | Request) => {
        const key = typeof req === "string" ? req : req.url;
        return store.get(key)?.clone();
      }),
      put: vi.fn(async (req: string | Request, res: Response) => {
        const key = typeof req === "string" ? req : req.url;
        store.set(key, res.clone());
      }),
      keys: vi.fn(async () => Array.from(store.keys(), (url) => new Request(url))),
      delete: vi.fn(async (req: string | Request) =>
        store.delete(typeof req === "string" ? req : req.url),
      ),
    };
    vi.stubGlobal("caches", {
      open: vi.fn(async () => fakeCache),
    });
    const fetchSpy = vi.fn(
      async () =>
        new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 200,
          headers: { "content-type": "image/webp" },
        }),
    );
    vi.stubGlobal("fetch", fetchSpy);
    const createObjectUrl = vi
      .spyOn(URL, "createObjectURL")
      .mockImplementation(() => `blob:cached-${Math.random()}`);
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    const first = await fetchAndCacheRemoteMedia(
      "env-1|thumb-480|att:att-1",
      "https://t3.didyou.eat/api/assets/token-1/photo.png?variant=thumb&w=480",
    );
    expect(first).toMatch(/^blob:cached-/);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Simulate app reload (memory cleared) + rotated signed token URL: CacheStorage serves locally with zero fetch!
    resetLocalMediaCacheMemoryForTest();
    const fromDisk = await readLocalMediaCacheObjectUrl("env-1|thumb-480|att:att-1");
    expect(fromDisk).toMatch(/^blob:cached-/);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(createObjectUrl).toHaveBeenCalledTimes(2);
  });
});
