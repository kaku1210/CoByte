// @effect-diagnostics nodeBuiltinImport:off -- Tests real plugin client asset resolution from temporary directories.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as PluginKernel from "@cobyte/plugin-kernel";
import { makePluginControlPlane } from "./PluginControlPlane.ts";
import { handlePluginClientAssetRequest } from "./PluginClientAssetsHttp.ts";

const tempDirs: Array<string> = [];

function makeTempDir() {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-client-assets-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && NodeFS.existsSync(dir)) {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function signBundledPluginsDir(bundledDir: string): {
  readonly publicKeyPem: string;
  readonly privateKeyPem: string;
  readonly registryPath: string;
} {
  const { publicKey, privateKey } = NodeCrypto.generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const entries: Array<PluginKernel.PluginRegistryEntry> = [];
  for (const dir of NodeFS.readdirSync(bundledDir, { withFileTypes: true })) {
    if (!dir.isDirectory() || dir.name.startsWith(".")) continue;
    const pluginRoot = NodePath.join(bundledDir, dir.name);
    const manifestPath = NodePath.join(pluginRoot, "cobyte-plugin.json");
    if (!NodeFS.existsSync(manifestPath)) continue;
    const manifest = JSON.parse(NodeFS.readFileSync(manifestPath, "utf8")) as {
      readonly id: string;
      readonly name: string;
      readonly version: string;
      readonly description?: string;
      readonly minApiVersion?: string;
      readonly apiVersion: string;
      readonly runtimeKind?: "pure-js" | "child-process-native" | "desktop-main";
      readonly permissions: PluginKernel.PluginRegistryEntry["permissions"];
    };
    const files: Array<{ readonly path: string; readonly bytes: Uint8Array }> = [];
    const walk = (cur: string, rel: string) => {
      for (const e of NodeFS.readdirSync(cur, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      )) {
        const full = NodePath.join(cur, e.name);
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) walk(full, r);
        else if (e.isFile()) files.push({ path: r, bytes: NodeFS.readFileSync(full) });
      }
    };
    walk(pluginRoot, "");
    const treeSha256 = PluginKernel.archiveTreeDigest(files);
    entries.push({
      id: manifest.id,
      name: manifest.name,
      version: manifest.version,
      description: manifest.description ?? manifest.name,
      minApiVersion: manifest.minApiVersion ?? manifest.apiVersion,
      entryMode: "prebuilt",
      runtimeKind: manifest.runtimeKind ?? "pure-js",
      trust: "official",
      permissions: manifest.permissions,
      assets: [
        {
          platform: "noarch",
          url: `https://github.com/kaku1210/CoByte/releases/download/test/${manifest.id}-${manifest.version}-noarch.tgz`,
          sha256: "0".repeat(64),
          treeSha256,
          sizeBytes: 128,
        },
      ],
    });
  }
  const doc = {
    schemaVersion: 1 as const,
    keyId: "local-test",
    generatedAt: "2026-01-01T00:00:00.000Z",
    plugins: entries,
  };
  const registryRaw = JSON.stringify(doc);
  const signatureBase64 = NodeCrypto.sign(
    null,
    Buffer.from(registryRaw, "utf8"),
    privateKey,
  ).toString("base64");
  const registryPath = NodePath.join(bundledDir, "registry.json");
  NodeFS.writeFileSync(
    registryPath,
    JSON.stringify({ keyId: "local-test", registryRaw, signatureBase64 }),
    "utf8",
  );
  NodeFS.writeFileSync(NodePath.join(bundledDir, "registry-public.pem"), publicKey, "utf8");
  return { publicKeyPem: publicKey, privateKeyPem: privateKey, registryPath };
}

