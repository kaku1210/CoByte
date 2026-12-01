import * as NodeModule from "node:module";
import * as HostProcess from "@cobyte/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import { loadOfficialProviderDriver } from "../apps/server/src/provider/officialProviderDriver.ts";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { build } from "esbuild";
import { generateThirdPartyLicenseManifest } from "./lib/third-party-licenses.ts";

const platformName = Effect.runSync(HostProcess.Platform);
const architecture = Effect.runSync(HostProcess.Architecture);
const root = NodePath.resolve(import.meta.dirname, "..");
const output = NodePath.resolve(process.argv[2] ?? NodePath.join(root, "release", "plugins"));
// jsonc-parser's UMD entry requires relative files at runtime. Its ESM entry bundles statically.
const jsonParser = {
  name: "jsonc-parser-esm",
  setup(bundler) {
    bundler.onResolve({ filter: /^jsonc-parser$/ }, (args) =>
      bundler.resolve("jsonc-parser/lib/esm/main.js", {
        kind: args.kind,
        resolveDir: args.resolveDir,
      }),
    );
  },
};
const providers = {
  cursor: ["Cursor", "CursorDriver"],
  fx: ["fx", "FxDriver"],
  grok: ["Grok", "GrokDriver"],
  kiro: ["Kiro", "KiroDriver"],
  muse: ["Muse", "MuseDriver"],
  opencode: ["OpenCode", "OpenCodeDriver"],
  pi: ["Pi", "PiDriver"],
};

// Resolve symlinked pnpm dependency roots at build time. The installed archive contains regular files.
async function stageCursorRuntime(target) {
  const staged = new Map();
  async function copyPackage(name, source) {
    const directory = await NodeFSP.realpath(source);
    if (staged.has(name)) {
      if (staged.get(name) !== directory) throw new Error("Conflicting versions of " + name);
      return;
    }
    staged.set(name, directory);
    const manifest = JSON.parse(
      await NodeFSP.readFile(NodePath.join(directory, "package.json"), "utf8"),
    );
    const destination = NodePath.join(target, name);
    await NodeFSP.cp(directory, destination, {
      recursive: true,
      dereference: true,
      filter: (path) =>
        !/[\\/](?:node_modules|test|tests|__tests__)$/.test(path) &&
        !/\.(?:d\.(?:ts|cts|mts)|map|tsbuildinfo)$/.test(path),
    });
    const modules = name.startsWith("@")
      ? NodePath.dirname(NodePath.dirname(directory))
      : NodePath.dirname(directory);
    for (const dependency of Object.keys({
      ...manifest.dependencies,
      ...manifest.peerDependencies,
    })) {
      await copyPackage(dependency, NodePath.join(modules, dependency));
    }
    if (name === "@cursor/sdk") {
      const platformPackage = "@cursor/sdk-" + platformName + "-" + architecture;
      if (!manifest.optionalDependencies?.[platformPackage])
        throw new Error("Cursor SDK has no package for " + platformPackage);
      // Some SDK releases use an empty platform workspace on Windows.
      await copyPackage(platformPackage, NodePath.join(modules, platformPackage));
    }
  }
  await copyPackage(
    "@cursor/sdk",
    NodePath.join(root, "packages/provider-cursor/node_modules/@cursor/sdk"),
  );
  return [...staged.values()].map((dir) => NodePath.join(dir, "package.json"));
}

