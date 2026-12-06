// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - Standalone shell verification script.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { MANIFEST_FILE_NAME, verifyManifest, type AssetManifest } from "./assetManifest.ts";

const shellRoot = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const root = NodePath.resolve(process.argv[2] ?? NodePath.join(shellRoot, "www"));
const pinned = process.argv[3] || undefined;
const allowExtra = process.argv[4] === "--allow-extra";

const manifest = JSON.parse(
  NodeFS.readFileSync(NodePath.join(root, MANIFEST_FILE_NAME), "utf8"),
) as AssetManifest;
const mismatches = verifyManifest(root, manifest, pinned, allowExtra);
if (mismatches.length > 0) {
  for (const mismatch of mismatches) console.error(`${mismatch.reason}: ${mismatch.path}`);
  process.exit(1);
}
console.log(`Verified ${manifest.files.length} files, rootDigest=${manifest.rootDigest}`);
