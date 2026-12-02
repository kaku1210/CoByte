import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  CoBytePluginManifest,
  PluginRegistryDocument,
  computeProfileKey,
  defineServerPlugin,
  isApiVersionCompatible,
  isValidRpcNamespace,
  resolveHostPlatform,
  selectRegistryAssetForPlatform,
} from "./index.ts";

const decodeManifestSync = Schema.decodeUnknownSync(CoBytePluginManifest);
const decodeRegistrySync = Schema.decodeUnknownSync(PluginRegistryDocument);

describe("@cobyte/plugin-sdk public contract", () => {
  it("validates manifests and preserves server plugin definitions", () => {
    const manifest = decodeManifestSync({
      id: "community.hello-cobyte",
      name: "Hello CoByte",
      description: "Minimal example plugin",
      version: "0.1.0",
      apiVersion: "1.0.0",
      minApiVersion: "1.0.0",
      execution: "trusted-worker",
      trust: "local-dev",
      entryMode: "source",
      runtimeKind: "pure-js",
      entry: { server: "./src/index.ts" },
      permissions: {
        rpcScopes: ["orchestration:read"],
        storage: "kv",
        hooks: [{ name: "agent.turn.before", onError: "pass", timeoutMs: 150 }],
      },
    });

    const plugin = defineServerPlugin({
      manifest,
      activate: () => {
        throw new Error("not executed in contract test");
      },
    });

    expect(plugin.manifest.id).toBe("community.hello-cobyte");
    expect(isValidRpcNamespace("plugins.community.hello-cobyte.greet")).toBe(true);
    expect(isValidRpcNamespace("invalid.namespace")).toBe(false);
  });

  it("checks API semver compatibility and selects platform registry assets", () => {
    expect(isApiVersionCompatible("1.2.0", "1.0.0")).toBe(true);
    expect(isApiVersionCompatible("1.0.0", "1.1.0")).toBe(false);
    expect(isApiVersionCompatible("2.0.0", "1.0.0")).toBe(false);

    expect(resolveHostPlatform("darwin", "arm64")).toBe("darwin-arm64");
    expect(resolveHostPlatform("win32", "x64")).toBe("win32-x64");
    expect(resolveHostPlatform("freebsd", "x64")).toBeUndefined();

    const doc = decodeRegistrySync({
      schemaVersion: 1,
      generatedAt: "2026-12-02T00:00:00Z",
      keyId: "official-v1",
      plugins: [
        {
          id: "community.hello-cobyte",
          name: "Hello CoByte",
          description: "Example plugin",
          version: "0.1.0",
          minApiVersion: "1.0.0",
          entryMode: "prebuilt",
          runtimeKind: "pure-js",
          trust: "verified-community",
          permissions: { storage: "none" },
          assets: [
            {
              platform: "noarch",
              url: "https://github.com/kaku1210/CoByte/releases/download/v0.1.0/hello.tgz",
              sha256: "a".repeat(64),
              sizeBytes: 1024,
            },
          ],
        },
      ],
    });

    const entry = doc.plugins[0];
    expect(entry).toBeDefined();
    expect(selectRegistryAssetForPlatform(entry!, "win32-x64")?.platform).toBe("noarch");
  });

  it("computes deterministic CacheGuard profile keys", () => {
    expect(
      computeProfileKey({
        track: "stateless-api",
        prefixChannel: "request-prefix",
        turnAppend: "suffix-request",
        compaction: "host-boundary",
        usageVisibility: "full",
      }),
    ).toBe("stateless-api|request-prefix|suffix-request|host-boundary|full");
  });
});
