// @effect-diagnostics nodeBuiltinImport:off - Pure Node gzip/tar inspection without invoking external tar or npm/pnpm.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import * as Schema from "effect/Schema";

export const DEFAULT_MAX_TAR_ENTRIES = 2_048;
export const DEFAULT_MAX_TAR_TOTAL_BYTES = 128 * 1024 * 1024;
export const DEFAULT_MAX_TAR_FILE_BYTES = 32 * 1024 * 1024;

export class UnsafeTarArchiveError extends Schema.TaggedError<UnsafeTarArchiveError>()(
  "UnsafeTarArchiveError",
  {
    code: Schema.Literals([
      "invalid_gzip",
      "truncated_archive",
      "path_traversal",
      "symlink_rejected",
      "entry_limit_exceeded",
      "size_limit_exceeded",
    ]),
    entryPath: Schema.optionalKey(Schema.String),
    message: Schema.String,
  },
) {}

export interface ExtractedTarEntry {
  readonly path: string;
  readonly bytes: Uint8Array;
}

export interface SafeTarReadOptions {
  readonly maxEntries?: number | undefined;
  readonly maxTotalBytes?: number | undefined;
  readonly maxFileBytes?: number | undefined;
  readonly stripLeadingPackagePrefix?: boolean | undefined;
}

function readNullTerminatedUtf8(buf: Uint8Array, start: number, length: number): string {
  const slice = buf.subarray(start, start + length);
  const zero = slice.indexOf(0);
  const end = zero === -1 ? slice.length : zero;
  return Buffer.from(slice.subarray(0, end)).toString("utf8");
}

function parseOctalNumber(buf: Uint8Array, start: number, length: number): number {
  const raw = readNullTerminatedUtf8(buf, start, length).trim();
  if (!raw) return 0;
  const parsed = Number.parseInt(raw, 8);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function isZeroBlock(buf: Uint8Array, offset: number): boolean {
  const end = Math.min(buf.length, offset + 512);
  for (let i = offset; i < end; i += 1) {
    if (buf[i] !== 0) return false;
  }
  return true;
}

function parsePaxPathOverride(bytes: Uint8Array): string | undefined {
  const text = Buffer.from(bytes).toString("utf8");
  for (const line of text.split("\n")) {
    const spaceIdx = line.indexOf(" ");
    if (spaceIdx < 0) continue;
    const kv = line.slice(spaceIdx + 1);
    if (kv.startsWith("path=")) {
      return kv.slice("path=".length);
    }
  }
  return undefined;
}

export function normalizeSafeTarEntryPath(
  rawPath: string,
  stripLeadingPackagePrefix: boolean,
): string | null {
  if (!rawPath || rawPath.includes("\0") || rawPath.includes("\\")) return null;
  if (rawPath.startsWith("/") || /^[a-zA-Z]:/.test(rawPath)) return null;

  let normalized = rawPath.replace(/^\.\//u, "").replace(/\/+$/u, "");
  if (stripLeadingPackagePrefix && normalized.startsWith("package/")) {
    normalized = normalized.slice("package/".length);
  }
  if (!normalized || normalized === ".") return "";
  const segments = normalized.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
    return null;
  }
  return normalized;
}

/**
 * Safely unpacks a `.tgz` buffer into memory with strict path-traversal, symlink/hardlink,
 * entry-count, and uncompressed byte-size caps.
 */
export function readSafeTarGzEntries(
  tgzBytes: Uint8Array,
  options?: SafeTarReadOptions,
): ReadonlyArray<ExtractedTarEntry> {
  const maxEntries = options?.maxEntries ?? DEFAULT_MAX_TAR_ENTRIES;
  const maxTotalBytes = options?.maxTotalBytes ?? DEFAULT_MAX_TAR_TOTAL_BYTES;
  const maxFileBytes = options?.maxFileBytes ?? DEFAULT_MAX_TAR_FILE_BYTES;
  const stripPackagePrefix = options?.stripLeadingPackagePrefix ?? true;

  let tar: Uint8Array;
  try {
    tar = NodeZlib.gunzipSync(tgzBytes, { maxOutputLength: maxTotalBytes + 2 * 1024 * 1024 });
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException | null)?.code;
    if (code === "ERR_BUFFER_TOO_LARGE") {
      throw new UnsafeTarArchiveError({
        code: "size_limit_exceeded",
        message: `Uncompressed plugin archive exceeds ${maxTotalBytes} byte limit.`,
      });
    }
    throw new UnsafeTarArchiveError({
      code: "invalid_gzip",
      message: `Invalid gzip plugin archive: ${cause instanceof Error ? cause.message : String(cause)}`,
    });
  }

  const entries: ExtractedTarEntry[] = [];
  let offset = 0;
  let totalBytes = 0;
  let pendingPaxPath: string | undefined;
  let pendingLongName: string | undefined;

  while (offset + 512 <= tar.length) {
    if (isZeroBlock(tar, offset)) break;

    const name = readNullTerminatedUtf8(tar, offset, 100);
    const size = parseOctalNumber(tar, offset + 124, 12);
    const typeFlag = String.fromCharCode(tar[offset + 156] ?? 0);
    const prefix = readNullTerminatedUtf8(tar, offset + 345, 155);
    const rawHeaderPath = prefix ? `${prefix}/${name}` : name;
    const entryPath = pendingPaxPath ?? pendingLongName ?? rawHeaderPath;
    pendingPaxPath = undefined;
    pendingLongName = undefined;

    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > tar.length) {
      throw new UnsafeTarArchiveError({
        code: "truncated_archive",
        entryPath,
        message: `Truncated tar entry "${entryPath}".`,
      });
    }
    const payload = tar.subarray(dataStart, dataEnd);
    const paddedSize = Math.ceil(size / 512) * 512;
    offset = dataStart + paddedSize;

    // Handle PAX extended header ('x') and GNU longname ('L')
    if (typeFlag === "x") {
      pendingPaxPath = parsePaxPathOverride(payload);
      continue;
    }
    if (typeFlag === "g") {
      continue;
    }
    if (typeFlag === "L") {
      pendingLongName = readNullTerminatedUtf8(payload, 0, payload.length);
      continue;
    }

    // Reject symlinks ('2') and hardlinks ('1') outright.
    if (typeFlag === "1" || typeFlag === "2") {
      throw new UnsafeTarArchiveError({
        code: "symlink_rejected",
        entryPath,
        message: `Tar entry "${entryPath}" uses forbidden link type '${typeFlag}'.`,
      });
    }

    const safeRel = normalizeSafeTarEntryPath(entryPath, stripPackagePrefix);
    if (safeRel === null) {
      throw new UnsafeTarArchiveError({
        code: "path_traversal",
        entryPath,
        message: `Tar entry "${entryPath}" attempts path traversal or absolute path escape.`,
      });
    }

    // Directories ('5') are allowed after path safety check; files ('0' or '\0') are collected.
    if (typeFlag === "5" || safeRel === "") {
      continue;
    }
    if (typeFlag !== "0" && typeFlag !== "\0") {
      throw new UnsafeTarArchiveError({
        code: "symlink_rejected",
        entryPath,
        message: `Unsupported tar entry type '${typeFlag}' for "${entryPath}".`,
      });
    }

    if (entries.length + 1 > maxEntries) {
      throw new UnsafeTarArchiveError({
        code: "entry_limit_exceeded",
        entryPath: safeRel,
        message: `Plugin archive exceeds maximum entry count (${maxEntries}).`,
      });
    }
    if (size > maxFileBytes) {
      throw new UnsafeTarArchiveError({
        code: "size_limit_exceeded",
        entryPath: safeRel,
        message: `Plugin archive entry "${safeRel}" (${size} B) exceeds single-file cap (${maxFileBytes} B).`,
      });
    }
    totalBytes += size;
    if (totalBytes > maxTotalBytes) {
      throw new UnsafeTarArchiveError({
        code: "size_limit_exceeded",
        entryPath: safeRel,
        message: `Plugin archive total uncompressed bytes (${totalBytes} B) exceeds cap (${maxTotalBytes} B).`,
      });
    }

    entries.push({
      path: safeRel,
      bytes: Uint8Array.from(payload),
    });
  }

  return entries;
}

