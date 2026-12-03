// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  isThumbnailableImagePath,
  isVideoAssetPath,
  MIN_THUMBNAIL_SOURCE_BYTES,
  parseAssetPreviewVariant,
  resolveImageThumbnailBytes,
  resolveImageThumbnailFile,
} from "./MediaPreviewCache.ts";

describe("MediaPreviewCache", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });

  it("parses and clamps preview variants safely", () => {
    expect(parseAssetPreviewVariant(new URLSearchParams("variant=thumb"))).toEqual({
      kind: "thumb",
      width: 960,
    });
    expect(parseAssetPreviewVariant(new URLSearchParams("variant=thumb&w=320"))).toEqual({
      kind: "thumb",
      width: 480,
    });
    expect(parseAssetPreviewVariant(new URLSearchParams("variant=thumb&w=4000"))).toEqual({
      kind: "thumb",
      width: 960,
    });
    expect(parseAssetPreviewVariant(new URLSearchParams("variant=poster"))).toEqual({
      kind: "poster",
      width: 960,
    });
    expect(parseAssetPreviewVariant(new URLSearchParams("variant=other"))).toBeNull();
    expect(parseAssetPreviewVariant(new URLSearchParams(""))).toBeNull();
  });

  it("filters raster image and video types while excluding animated GIFs and SVGs", () => {
    expect(isThumbnailableImagePath("/a/photo.png")).toBe(true);
    expect(isThumbnailableImagePath("/a/photo.JPG")).toBe(true);
    expect(isThumbnailableImagePath("/a/icon.svg", "image/svg+xml")).toBe(false);
    expect(isThumbnailableImagePath("/a/anim.gif", "image/gif")).toBe(false);
    expect(isVideoAssetPath("/a/clip.mp4")).toBe(true);
    expect(isVideoAssetPath("/a/upload.bin", "video/webm")).toBe(true);
    expect(isVideoAssetPath("/a/photo.png", "image/png")).toBe(false);
  });

  effectIt.effect(
    "generates and caches WebP thumbnails for large raster images and skips small ones",
    () =>
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cobyte-preview-cache-")),
        );
        tempDirs.push(dir);
        const cacheDir = NodePath.join(dir, "cache");

        // Generate a large noisy PNG guaranteed to exceed MIN_THUMBNAIL_SOURCE_BYTES.
        const width = 1600;
        const height = 1000;
        const pixels = Buffer.alloc(width * height * 3);
        for (let i = 0; i < pixels.length; i += 3) {
          pixels[i] = (i * 17) & 0xff;
          pixels[i + 1] = ((i / 3) * 31) & 0xff;
          pixels[i + 2] = ((i / 3) * 53) & 0xff;
        }
        const largePngPath = NodePath.join(dir, "large.png");
        const largePng = yield* Effect.promise(() =>
          sharp(pixels, { raw: { width, height, channels: 3 } })
            .png({ compressionLevel: 0 })
            .toBuffer(),
        );
        expect(largePng.byteLength).toBeGreaterThan(MIN_THUMBNAIL_SOURCE_BYTES);
        yield* Effect.promise(() => NodeFSP.writeFile(largePngPath, largePng));

        const first = yield* resolveImageThumbnailFile({
          cacheDir,
          filePath: largePngPath,
          mimeType: "image/png",
          width: 480,
        });
        expect(first).not.toBeNull();
        expect(first!.mimeType).toBe("image/webp");
        const thumbStat = yield* Effect.promise(() => NodeFSP.stat(first!.path));
        expect(thumbStat.size).toBeGreaterThan(0);
        expect(thumbStat.size).toBeLessThan(largePng.byteLength);

        const thumbMeta = yield* Effect.promise(async () =>
          sharp(await NodeFSP.readFile(first!.path)).metadata(),
        );
        expect(thumbMeta.width).toBeLessThanOrEqual(480);

        // Second call returns the same cached file path & ETag.
        const second = yield* resolveImageThumbnailFile({
          cacheDir,
          filePath: largePngPath,
          mimeType: "image/png",
          width: 480,
        });
        expect(second).toEqual(first);

        // Bytes helper also downscales large in-memory PNGs.
        const bytesResult = yield* resolveImageThumbnailBytes({
          bytes: largePng,
          mimeType: "image/png",
          width: 480,
        });
        expect(bytesResult).not.toBeNull();
        expect(bytesResult!.bytes.byteLength).toBeLessThan(largePng.byteLength);

        // Small images bypass thumbnailing.
        const smallPath = NodePath.join(dir, "tiny.png");
        const tinyPng = yield* Effect.promise(() =>
          sharp({
            create: { width: 32, height: 32, channels: 3, background: { r: 20, g: 30, b: 40 } },
          })
            .png()
            .toBuffer(),
        );
        yield* Effect.promise(() => NodeFSP.writeFile(smallPath, tinyPng));
        const skipped = yield* resolveImageThumbnailFile({
          cacheDir,
          filePath: smallPath,
          mimeType: "image/png",
          width: 480,
        });
        expect(skipped).toBeNull();
      }),
  );
});
