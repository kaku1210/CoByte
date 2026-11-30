import * as NodeZlib from "node:zlib";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
const root = new URL("../dist/", import.meta.url);
let bytes = 0;
for (const file of await NodeFSP.readdir(root, { recursive: true, withFileTypes: true })) {
  if (file.isFile())
    bytes += NodeZlib.gzipSync(
      await NodeFSP.readFile(NodePath.resolve(file.parentPath, file.name)),
    ).length;
}
if (bytes > 120 * 1024) throw Error("Remote Core exceeds 120 KiB gzip: " + bytes);
console.log(
  "Remote production distribution (including worker, CSS, shell and frame): " +
    bytes +
    " gzip bytes",
);