/**
 * Extracts validated tar entries onto disk under `targetDir`, verifying every resolved path
 * remains strictly contained inside `targetDir`.
 */
export function writeSafeTarEntriesToDir(
  entries: ReadonlyArray<ExtractedTarEntry>,
  targetDir: string,
): void {
  const resolvedRoot = NodePath.resolve(targetDir);
  NodeFS.mkdirSync(resolvedRoot, { recursive: true });
  for (const entry of entries) {
    const destination = NodePath.resolve(resolvedRoot, ...entry.path.split("/"));
    const relative = NodePath.relative(resolvedRoot, destination);
    if (relative.startsWith("..") || NodePath.isAbsolute(relative)) {
      throw new UnsafeTarArchiveError({
        code: "path_traversal",
        entryPath: entry.path,
        message: `Resolved extraction path "${destination}" escapes "${resolvedRoot}".`,
      });
    }
    NodeFS.mkdirSync(NodePath.dirname(destination), { recursive: true });
    NodeFS.writeFileSync(destination, entry.bytes);
  }
}

/**
 * Builds a minimal deterministic POSIX ustar `.tgz` buffer (useful for packaging and tests).
 */
export function createTarGzArchive(
  files: ReadonlyArray<{
    readonly path: string;
    readonly content: string | Uint8Array;
    readonly typeFlag?: "0" | "1" | "2" | undefined;
    readonly linkName?: string | undefined;
  }>,
): Uint8Array {
  const blocks: Buffer[] = [];
  for (const file of files) {
    const body =
      typeof file.content === "string"
        ? Buffer.from(file.content, "utf8")
        : Buffer.from(file.content);
    const header = Buffer.alloc(512, 0);
    header.write(file.path.slice(0, 100), 0, "utf8");
    header.write("0000644\0", 100, "ascii");
    header.write("0000000\0", 108, "ascii");
    header.write("0000000\0", 116, "ascii");
    header.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124, "ascii");
    header.write(`${Math.floor(1700000000).toString(8).padStart(11, "0")}\0`, 136, "ascii");
    header.fill(0x20, 148, 156); // checksum placeholder spaces
    header.write(file.typeFlag ?? "0", 156, "ascii");
    if (file.linkName) {
      header.write(file.linkName.slice(0, 100), 157, "utf8");
    }
    header.write("ustar\0", 257, "ascii");
    header.write("00", 263, "ascii");

    let checksum = 0;
    for (let i = 0; i < 512; i += 1) {
      checksum += header[i] ?? 0;
    }
    header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
    blocks.push(header);

    if (body.length > 0) {
      blocks.push(body);
      const remainder = body.length % 512;
      if (remainder !== 0) {
        blocks.push(Buffer.alloc(512 - remainder, 0));
      }
    }
  }
  blocks.push(Buffer.alloc(1024, 0)); // EOF two zero blocks
  return NodeZlib.gzipSync(Buffer.concat(blocks));
}
