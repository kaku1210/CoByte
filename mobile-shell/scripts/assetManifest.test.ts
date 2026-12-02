import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { buildManifest, MANIFEST_FILE_NAME, verifyManifest } from "./assetManifest.ts";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "cobyte-shell-"));
  mkdirSync(join(root, "assets"));
  writeFileSync(join(root, "index.html"), "<html></html>");
  writeFileSync(join(root, "assets", "app.js"), "console.log(1)");
  return root;
}

test("manifest is stable, sorted, POSIX-pathed and excludes itself", () => {
  const root = fixture();
  try {
    writeFileSync(join(root, MANIFEST_FILE_NAME), "{}");
    const manifest = buildManifest(root);
    assert.deepEqual(
      manifest.files.map((file) => file.path),
      ["assets/app.js", "index.html"],
    );
    assert.equal(buildManifest(root).rootDigest, manifest.rootDigest);
    assert.deepEqual(verifyManifest(root, manifest, manifest.rootDigest), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("verification flags modified, missing, unexpected files and wrong pin", () => {
  const root = fixture();
  try {
    const manifest = buildManifest(root);
    writeFileSync(join(root, "index.html"), "tampered");
    writeFileSync(join(root, "extra.js"), "x");
    rmSync(join(root, "assets", "app.js"));
    const reasons = verifyManifest(root, manifest, "0".repeat(64)).map(
      (mismatch) => `${mismatch.reason}:${mismatch.path}`,
    );
    assert.deepEqual(reasons.toSorted(), [
      `digest:${MANIFEST_FILE_NAME}`,
      "missing:assets/app.js",
      "modified:index.html",
      "unexpected:extra.js",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
