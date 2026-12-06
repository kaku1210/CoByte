// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - Standalone shell build script.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { buildManifest, MANIFEST_FILE_NAME } from "./assetManifest.ts";

const shellRoot = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const source = NodePath.resolve(
  process.argv[2] ?? NodePath.join(shellRoot, "..", "apps", "remote", "dist"),
);
const target = NodePath.join(shellRoot, "www");

if (!NodeFS.existsSync(NodePath.join(source, "index.html"))) {
  console.error(`apps/remote build output not found at ${source}. Run the remote build first.`);
  process.exit(1);
}

NodeFS.rmSync(target, { recursive: true, force: true });
NodeFS.mkdirSync(target, { recursive: true });
NodeFS.cpSync(source, target, { recursive: true });

// Cloudflare/GitHub Pages hosting metadata has no meaning inside the app bundle.
for (const hostingFile of ["_headers", ".nojekyll"]) {
  NodeFS.rmSync(NodePath.join(target, hostingFile), { force: true });
}

const manifest = buildManifest(target);
NodeFS.writeFileSync(
  NodePath.join(target, MANIFEST_FILE_NAME),
  `${JSON.stringify(manifest, null, 2)}\n`,
);
console.log(`Locked ${manifest.files.length} files, rootDigest=${manifest.rootDigest}`);
