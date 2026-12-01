import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { buildSync } from "esbuild";
import { createTarGzArchive } from "../packages/plugin-kernel/src/tarExtract.ts";

const plugin = NodePath.resolve(import.meta.dirname, "../plugins/plugin-legacy-importer");
const manifest = NodeFS.readFileSync(NodePath.join(plugin, "cobyte-plugin.json"));
const runtime = buildSync({
  entryPoints: [NodePath.join(plugin, "importer.ts")],
  platform: "node",
  format: "cjs",
  target: "node22",
  bundle: true,
  write: false,
}).outputFiles[0].contents;
const output = NodePath.resolve(
  process.argv[2] ?? NodePath.join(import.meta.dirname, "../release/plugins"),
);
NodeFS.mkdirSync(output, { recursive: true });
const { id, version } = JSON.parse(manifest);
const archivePath = NodePath.join(output, `${id}-${version}-noarch.tgz`);
NodeFS.writeFileSync(
  archivePath,
  createTarGzArchive([
    { path: "cobyte-plugin.json", content: manifest },
    { path: "dist/server.cjs", content: `module.exports = {id:${JSON.stringify(id)}};\n` },
    { path: "dist/importer.cjs", content: runtime },
  ]),
);
console.log(archivePath);
