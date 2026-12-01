// Build on the target architecture so pnpm has materialized its pinned optional packages.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { createTarGzArchive } from "../../packages/plugin-kernel/src/tarExtract.ts";
import manifest from "./cobyte-plugin.json" with { type: "json" };

// oxlint-disable-next-line cobyte/no-global-process-runtime -- pnpm materializes native dependencies for this build host.
const platform = `${NodeOS.platform()}-${NodeOS.arch()}`;
const backend = {
  "win32-x64": "cpu-vulkan",
  "linux-x64": "cpu-vulkan",
  "linux-arm64": "cpu-vulkan",
  "darwin-arm64": "metal",
  "darwin-x64": "cpu",
}[platform];
if (!backend) throw new Error(`Unsupported speech plugin platform: ${platform}`);

function locate(name, owner) {
  const paths =
    NodeModule.createRequire(NodePath.join(owner, "package.json")).resolve.paths(name) ?? [];
  for (const directory of paths) {
    const root = NodePath.join(directory, name);
    if (NodeFS.existsSync(NodePath.join(root, "package.json"))) return NodeFS.realpathSync(root);
  }
  throw new Error(`Missing build dependency ${name}. Install the frozen workspace on ${platform}.`);
}

const files = [
  { path: "cobyte-plugin.json", content: JSON.stringify(manifest) },
  {
    path: "dist/server.cjs",
    content: `module.exports = { id: ${JSON.stringify(manifest.id)} };\n`,
  },
];

function addRuntime(name, root, include) {
  function walk(relative) {
    for (const entry of NodeFS.readdirSync(NodePath.join(root, relative), {
      withFileTypes: true,
    })) {
      const filename = NodePath.posix.join(relative, entry.name);
      if (entry.name === "node_modules") continue;
      if (entry.isDirectory()) walk(filename);
      else if (entry.isFile() && include(filename)) {
        const member = `node_modules/${name}/${filename}`;
        if (Buffer.byteLength(member) > 100) throw new Error(`Unsupported ustar path: ${member}`);
        files.push({ path: member, content: NodeFS.readFileSync(NodePath.join(root, filename)) });
      }
    }
  }
  walk("");
}

const speech = locate("transcribe-cpp", import.meta.dirname);
const koffi = locate("koffi", speech);
const speechBinary = `@transcribe-cpp/${platform}-${backend}`;
const ffiBinary = `@koromix/koffi-${platform}`;
const licenseOrManifest = (name) =>
  /^(?:package\.json|licen[cs]e(?:\..+)?|notice(?:\..+)?)$/i.test(name);
addRuntime(
  "transcribe-cpp",
  speech,
  (name) => licenseOrManifest(name) || /^dist\/.+\.js$/.test(name),
);
addRuntime(
  "koffi",
  koffi,
  (name) =>
    licenseOrManifest(name) || /^(?:(?:index|indirect)|src\/koffi\/.+)\.(?:js|cjs)$/.test(name),
);
addRuntime(speechBinary, locate(speechBinary, speech), (name) => !/\.(?:lib|pdb|a)$/i.test(name));
addRuntime(ffiBinary, locate(ffiBinary, koffi), (name) => !/\.(?:lib|pdb|a)$/i.test(name));
const output = NodePath.resolve(
  process.argv[2] ?? NodePath.join(import.meta.dirname, "../../release/plugins"),
);
NodeFS.mkdirSync(output, { recursive: true });
const archive = NodePath.join(output, `${manifest.id}-${manifest.version}-${platform}.tgz`);
NodeFS.writeFileSync(archive, createTarGzArchive(files.sort((a, b) => (a.path < b.path ? -1 : 1))));
console.log(archive);
