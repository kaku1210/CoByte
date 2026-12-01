import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { build } from "esbuild";
import { createTarGzArchive } from "../packages/plugin-kernel/src/tarExtract.ts";

const root = NodePath.resolve(import.meta.dirname, "..");
const output = NodePath.resolve(process.argv[2] ?? NodePath.join(root, "release/plugins"));
const manifest = {
  id: "official.context-xray",
  name: "Context X-Ray",
  description: "Observe per-thread model, cache, and compaction boundaries.",
  version: "1.0.0",
  apiVersion: "1.0.0",
  minApiVersion: "1.0.0",
  execution: "trusted-worker",
  trust: "builtin",
  runtimeKind: "pure-js",
  entryMode: "prebuilt",
  entry: { server: "dist/server.cjs" },
  contributes: { timelineRenderers: [{ id: "xray-bill", matchType: "plugin-card" }] },
  permissions: {
    storage: "none",
    hooks: [
      { name: "agent.open.before", onError: "pass", timeoutMs: 200 },
      { name: "agent.turn.before", onError: "pass", timeoutMs: 150 },
      { name: "agent.compact.before", onError: "pass", timeoutMs: 150 },
    ],
  },
};
const compiled = await build({
  entryPoints: [NodePath.join(root, "plugins/plugin-token-optimizer/src/contextXray.ts")],
  platform: "node",
  bundle: true,
  format: "cjs",
  write: false,
});
await NodeFSP.mkdir(output, { recursive: true });
const archive = NodePath.join(output, manifest.id + "-" + manifest.version + "-noarch.tgz");
await NodeFSP.writeFile(
  archive,
  createTarGzArchive([
    { path: "cobyte-plugin.json", content: JSON.stringify(manifest) },
    { path: "dist/server.cjs", content: "exports.pluginId = 'official.context-xray';\n" },
    { path: "dist/observer.cjs", content: compiled.outputFiles[0].contents },
    { path: "LICENSE", content: await NodeFSP.readFile(NodePath.join(root, "LICENSE")) },
  ]),
);
console.log(archive);