await NodeFSP.mkdir(output, { recursive: true });
for (const [kind, [display, symbol]] of Object.entries(providers)) {
  const id = "official.provider-" + kind;
  const source = NodePath.join(root, "packages", "provider-" + kind, "src");
  const stage = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), id + "-"));
  try {
    const dist = NodePath.join(stage, "dist");
    await NodeFSP.mkdir(dist);
    const special = ["cursor", "opencode", "muse"].includes(kind);
    const driverBuild = await build({
      stdin: {
        contents: special
          ? `export { makeDriver } from "@cobyte/provider-${kind}/plugin"`
          : "export { " + symbol + ' as driver } from "./server/driver.ts"',
        resolveDir: source,
        sourcefile: id + ".ts",
        loader: "ts",
      },
      metafile: true,
      plugins: [jsonParser],
      bundle: true,
      platform: "node",
      format: "cjs",
      target: "node22",
      outfile: NodePath.join(dist, "driver.cjs"),
      define: {
        "import.meta.url": "__pluginUrl",
        "import.meta.dirname": "__dirname",
        "import.meta.filename": "__filename",
      },
      external: ["effect", "bun:sqlite", "@cursor/sdk"],
    });
    const inputs = Object.keys(driverBuild.metafile.inputs).map((name) => NodePath.resolve(name));
    if (kind === "cursor") {
      const workerBuild = await build({
        metafile: true,
        stdin: {
          contents:
            'import * as NodeServices from "@effect/platform-node/NodeServices"; import { runCursorSdkWorker } from "./server/CursorAgentSdkWorker.ts"; await runCursorSdkWorker(NodeServices.layer);',
          resolveDir: source,
        },
        plugins: [jsonParser],
        bundle: true,
        platform: "node",
        target: "node22",
        format: "esm",
        outfile: NodePath.join(dist, "worker.mjs"),
        banner: {
          js: 'import {createRequire as createWorkerRequire} from "node:module"; const require = createWorkerRequire(import.meta.url);',
        },
        external: ["@cursor/sdk", "bun:sqlite"],
      });
      inputs.push(
        ...Object.keys(workerBuild.metafile.inputs).map((name) => NodePath.resolve(name)),
      );
      inputs.push(...(await stageCursorRuntime(NodePath.join(stage, "node_modules"))));
    }
    const notices = await generateThirdPartyLicenseManifest({
      configFile: NodePath.join(root, "third-party-licenses.config.json"),
      packageManifests: [],
      bundledModuleIds: inputs,
      bundleName: id,
    });
    await NodeFSP.writeFile(
      NodePath.join(dist, "third-party-licenses.json"),
      JSON.stringify(notices),
    );
    await NodeFSP.copyFile(NodePath.join(root, "LICENSE"), NodePath.join(dist, "LICENSE"));
    const scope = Effect.runSync(Scope.make());
    try {
      const driver = loadOfficialProviderDriver(stage, kind, {
        stateDir: stage,
        worker: NodePath.join(dist, "worker.mjs"),
        command: process.execPath,
        executable: false,
        scope,
        memo: Layer.makeMemoMapUnsafe(),
      });
      Schema.decodeUnknownSync(driver.configSchema)(driver.defaultConfig());
      if (kind === "cursor") {
        const sdk = NodeModule.createRequire(NodePath.join(dist, "driver.cjs"));
        if (!sdk("@cursor/sdk").Agent || !sdk("@cursor/sdk/sqlite"))
          throw new Error("Incomplete Cursor SDK runtime");
        NodeChildProcess.execFileSync(process.execPath, [NodePath.join(dist, "worker.mjs")], {
          input: "",
          timeout: 30_000,
        });
      }
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
    const manifest = {
      id,
      name: display + " provider",
      version: "1.0.0",
      apiVersion: "1.0.0",
      minApiVersion: "1.0.0",
      description: "Connect CoByte to " + display + ".",
      execution: "trusted-worker",
      trust: "builtin",
      entryMode: "prebuilt",
      runtimeKind: "pure-js",
      entry: { server: "dist/server.cjs" },
      permissions: { storage: "none" },
    };
    await NodeFSP.writeFile(
      NodePath.join(stage, "cobyte-plugin.json"),
      JSON.stringify(manifest, null, 2) + "\n",
    );
    await NodeFSP.writeFile(
      NodePath.join(dist, "server.cjs"),
      "exports.pluginId = " + JSON.stringify(id) + ";\n",
    );
    const platform = kind === "cursor" ? platformName + "-" + architecture : "noarch";
    const archive = NodePath.join(output, id + "-1.0.0-" + platform + ".tgz");
    NodeChildProcess.execFileSync("tar", [
      "-czf",
      archive,
      "-C",
      stage,
      "cobyte-plugin.json",
      "dist",
      ...(kind === "cursor" ? ["node_modules"] : []),
    ]);
    console.log(archive);
  } finally {
    await NodeFSP.rm(stage, { recursive: true, force: true });
  }
}
