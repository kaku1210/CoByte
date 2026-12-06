// @effect-diagnostics nodeBuiltinImport:off -- A single-executable server resolves sharp via createRequire.
import * as NodeModule from "node:module";
import { base64url } from "@cobyte/surface-bridge/remote";

const requireExternal = NodeModule.createRequire(import.meta.url);
export interface ThumbnailCache {
  read(revision: string): Promise<Uint8Array | undefined>;
  write(revision: string, bytes: Uint8Array): Promise<void>;
}

export interface MediaSource {
  bytes: Blob | Uint8Array;
  mimeType: string;
  revision?: string;
}
let decoding = 0;
const CHUNK_BYTES = 64 * 1024;
const THUMB_BYTES = 40 * 1024;

/** Cap admitted decodes before reading any attachment. libvips performs decoding on its native pool. */
export async function readRemoteMedia(
  op: "media.thumb" | "media.chunk",
  index: unknown,
  load: () => Promise<MediaSource>,
  signal: AbortSignal,
  cache?: ThumbnailCache,
) {
  if (
    typeof index !== "number" ||
    !Number.isSafeInteger(index) ||
    index < 0 ||
    (op === "media.thumb" && index !== 0)
  )
    throw new Error("Invalid media chunk");
  if (op === "media.thumb" && decoding >= 2) throw new Error("Thumbnail queue busy");
  if (op === "media.thumb") decoding++;
  try {
    signal.throwIfAborted();
    const { bytes, mimeType, revision } = await load();
    signal.throwIfAborted();
    if (op === "media.chunk") {
      const length = bytes instanceof Blob ? bytes.size : bytes.byteLength;
      const total = Math.ceil(length / CHUNK_BYTES);
      if (index >= total) throw new Error("Chunk outside attachment");
      const start = index * CHUNK_BYTES;
      const end = start + CHUNK_BYTES;
      const chunk =
        bytes instanceof Blob
          ? await bytes.slice(start, end).arrayBuffer()
          : bytes.subarray(start, end);
      signal.throwIfAborted();
      return {
        index,
        total,
        mimeType,
        data: base64url(chunk),
      };
    }
    if (
      !/^image\/(?:jpeg|png|webp|gif|avif)$/u.test(mimeType) ||
      (bytes instanceof Blob ? bytes.size : bytes.byteLength) > 16 * 1024 * 1024
    )
      throw new Error("Unsupported thumbnail source");
    const envelope = (thumb: Uint8Array) => ({
      index: 0,
      total: 1,
      mimeType: "image/webp",
      data: base64url(thumb),
    });
    if (revision && cache) {
      const cached = await cache.read(revision);
      if (cached) return envelope(cached);
    }
    const sharpMod = requireExternal("sharp") as
      | typeof import("sharp")
      | (typeof import("sharp"))["default"];
    const sharp = typeof sharpMod === "function" ? sharpMod : sharpMod.default;
    const source = bytes instanceof Blob ? new Uint8Array(await bytes.arrayBuffer()) : bytes;
    for (const quality of [74, 48, 26]) {
      signal.throwIfAborted();
      const thumb = await sharp(source, { limitInputPixels: 20_000_000, pages: 1 })
        .rotate()
        .resize({ width: 360, height: 360, fit: "inside", withoutEnlargement: true })
        .webp({ quality })
        .toBuffer();
      if (thumb.length <= THUMB_BYTES) {
        signal.throwIfAborted();
        if (revision && cache) await cache.write(revision, thumb);
        return envelope(thumb);
      }
    }
    throw new Error("Thumbnail exceeds size budget");
  } finally {
    if (op === "media.thumb") decoding--;
  }
}
