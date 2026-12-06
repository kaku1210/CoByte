import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import { buildManifest, MANIFEST_FILE_NAME, verifyManifest } from "./assetManifest.ts";

function fixture() {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-shell-"));
  NodeFS.mkdirSync(NodePath.join(root, "assets"));
  NodeFS.writeFileSync(NodePath.join(root, "index.html"), "<html></html>");
  NodeFS.writeFileSync(NodePath.join(root, "assets", "app.js"), "console.log(1)");
  return root;
}

NodeTest.test("manifest is stable, sorted, POSIX-pathed and excludes itself", () => {
  const root = fixture();
  try {
    NodeFS.writeFileSync(NodePath.join(root, MANIFEST_FILE_NAME), "{}");
    const manifest = buildManifest(root);
    NodeAssert.deepEqual(
      manifest.files.map((file) => file.path),
      ["assets/app.js", "index.html"],
    );
    NodeAssert.equal(buildManifest(root).rootDigest, manifest.rootDigest);
    NodeAssert.deepEqual(verifyManifest(root, manifest, manifest.rootDigest), []);
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

NodeTest.test("verification flags modified, missing, unexpected files and wrong pin", () => {
  const root = fixture();
  try {
    const manifest = buildManifest(root);
    NodeFS.writeFileSync(NodePath.join(root, "index.html"), "tampered");
    NodeFS.writeFileSync(NodePath.join(root, "extra.js"), "x");
    NodeFS.rmSync(NodePath.join(root, "assets", "app.js"));
    const reasons = verifyManifest(root, manifest, "0".repeat(64)).map(
      (mismatch) => `${mismatch.reason}:${mismatch.path}`,
    );
    NodeAssert.deepEqual(reasons.toSorted(), [
      `digest:${MANIFEST_FILE_NAME}`,
      "missing:assets/app.js",
      "modified:index.html",
      "unexpected:extra.js",
    ]);
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});
