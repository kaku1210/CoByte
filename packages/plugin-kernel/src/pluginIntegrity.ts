// @effect-diagnostics nodeBuiltinImport:off -- Archive and installed payloads share this deterministic digest.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { ExtractedTarEntry } from "./tarExtract.ts";

function contentHash(bytes: Uint8Array | string) {
  return NodeCrypto.createHash("sha256").update(bytes).digest("hex");
}

function treeHash(entries: Array<readonly [string, string]>) {
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return contentHash(JSON.stringify(entries));
}

export function archiveTreeDigest(entries: ReadonlyArray<ExtractedTarEntry>) {
  return treeHash(entries.map(({ path, bytes }) => [path, contentHash(bytes)]));
}

/** Reject links and special files. Extra files change the digest, including files that affect module resolution. */
export function installedTreeDigest(root: string) {
  const hashes: Array<readonly [string, string]> = [];
  function visit(prefix: string) {
    for (const entry of NodeFS.readdirSync(NodePath.join(root, prefix), { withFileTypes: true })) {
      const name = prefix ? prefix + "/" + entry.name : entry.name;
      if (entry.isDirectory()) visit(name);
      else if (entry.isFile())
        hashes.push([name, contentHash(NodeFS.readFileSync(NodePath.join(root, name)))]);
      else throw new Error("Unsupported file type in plugin: " + name);
    }
  }
  if (!NodeFS.lstatSync(root).isDirectory()) throw new Error("Invalid plugin root.");
  visit("");
  return treeHash(hashes);
}
