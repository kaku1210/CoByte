// @effect-diagnostics nodeBuiltinImport:off -- Verifies signed official plugin installation and fail-closed abort before legacy reads.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as PluginKernel from "@cobyte/plugin-kernel";
import { loadLegacyImporter } from "./LegacyWorkspaceImporter.ts";
import { makePluginControlPlane } from "./PluginControlPlane.ts";

const tempDirs: Array<string> = [];

function makeTempEnv() {
  const rootDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-legacy-sig-"));
  tempDirs.push(rootDir);
  const stateDir = NodePath.join(rootDir, "userdata");
  const logsDir = NodePath.join(stateDir, "logs");
  const pluginsDir = NodePath.join(rootDir, "plugins");
  NodeFS.mkdirSync(logsDir, { recursive: true });
  NodeFS.mkdirSync(pluginsDir, { recursive: true });
  return {
    rootDir,
    stateDir,
    logsDir,
    pluginConfigPath: NodePath.join(stateDir, "plugins.yml"),
    pluginsDir,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && NodeFS.existsSync(dir)) {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("LegacyWorkspaceImporter Ed25519 signature verification gate (V3)", () => {
  it.effect(
    "aborts before any legacy directory read or .cobyte/tunnel write when Ed25519 registry signature is missing or invalid, and succeeds when properly signed",
    () =>
      Effect.gen(function* () {
        const env = makeTempEnv();
        const registryDir = NodePath.join(env.rootDir, "registry");
        const scriptsDir = NodePath.resolve(import.meta.dirname, "../../../../scripts");

        // Build and sign a local-test archive of builtin.legacy-importer.
        NodeChildProcess.execFileSync(process.execPath, [
          NodePath.join(scriptsDir, "build-legacy-importer-plugin.mjs"),
          registryDir,
        ]);
        NodeChildProcess.execFileSync(process.execPath, [
          NodePath.join(scriptsDir, "sign-plugin-catalog.ts"),
          registryDir,
          "https://github.com/example/plugins/releases/download/test/",
          "--local-test",
        ]);

        // Prepare a legacy source with tunnel assets.
        const legacyRoot = NodePath.join(env.rootDir, "legacy-t3");
        NodeFS.mkdirSync(NodePath.join(legacyRoot, "userdata"), { recursive: true });
        NodeFS.mkdirSync(NodePath.join(legacyRoot, "tunnel", "config"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(legacyRoot, "userdata", "settings.json"),
          JSON.stringify({
            externalTunnel: {
              enabled: true,
              entryPath: NodePath.join(legacyRoot, "tunnel", "t3-tunnel.ps1"),
              healthUrl: "https://pc.example.com/.well-known/t3/environment",
            },
          }),
          "utf8",
        );
        NodeFS.writeFileSync(
          NodePath.join(legacyRoot, "tunnel", "config", "hysteria.yaml"),
          "server: vps:443\nauth: pw\n",
          "utf8",
        );

        // 1) Tamper with Ed25519 signature in registry.json -> install & load MUST fail closed before any read/write.
        const registryPath = NodePath.join(registryDir, "registry.json");
        const originalRegistryRaw = NodeFS.readFileSync(registryPath, "utf8");
        const parsedRegistry = JSON.parse(originalRegistryRaw) as {
          readonly keyId: string;
          readonly registryRaw: string;
          readonly signatureBase64: string;
        };
        const badSig = Buffer.from(parsedRegistry.signatureBase64, "base64");
        badSig[0] = (badSig[0] ?? 0) ^ 0xff;
        NodeFS.writeFileSync(
          registryPath,
          JSON.stringify({ ...parsedRegistry, signatureBase64: badSig.toString("base64") }),
          "utf8",
        );

        const kernelBad = yield* PluginKernel.makePluginKernel();
        const cpBad = yield* makePluginControlPlane({
          kernel: kernelBad,
          ...env,
          registryDir,
          archiveMirrorDir: registryDir,
          watchFiles: false,
        });
        const badInstall = yield* Effect.result(
          cpBad.installCatalogPlugin({
            pluginId: "builtin.legacy-importer",
            actor: { kind: "host-client", actorId: "test-host" },
          }),
        );
        expect(badInstall._tag).toBe("Failure");
        expect(yield* cpBad.resolveOfficialPluginRoot("builtin.legacy-importer")).toBeUndefined();
        const loadBad = yield* Effect.result(loadLegacyImporter(cpBad));
        expect(loadBad._tag).toBe("Failure");
        expect(NodeFS.existsSync(NodePath.join(env.rootDir, "tunnel"))).toBe(false);

        // 2) Missing signature -> also aborts before any legacy read or tunnel write.
        NodeFS.writeFileSync(
          registryPath,
          JSON.stringify({ keyId: parsedRegistry.keyId, registryRaw: parsedRegistry.registryRaw }),
          "utf8",
        );
        const kernelMissing = yield* PluginKernel.makePluginKernel();
        const cpMissing = yield* makePluginControlPlane({
          kernel: kernelMissing,
          ...env,
          registryDir,
          archiveMirrorDir: registryDir,
          watchFiles: false,
        });
        const missingInstall = yield* Effect.result(
          cpMissing.installCatalogPlugin({
            pluginId: "builtin.legacy-importer",
            actor: { kind: "host-client", actorId: "test-host" },
          }),
        );
        expect(missingInstall._tag).toBe("Failure");
        expect(NodeFS.existsSync(NodePath.join(env.rootDir, "tunnel"))).toBe(false);

        // 3) Restore valid Ed25519 signature -> install & load succeed, and read-only import migrates tunnel cleanly.
        NodeFS.writeFileSync(registryPath, originalRegistryRaw, "utf8");
        const kernelGood = yield* PluginKernel.makePluginKernel();
        const cpGood = yield* makePluginControlPlane({
          kernel: kernelGood,
          ...env,
          registryDir,
          archiveMirrorDir: registryDir,
          watchFiles: false,
        });
        yield* cpGood.installCatalogPlugin({
          pluginId: "builtin.legacy-importer",
          actor: { kind: "host-client", actorId: "test-host" },
        });
        const runtime = yield* loadLegacyImporter(cpGood);
        const report = yield* Effect.promise(() =>
          runtime.runLegacyReadOnlyImport({
            sourceBaseDir: legacyRoot,
            sourceBrand: "t3",
            targetStateDir: env.stateDir,
            categories: ["settings"],
            overwrite: true,
          }),
        );
        expect(report.sourceReadOnlyVerified).toBe(true);
        expect(
          NodeFS.existsSync(NodePath.join(env.rootDir, "tunnel", "config", "hysteria.yaml")),
        ).toBe(true);
        const migratedSettings = JSON.parse(
          NodeFS.readFileSync(NodePath.join(env.stateDir, "settings.json"), "utf8"),
        ) as { readonly externalTunnel: { readonly healthUrl: string } };
        expect(migratedSettings.externalTunnel.healthUrl).toBe(
          "https://pc.example.com/.well-known/cobyte/environment",
        );
      }),
  );

  it.effect(
    "Finding 8: verifies bundledPluginsDir (layer === 'bundled') against Ed25519 registry & treeSha256 (missing registry, tampered signature, 1-byte tampered importer.cjs all fail closed; authentic signed bundled plugin succeeds)",
    () =>
      Effect.gen(function* () {
        const env = makeTempEnv();
        const bundledDir = NodePath.join(env.rootDir, "bundled-plugins");
        const pluginBundleDir = NodePath.join(bundledDir, "builtin.legacy-importer");
        const scriptsDir = NodePath.resolve(import.meta.dirname, "../../../../scripts");
        const buildOutDir = NodePath.join(env.rootDir, "build-out");

        // Build archive and sign a local-test registry, then unpack plugin into bundledPluginsDir.
        NodeChildProcess.execFileSync(process.execPath, [
          NodePath.join(scriptsDir, "build-legacy-importer-plugin.mjs"),
          buildOutDir,
        ]);
        NodeChildProcess.execFileSync(process.execPath, [
          NodePath.join(scriptsDir, "sign-plugin-catalog.ts"),
          buildOutDir,
          "https://github.com/example/plugins/releases/download/test/",
          "--local-test",
        ]);

        const archiveBytes = NodeFS.readFileSync(
          NodePath.join(buildOutDir, "builtin.legacy-importer-1.0.0-noarch.tgz"),
        );
        const entries = PluginKernel.readSafeTarGzEntries(archiveBytes, {
          maxFileBytes: 96 * 1024 * 1024,
          maxTotalBytes: 256 * 1024 * 1024,
        });
        for (const entry of entries) {
          const dest = NodePath.join(pluginBundleDir, entry.path);
          NodeFS.mkdirSync(NodePath.dirname(dest), { recursive: true });
          NodeFS.writeFileSync(dest, entry.bytes);
        }

        const registryPath = NodePath.join(bundledDir, "registry.json");
        const pubKeyPath = NodePath.join(bundledDir, "registry-public.pem");
        const validRegistryRaw = NodeFS.readFileSync(
          NodePath.join(buildOutDir, "registry.json"),
          "utf8",
        );
        const validPubKeyRaw = NodeFS.readFileSync(
          NodePath.join(buildOutDir, "registry-public.pem"),
          "utf8",
        );

        // 1) Missing registry.json in bundledPluginsDir -> fail closed.
        const cpNoReg = yield* makePluginControlPlane({
          kernel: yield* PluginKernel.makePluginKernel(),
          ...env,
          bundledPluginsDir: bundledDir,
          watchFiles: false,
        });
        expect(yield* cpNoReg.resolveOfficialPluginRoot("builtin.legacy-importer")).toBeUndefined();
        expect((yield* Effect.result(loadLegacyImporter(cpNoReg)))._tag).toBe("Failure");

        // 2) Tampered Ed25519 signature in bundled-plugins/registry.json -> fail closed.
        NodeFS.writeFileSync(pubKeyPath, validPubKeyRaw, "utf8");
        const parsedReg = JSON.parse(validRegistryRaw) as {
          readonly keyId: string;
          readonly registryRaw: string;
          readonly signatureBase64: string;
        };
        const badSig = Buffer.from(parsedReg.signatureBase64, "base64");
        badSig[0] = (badSig[0] ?? 0) ^ 0xff;
        NodeFS.writeFileSync(
          registryPath,
          JSON.stringify({ ...parsedReg, signatureBase64: badSig.toString("base64") }),
          "utf8",
        );
        const cpBadSig = yield* makePluginControlPlane({
          kernel: yield* PluginKernel.makePluginKernel(),
          ...env,
          bundledPluginsDir: bundledDir,
          watchFiles: false,
        });
        expect(
          yield* cpBadSig.resolveOfficialPluginRoot("builtin.legacy-importer"),
        ).toBeUndefined();
        expect((yield* Effect.result(loadLegacyImporter(cpBadSig)))._tag).toBe("Failure");

        // 3) Valid signature, but 1-byte tampered bundled-plugins/builtin.legacy-importer/dist/importer.cjs -> fail closed!
        NodeFS.writeFileSync(registryPath, validRegistryRaw, "utf8");
        const importerCjsPath = NodePath.join(pluginBundleDir, "dist", "importer.cjs");
        const originalCjs = NodeFS.readFileSync(importerCjsPath);
        const tamperedCjs = Buffer.from(originalCjs);
        tamperedCjs[tamperedCjs.length - 1] = (tamperedCjs[tamperedCjs.length - 1] ?? 0) ^ 0x01;
        NodeFS.writeFileSync(importerCjsPath, tamperedCjs);
        const cpTampered = yield* makePluginControlPlane({
          kernel: yield* PluginKernel.makePluginKernel(),
          ...env,
          bundledPluginsDir: bundledDir,
          watchFiles: false,
        });
        expect(
          yield* cpTampered.resolveOfficialPluginRoot("builtin.legacy-importer"),
        ).toBeUndefined();
        expect((yield* Effect.result(loadLegacyImporter(cpTampered)))._tag).toBe("Failure");

        // 4) Restore authentic importer.cjs -> bundled layer passes Ed25519 + treeSha256 gate and loads cleanly!
        NodeFS.writeFileSync(importerCjsPath, originalCjs);
        const cpValid = yield* makePluginControlPlane({
          kernel: yield* PluginKernel.makePluginKernel(),
          ...env,
          bundledPluginsDir: bundledDir,
          watchFiles: false,
        });
        expect(yield* cpValid.resolveOfficialPluginRoot("builtin.legacy-importer")).toBe(
          pluginBundleDir,
        );
        const runtime = yield* loadLegacyImporter(cpValid);
        expect(typeof runtime.runLegacyReadOnlyImport).toBe("function");
      }),
  );
});
