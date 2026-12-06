// @effect-diagnostics nodeBuiltinImport:off - Uses sharp, ffmpeg child_process, and atomic disk cache writes.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

export type AssetPreviewVariant =
  | { readonly kind: "thumb"; readonly width: 480 | 960 }
  | { readonly kind: "poster"; readonly width: 960 };

export interface ResolvedMediaPreviewFile {
  readonly kind: "file";
  readonly path: string;
  readonly mimeType: "image/webp" | "image/jpeg";
  readonly etag: string;
}

export interface ResolvedMediaPreviewBytes {
  readonly kind: "bytes";
  readonly bytes: Uint8Array;
  readonly mimeType: "image/webp";
  readonly etag: string;
}

export const MIN_THUMBNAIL_SOURCE_BYTES = 64 * 1024;
const MAX_CACHE_BYTES = 256 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 2000;
const PRUNE_MIN_INTERVAL_MS = 5 * 60_000;
const FFMPEG_TIMEOUT_MS = 8_000;
const FFMPEG_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const MAX_CONCURRENT_FFMPEG = 2;

const THUMBNAILABLE_IMAGE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".avif",
  ".tif",
  ".tiff",
  ".heic",
  ".heif",
  ".bmp",
]);

const THUMBNAILABLE_IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/avif",
  "image/tiff",
  "image/heic",
  "image/heif",
  "image/bmp",
]);

const VIDEO_EXTENSIONS = new Set([".mp4", ".m4v", ".mov", ".webm", ".ogv", ".mkv", ".avi"]);

const requireExternal = NodeModule.createRequire(import.meta.url);

type SharpModule = typeof import("sharp");
let sharpLoaderPromise: Promise<SharpModule["default"] | null> | null = null;

function loadSharp(): Promise<SharpModule["default"] | null> {
  if (sharpLoaderPromise === null) {
    sharpLoaderPromise = Promise.resolve()
      .then(() => {
        const mod = requireExternal("sharp") as SharpModule | SharpModule["default"];
        if (typeof mod === "function") return mod;
        return typeof mod?.default === "function" ? mod.default : null;
      })
      .catch(() => null);
  }
  return sharpLoaderPromise;
}

let ffmpegAvailablePromise: Promise<boolean> | null = null;
function isFfmpegAvailable(): Promise<boolean> {
  if (ffmpegAvailablePromise === null) {
    ffmpegAvailablePromise = new Promise<boolean>((resolve) => {
      NodeChildProcess.execFile(
        "ffmpeg",
        ["-version"],
        { timeout: 3_000, windowsHide: true },
        (error) => resolve(error === null),
      );
    });
  }
  return ffmpegAvailablePromise;
}

let activeFfmpegJobs = 0;
const ffmpegWaiters: Array<() => void> = [];

async function withFfmpegSlot<A>(fn: () => Promise<A>): Promise<A> {
  if (activeFfmpegJobs >= MAX_CONCURRENT_FFMPEG) {
    await new Promise<void>((resolve) => {
      ffmpegWaiters.push(resolve);
    });
  }
  activeFfmpegJobs += 1;
  try {
    return await fn();
  } finally {
    activeFfmpegJobs -= 1;
    const next = ffmpegWaiters.shift();
    if (next) next();
  }
}

const inFlight = new Map<string, Promise<ResolvedMediaPreviewFile | null>>();
const lastPruneAtByDir = new Map<string, number>();

export function parseAssetPreviewVariant(
  searchParams: URLSearchParams,
): AssetPreviewVariant | null {
  const variant = searchParams.get("variant");
  if (variant === "thumb") {
    const requestedWidth = Number(searchParams.get("w"));
    const width: 480 | 960 =
      Number.isFinite(requestedWidth) && requestedWidth > 0 && requestedWidth <= 480 ? 480 : 960;
    return { kind: "thumb", width };
  }
  if (variant === "poster") {
    return { kind: "poster", width: 960 };
  }
  return null;
}

