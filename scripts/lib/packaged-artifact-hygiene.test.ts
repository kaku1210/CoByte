// @effect-diagnostics nodeBuiltinImport:off - Tests create isolated fixture ASARs on disk.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { createPackage } from "@electron/asar";
import { afterEach, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  BUNDLED_DEFAULT_OFFICIAL_PLUGINS,
  PackagedArtifactHygieneError,
  assertCleanPackagedArtifacts,
  inspectMachOArchitectures,
  pruneStagedArtifactBloat,
} from "./packaged-artifact-hygiene.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string) {
  return Effect.promise(async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  });
}

function writeFile(filePath: string, content: string | Uint8Array) {
  return Effect.promise(async () => {
    await NodeFSP.mkdir(NodePath.dirname(filePath), { recursive: true });
    await NodeFSP.writeFile(filePath, content);
  });
}

function makeThinMachO64(cpuType: number): Uint8Array {
  const buf = new Uint8Array(32);
  const view = new DataView(buf.buffer);
  view.setUint32(0, 0xcffaedfe, false); // little-endian 64-bit Mach-O magic
  view.setUint32(4, cpuType, true);
  return buf;
}

function makeFatMachO(cpuTypes: ReadonlyArray<number>): Uint8Array {
  const buf = new Uint8Array(8 + cpuTypes.length * 20);
  const view = new DataView(buf.buffer);
  view.setUint32(0, 0xcafebabe, false); // big-endian FAT magic
  view.setUint32(4, cpuTypes.length, false);
  cpuTypes.forEach((cpuType, index) => {
    view.setUint32(8 + index * 20, cpuType, false);
  });
  return buf;
}

const seedBundledPlugins = Effect.fnUntraced(function* (resourcesDir: string) {
  yield* Effect.forEach(BUNDLED_DEFAULT_OFFICIAL_PLUGINS, (pluginId) =>
    writeFile(
      NodePath.join(resourcesDir, "bundled-plugins", pluginId, "cobyte-plugin.json"),
      JSON.stringify({ id: pluginId, version: "1.0.0" }),
    ),
  );
  for (const file of ["registry.json", "registry-public.pem"]) {
    yield* Effect.promise(() =>
      NodeFSP.copyFile(
        NodePath.resolve(import.meta.dirname, "../../apps/desktop/bundled-plugins", file),
        NodePath.join(resourcesDir, "bundled-plugins", file),
      ),
    );
  }
});

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => NodeFSP.rm(dir, { recursive: true, force: true })),
  );
});

