import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { build } from "esbuild";
import { botTransports } from "../apps/server/src/plugins/channels/BotTransportPlugins.ts";
import { BUILTIN_PLUGIN_MANIFESTS } from "../apps/server/src/plugins/BuiltinPluginManifests.ts";

const root = NodePath.resolve(import.meta.dirname, "..");
const output = NodePath.resolve(process.argv[2] ?? NodePath.join(root, "release/plugins"));
const sources = {
  qqOfficial: "channels/QqOfficial",
  feishu: "channels/Feishu",
  dingtalk: "channels/DingTalk",
  telegram: "channels/Telegram",
  wecom: "channels/WeCom",
  napcat: "NapCat",
};

export async function buildBotChannelPlugins(directory) {
  await NodeFSP.mkdir(directory, { recursive: true });
  for (const [key, { plugin, channel }] of Object.entries(botTransports)) {
    const definition = BUILTIN_PLUGIN_MANIFESTS.find((manifest) => manifest.id === channel);
    const stage = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cobyte-channel-"));
    try {
      const dist = NodePath.join(stage, "dist");
      await NodeFSP.mkdir(dist);
      const source = sources[key];
      const name = NodePath.basename(source) + "ChannelService";
      await build({
        stdin: {
          contents:
            "export { make" + name + " as makeChannel } from './" + source + "ChannelService.ts';",
          resolveDir: NodePath.join(root, "apps/server/src/plugins"),
          loader: "ts",
        },
        platform: "node",
        target: "node22",
        format: "cjs",
        bundle: true,
        external: ["effect", "effect/*", "@cobyte/plugin-kernel"],
        plugins: [
          {
            name: "host-channel-capabilities",
            setup(bundler) {
              bundler.onResolve({ filter: /\/secrets\/SecretResolver\.ts$/ }, () => ({
                path: "cobyte:channel-secret-policy",
                external: true,
              }));
            },
          },
        ],
        outfile: NodePath.join(dist, "channel.cjs"),
      });
      const manifest = {
        id: plugin,
        name: definition.name,
        description: "Network transport for " + definition.name + ".",
        version: "1.0.0",
        apiVersion: "1.0.0",
        minApiVersion: "1.0.0",
        execution: "trusted-worker",
        trust: "builtin",
        entryMode: "prebuilt",
        runtimeKind: "pure-js",
        entry: { server: "dist/server.cjs" },
        permissions: definition.permissions,
      };
      await NodeFSP.writeFile(
        NodePath.join(dist, "server.cjs"),
        "exports.pluginId = " + JSON.stringify(plugin) + ";\n",
      );
      await NodeFSP.copyFile(NodePath.join(root, "LICENSE"), NodePath.join(dist, "LICENSE"));
      await NodeFSP.writeFile(
        NodePath.join(stage, "cobyte-plugin.json"),
        JSON.stringify(manifest, null, 2) + "\n",
      );
      const archive = NodePath.join(directory, plugin + "-1.0.0-noarch.tgz");
      NodeChildProcess.execFileSync("tar", [
        "-czf",
        archive,
        "-C",
        stage,
        "cobyte-plugin.json",
        "dist",
      ]);
    } finally {
      await NodeFSP.rm(stage, { recursive: true, force: true });
    }
  }
}

if (process.argv[1] && NodePath.resolve(process.argv[1]) === import.meta.filename) {
  await buildBotChannelPlugins(output);
}