export function isThumbnailableImagePath(filePath: string, mimeType?: string): boolean {
  const normalizedMime = mimeType?.split(";", 1)[0]?.trim().toLowerCase();
  if (normalizedMime !== undefined && normalizedMime.length > 0) {
    if (normalizedMime === "image/svg+xml" || normalizedMime === "image/gif") return false;
    if (THUMBNAILABLE_IMAGE_MIME_TYPES.has(normalizedMime)) return true;
  }
  const ext = NodePath.extname(filePath).toLowerCase();
  if (ext === ".svg" || ext === ".gif") return false;
  return THUMBNAILABLE_IMAGE_EXTENSIONS.has(ext);
}

export function isVideoAssetPath(filePath: string, mimeType?: string): boolean {
  const normalizedMime = mimeType?.split(";", 1)[0]?.trim().toLowerCase();
  if (normalizedMime !== undefined && normalizedMime.startsWith("video/")) {
    return true;
  }
  return VIDEO_EXTENSIONS.has(NodePath.extname(filePath).toLowerCase());
}

function sha256Hex(value: string | Uint8Array): string {
  return NodeCrypto.createHash("sha256").update(value).digest("hex");
}

function makeWeakEtag(cacheKey: string): string {
  return `W/"${cacheKey.slice(0, 24)}"`;
}

