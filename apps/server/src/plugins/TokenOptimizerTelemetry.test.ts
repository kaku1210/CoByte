// @effect-diagnostics nodeBuiltinImport:off -- Integration test installs a locally signed release archive in an isolated profile.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as PluginKernel from "@cobyte/plugin-kernel";

import { CONTEXT_XRAY_PLUGIN_ID } from "./TokenOptimizerTelemetry.ts";
import { makePluginControlPlane } from "./PluginControlPlane.ts";

describe("TokenOptimizerTelemetry", () => {
  it.effect("tracks open, turn, model-switch, and compact boundaries via PluginKernel hooks", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const kernel = yield* PluginKernel.makePluginKernel();
        const dir = yield* Effect.acquireRelease(
          Effect.sync(() =>
            NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-context-xray-")),
          ),
          (temp) => Effect.sync(() => NodeFS.rmSync(temp, { recursive: true, force: true })),
        );
        const scripts = NodePath.resolve(import.meta.dirname, "../../../../scripts");
        NodeChildProcess.execFileSync(process.execPath, [
          NodePath.join(scripts, "build-context-xray-plugin.mjs"),
          dir,
        ]);
        NodeChildProcess.execFileSync(process.execPath, [
          NodePath.join(scripts, "sign-plugin-catalog.ts"),
          dir,
          "https://github.com/downloads/",
          "--local-test",
        ]);
        const cp = yield* makePluginControlPlane({
          kernel,
          stateDir: NodePath.join(dir, "state"),
          logsDir: NodePath.join(dir, "logs"),
          pluginConfigPath: NodePath.join(dir, "plugins.yml"),
          pluginsDir: NodePath.join(dir, "installed"),
          registryDir: dir,
          archiveMirrorDir: dir,
          watchFiles: false,
        });
        const actor = { kind: "host-client" as const, actorId: "test" };
        expect(cp.tokenOptimizer.current).toBeUndefined();
        yield* cp.installCatalogPlugin({ pluginId: CONTEXT_XRAY_PLUGIN_ID, actor });
        const telemetry = cp.tokenOptimizer.current;
        if (!telemetry) throw new Error("Verified X-Ray installation must attach its observer.");

        yield* kernel.hooks.runOpenPrepare({
          threadId: "thread-1",
          revision: 1,
          modelId: "claude-opus-4-6",
        });
        yield* kernel.hooks.runOpenAfterPrepare({
          threadId: "thread-1",
          providerSessionId: "psess-1",
          revision: 1,
        });
        yield* kernel.hooks.runTurnBefore({
          threadId: "thread-1",
          revision: 1,
          projectedMessage: "hello",
        });
        yield* kernel.hooks.runOpenPrepare({
          threadId: "thread-1",
          revision: 1,
          modelId: "gpt-5.4",
        });
        yield* kernel.hooks.runTurnBefore({
          threadId: "thread-1",
          revision: 2,
          projectedMessage: "after hot reload revision drift",
        });

        const drifted = telemetry.getThreadSummary("thread-1");
        expect(drifted.tracked).toBe(true);
        expect(drifted.openSessionCount).toBe(1);
        expect(drifted.observedTurns).toBe(2);
        expect(drifted.modelSwitches).toBe(1);
        expect(drifted.lastModelId).toBe("gpt-5.4");
        expect(drifted.prefixHashStable).toBe(false);
        expect(telemetry.getOverview().prefixViolations).toBe(1);

        // Compaction legally resets the pinned revision and prefix stability.
        yield* kernel.hooks.runCompactBefore({
          threadId: "thread-1",
          revision: 2,
        });
        const compacted = telemetry.getThreadSummary("thread-1");
        expect(compacted.compactCount).toBe(1);
        expect(compacted.prefixHashStable).toBe(true);
        expect(compacted.pinnedRevision).toBe(2);
        expect(compacted.recentEvents.at(-1)?.kind).toBe("compact-before");

        const untracked = telemetry.getThreadSummary("thread-unknown");
        expect(untracked.tracked).toBe(false);
        expect(untracked.observedTurns).toBe(0);

        yield* cp.setPluginEnabled({ pluginId: CONTEXT_XRAY_PLUGIN_ID, enabled: false, actor });
        expect(cp.tokenOptimizer.current).toBeUndefined();
        const openHooks = yield* kernel.hooks.listByHook("agent.open.before");
        expect(openHooks.some((hook) => hook.pluginId === CONTEXT_XRAY_PLUGIN_ID)).toBe(false);
        yield* cp.setPluginEnabled({ pluginId: CONTEXT_XRAY_PLUGIN_ID, enabled: true, actor });
        expect(cp.tokenOptimizer.current?.getOverview().totalObservedTurns).toBe(0);
        yield* cp.uninstallPlugin({ pluginId: CONTEXT_XRAY_PLUGIN_ID, actor });
        expect(cp.tokenOptimizer.current).toBeUndefined();
      }),
    ),
  );
});
