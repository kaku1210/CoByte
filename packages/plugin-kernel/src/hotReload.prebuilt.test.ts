// @effect-diagnostics nodeBuiltinImport:off - Tests exercise prebuilt CJS disk loading and revision-scoped disposal.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import type { CoBytePluginManifest } from "@cobyte/plugin-sdk/manifest";
import { makeHotReloadController } from "./hotReload.ts";
import { makeHostModuleRegistry } from "./hostModules.ts";
import { makeRevisionManager } from "./revision.ts";

const tempDirs: string[] = [];

function makeTempDir() {
  return Effect.promise(async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cobyte-hotreload2-"));
    tempDirs.push(dir);
    return dir;
  });
}

function makeManifest(
  overrides: Partial<CoBytePluginManifest> & { readonly id: string },
): CoBytePluginManifest {
  const { id, name, version, entryMode, runtimeKind, ...rest } = overrides;
  return {
    id,
    name: name ?? id,
    version: version ?? "1.0.0",
    apiVersion: "1.0.0",
    execution: "trusted-worker",
    trust: "builtin",
    entryMode: entryMode ?? "prebuilt",
    runtimeKind: runtimeKind ?? "pure-js",
    permissions: { storage: "none" },
    ...rest,
  };
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => NodeFSP.rm(dir, { recursive: true, force: true })),
  );
});

describe("Dual-mode Hot-Reload 2.0", () => {
  it.effect(
    "loads prebuilt CJS entries directly with zero esbuild, verifies SHA-256, and publishes empty revisions on disable",
    () =>
      Effect.gen(function* () {
        const dir = yield* makeTempDir();
        const entryPath = NodePath.join(dir, "dist/server.cjs");
        const code = `
          let disposed = false;
          module.exports = {
            tag: "prebuilt-v1",
            dispose() {
              globalThis.__cobyteHotReloadDisposed = (globalThis.__cobyteHotReloadDisposed || 0) + 1;
              disposed = true;
            }
          };
        `;
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(NodePath.dirname(entryPath), { recursive: true });
          await NodeFSP.writeFile(entryPath, code, "utf8");
        });
        const expectedSha = NodeCrypto.createHash("sha256").update(code, "utf8").digest("hex");

        const hostModules = makeHostModuleRegistry();
        const revisions = yield* makeRevisionManager({ graceMs: 10, forceReapMs: 60_000 });
        const controller = yield* makeHotReloadController({ hostModules, revisions });

        const manifest = makeManifest({ id: "official.scm-github", entryMode: "prebuilt" });

        // 1. Wrong SHA-256 keeps previous revision untouched
        const badSha = yield* controller.reloadFromSources([
          { manifest, entryPath, expectedSha256: "0".repeat(64) },
        ]);
        expect(badSha.status).toBe("kept-previous-on-error");
        if (badSha.status === "kept-previous-on-error") {
          expect(badSha.error.tag).toBe("PrebuiltDigestMismatchError");
        }

        // 2. Matching SHA-256 loads directly via prebuilt fast path
        const loaded = yield* controller.reloadFromSources(
          [{ manifest, entryPath, expectedSha256: expectedSha }],
          { nowMs: 1000 },
        );
        expect(loaded.status).toBe("reloaded");
        if (loaded.status === "reloaded") {
          expect(loaded.prebuiltCount).toBe(1);
          expect(loaded.compiledCount).toBe(0);
        }

        // 3. Disabling last plugin installs clean empty revision and runs dispose finalizer on sweep
        (globalThis as Record<string, unknown>).__cobyteHotReloadDisposed = 0;
        const emptied = yield* controller.reloadFromSources([], { nowMs: 1100 });
        expect(emptied.status).toBe("reloaded");
        const activeAfter = yield* revisions.active();
        expect(activeAfter.manifests).toHaveLength(0);

        yield* revisions.sweep(1200);
        expect((globalThis as Record<string, unknown>).__cobyteHotReloadDisposed).toBe(1);
      }),
  );

  it.effect(
    "invokes graceful terminate hook for child-process-native and signals restartRequiredPlugins for desktop-main updates",
    () =>
      Effect.gen(function* () {
        const dir = yield* makeTempDir();
        const nativeEntry = NodePath.join(dir, "native.cjs");
        const desktopEntry = NodePath.join(dir, "desktop.cjs");
        yield* Effect.promise(async () => {
          await NodeFSP.writeFile(nativeEntry, "module.exports = { v: 1 };", "utf8");
          await NodeFSP.writeFile(desktopEntry, "module.exports = { v: 1 };", "utf8");
        });

        const swappedNatives: string[] = [];
        const hostModules = makeHostModuleRegistry();
        const revisions = yield* makeRevisionManager();
        const controller = yield* makeHotReloadController({
          hostModules,
          revisions,
          onBeforeSwapNative: (pluginId) =>
            Effect.sync(() => {
              swappedNatives.push(pluginId);
            }),
        });

        const nativeManifest = makeManifest({
          id: "official.speech-native",
          runtimeKind: "child-process-native",
        });
        const desktopManifest = makeManifest({
          id: "official.preview",
          runtimeKind: "desktop-main",
        });

        const boot = yield* controller.reloadFromSources([
          { manifest: nativeManifest, entryPath: nativeEntry },
          { manifest: desktopManifest, entryPath: desktopEntry },
        ]);
        expect(boot.status).toBe("reloaded");
        expect(swappedNatives).toEqual(["official.speech-native"]);
        if (boot.status === "reloaded") {
          expect(boot.restartRequiredPlugins).toBeUndefined();
        }

        yield* Effect.promise(() =>
          NodeFSP.writeFile(desktopEntry, "module.exports = { v: 2 };", "utf8"),
        );
        const updated = yield* controller.reloadFromSources([
          { manifest: nativeManifest, entryPath: nativeEntry },
          { manifest: desktopManifest, entryPath: desktopEntry },
        ]);
        expect(updated.status).toBe("reloaded");
        if (updated.status === "reloaded") {
          expect(updated.restartRequiredPlugins).toEqual(["official.preview"]);
        }
      }),
  );
});
