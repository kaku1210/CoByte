import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export const MANIFEST_FILE_NAME = "asset-manifest.json";

export interface AssetEntry {
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
}

export interface AssetManifest {
  readonly version: 1;
  readonly files: readonly AssetEntry[];
  /** SHA-256 over the canonical `path\0sha256
` lines; pinned into the native Info.plist. */
  readonly rootDigest: string;
}

export function sha256Hex(data: Uint8Array | string): string {
  return NodeCrypto.createHash("sha256").update(data).digest("hex");
}

/** Digest the shell pins natively; any added, removed or altered file changes it. */
export function computeRootDigest(files: readonly AssetEntry[]): string {
  const canonical = files
    .map(
      (file) => `${file.path}\0${file.sha256}
`,
    )
    .join("");
  return sha256Hex(canonical);
}

function listFiles(root: string, dir = root): string[] {
  const names = NodeFS.readdirSync(dir).toSorted();
  return names.flatMap((name) => {
    const full = NodePath.join(dir, name);
    return NodeFS.statSync(full).isDirectory() ? listFiles(root, full) : [full];
  });
}

/** Hash every file under `root` (except the manifest itself) in a stable, POSIX-path order. */
export function buildManifest(root: string): AssetManifest {
  const files = listFiles(root)
    .map((full) => NodePath.relative(root, full).split(NodePath.sep).join("/"))
    .filter((path) => path !== MANIFEST_FILE_NAME)
    .toSorted()
    .map((path): AssetEntry => {
      const bytes = NodeFS.readFileSync(NodePath.join(root, path));
      return { path, size: bytes.length, sha256: sha256Hex(bytes) };
    });
  return { version: 1, files, rootDigest: computeRootDigest(files) };
}

export interface ManifestMismatch {
  readonly path: string;
  readonly reason: "missing" | "modified" | "unexpected" | "digest";
}

/**
 * Compare `root` with a manifest and an optional pinned root digest. Empty result means intact.
 * `allowExtra` tolerates files Capacitor adds when syncing (capacitor.config.json, cordova.js).
 */
export function verifyManifest(
  root: string,
  manifest: AssetManifest,
  pinnedRootDigest?: string,
  allowExtra = false,
): ManifestMismatch[] {
  const mismatches: ManifestMismatch[] = [];
  if (computeRootDigest(manifest.files) !== manifest.rootDigest) {
    mismatches.push({ path: MANIFEST_FILE_NAME, reason: "digest" });
  }
  if (pinnedRootDigest !== undefined && pinnedRootDigest !== manifest.rootDigest) {
    mismatches.push({ path: MANIFEST_FILE_NAME, reason: "digest" });
  }
  const actual = new Map(buildManifest(root).files.map((file) => [file.path, file.sha256]));
  for (const file of manifest.files) {
    const hash = actual.get(file.path);
    if (hash === undefined) mismatches.push({ path: file.path, reason: "missing" });
    else if (hash !== file.sha256) mismatches.push({ path: file.path, reason: "modified" });
    actual.delete(file.path);
  }
  if (!allowExtra)
    for (const path of actual.keys()) mismatches.push({ path, reason: "unexpected" });
  return mismatches;
}
