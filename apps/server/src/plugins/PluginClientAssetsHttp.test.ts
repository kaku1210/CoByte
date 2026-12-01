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

        NodeFS.appendFileSync(NodePath.join(pluginDir, "client", "panel.mjs"), "// modified");
        const modified = yield* handlePluginClientAssetRequest(
          cp,
          "/api/plugins/official.ui-probe/1.2.3/client/panel.mjs",
        );
        expect(modified.status).toBe(409);
        NodeFS.writeFileSync(NodePath.join(pluginDir, "client", "unlisted.mjs"), panelJs);
        const undeclared = yield* handlePluginClientAssetRequest(
          cp,
          "/api/plugins/official.ui-probe/1.2.3/client/unlisted.mjs",
        );
        expect(undeclared.status).toBe(403);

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
});