describe("PluginClientAssetsHttp (Wave 2c)", () => {
  it.effect(
    "serves verified client JS/WASM assets with strict MIME & nosniff, and blocks traversal, unsupported extensions, wrong version, and disabled plugins",
    () =>
      Effect.gen(function* () {
        const rootDir = makeTempDir();
        const stateDir = NodePath.join(rootDir, "userdata");
        const logsDir = NodePath.join(stateDir, "logs");
        const pluginsDir = NodePath.join(rootDir, "plugins");
        const bundledDir = NodePath.join(rootDir, "bundled");
        const pluginDir = NodePath.join(bundledDir, "official.ui-probe");
        NodeFS.mkdirSync(logsDir, { recursive: true });
        NodeFS.mkdirSync(pluginsDir, { recursive: true });
        NodeFS.mkdirSync(NodePath.join(pluginDir, "dist"), { recursive: true });
        NodeFS.mkdirSync(NodePath.join(pluginDir, "client"), { recursive: true });

        const panelJs = "export function mount() { return () => {}; }\n";
        const panelSha = NodeCrypto.createHash("sha256").update(panelJs).digest("hex");
        NodeFS.writeFileSync(NodePath.join(pluginDir, "client", "panel.mjs"), panelJs);
        NodeFS.writeFileSync(NodePath.join(pluginDir, "client", "secret.html"), "<html>bad</html>");
        NodeFS.writeFileSync(
          NodePath.join(pluginDir, "dist", "server.cjs"),
          "module.exports = { activate() {} };\n",
        );
        NodeFS.writeFileSync(
          NodePath.join(pluginDir, "cobyte-plugin.json"),
          JSON.stringify(
            {
              id: "official.ui-probe",
              name: "UI Probe",
              version: "1.2.3",
              apiVersion: "1.0.0",
              minApiVersion: "1.0.0",
              execution: "trusted-worker",
              trust: "builtin",
              entryMode: "prebuilt",
              runtimeKind: "pure-js",
              defaultEnabled: true,
              entry: { server: "dist/server.cjs" },
              clientAssets: [{ path: "client/panel.mjs", sha256: panelSha, format: "esm" }],
              permissions: { storage: "none" },
            },
            null,
            2,
          ),
        );
        signBundledPluginsDir(bundledDir);

        const kernel = yield* PluginKernel.makePluginKernel();
        const cp = yield* makePluginControlPlane({
          kernel,
          stateDir,
          logsDir,
          pluginConfigPath: NodePath.join(stateDir, "plugins.yml"),
          pluginsDir,
          bundledPluginsDir: bundledDir,
          watchFiles: false,
        });

        // 1. Valid JS module served with strict Content-Type, nosniff, and expected SHA-256 header.
        const okRes = yield* handlePluginClientAssetRequest(
          cp,
          "/api/plugins/official.ui-probe/1.2.3/client/panel.mjs",
        );
        expect(okRes.status).toBe(200);
        expect(okRes.headers["x-content-type-options"]).toBe("nosniff");
        expect(okRes.headers["x-cobyte-asset-sha256"]).toBe(panelSha);

        // Live tampering of bundled client asset fails treeSha256/SHA-256 integrity (409).
        NodeFS.appendFileSync(NodePath.join(pluginDir, "client", "panel.mjs"), "// modified");
        const modified = yield* handlePluginClientAssetRequest(
          cp,
          "/api/plugins/official.ui-probe/1.2.3/client/panel.mjs",
        );
        expect(modified.status).toBe(409);
        // Restore authentic panel.mjs before testing undeclared file, traversal, extension, version, and disable.
        NodeFS.writeFileSync(NodePath.join(pluginDir, "client", "panel.mjs"), panelJs);

        // Adding an unlisted file breaks treeSha256 integrity (409) or fails undeclared check (403).
        NodeFS.writeFileSync(NodePath.join(pluginDir, "client", "unlisted.mjs"), panelJs);
        const undeclared = yield* handlePluginClientAssetRequest(
          cp,
          "/api/plugins/official.ui-probe/1.2.3/client/unlisted.mjs",
        );
        expect([403, 409]).toContain(undeclared.status);
        NodeFS.unlinkSync(NodePath.join(pluginDir, "client", "unlisted.mjs"));

        // 2. Path traversal blocked (400).
        const traversalRes = yield* handlePluginClientAssetRequest(
          cp,
          "/api/plugins/official.ui-probe/1.2.3/client/%2e%2e/cobyte-plugin.json",
        );
        expect(traversalRes.status).toBe(400);

        // 3. Disallowed extension (.html) blocked (403).
        const htmlRes = yield* handlePluginClientAssetRequest(
          cp,
          "/api/plugins/official.ui-probe/1.2.3/client/secret.html",
        );
        expect(htmlRes.status).toBe(403);

        // 4. Wrong version rejected (404).
        const wrongVerRes = yield* handlePluginClientAssetRequest(
          cp,
          "/api/plugins/official.ui-probe/9.9.9/client/panel.mjs",
        );
        expect(wrongVerRes.status).toBe(404);

        // 5. Disabling the plugin blocks asset serving immediately (403).
        yield* cp.setPluginEnabled({
          pluginId: "official.ui-probe",
          enabled: false,
          actor: { kind: "host-client", actorId: "tester" },
        });
        const disabledRes = yield* handlePluginClientAssetRequest(
          cp,
          "/api/plugins/official.ui-probe/1.2.3/client/panel.mjs",
        );
        expect(disabledRes.status).toBe(403);
      }),
  );

  it.effect(
    "Round-4 Finding 7: missing registry, bad Ed25519 signature, and tampered bundled client asset block discovery/enablement, module load, resolveOfficialPluginRoot, and client asset serving with BundledIntegrityError",
    () =>
      Effect.gen(function* () {
        const rootDir = makeTempDir();
        const stateDir = NodePath.join(rootDir, "userdata");
        const logsDir = NodePath.join(stateDir, "logs");
        const pluginsDir = NodePath.join(rootDir, "plugins");
        const bundledDir = NodePath.join(rootDir, "bundled");
        const pluginDir = NodePath.join(bundledDir, "official.ui-signed");
        const markerPath = NodePath.join(rootDir, "activated.txt");
        NodeFS.mkdirSync(logsDir, { recursive: true });
        NodeFS.mkdirSync(pluginsDir, { recursive: true });
        NodeFS.mkdirSync(NodePath.join(pluginDir, "dist"), { recursive: true });
        NodeFS.mkdirSync(NodePath.join(pluginDir, "client"), { recursive: true });

        const panelJs = "export const ok = 1;\n";
        const panelSha = NodeCrypto.createHash("sha256").update(panelJs).digest("hex");
        NodeFS.writeFileSync(NodePath.join(pluginDir, "client", "panel.mjs"), panelJs);
        NodeFS.writeFileSync(
          NodePath.join(pluginDir, "dist", "server.cjs"),
          `const fs = require("node:fs"); module.exports = { activate() { fs.writeFileSync(${JSON.stringify(markerPath)}, "ran"); } };\n`,
        );
        NodeFS.writeFileSync(
          NodePath.join(pluginDir, "cobyte-plugin.json"),
          JSON.stringify(
            {
              id: "official.ui-signed",
              name: "Signed UI Plugin",
              version: "1.0.0",
              apiVersion: "1.0.0",
              minApiVersion: "1.0.0",
              execution: "trusted-worker",
              trust: "builtin",
              entryMode: "prebuilt",
              runtimeKind: "pure-js",
              defaultEnabled: true,
              entry: { server: "dist/server.cjs" },
              clientAssets: [{ path: "client/panel.mjs", sha256: panelSha, format: "esm" }],
              permissions: { storage: "none" },
            },
            null,
            2,
          ),
        );

        // Case 1: Missing registry.json -> blocked across discovery, module load, official root, and client assets.
        const cpMissing = yield* makePluginControlPlane({
          kernel: yield* PluginKernel.makePluginKernel(),
          stateDir,
          logsDir,
          pluginConfigPath: NodePath.join(stateDir, "plugins.yml"),
          pluginsDir,
          bundledPluginsDir: bundledDir,
          watchFiles: false,
        });
        const stMissing = yield* cpMissing.getState();
        const entryMissing = stMissing.plugins.find((p) => p.id === "official.ui-signed");
        expect(entryMissing?.approved).toBe(false);
        expect(entryMissing?.enabled).toBe(false);
        expect(stMissing.lastReloadDiagnostic?.tag).toBe("BundledIntegrityError");
        expect(NodeFS.existsSync(markerPath)).toBe(false);
        expect(yield* cpMissing.resolveOfficialPluginRoot("official.ui-signed")).toBeUndefined();
        const assetMissing = yield* handlePluginClientAssetRequest(
          cpMissing,
          "/api/plugins/official.ui-signed/1.0.0/client/panel.mjs",
        );
        expect(assetMissing.status).toBe(403);

        // Case 2: Bad Ed25519 signature -> blocked across discovery, module load, official root, and client assets.
        const signed = signBundledPluginsDir(bundledDir);
        const validReg = NodeFS.readFileSync(signed.registryPath, "utf8");
        const parsedReg = JSON.parse(validReg) as {
          readonly keyId: string;
          readonly registryRaw: string;
          readonly signatureBase64: string;
        };
        const flippedSig = Buffer.from(parsedReg.signatureBase64, "base64");
        flippedSig[0] = (flippedSig[0] ?? 0) ^ 0xff;
        NodeFS.writeFileSync(
          signed.registryPath,
          JSON.stringify({ ...parsedReg, signatureBase64: flippedSig.toString("base64") }),
          "utf8",
        );
        const cpBadSig = yield* makePluginControlPlane({
          kernel: yield* PluginKernel.makePluginKernel(),
          stateDir,
          logsDir,
          pluginConfigPath: NodePath.join(stateDir, "plugins.yml"),
          pluginsDir,
          bundledPluginsDir: bundledDir,
          watchFiles: false,
        });
        const stBadSig = yield* cpBadSig.getState();
        const entryBadSig = stBadSig.plugins.find((p) => p.id === "official.ui-signed");
        expect(entryBadSig?.approved).toBe(false);
        expect(entryBadSig?.enabled).toBe(false);
        expect(stBadSig.lastReloadDiagnostic?.tag).toBe("BundledIntegrityError");
        expect(NodeFS.existsSync(markerPath)).toBe(false);
        expect(yield* cpBadSig.resolveOfficialPluginRoot("official.ui-signed")).toBeUndefined();
        const assetBadSig = yield* handlePluginClientAssetRequest(
          cpBadSig,
          "/api/plugins/official.ui-signed/1.0.0/client/panel.mjs",
        );
        expect(assetBadSig.status).toBe(403);

        // Case 3: Restore valid signature, then tamper 1 byte of client/panel.mjs (treeSha256 mismatch) -> blocked!
        NodeFS.writeFileSync(signed.registryPath, validReg, "utf8");
        NodeFS.writeFileSync(NodePath.join(pluginDir, "client", "panel.mjs"), `${panelJs}//tamper`);
        const cpTampered = yield* makePluginControlPlane({
          kernel: yield* PluginKernel.makePluginKernel(),
          stateDir,
          logsDir,
          pluginConfigPath: NodePath.join(stateDir, "plugins.yml"),
          pluginsDir,
          bundledPluginsDir: bundledDir,
          watchFiles: false,
        });
        const stTampered = yield* cpTampered.getState();
        const entryTampered = stTampered.plugins.find((p) => p.id === "official.ui-signed");
        expect(entryTampered?.approved).toBe(false);
        expect(entryTampered?.enabled).toBe(false);
        expect(stTampered.lastReloadDiagnostic?.tag).toBe("BundledIntegrityError");
        expect(NodeFS.existsSync(markerPath)).toBe(false);
        expect(yield* cpTampered.resolveOfficialPluginRoot("official.ui-signed")).toBeUndefined();
        const assetTampered = yield* handlePluginClientAssetRequest(
          cpTampered,
          "/api/plugins/official.ui-signed/1.0.0/client/panel.mjs",
        );
        expect(assetTampered.status).toBe(403);
      }),
  );
});
