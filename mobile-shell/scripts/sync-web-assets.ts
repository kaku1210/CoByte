// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - Standalone shell build script.
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { buildManifest, MANIFEST_FILE_NAME } from "./assetManifest.ts";

const shellRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = resolve(process.argv[2] ?? join(shellRoot, "..", "apps", "remote", "dist"));
const target = join(shellRoot, "www");

if (!existsSync(join(source, "index.html"))) {
  console.error(`apps/remote build output not found at ${source}. Run the remote build first.`);
  process.exit(1);
}

rmSync(target, { recursive: true, force: true });
mkdirSync(target, { recursive: true });
cpSync(source, target, { recursive: true });

// Cloudflare/GitHub Pages hosting metadata has no meaning inside the app bundle.
for (const hostingFile of ["_headers", ".nojekyll"]) {
  rmSync(join(target, hostingFile), { force: true });
}

const manifest = buildManifest(target);
writeFileSync(join(target, MANIFEST_FILE_NAME), `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`Locked ${manifest.files.length} files, rootDigest=${manifest.rootDigest}`);
