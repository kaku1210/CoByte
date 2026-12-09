// @effect-diagnostics nodeBuiltinImport:off -- Two-tier plugin discovery integration tests create real temp directories on disk.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as PluginKernel from "@cobyte/plugin-kernel";
import {
  makePluginControlPlane,
  resolveDefaultBundledPluginsDir,
} from "./plugins/PluginControlPlane.ts";

const tempDirs: Array<string> = [];
const encodeJsonValue = Schema.encodeUnknownSync(Schema.Json);

function makeTempEnv() {
  const rootDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-twotier-test-"));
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

describe("Two-Tier Bundled & User Plugin Discovery (Wave 2b)", () => {
  it.effect(
    "loads the 5 default-bundled official plugins enabled by default, respects disable persistence, enforces approval for overrides, and reverts cleanly",
    () =>
      Effect.gen(function* () {
        const env = makeTempEnv();
        const bundledDir = resolveDefaultBundledPluginsDir();
        expect(bundledDir).toBeDefined();

        const kernel = yield* PluginKernel.makePluginKernel();
        const syncedHistory: Array<Readonly<Record<string, boolean>>> = [];

        const cp = yield* makePluginControlPlane({
          kernel,
          ...env,
          bundledPluginsDir: bundledDir,
          watchFiles: false,
        });
        const unsub = cp.onPluginsSynced((snapshot) => {
          syncedHistory.push(snapshot.enabledByPlugin);
        });

        const initial = yield* cp.getState();
        // Verify WS RPC Schema.Json wire compatibility (no undefined values in serialized properties).
        expect(() => encodeJsonValue(initial)).not.toThrow();
        const bundledEntries = initial.plugins.filter((p) => p.bundled === true);
        expect(bundledEntries.map((p) => p.id).sort()).toEqual([
          "builtin.legacy-importer",
          "official.preview",
          "official.scm-github",
          "official.scm-gitlab",
          "official.snapshot",
        ]);
        const bundledImporterRoot = yield* cp.resolveOfficialPluginRoot("builtin.legacy-importer");
        expect(bundledImporterRoot).toBeDefined();
        for (const entry of bundledEntries) {
          expect(entry.enabled).toBe(true);
          expect(entry.status).toBe("active");
          expect(entry.overridden).toBe(false);
          expect(entry.entryMode).toBe("prebuilt");
        }

        // Disable official.scm-github -> persists enabled: false across reload and notifies listeners.
        const hostActor = { kind: "host-client" as const, actorId: "tester" };
        const disableRes = yield* cp.setPluginEnabled({
          pluginId: "official.scm-github",
          enabled: false,
          actor: hostActor,
        });
        expect(disableRes.status).toBe("applied");
        expect(yield* cp.isPluginEnabled("official.scm-github")).toBe(false);
        expect(syncedHistory.at(-1)?.["official.scm-github"]).toBe(false);

        yield* cp.reloadFromDisk({ reason: "verify-disable-persists" });
        expect(yield* cp.isPluginEnabled("official.scm-github")).toBe(false);

        // Re-enable official.scm-github before testing override security.
        yield* cp.setPluginEnabled({
          pluginId: "official.scm-github",
          enabled: true,
          actor: hostActor,
        });
        expect(yield* cp.isPluginEnabled("official.scm-github")).toBe(true);

        // Drop an UNAPPROVED user-layer override for official.scm-github -> must NOT silently override!
        const overrideDir = NodePath.join(env.pluginsDir, "official.scm-github", "1.1.0");
        NodeFS.mkdirSync(NodePath.join(overrideDir, "dist"), { recursive: true });
        NodeFS.mkdirSync(NodePath.join(overrideDir, "client"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(overrideDir, "cobyte-plugin.json"),
          JSON.stringify(
            {
              id: "official.scm-github",
              name: "GitHub Integration (User Override)",
              version: "1.1.0",
              apiVersion: "1.0.0",
              minApiVersion: "1.0.0",
              execution: "trusted-worker",
              trust: "verified-community",
              entryMode: "prebuilt",
              runtimeKind: "pure-js",
              defaultEnabled: true,
              entry: { server: "dist/server.cjs" },
              permissions: {
                rpcScopes: ["scm:read", "scm:write"],
                networkHosts: ["api.github.com"],
                storage: "none",
              },
            },
            null,
            2,
          ),
        );
        NodeFS.writeFileSync(
          NodePath.join(overrideDir, "dist", "server.cjs"),
          "module.exports = { activate() {}, deactivate() {} };\n",
        );
        NodeFS.writeFileSync(
          NodePath.join(overrideDir, "client", "panel.js"),
          "export const ok = true;\n",
        );

        yield* cp.reloadFromDisk({ reason: "unapproved-override" });
        let afterOverride = yield* cp.getState();
        let gh = afterOverride.plugins.find((p) => p.id === "official.scm-github");
        expect(gh?.version).toBe("1.0.0");
        expect(gh?.overridden).toBe(false);

        // Host user explicitly approves/enables override -> 1.1.0 becomes active, bundledVersion stays 1.0.0.
        yield* cp.setPluginEnabled({
          pluginId: "official.scm-github",
          enabled: true,
          actor: hostActor,
        });
        afterOverride = yield* cp.getState();
        gh = afterOverride.plugins.find((p) => p.id === "official.scm-github");
        expect(gh?.version).toBe("1.1.0");
        expect(gh?.overridden).toBe(true);
        expect(gh?.bundledVersion).toBe("1.0.0");

        // Verify client asset resolution and path traversal rejection.
        const assetOk = yield* cp.resolveClientAssetFile({
          pluginId: "official.scm-github",
          version: "1.1.0",
          relativeAssetPath: "panel.js",
        });
        expect(assetOk.ok).toBe(true);
        const assetTraversal = yield* cp.resolveClientAssetFile({
          pluginId: "official.scm-github",
          version: "1.1.0",
          relativeAssetPath: "../cobyte-plugin.json",
        });
        expect(assetTraversal.ok).toBe(false);
        if (!assetTraversal.ok) {
          expect(assetTraversal.status).toBe(400);
        }

        // Revert to bundled restores v1.0.0 and clears overridden flag.
        const revert = yield* cp.revertBundledPlugin({
          pluginId: "official.scm-github",
          actor: hostActor,
        });
        expect(revert.revertedToVersion).toBe("1.0.0");
        const afterRevert = yield* cp.getState();
        const ghAfter = afterRevert.plugins.find((p) => p.id === "official.scm-github");
        expect(ghAfter?.version).toBe("1.0.0");
        expect(ghAfter?.overridden).toBe(false);
        expect(ghAfter?.enabled).toBe(true);

        unsub();
      }),
  );

  it.effect(
    "publishes a clean empty revision when the last enabled dynamic plugin is disabled and tracks restartRequired for desktop-main updates",
    () =>
      Effect.gen(function* () {
        const env = makeTempEnv();
        const customBundledDir = NodePath.join(env.rootDir, "bundled");
        const pluginDir = NodePath.join(customBundledDir, "official.desktop-probe");
        NodeFS.mkdirSync(NodePath.join(pluginDir, "dist"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(pluginDir, "cobyte-plugin.json"),
          JSON.stringify(
            {
              id: "official.desktop-probe",
              name: "Desktop Probe",
              version: "1.0.0",
              apiVersion: "1.0.0",
              minApiVersion: "1.0.0",
              execution: "trusted-worker",
              trust: "builtin",
              entryMode: "prebuilt",
              runtimeKind: "desktop-main",
              defaultEnabled: true,
              entry: { server: "dist/server.cjs" },
              permissions: { storage: "none" },
            },
            null,
            2,
          ),
        );
        NodeFS.writeFileSync(
          NodePath.join(pluginDir, "dist", "server.cjs"),
          "module.exports = { activate() {} };\n",
        );

        // Sign customBundledDir so official.desktop-probe passes Ed25519 + treeSha256 bundled integrity gate.
        const { publicKey, privateKey } = NodeCrypto.generateKeyPairSync("ed25519", {
          publicKeyEncoding: { type: "spki", format: "pem" },
          privateKeyEncoding: { type: "pkcs8", format: "pem" },
        });
        const treeSha256 = PluginKernel.archiveTreeDigest([
          {
            path: "cobyte-plugin.json",
            bytes: NodeFS.readFileSync(NodePath.join(pluginDir, "cobyte-plugin.json")),
          },
          {
            path: "dist/server.cjs",
            bytes: NodeFS.readFileSync(NodePath.join(pluginDir, "dist", "server.cjs")),
          },
        ]);
        const registryRaw = JSON.stringify({
          schemaVersion: 1,
          keyId: "local-test",
          generatedAt: "2026-01-01T00:00:00.000Z",
          plugins: [
            {
              id: "official.desktop-probe",
              name: "Desktop Probe",
              version: "1.0.0",
              description: "Desktop Probe",
              minApiVersion: "1.0.0",
              entryMode: "prebuilt",
              runtimeKind: "desktop-main",
              trust: "official",
              permissions: { storage: "none" },
              assets: [
                {
                  platform: "noarch",
                  url: "https://github.com/kaku1210/CoByte/releases/download/test/official.desktop-probe-1.0.0-noarch.tgz",
                  sha256: "0".repeat(64),
                  treeSha256,
                  sizeBytes: 128,
                },
              ],
            },
          ],
        });
        const signatureBase64 = NodeCrypto.sign(
          null,
          Buffer.from(registryRaw, "utf8"),
          privateKey,
        ).toString("base64");
        NodeFS.writeFileSync(
          NodePath.join(customBundledDir, "registry.json"),
          JSON.stringify({ keyId: "local-test", registryRaw, signatureBase64 }),
          "utf8",
        );
        NodeFS.writeFileSync(
          NodePath.join(customBundledDir, "registry-public.pem"),
          publicKey,
          "utf8",
        );

        const kernel = yield* PluginKernel.makePluginKernel();
        const cp = yield* makePluginControlPlane({
          kernel,
          ...env,
          bundledPluginsDir: customBundledDir,
          watchFiles: false,
        });

        const revBeforeDisable = (yield* kernel.revisions.active()).rev;
        const hostActor = { kind: "host-client" as const, actorId: "tester" };

        // Disabling the ONLY enabled dynamic plugin MUST publish a new clean revision!
        yield* cp.setPluginEnabled({
          pluginId: "official.desktop-probe",
          enabled: false,
          actor: hostActor,
        });
        const revAfterDisable = (yield* kernel.revisions.active()).rev;
        expect(revAfterDisable).toBeGreaterThan(revBeforeDisable);

        // Re-enable, then install an approved user-layer update for desktop-main -> restartRequired!
        yield* cp.setPluginEnabled({
          pluginId: "official.desktop-probe",
          enabled: true,
          actor: hostActor,
        });
        const userUpdateDir = NodePath.join(env.pluginsDir, "official.desktop-probe", "1.0.1");
        NodeFS.mkdirSync(NodePath.join(userUpdateDir, "dist"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(userUpdateDir, "cobyte-plugin.json"),
          JSON.stringify(
            {
              id: "official.desktop-probe",
              name: "Desktop Probe",
              version: "1.0.1",
              apiVersion: "1.0.0",
              minApiVersion: "1.0.0",
              execution: "trusted-worker",
              trust: "verified-community",
              entryMode: "prebuilt",
              runtimeKind: "desktop-main",
              defaultEnabled: true,
              entry: { server: "dist/server.cjs" },
              permissions: { storage: "none" },
            },
            null,
            2,
          ),
        );
        NodeFS.writeFileSync(
          NodePath.join(userUpdateDir, "dist", "server.cjs"),
          "module.exports = { activate() { return 2; } };\n",
        );
        yield* cp.reloadFromDisk({ reason: "desktop-main-user-update-discovered" });
        yield* cp.setPluginEnabled({
          pluginId: "official.desktop-probe",
          enabled: true,
          actor: hostActor,
        });
        const state = yield* cp.getState();
        expect(state.restartRequiredPlugins).toContain("official.desktop-probe");
        expect(state.plugins.find((p) => p.id === "official.desktop-probe")?.restartRequired).toBe(
          true,
        );
      }),
  );
});