describe("packaged-artifact-hygiene", () => {
  it("inspects thin arm64, thin x64, universal fat Mach-O headers, and ignores Java class magic", () => {
    expect(inspectMachOArchitectures(makeThinMachO64(0x0100000c))).toEqual(["arm64"]);
    expect(inspectMachOArchitectures(makeThinMachO64(0x01000007))).toEqual(["x64"]);
    expect(inspectMachOArchitectures(makeFatMachO([0x0100000c, 0x01000007]))).toEqual([
      "arm64",
      "x64",
    ]);

    const javaClass = new Uint8Array(16);
    new DataView(javaClass.buffer).setUint32(0, 0xcafebabe, false);
    new DataView(javaClass.buffer).setUint32(4, 0x00000034, false);
    expect(inspectMachOArchitectures(javaClass)).toBeNull();
  });

  it.effect(
    "prunes patches, pdb/glb/map files, node-pty third_party/conpty, and redundant prebuilds",
    () =>
      Effect.gen(function* () {
        const stageDir = yield* makeTempDir("cobyte-prune-stage-");
        yield* writeFile(NodePath.join(stageDir, "patches", "effect@4.1.5.patch"), "diff");
        yield* writeFile(
          NodePath.join(stageDir, "node_modules/node-pty/build/Release/conpty.node"),
          "MZ",
        );
        yield* writeFile(
          NodePath.join(stageDir, "node_modules/node-pty/build/Release/conpty.pdb"),
          "pdb",
        );
        yield* writeFile(
          NodePath.join(
            stageDir,
            "node_modules/node-pty/third_party/conpty/1.25/win10-x64/OpenConsole.exe",
          ),
          "exe",
        );
        yield* writeFile(
          NodePath.join(
            stageDir,
            "node_modules/node-pty/prebuilds/win32-x64/conpty/OpenConsole.exe",
          ),
          "exe",
        );
        yield* writeFile(NodePath.join(stageDir, "node_modules/demo/model.glb"), "glb");
        yield* writeFile(NodePath.join(stageDir, "node_modules/@statsig/js-client/index.js"), "");
        yield* writeFile(
          NodePath.join(
            stageDir,
            "node_modules/.pnpm/@statsig+client-core@3.31.0/node_modules/@statsig/client-core/index.js",
          ),
          "",
        );
        yield* writeFile(NodePath.join(stageDir, "node_modules/demo/index.js"), "export {};");

        const result = yield* pruneStagedArtifactBloat({ stageDir, platform: "win", arch: "x64" });
        expect(result.removedCount).toBeGreaterThanOrEqual(7);

        const missingPaths = [
          NodePath.join(stageDir, "patches"),
          NodePath.join(stageDir, "node_modules/node-pty/third_party/conpty"),
          NodePath.join(stageDir, "node_modules/node-pty/prebuilds"),
          NodePath.join(stageDir, "node_modules/node-pty/build/Release/conpty.pdb"),
          NodePath.join(stageDir, "node_modules/demo/model.glb"),
          NodePath.join(stageDir, "node_modules/@statsig"),
          NodePath.join(stageDir, "node_modules/.pnpm/@statsig+client-core@3.31.0"),
        ];
        for (const p of missingPaths) {
          const exists = yield* Effect.promise(() =>
            NodeFSP.access(p).then(
              () => true,
              () => false,
            ),
          );
          expect(exists).toBe(false);
        }

        const keptPaths = [
          NodePath.join(stageDir, "node_modules/node-pty/build/Release/conpty.node"),
          NodePath.join(stageDir, "node_modules/demo/index.js"),
        ];
        for (const p of keptPaths) {
          const exists = yield* Effect.promise(() =>
            NodeFSP.access(p).then(
              () => true,
              () => false,
            ),
          );
          expect(exists).toBe(true);
        }
      }),
  );

  it.effect(
    "passes clean Windows packaged resources with single playwright-core and 5 bundled plugins",
    () =>
      Effect.gen(function* () {
        const root = yield* makeTempDir("cobyte-clean-win-");
        const appSrc = NodePath.join(root, "app-src");
        const serverSrc = NodePath.join(root, "server-src");
        const resourcesDir = NodePath.join(root, "resources");
        yield* writeFile(
          NodePath.join(appSrc, "apps/desktop/dist-electron/boot.cjs"),
          "module.exports={};",
        );
        yield* writeFile(NodePath.join(serverSrc, "apps/server/dist/bin.mjs"), "export {};");
        yield* writeFile(
          NodePath.join(serverSrc, "node_modules/playwright-core/package.json"),
          '{"name":"playwright-core"}',
        );
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(resourcesDir, { recursive: true });
          await createPackage(appSrc, NodePath.join(resourcesDir, "app.asar"));
          await createPackage(serverSrc, NodePath.join(resourcesDir, "server.asar"));
        });
        yield* seedBundledPlugins(resourcesDir);
        yield* writeFile(
          NodePath.join(resourcesDir, "bundled-plugins/builtin.legacy-importer/dist/importer.cjs"),
          'const LEGACY_IMPORT_DENYLIST = new Set(["clerk", "anonymous-id"]); module.exports = { LEGACY_IMPORT_DENYLIST };',
        );

        const defaultError = yield* Effect.flip(
          assertCleanPackagedArtifacts({
            resourcesDir,
            platform: "win",
            arch: "x64",
          }),
        );
        expect(defaultError.violations.some((v) => v.kind === "invalid-plugin-catalog")).toBe(true);

        const previewSummary = yield* assertCleanPackagedArtifacts({
          resourcesDir,
          platform: "win",
          arch: "x64",
          allowLocalTestCatalog: true,
        });

        expect(previewSummary.scannedAsars).toEqual(["app.asar", "server.asar"]);
        expect(previewSummary.playwrightLocations).toEqual(["server.asar"]);
        expect(previewSummary.bundledPluginsFound).toEqual([...BUNDLED_DEFAULT_OFFICIAL_PLUGINS]);

        // Re-sign the catalog payload as an official release key and verify against an independently pinned public key.
        const releasePair = NodeCrypto.generateKeyPairSync("ed25519");
        const otherPair = NodeCrypto.generateKeyPairSync("ed25519");
        const releasePubPem = releasePair.publicKey
          .export({ type: "spki", format: "pem" })
          .toString();
        const otherPubPem = otherPair.publicKey.export({ type: "spki", format: "pem" }).toString();
        const existingEnvelope = JSON.parse(
          yield* Effect.promise(() =>
            NodeFSP.readFile(NodePath.join(resourcesDir, "bundled-plugins/registry.json"), "utf8"),
          ),
        ) as { registryRaw: string };
        const doc = JSON.parse(existingEnvelope.registryRaw) as Record<string, unknown>;
        const releaseRaw = JSON.stringify({ ...doc, keyId: "official-release" });
        const signatureBase64 = NodeCrypto.sign(
          null,
          Buffer.from(releaseRaw),
          releasePair.privateKey,
        ).toString("base64");
        yield* writeFile(
          NodePath.join(resourcesDir, "bundled-plugins/registry.json"),
          JSON.stringify({
            keyId: "official-release",
            registryRaw: releaseRaw,
            signatureBase64,
          }),
        );
        yield* writeFile(
          NodePath.join(resourcesDir, "bundled-plugins/registry-public.pem"),
          releasePubPem,
        );

        const releaseSummary = yield* assertCleanPackagedArtifacts({
          resourcesDir,
          platform: "win",
          arch: "x64",
          trustedCatalogPublicKeys: { "official-release": releasePubPem },
        });
        expect(releaseSummary.bundledPluginsFound).toEqual([...BUNDLED_DEFAULT_OFFICIAL_PLUGINS]);

        const wrongKeyError = yield* Effect.flip(
          assertCleanPackagedArtifacts({
            resourcesDir,
            platform: "win",
            arch: "x64",
            trustedCatalogPublicKeys: { "official-release": otherPubPem },
          }),
        );
        expect(wrongKeyError.violations.some((v) => v.kind === "invalid-plugin-catalog")).toBe(
          true,
        );
      }),
  );

  it.effect(
    "rejects .patch/.pdb/.glb, @clerk/*, duplicate playwright-core, and missing bundled plugins",
    () =>
      Effect.gen(function* () {
        const root = yield* makeTempDir("cobyte-dirty-win-");
        const appSrc = NodePath.join(root, "app-src");
        const serverSrc = NodePath.join(root, "server-src");
        const resourcesDir = NodePath.join(root, "resources");
        yield* writeFile(
          NodePath.join(appSrc, "node_modules/playwright-core/package.json"),
          '{"name":"playwright-core"}',
        );
        yield* writeFile(
          NodePath.join(appSrc, "node_modules/@clerk/electron/index.js"),
          "module.exports={};",
        );
        yield* writeFile(
          NodePath.join(serverSrc, "node_modules/@statsig/js-client/index.js"),
          "module.exports={};",
        );
        yield* writeFile(NodePath.join(appSrc, "vendor.js"), "loadStatsigClient()");
        yield* writeFile(
          NodePath.join(serverSrc, "client/assets/docx_edit_bg-test.wasm"),
          "optional",
        );
        yield* writeFile(NodePath.join(resourcesDir, "ggml-vulkan.dll"), "optional");
        yield* writeFile(
          NodePath.join(resourcesDir, "auth.js"),
          Buffer.from("class ClerkSession {}", "utf16le"),
        );
        yield* writeFile(NodePath.join(resourcesDir, "server.asar.unpacked", "notices"), "STATSIG");
        yield* writeFile(NodePath.join(serverSrc, "patches/foo.patch"), "diff");
        yield* writeFile(NodePath.join(serverSrc, "debug/conpty.pdb"), "pdb");
        yield* writeFile(NodePath.join(serverSrc, "assets/phone.glb"), "glb");
        yield* writeFile(
          NodePath.join(serverSrc, "node_modules/playwright-core/package.json"),
          '{"name":"playwright-core"}',
        );
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(resourcesDir, { recursive: true });
          await createPackage(appSrc, NodePath.join(resourcesDir, "app.asar"));
          await createPackage(serverSrc, NodePath.join(resourcesDir, "server.asar"));
        });

        const error = yield* Effect.flip(
          assertCleanPackagedArtifacts({
            resourcesDir,
            platform: "win",
            arch: "x64",
          }),
        );

        expect(error).toBeInstanceOf(PackagedArtifactHygieneError);
        const kinds = new Set(error.violations.map((v) => v.kind));
        expect(kinds.has("forbidden-extension")).toBe(true);
        expect(kinds.has("forbidden-package")).toBe(true);
        expect(
          error.violations.filter((v) => v.kind === "forbidden-package").map((v) => v.location),
        ).toEqual(
          expect.arrayContaining([
            "server.asar:client/assets/docx_edit_bg-test.wasm",
            "resources:ggml-vulkan.dll",
          ]),
        );
        const contaminated = error.violations.filter((v) => v.kind === "forbidden-content");
        expect(contaminated.map((v) => v.location)).toEqual(
          expect.arrayContaining([
            "resources:app.asar",
            "resources:auth.js",
            "resources:server.asar.unpacked/notices",
          ]),
        );
        expect(kinds.has("duplicate-playwright-core")).toBe(true);
        expect(kinds.has("missing-bundled-plugin")).toBe(true);
        expect(kinds.has("invalid-plugin-catalog")).toBe(true);
      }),
  );

  it.effect(
    "validates single-architecture Mach-O hygiene for both darwin-arm64 and darwin-x64",
    () =>
      Effect.gen(function* () {
        const arm64Resources = yield* makeTempDir("cobyte-mac-arm64-");
        yield* seedBundledPlugins(arm64Resources);
        yield* writeFile(
          NodePath.join(arm64Resources, "resource-monitor", "cobyte-resource-monitor"),
          makeThinMachO64(0x0100000c),
        );
        yield* writeFile(
          NodePath.join(arm64Resources, "app.asar.unpacked/node_modules/native/addon.node"),
          makeThinMachO64(0x01000007),
        );

        const arm64Error = yield* Effect.flip(
          assertCleanPackagedArtifacts({
            resourcesDir: arm64Resources,
            platform: "mac",
            arch: "arm64",
          }),
        );
        expect(arm64Error.violations.some((v) => v.kind === "macho-arch-mismatch")).toBe(true);

        const x64Resources = yield* makeTempDir("cobyte-mac-x64-");
        yield* seedBundledPlugins(x64Resources);
        yield* writeFile(
          NodePath.join(x64Resources, "resource-monitor", "cobyte-resource-monitor"),
          makeThinMachO64(0x01000007),
        );
        yield* writeFile(
          NodePath.join(x64Resources, "app.asar.unpacked/node_modules/native/addon.node"),
          makeThinMachO64(0x0100000c),
        );

        const x64Error = yield* Effect.flip(
          assertCleanPackagedArtifacts({
            resourcesDir: x64Resources,
            platform: "mac",
            arch: "x64",
          }),
        );
        expect(x64Error.violations.some((v) => v.kind === "macho-arch-mismatch")).toBe(true);
      }),
  );
});