async function writeAtomic(targetPath: string, bytes: Uint8Array): Promise<void> {
  await NodeFSP.mkdir(NodePath.dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.${process.pid}.${NodeCrypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    await NodeFSP.writeFile(tempPath, bytes);
    await NodeFSP.rename(tempPath, targetPath);
  } catch (error) {
    await NodeFSP.rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

function schedulePruneCacheDir(cacheDir: string, nowMs: number): void {
  const lastPrune = lastPruneAtByDir.get(cacheDir) ?? 0;
  if (nowMs - lastPrune < PRUNE_MIN_INTERVAL_MS) return;
  lastPruneAtByDir.set(cacheDir, nowMs);
  void pruneCacheDir(cacheDir).catch(() => {});
}

async function pruneCacheDir(cacheDir: string): Promise<void> {
  const names = await NodeFSP.readdir(cacheDir).catch(() => [] as string[]);
  if (names.length === 0) return;
  const entries: Array<{ readonly path: string; readonly size: number; readonly mtimeMs: number }> =
    [];
  let totalBytes = 0;
  for (const name of names) {
    if (!name.endsWith(".webp") && !name.endsWith(".jpg")) continue;
    const fullPath = NodePath.join(cacheDir, name);
    const stat = await NodeFSP.stat(fullPath).catch(() => null);
    if (!stat || !stat.isFile()) continue;
    totalBytes += stat.size;
    entries.push({ path: fullPath, size: stat.size, mtimeMs: stat.mtimeMs });
  }
  if (totalBytes <= MAX_CACHE_BYTES && entries.length <= MAX_CACHE_ENTRIES) return;
  entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
  let remainingBytes = totalBytes;
  let remainingCount = entries.length;
  for (const entry of entries) {
    if (remainingBytes <= MAX_CACHE_BYTES * 0.85 && remainingCount <= MAX_CACHE_ENTRIES * 0.85) {
      break;
    }
    await NodeFSP.rm(entry.path, { force: true }).catch(() => {});
    remainingBytes -= entry.size;
    remainingCount -= 1;
  }
}

async function lookupCachedFile(
  cacheDir: string,
  cacheKey: string,
): Promise<ResolvedMediaPreviewFile | null> {
  for (const [ext, mimeType] of [
    [".webp", "image/webp"],
    [".jpg", "image/jpeg"],
  ] as const) {
    const candidate = NodePath.join(cacheDir, `${cacheKey}${ext}`);
    const stat = await NodeFSP.stat(candidate).catch(() => null);
    if (stat && stat.isFile() && stat.size > 0) {
      return { kind: "file", path: candidate, mimeType, etag: makeWeakEtag(cacheKey) };
    }
  }
  return null;
}

const MAX_THUMBNAIL_SOURCE_BYTES = 50 * 1024 * 1024;

async function generateImageThumbnailBuffer(
  source: string | Uint8Array,
  width: 480 | 960,
): Promise<Uint8Array | null> {
  const sharp = await loadSharp();
  if (!sharp) return null;
  try {
    // Pass bytes rather than a path so libvips never retains a file handle lock on Windows.
    const inputBytes = typeof source === "string" ? await NodeFSP.readFile(source) : source;
    const output = await sharp(inputBytes, { failOn: "none", limitInputPixels: 100_000_000 })
      .rotate()
      .resize({
        width,
        height: width,
        fit: "inside",
        withoutEnlargement: true,
      })
      .webp({ quality: 80, effort: 3 })
      .toBuffer();
    return output.byteLength > 0 ? output : null;
  } catch {
    return null;
  }
}

function runFfmpegFrameExtract(
  filePath: string,
  width: number,
  seekSeconds: string,
): Promise<Buffer | null> {
  return new Promise<Buffer | null>((resolve) => {
    const args = [
      "-hide_banner",
      "-loglevel",
      "error",
      "-ss",
      seekSeconds,
      "-i",
      filePath,
      "-frames:v",
      "1",
      "-vf",
      `scale='min(${width},iw)':-2`,
      "-f",
      "image2pipe",
      "-vcodec",
      "mjpeg",
      "-q:v",
      "4",
      "pipe:1",
    ];
    NodeChildProcess.execFile(
      "ffmpeg",
      args,
      {
        encoding: "buffer",
        maxBuffer: FFMPEG_MAX_BUFFER_BYTES,
        timeout: FFMPEG_TIMEOUT_MS,
        windowsHide: true,
      },
      (error, stdout) => {
        if (error || !Buffer.isBuffer(stdout) || stdout.byteLength === 0) {
          resolve(null);
          return;
        }
        resolve(stdout);
      },
    );
  });
}

async function generateVideoPoster(
  filePath: string,
  width: number,
): Promise<{ readonly bytes: Uint8Array; readonly mimeType: "image/webp" | "image/jpeg" } | null> {
  if (!(await isFfmpegAvailable())) return null;
  const jpegBytes = await withFfmpegSlot(async () => {
    const atOffset = await runFfmpegFrameExtract(filePath, width, "0.1");
    if (atOffset !== null) return atOffset;
    return runFfmpegFrameExtract(filePath, width, "0");
  });
  if (jpegBytes === null) return null;

  const sharp = await loadSharp();
  if (sharp) {
    try {
      const webpBytes = await sharp(jpegBytes).webp({ quality: 78, effort: 3 }).toBuffer();
      if (webpBytes.byteLength > 0 && webpBytes.byteLength < jpegBytes.byteLength) {
        return { bytes: webpBytes, mimeType: "image/webp" };
      }
    } catch {
      // Keep the extracted JPEG frame when WebP conversion fails.
    }
  }
  return { bytes: jpegBytes, mimeType: "image/jpeg" };
}

function runDeduplicated(
  dedupeKey: string,
  work: () => Promise<ResolvedMediaPreviewFile | null>,
): Promise<ResolvedMediaPreviewFile | null> {
  const existing = inFlight.get(dedupeKey);
  if (existing) return existing;
  const promise = work().finally(() => {
    if (inFlight.get(dedupeKey) === promise) {
      inFlight.delete(dedupeKey);
    }
  });
  inFlight.set(dedupeKey, promise);
  return promise;
}

export const resolveImageThumbnailFile = Effect.fn("MediaPreviewCache.resolveImageThumbnailFile")(
  function* (input: {
    readonly cacheDir: string;
    readonly filePath: string;
    readonly mimeType?: string;
    readonly width: 480 | 960;
  }): Effect.fn.Return<ResolvedMediaPreviewFile | null> {
    if (!isThumbnailableImagePath(input.filePath, input.mimeType)) return null;
    const nowMs = yield* Clock.currentTimeMillis;
    return yield* Effect.promise(async () => {
      const stat = await NodeFSP.stat(input.filePath).catch(() => null);
      if (
        !stat ||
        !stat.isFile() ||
        stat.size <= MIN_THUMBNAIL_SOURCE_BYTES ||
        stat.size > MAX_THUMBNAIL_SOURCE_BYTES
      ) {
        return null;
      }
      const cacheKey = sha256Hex(
        `thumb|${input.filePath}|${stat.size}|${stat.mtimeMs}|${input.width}`,
      );
      const cached = await lookupCachedFile(input.cacheDir, cacheKey);
      if (cached) return cached;

      return runDeduplicated(`${input.cacheDir}:${cacheKey}`, async () => {
        const hit = await lookupCachedFile(input.cacheDir, cacheKey);
        if (hit) return hit;
        const output = await generateImageThumbnailBuffer(input.filePath, input.width);
        if (!output || output.byteLength >= stat.size) return null;
        const targetPath = NodePath.join(input.cacheDir, `${cacheKey}.webp`);
        await writeAtomic(targetPath, output);
        schedulePruneCacheDir(input.cacheDir, nowMs);
        return {
          kind: "file",
          path: targetPath,
          mimeType: "image/webp",
          etag: makeWeakEtag(cacheKey),
        } satisfies ResolvedMediaPreviewFile;
      });
    });
  },
);

export const resolveImageThumbnailBytes = Effect.fn("MediaPreviewCache.resolveImageThumbnailBytes")(
  function* (input: {
    readonly bytes: Uint8Array;
    readonly mimeType: string;
    readonly width: 480 | 960;
  }): Effect.fn.Return<ResolvedMediaPreviewBytes | null> {
    if (input.bytes.byteLength <= MIN_THUMBNAIL_SOURCE_BYTES) return null;
    if (!isThumbnailableImagePath("", input.mimeType)) return null;
    return yield* Effect.promise(async () => {
      const output = await generateImageThumbnailBuffer(input.bytes, input.width);
      if (!output || output.byteLength >= input.bytes.byteLength) return null;
      return {
        kind: "bytes",
        bytes: output,
        mimeType: "image/webp",
        etag: makeWeakEtag(sha256Hex(output)),
      } satisfies ResolvedMediaPreviewBytes;
    });
  },
);

export const resolveVideoPosterFile = Effect.fn("MediaPreviewCache.resolveVideoPosterFile")(
  function* (input: {
    readonly cacheDir: string;
    readonly filePath: string;
    readonly mimeType?: string;
    readonly width: number;
  }): Effect.fn.Return<ResolvedMediaPreviewFile | null> {
    if (!isVideoAssetPath(input.filePath, input.mimeType)) return null;
    const nowMs = yield* Clock.currentTimeMillis;
    return yield* Effect.promise(async () => {
      const stat = await NodeFSP.stat(input.filePath).catch(() => null);
      if (!stat || !stat.isFile() || stat.size === 0) return null;
      const cacheKey = sha256Hex(
        `poster|${input.filePath}|${stat.size}|${stat.mtimeMs}|${input.width}`,
      );
      const cached = await lookupCachedFile(input.cacheDir, cacheKey);
      if (cached) return cached;

      return runDeduplicated(`${input.cacheDir}:${cacheKey}`, async () => {
        const hit = await lookupCachedFile(input.cacheDir, cacheKey);
        if (hit) return hit;
        const poster = await generateVideoPoster(input.filePath, input.width);
        if (!poster) return null;
        const ext = poster.mimeType === "image/webp" ? ".webp" : ".jpg";
        const targetPath = NodePath.join(input.cacheDir, `${cacheKey}${ext}`);
        await writeAtomic(targetPath, poster.bytes);
        schedulePruneCacheDir(input.cacheDir, nowMs);
        return {
          kind: "file",
          path: targetPath,
          mimeType: poster.mimeType,
          etag: makeWeakEtag(cacheKey),
        } satisfies ResolvedMediaPreviewFile;
      });
    });
  },
);
