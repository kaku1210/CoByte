import * as NodeCrypto from "node:crypto";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { build } from "vite-plus";
import { thirdPartyLicensesPlugin } from "./lib/third-party-licenses.ts";

const repo = NodeURL.fileURLToPath(new URL("..", import.meta.url));
const web = NodePath.join(repo, "apps/web");
const modules = NodePath.join(repo, "packages/ui-modules");
const output = NodePath.resolve(process.argv[2] ?? NodePath.join(repo, "release/plugins"));
await NodeFSP.mkdir(output, { recursive: true });

for (const [kind, name] of [
  ["doc-office", "Office document viewer"],
  ["doc-pdf", "PDF document viewer"],
]) {
  const stage = await NodeFSP.mkdtemp(NodePath.join(output, kind + "-"));
  const client = NodePath.join(stage, "client");
  const pluginId = "official." + kind;
  const version = "1.0.0";
  try {
    await build({
      root: web,
      configFile: false,
      publicDir: false,
      plugins: [
        thirdPartyLicensesPlugin({
          packageManifests: [],
          bundleName: kind,
          configFile: NodePath.join(repo, "third-party-licenses.config.json"),
        }),
      ],
      base: "./",
      assetsInclude: ["**/*.wasm"],
      resolve: { alias: { "~": NodePath.join(web, "src") }, dedupe: ["react", "react-dom"] },
      worker: { format: "es" },
      build: {
        outDir: client,
        cssCodeSplit: false,
        assetsInlineLimit: 0,
        target: "es2022",
        rolldownOptions: {
          input: NodePath.join(modules, kind, "index.tsx"),
          preserveEntrySignatures: "strict",
          output: {
            entryFileNames: "viewer.mjs",
            chunkFileNames: "chunks/[name]-[hash].mjs",
            assetFileNames: (asset) =>
              asset.names.some((name) => name.endsWith(".css"))
                ? "viewer.css"
                : asset.originalFileNames.some((name) => /[/\\]pdfjs-dist[/\\]wasm[/\\]/.test(name))
                  ? "assets/pdfjs/[name][extname]"
                  : "assets/[name]-[hash][extname]",
          },
        },
      },
    });
    await NodeFSP.copyFile(
      NodePath.join(modules, "document-entry.mjs"),
      NodePath.join(client, "index.mjs"),
    );
    const notices = NodePath.join(stage, "notices");
    await NodeFSP.mkdir(notices);
    await NodeFSP.rename(
      NodePath.join(client, "third-party-licenses.json"),
      NodePath.join(notices, "third-party-licenses.json"),
    );
    if (kind === "doc-office") {
      await NodeFSP.copyFile(
        NodePath.join(web, "src/components/files/office/LICENSE.opencode"),
        NodePath.join(notices, "LICENSE.opencode"),
      );
    }
    // Binary assets include their own notices in addition to the bundled JS licenses.
    const packages =
      kind === "doc-office"
        ? [
            "@betteroffice/docx",
            "@betteroffice/xlsx",
            "@betteroffice/pptx",
            "@betteroffice/fonts-cjk",
          ]
        : ["pdfjs-dist"];
    for (const packageName of packages) {
      const root = NodePath.join(web, "node_modules", packageName);
      for (const file of await NodeFSP.readdir(root, { recursive: true, withFileTypes: true })) {
        if (!file.isFile()) continue;
        const source = NodePath.join(file.parentPath, file.name);
        const relative = NodePath.relative(root, source);
        if (
          !/^(?:LICENSE|NOTICE|COPYING)/i.test(file.name) &&
          !relative.startsWith("LICENSES" + NodePath.sep)
        )
          continue;
        const target = NodePath.join(notices, packageName, relative);
        await NodeFSP.mkdir(NodePath.dirname(target), { recursive: true });
        await NodeFSP.copyFile(source, target);
      }
    }
    // Office uses the host theme and utility CSS. Its stylesheet may be empty.
    await NodeFSP.appendFile(NodePath.join(client, "viewer.css"), "");
    await NodeFSP.mkdir(NodePath.join(stage, "dist"));
    await NodeFSP.writeFile(
      NodePath.join(stage, "dist/server.cjs"),
      `module.exports = { id: "${pluginId}", activate() {} };\n`,
    );
    const clientAssets = [];
    for (const entry of await NodeFSP.readdir(client, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const absolute = NodePath.join(entry.parentPath, entry.name);
      const asset = NodePath.relative(client, absolute).split(NodePath.sep).join("/");
      const sha256 = NodeCrypto.createHash("sha256")
        .update(await NodeFSP.readFile(absolute))
        .digest("hex");
      clientAssets.push({
        path: asset,
        sha256,
        kind: /\.m?js$/.test(asset)
          ? "esm"
          : asset.endsWith(".wasm")
            ? "wasm"
            : asset.endsWith(".css")
              ? "css"
              : "asset",
      });
    }
    clientAssets.sort((a, b) => a.path.localeCompare(b.path));
    await NodeFSP.writeFile(
      NodePath.join(stage, "cobyte-plugin.json"),
      JSON.stringify(
        {
          id: pluginId,
          name,
          version,
          apiVersion: "1.0.0",
          minApiVersion: "1.0.0",
          trust: "builtin",
          execution: "trusted-worker",
          entryMode: "prebuilt",
          runtimeKind: "pure-js",
          entry: { server: "dist/server.cjs", client: "client/index.mjs" },
          permissions: { storage: "none" },
          clientAssets,
        },
        null,
        2,
      ),
    );
    const archive = NodePath.join(output, `${pluginId}-${version}-noarch.tgz`);
    NodeChildProcess.execFileSync("tar", [
      "-czf",
      archive,
      "-C",
      stage,
      "cobyte-plugin.json",
      "client",
      "dist",
      "notices",
    ]);
    console.log(`${archive}: ${clientAssets.length} client assets`);
  } finally {
    await NodeFSP.rm(stage, { recursive: true, force: true });
  }
}
