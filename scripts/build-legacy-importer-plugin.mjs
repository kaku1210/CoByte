import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { buildSync } from "esbuild";
import { createTarGzArchive } from "../packages/plugin-kernel/src/tarExtract.ts";

const args = process.argv.slice(2);
const syncBundled = args.includes("--sync-bundled");
const positionalArgs = args.filter((arg) => arg !== "--sync-bundled");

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
const { id, version } = JSON.parse(manifest);
const serverShim = `module.exports = {id:${JSON.stringify(id)}};\n`;

if (syncBundled) {
  const bundledDir = NodePath.resolve(import.meta.dirname, "../apps/desktop/bundled-plugins", id);
  NodeFS.mkdirSync(NodePath.join(bundledDir, "dist"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(bundledDir, "cobyte-plugin.json"), manifest);
  NodeFS.writeFileSync(NodePath.join(bundledDir, "dist/server.cjs"), serverShim);
  NodeFS.writeFileSync(NodePath.join(bundledDir, "dist/importer.cjs"), runtime);
  console.log(bundledDir);
}

if (!syncBundled || positionalArgs.length > 0) {
  const output = NodePath.resolve(
    positionalArgs[0] ?? NodePath.join(import.meta.dirname, "../release/plugins"),
  );
  NodeFS.mkdirSync(output, { recursive: true });
  const archivePath = NodePath.join(output, `${id}-${version}-noarch.tgz`);
  NodeFS.writeFileSync(
    archivePath,
    createTarGzArchive([
      { path: "cobyte-plugin.json", content: manifest },
      { path: "dist/server.cjs", content: serverShim },
      { path: "dist/importer.cjs", content: runtime },
    ]),
  );
  console.log(archivePath);
}
