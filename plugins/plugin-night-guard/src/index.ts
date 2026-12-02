import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";
import type { CoBytePluginManifest } from "@cobyte/plugin-sdk/manifest";
import { defineServerPlugin, type PluginServerContext } from "@cobyte/plugin-sdk/server";

import { NIGHT_GUARD_PLUGIN_ID } from "./config.ts";
import { createNightGuardRuntime, type NightGuardRuntime } from "./runtime.ts";
import { createKvBackedNightGuardStore } from "./storage.ts";

export {
  BreakthroughRulesConfigSchema,
  DEFAULT_NIGHT_GUARD_CONFIG,
  isValidIanaTimezone,
  MorningDigestConfigSchema,
  NIGHT_GUARD_PLUGIN_ID,
  NightGuardConfigSchema,
  NightGuardRetentionConfigSchema,
  parseTimeOfDayMinutes,
  QuietHoursConfigSchema,
  validateNightGuardConfig,
  type BreakthroughRulesConfig,
  type MorningDigestConfig,
  type NightGuardConfig,
  type NightGuardConfigValidationResult,
  type NightGuardRetentionConfig,
  type QuietHoursConfig,
} from "./config.ts";
export {
  buildDockPanelUiCommand,
  buildMorningDigestCard,
  buildNightGuardPanelTree,
  formatDigestPlainText,
  validateDeclarativeJsonNode,
} from "./digestCard.ts";
export {
  buildQuietWindowId,
  evaluateQuietWindow,
  getLocalWallClockParts,
  resolveMostRecentClosedWindowId,
  type LocalWallClockParts,
  type ManualQuietOverride,
  type QuietWindowEvaluation,
} from "./quietWindow.ts";
export {
  createNightGuardRuntime,
  NIGHT_GUARD_RPC_METHODS,
  type NightGuardConfigReloadResult,
  type NightGuardRpcMethod,
  type NightGuardRuntime,
  type NightGuardRuntimeOptions,
} from "./runtime.ts";
export {
  createInMemoryNightGuardStore,
  createIsolatedDirNightGuardStore,
  createKvBackedNightGuardStore,
  NightGuardStorageError,
  type NightGuardStateStore,
} from "./storage.ts";
export {
  EMPTY_NIGHT_GUARD_STATE,
  type BotDigestMessage,
  type ChannelDeliveryOutcome,
  type DigestEmitResult,
  type DockPanelUiCommand,
  type EmittedWindowRecord,
  type MorningDigest,
  type MorningDigestApprovalItem,
  type MorningDigestArtifactItem,
  type MorningDigestFailureItem,
  type MorningDigestProjectSummary,
  type NightGuardArtifactSummary,
  type NightGuardDeliveryBridge,
  type NightGuardEvent,
  type NightGuardEventKind,
  type NightGuardEventSeverity,
  type NightGuardPersistedState,
  type NightGuardStatusSnapshot,
  type NotificationDecision,
  type QueuedNightGuardEvent,
} from "./types.ts";

export const NIGHT_GUARD_MANIFEST: CoBytePluginManifest = {
  id: NIGHT_GUARD_PLUGIN_ID,
  name: "Night Guard & Morning Digest",
  description:
    "Quiet-hours notification gating, urgent breakthrough alerts, and idempotent morning digest cards for overnight agent runs.",
  version: "0.1.0",
  apiVersion: "0.1.0",
  minApiVersion: "0.1.0",
  execution: "trusted-worker",
  trust: "builtin",
  runtimeKind: "pure-js",
  defaultEnabled: false,
  entry: { server: "src/index.ts" },
  permissions: {
    rpcScopes: ["orchestration:read", "orchestration:operate"],
    networkHosts: [],
    secretNamespaces: [],
    storage: "kv",
    hooks: [{ name: "agent.turn.before", onError: "pass", timeoutMs: 200 }],
  },
  contributes: {
    panels: [
      {
        id: "night-guard-digest",
        titleI18n: "nightGuard.panel.title",
        icon: "moon",
        mode: "declarative",
        defaultArea: "right",
      },
    ],
    settingsSection: {
      id: "night-guard",
      titleI18n: "nightGuard.settings.title",
      group: "plugins",
      icon: "moon",
    },
    statusBarItems: [{ id: "night-guard-status", align: "right", priority: 50 }],
    timelineRenderers: [{ id: "night-guard-morning-digest", matchType: "plugin-card" }],
    commands: [
      { id: "night-guard.digestNow", titleI18n: "nightGuard.command.digestNow" },
      { id: "night-guard.toggleQuietNow", titleI18n: "nightGuard.command.toggleQuietNow" },
    ],
  },
};

const DIGEST_POLL_INTERVAL_MS = 60_000;
let activeRuntime: NightGuardRuntime | undefined;

export function getActiveNightGuardRuntime(): NightGuardRuntime | undefined {
  return activeRuntime;
}

/** Revision-scoped disposal hook invoked automatically by HotReloadController on revision swap or unload. */
export const dispose = Effect.fn("pluginNightGuard.dispose")(function* () {
  const current = activeRuntime;
  activeRuntime = undefined;
  if (current) {
    yield* current.dispose();
  }
});

export const nightGuardServerPlugin = defineServerPlugin({
  manifest: NIGHT_GUARD_MANIFEST,
  activate: Effect.fn("pluginNightGuard.activate")(function* (ctx: PluginServerContext) {
    const rawConfig = yield* ctx.getConfig();
    const store = createKvBackedNightGuardStore(ctx.storage.kv);
    const runtime = createNightGuardRuntime({
      enabled: true,
      config: rawConfig,
      store,
    });
    yield* runtime.hydrate();
    activeRuntime = runtime;

    yield* Scope.addFinalizer(
      yield* Scope.Scope,
      Effect.gen(function* () {
        if (activeRuntime === runtime) {
          activeRuntime = undefined;
        }
        yield* runtime.dispose();
      }),
    );

    const onTurnBefore = Effect.fn("pluginNightGuard.onTurnBefore")(function* () {
      const latestConfig = yield* ctx.getConfig();
      runtime.reloadConfig(latestConfig);
      return { verdict: "pass" as const };
    });

    const onDigestPoll = Effect.fn("pluginNightGuard.onDigestPoll")(function* () {
      const latestConfig = yield* ctx.getConfig();
      runtime.reloadConfig(latestConfig);
      yield* runtime.checkAndEmitDueDigest().pipe(Effect.ignore);
    });

    yield* ctx.hooks.register("agent.turn.before", onTurnBefore, {
      priority: 50,
      onError: "pass",
      timeoutMs: 200,
    });

    yield* ctx.scheduler.schedule({
      id: `${NIGHT_GUARD_PLUGIN_ID}.digest-check`,
      intervalMs: DIGEST_POLL_INTERVAL_MS,
      run: onDigestPoll,
    });
  }),
});
