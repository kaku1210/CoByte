import { describe, expect, it } from "vite-plus/test";

import {
  buildPluginClientAssetUrl,
  computeSha256HexWeb,
  isSafeUiModuleAssetPath,
  isTrustedFirstPartyUiModule,
  verifyUiModuleAssetSha256,
} from "./moduleProtocol.ts";

describe("plugin-ui-renderer cross-surface moduleProtocol", () => {
  it("validates safe relative asset paths and builds encoded client asset URLs", () => {
    expect(isSafeUiModuleAssetPath("index.js")).toBe(true);
    expect(isSafeUiModuleAssetPath("chunks/viewer.wasm")).toBe(true);
    expect(isSafeUiModuleAssetPath("../secret.js")).toBe(false);
    expect(isSafeUiModuleAssetPath("/etc/passwd")).toBe(false);
    expect(isSafeUiModuleAssetPath("a\\b.js")).toBe(false);
    expect(isSafeUiModuleAssetPath("C:/windows/win.ini")).toBe(false);

    expect(
      buildPluginClientAssetUrl({
        pluginId: "official.scm-github",
        version: "1.0.0",
        assetPath: "chunks/panel.mjs",
      }),
    ).toBe("/api/plugins/official.scm-github/1.0.0/client/chunks/panel.mjs");

    expect(() =>
      buildPluginClientAssetUrl({
        pluginId: "official.scm-github",
        version: "1.0.0",
        assetPath: "../escape.mjs",
      }),
    ).toThrow(/Unsafe plugin client asset path/);
  });

  it("verifies SHA-256 integrity via Web Crypto and classifies trust tiers", async () => {
    const payload = new TextEncoder().encode("export function mount() {}");
    const digest = await computeSha256HexWeb(payload);

    const valid = await verifyUiModuleAssetSha256(payload, digest);
    expect(valid.ok).toBe(true);
    expect(valid.actualSha256).toBe(digest);

    const invalid = await verifyUiModuleAssetSha256(payload, "0".repeat(64));
    expect(invalid.ok).toBe(false);

    expect(isTrustedFirstPartyUiModule("builtin")).toBe(true);
    expect(isTrustedFirstPartyUiModule("official")).toBe(true);
    expect(isTrustedFirstPartyUiModule("community")).toBe(false);
    expect(isTrustedFirstPartyUiModule("local-dev")).toBe(false);
  });
});
