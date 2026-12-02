// @effect-diagnostics nodeBuiltinImport:off -- Integration tests read cobyte-plugin.json and isolate temp plugin KV/YAML files.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import {
  makeHostModuleRegistry,
  makeHotReloadController,
  makePluginConfigService,
  makeRevisionManager,
} from "@cobyte/plugin-kernel";
import { decodePluginManifest } from "@cobyte/plugin-sdk/manifest";
import type { PluginServerContext } from "@cobyte/plugin-sdk/server";
import { FROZEN_PRIMITIVE_NAMES, type JsonNode } from "@cobyte/plugin-ui-renderer/protocol";
import type { SurfaceEvents } from "@cobyte/surface-bridge";

import {
  createInMemoryNightGuardStore,
  createIsolatedDirNightGuardStore,
  createNightGuardRuntime,
  DEFAULT_NIGHT_GUARD_CONFIG,
  evaluateQuietWindow,
  getActiveNightGuardRuntime,
  NIGHT_GUARD_MANIFEST,
  NIGHT_GUARD_PLUGIN_ID,
  nightGuardServerPlugin,
  resolveMostRecentClosedWindowId,
  validateDeclarativeJsonNode,
  validateNightGuardConfig,
  type BotDigestMessage,
  type DockPanelUiCommand,
  type NightGuardDeliveryBridge,
  type NightGuardEvent,
} from "./index.ts";

const MANIFEST_PATH = NodePath.resolve(import.meta.dirname, "../cobyte-plugin.json");

// Asia/Shanghai is UTC+8 without DST.
function shanghaiMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second = 0,
): number {
  return Date.UTC(year, month - 1, day, hour - 8, minute, second);
}

function makeTempDir(prefix: string): string {
  return NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
}

function collectNodePrimitives(node: JsonNode, acc: Set<string> = new Set()): ReadonlySet<string> {
  acc.add(node.t);
  for (const child of node.c ?? []) {
    collectNodePrimitives(child, acc);
  }
  return acc;
}

function makeRecordingBridge(enabledChannels: ReadonlyArray<string>) {
  const enabledSet = new Set(enabledChannels);
  const surfaceNotifies: Array<SurfaceEvents["surface.notify"]> = [];
  const surfacePushes: Array<SurfaceEvents["surface.push"]> = [];
  const botMessages: Array<BotDigestMessage> = [];
  const dockCommands: Array<DockPanelUiCommand> = [];

  const bridge: NightGuardDeliveryBridge = {
    isChannelEnabled: (channelId) => enabledSet.has(channelId),
    emitSurfaceNotify: (payload) => {
      surfaceNotifies.push(payload);
    },
    emitSurfacePush: (payload) => {
      surfacePushes.push(payload);
    },
    sendBotChannelMessage: (message) => {
      botMessages.push(message);
      return { delivered: true };
    },
    emitDockPanel: (command) => {
      dockCommands.push(command);
    },
  };

  return { bridge, enabledSet, surfaceNotifies, surfacePushes, botMessages, dockCommands };
}

describe("official.night-guard plugin", () => {
  describe("manifest and configuration validation", () => {
    it.effect(
      "validates cobyte-plugin.json as default-disabled with zero network/secret permissions",
      () =>
        Effect.gen(function* () {
          const raw = JSON.parse(NodeFS.readFileSync(MANIFEST_PATH, "utf8")) as unknown;
          const manifest = yield* decodePluginManifest(raw);
          assert.strictEqual(manifest.id, NIGHT_GUARD_PLUGIN_ID);
          assert.strictEqual(manifest.id, "official.night-guard");
          assert.strictEqual(manifest.defaultEnabled, false);
          assert.strictEqual(manifest.permissions.storage, "kv");
          assert.deepStrictEqual(manifest.permissions.networkHosts, []);
          assert.deepStrictEqual(manifest.permissions.secretNamespaces, []);
          assert.deepStrictEqual(manifest, NIGHT_GUARD_MANIFEST);
        }),
    );

    it("rejects plaintext secrets, raw webhook URLs, bad HH:MM, equal start/end, and invalid timezones", () => {
      const secretKeyRes = validateNightGuardConfig({
        quietHours: { timezone: "Asia/Shanghai" },
        apiKey: "sk-1234567890abcdef123456",
      });
      assert.isFalse(secretKeyRes.ok);

      const secretValRes = validateNightGuardConfig({
        breakthrough: { keywordWhitelist: ["sk-1234567890abcdef123456"] },
      });
      assert.isFalse(secretValRes.ok);

      const webhookUrlRes = validateNightGuardConfig({
        digest: { channels: ["https://hooks.example.com/services/T000/B000/XXXX"] },
      });
      assert.isFalse(webhookUrlRes.ok);
      if (!webhookUrlRes.ok) {
        assert.include(webhookUrlRes.message, "never a raw URL");
      }

      const equalBoundsRes = validateNightGuardConfig({
        quietHours: { start: "23:00", end: "23:00" },
      });
      assert.isFalse(equalBoundsRes.ok);

      const badTimeRes = validateNightGuardConfig({
        quietHours: { start: "25:99", end: "08:00" },
      });
      assert.isFalse(badTimeRes.ok);

      const badTzRes = validateNightGuardConfig({
        quietHours: { timezone: "Mars/Olympus_Mons" },
      });
      assert.isFalse(badTzRes.ok);

      const emptyDaysRes = validateNightGuardConfig({
        quietHours: { daysOfWeek: [] },
      });
      assert.isFalse(emptyDaysRes.ok);

      const unknownFieldRes = validateNightGuardConfig({
        quietHours: { startTime: "23:00" },
      });
      assert.isFalse(unknownFieldRes.ok);
    });

    it("merges partial plugins.yml config with defaults and deduplicates channels/keywords", () => {
      const res = validateNightGuardConfig({
        quietHours: {
          start: "22:30",
          end: "07:30",
          timezone: "Asia/Shanghai",
        },
        breakthrough: {
          keywordWhitelist: ["URGENT", "urgent", "SEV1", "  "],
        },
        digest: {
          channels: ["surface:notify", "bot:builtin.channel-feishu", "surface:notify"],
        },
      });
      assert.isTrue(res.ok);
      if (res.ok) {
        assert.strictEqual(res.config.quietHours.start, "22:30");
        assert.strictEqual(res.config.quietHours.end, "07:30");
        assert.strictEqual(res.config.quietHours.timezone, "Asia/Shanghai");
        assert.deepStrictEqual(res.config.breakthrough.keywordWhitelist, ["URGENT", "SEV1"]);
        assert.deepStrictEqual(res.config.digest.channels, [
          "surface:notify",
          "bot:builtin.channel-feishu",
        ]);
        assert.strictEqual(
          res.config.retention.maxQueuedEvents,
          DEFAULT_NIGHT_GUARD_CONFIG.retention.maxQueuedEvents,
        );
      }
    });
  });

  describe("quiet-hours cross-midnight and timezone boundaries", () => {
    it("evaluates 23:00-08:00 Asia/Shanghai across midnight as a single anchored half-open [start, end) window", () => {
      const cfg = {
        enabled: true,
        start: "23:00",
        end: "08:00",
        timezone: "Asia/Shanghai",
        daysOfWeek: [0, 1, 2, 3, 4, 5, 6],
      };
      const expectedWindowId = "2026-12-02@23:00-08:00@Asia/Shanghai";

      const beforeStart = evaluateQuietWindow(cfg, shanghaiMs(2026, 12, 2, 22, 59, 59));
      assert.isFalse(beforeStart.isQuiet);
      assert.strictEqual(beforeStart.reason, "outside-window");

      const exactStart = evaluateQuietWindow(cfg, shanghaiMs(2026, 12, 2, 23, 0, 0));
      assert.isTrue(exactStart.isQuiet);
      assert.strictEqual(exactStart.windowId, expectedWindowId);

      const preMidnight = evaluateQuietWindow(cfg, shanghaiMs(2026, 12, 2, 23, 59, 59));
      assert.isTrue(preMidnight.isQuiet);
      assert.strictEqual(preMidnight.windowId, expectedWindowId);

      const exactMidnight = evaluateQuietWindow(cfg, shanghaiMs(2026, 12, 3, 0, 0, 0));
      assert.isTrue(exactMidnight.isQuiet);
      assert.strictEqual(exactMidnight.windowId, expectedWindowId);

      const beforeEnd = evaluateQuietWindow(cfg, shanghaiMs(2026, 12, 3, 7, 59, 59));
      assert.isTrue(beforeEnd.isQuiet);
      assert.strictEqual(beforeEnd.windowId, expectedWindowId);

      const exactEnd = evaluateQuietWindow(cfg, shanghaiMs(2026, 12, 3, 8, 0, 0));
      assert.isFalse(exactEnd.isQuiet);
      assert.strictEqual(exactEnd.reason, "outside-window");
      assert.strictEqual(
        resolveMostRecentClosedWindowId(cfg, shanghaiMs(2026, 12, 3, 8, 0, 0)),
        expectedWindowId,
      );
    });

    it("anchors early-morning cross-midnight weekday checks to the starting evening weekday", () => {
      // 2026-12-04 is Friday (5), 2026-12-05 is Saturday (6), 2026-12-06 is Sunday (0).
      const fridayOnly = {
        enabled: true,
        start: "23:00",
        end: "08:00",
        timezone: "Asia/Shanghai",
        daysOfWeek: [5],
      };

      const saturdayEarly = evaluateQuietWindow(fridayOnly, shanghaiMs(2026, 12, 5, 3, 15, 0));
      assert.isTrue(saturdayEarly.isQuiet);
      assert.strictEqual(saturdayEarly.windowId, "2026-12-04@23:00-08:00@Asia/Shanghai");

      const saturdayNight = evaluateQuietWindow(fridayOnly, shanghaiMs(2026, 12, 5, 23, 30, 0));
      assert.isFalse(saturdayNight.isQuiet);

      const sundayEarly = evaluateQuietWindow(fridayOnly, shanghaiMs(2026, 12, 6, 3, 15, 0));
      assert.isFalse(sundayEarly.isQuiet);
    });

    it("handles same-day quiet windows and expiring manual overrides", () => {
      const lunchCfg = {
        enabled: true,
        start: "12:00",
        end: "13:30",
        timezone: "UTC",
        daysOfWeek: [1, 2, 3, 4, 5],
      };

      const inside = evaluateQuietWindow(lunchCfg, Date.UTC(2026, 11, 2, 12, 45, 0));
      assert.isTrue(inside.isQuiet);
      assert.strictEqual(inside.windowId, "2026-12-02@12:00-13:30@UTC");

      const outside = evaluateQuietWindow(lunchCfg, Date.UTC(2026, 11, 2, 13, 30, 0));
      assert.isFalse(outside.isQuiet);

      const untilMs = Date.UTC(2026, 11, 2, 15, 0, 0);
      const forcedQuiet = evaluateQuietWindow(lunchCfg, Date.UTC(2026, 11, 2, 14, 0, 0), {
        enabled: true,
        untilMs,
      });
      assert.isTrue(forcedQuiet.isQuiet);
      assert.strictEqual(forcedQuiet.reason, "manual-override");

      const expiredOverride = evaluateQuietWindow(lunchCfg, untilMs, {
        enabled: true,
        untilMs,
      });
      assert.isFalse(expiredOverride.isQuiet);
      assert.strictEqual(expiredOverride.reason, "outside-window");
    });
  });

  describe("quiet-hours folding and urgent breakthrough rules", () => {
    it.effect(
      "folds routine completions/progress and breaks through critical errors, high-risk approvals, keywords, and whitelisted projects",
      () =>
        Effect.gen(function* () {
          const rec = makeRecordingBridge(["surface:notify", "bot:builtin.channel-feishu"]);
          const runtime = createNightGuardRuntime({
            enabled: true,
            config: {
              quietHours: {
                enabled: true,
                start: "23:00",
                end: "08:00",
                timezone: "Asia/Shanghai",
              },
              breakthrough: {
                allowCriticalErrors: true,
                breakthroughErrorLevel: "critical",
                allowHighRiskApprovals: true,
                keywordWhitelist: ["URGENT", "SEV1"],
                projectWhitelist: ["proj-oncall"],
              },
              digest: {
                channels: ["surface:notify", "bot:builtin.channel-feishu"],
              },
            },
            deliveryBridge: rec.bridge,
          });

          // Routine completion during quiet hours -> folded.
          const routine = yield* runtime.ingestEvent({
            eventId: "ev-routine-1",
            kind: "task-completed",
            severity: "info",
            projectId: "proj-alpha",
            projectName: "Alpha",
            title: "Nightly refactor finished",
            summary: "Updated 4 files and passed unit tests",
            timestampMs: shanghaiMs(2026, 12, 2, 23, 30, 0),
          });
          assert.strictEqual(routine.decision, "folded");
          assert.strictEqual(routine.deliveries.length, 0);
          assert.strictEqual(rec.surfaceNotifies.length, 0);

          // Duplicate eventId -> deduplicated.
          const duplicate = yield* runtime.ingestEvent({
            eventId: "ev-routine-1",
            kind: "task-completed",
            severity: "info",
            projectId: "proj-alpha",
            projectName: "Alpha",
            title: "Nightly refactor finished",
            summary: "Duplicate delivery",
            timestampMs: shanghaiMs(2026, 12, 2, 23, 31, 0),
          });
          assert.strictEqual(duplicate.decision, "duplicate");

          // Normal-risk approval -> folded.
          const normalApproval = yield* runtime.ingestEvent({
            eventId: "ev-approval-normal",
            kind: "approval-required",
            severity: "warning",
            riskLevel: "normal",
            projectId: "proj-alpha",
            projectName: "Alpha",
            title: "Confirm doc formatting update",
            summary: "Low impact style change",
            timestampMs: shanghaiMs(2026, 12, 3, 1, 0, 0),
          });
          assert.strictEqual(normalApproval.decision, "folded");

          // Critical error -> real-time breakthrough.
          const criticalErr = yield* runtime.ingestEvent({
            eventId: "ev-crit-1",
            kind: "error",
            severity: "critical",
            projectId: "proj-alpha",
            projectName: "Alpha",
            title: "Database migration rolled back",
            summary: "Integrity constraint failed on state table",
            timestampMs: shanghaiMs(2026, 12, 3, 2, 0, 0),
          });
          assert.strictEqual(criticalErr.decision, "breakthrough");
          assert.strictEqual(criticalErr.reason, "critical-error");
          assert.strictEqual(rec.surfaceNotifies.length, 1);
          assert.strictEqual(rec.botMessages.length, 1);

          // High-risk approval -> real-time breakthrough.
          const highApproval = yield* runtime.ingestEvent({
            eventId: "ev-approval-high",
            kind: "approval-required",
            severity: "warning",
            riskLevel: "high",
            requestId: "req-fw-01",
            projectId: "proj-beta",
            projectName: "Beta",
            title: "Egress firewall mode change",
            summary: "Approve firewall rule update",
            timestampMs: shanghaiMs(2026, 12, 3, 3, 0, 0),
          });
          assert.strictEqual(highApproval.decision, "breakthrough");
          assert.strictEqual(highApproval.reason, "high-risk-approval");

          // Keyword whitelist (case-insensitive) -> real-time breakthrough.
          const keywordHit = yield* runtime.ingestEvent({
            eventId: "ev-kw-1",
            kind: "scheduled-run",
            severity: "info",
            projectId: "proj-beta",
            projectName: "Beta",
            title: "Nightly check flagged sev1 regression",
            summary: "Latency exceeded threshold",
            timestampMs: shanghaiMs(2026, 12, 3, 4, 0, 0),
          });
          assert.strictEqual(keywordHit.decision, "breakthrough");
          assert.strictEqual(keywordHit.reason, "keyword-whitelist:SEV1");

          // Project whitelist -> real-time breakthrough.
          const projHit = yield* runtime.ingestEvent({
            eventId: "ev-proj-1",
            kind: "task-completed",
            severity: "info",
            projectId: "proj-oncall",
            projectName: "OnCall",
            title: "Canary verification complete",
            summary: "All probes green",
            timestampMs: shanghaiMs(2026, 12, 3, 5, 0, 0),
          });
          assert.strictEqual(projHit.decision, "breakthrough");
          assert.strictEqual(projHit.reason, "project-whitelist:proj-oncall");

          // Outside quiet hours -> immediate delivery without queuing.
          const daytime = yield* runtime.ingestEvent({
            eventId: "ev-day-1",
            kind: "task-completed",
            severity: "info",
            projectId: "proj-alpha",
            projectName: "Alpha",
            title: "Daytime build finished",
            summary: "Completed normally",
            timestampMs: shanghaiMs(2026, 12, 3, 10, 0, 0),
          });
          assert.strictEqual(daytime.decision, "deliver-now");
          assert.strictEqual(daytime.reason, "outside-quiet-hours");
          assert.strictEqual(runtime.listQueuedEvents().length, 6);
        }),
    );
  });

  describe("morning digest aggregation, idempotency, 12-primitive JsonNode card, and channel routing", () => {
    it.effect(
      "aggregates overnight multi-project activity into one idempotent Morning Digest card and routes only to enabled channels",
      () =>
        Effect.gen(function* () {
          const rec = makeRecordingBridge([
            "surface:notify",
            "surface:push",
            "bot:builtin.channel-feishu",
            // Intentionally keep bot:builtin.channel-telegram disabled.
          ]);

          const runtime = createNightGuardRuntime({
            enabled: true,
            config: {
              quietHours: {
                enabled: true,
                start: "23:00",
                end: "08:00",
                timezone: "Asia/Shanghai",
              },
              digest: {
                autoEmitOnQuietEnd: true,
                channels: [
                  "surface:notify",
                  "surface:push",
                  "bot:builtin.channel-feishu",
                  "bot:builtin.channel-telegram",
                ],
              },
            },
            deliveryBridge: rec.bridge,
          });

          const overnightEvents: ReadonlyArray<NightGuardEvent> = [
            {
              eventId: "ov-1",
              kind: "scheduled-run",
              severity: "info",
              projectId: "p-core",
              projectName: "CoByte Core",
              scheduledTaskId: "sched-nightly-test",
              scheduledTaskName: "Nightly Regression",
              title: "Nightly regression suite passed",
              summary: "412/412 tests green",
              artifacts: [
                {
                  name: "nightly-report.md",
                  path: "artifacts/nightly-report.md",
                  kind: "report",
                  summary: "412 passed, 0 failed",
                },
              ],
              timestampMs: shanghaiMs(2026, 12, 2, 23, 20, 0),
            },
            {
              eventId: "ov-2",
              kind: "task-completed",
              severity: "info",
              projectId: "p-docs",
              projectName: "Docs Sync",
              title: "Generated API reference index",
              summary: "Updated 12 endpoints",
              artifacts: [{ name: "api-index.json", path: "docs/api-index.json" }],
              timestampMs: shanghaiMs(2026, 12, 3, 1, 15, 0),
            },
            {
              eventId: "ov-3",
              kind: "error",
              severity: "error",
              projectId: "p-core",
              projectName: "CoByte Core",
              threadId: "thr-build-9",
              title: "Optional benchmark timed out",
              summary: "Skipped after 60s timeout",
              timestampMs: shanghaiMs(2026, 12, 3, 3, 40, 0),
            },
            {
              eventId: "ov-4",
              kind: "approval-required",
              severity: "warning",
              riskLevel: "normal",
              requestId: "req-merge-22",
              projectId: "p-docs",
              projectName: "Docs Sync",
              threadId: "thr-docs-3",
              title: "Publish changelog draft",
              summary: "Waiting for maintainer sign-off",
              timestampMs: shanghaiMs(2026, 12, 3, 6, 10, 0),
            },
          ];

          for (const ev of overnightEvents) {
            const res = yield* runtime.ingestEvent(ev);
            assert.strictEqual(res.decision, "folded");
          }

          // Still inside quiet hours at 07:59 -> does not auto-emit.
          const tooEarly = yield* runtime.checkAndEmitDueDigest(shanghaiMs(2026, 12, 3, 7, 59, 0));
          assert.isFalse(tooEarly.emitted);
          assert.strictEqual(tooEarly.reason, "still-in-quiet-hours");

          // Quiet hours end at 08:00 -> emits Morning Digest once.
          const emitted = yield* runtime.checkAndEmitDueDigest(shanghaiMs(2026, 12, 3, 8, 0, 0));
          assert.isTrue(emitted.emitted);
          assert.isFalse(emitted.alreadyEmitted);
          assert.isDefined(emitted.digest);
          assert.isDefined(emitted.dockUiCommand);

          const digest = emitted.digest!;
          assert.strictEqual(digest.windowId, "2026-12-02@23:00-08:00@Asia/Shanghai");
          assert.strictEqual(digest.completedCount, 2);
          assert.strictEqual(digest.failedCount, 1);
          assert.strictEqual(digest.pendingApprovalCount, 1);
          assert.strictEqual(digest.scheduledRunCount, 1);
          assert.strictEqual(digest.foldedCount, 4);
          assert.strictEqual(digest.projects.length, 2);
          assert.strictEqual(digest.artifactHighlights.length, 2);

          // Strict 12-primitive JsonNode validation on card and full Dock panel.
          assert.isUndefined(validateDeclarativeJsonNode(digest.card));
          const usedPrimitives = collectNodePrimitives(digest.card);
          for (const name of usedPrimitives) {
            assert.isTrue(
              (FROZEN_PRIMITIVE_NAMES as ReadonlyArray<string>).includes(name),
              `Unexpected primitive: ${name}`,
            );
          }

          const panelRes = yield* runtime.invokeRpc("getPanel", {
            nowMs: shanghaiMs(2026, 12, 3, 8, 5, 0),
          });
          assert.isTrue(panelRes.ok);
          if (panelRes.ok) {
            assert.isUndefined(validateDeclarativeJsonNode(panelRes.data));
          }

          // Channel routing: enabled channels delivered, disabled telegram skipped cleanly.
          assert.strictEqual(rec.surfaceNotifies.length, 1);
          assert.strictEqual(rec.surfacePushes.length, 1);
          assert.strictEqual(rec.botMessages.length, 1);
          assert.strictEqual(rec.botMessages[0]?.channelPluginId, "builtin.channel-feishu");
          assert.strictEqual(rec.dockCommands.length, 1);
          assert.strictEqual(rec.dockCommands[0]?.pluginId, "official.night-guard");
          const telegramOutcome = emitted.deliveries.find(
            (d) => d.channel === "bot:builtin.channel-telegram",
          );
          assert.deepStrictEqual(telegramOutcome, {
            channel: "bot:builtin.channel-telegram",
            delivered: false,
            skippedReason: "channel-disabled",
          });

          // Idempotency: second scheduled tick and manual RPC digestNow without force do NOT resend.
          const secondTick = yield* runtime.checkAndEmitDueDigest(shanghaiMs(2026, 12, 3, 8, 1, 0));
          assert.isFalse(secondTick.emitted);
          assert.isTrue(secondTick.alreadyEmitted);
          assert.isTrue(secondTick.idempotentReplay);
          assert.strictEqual(secondTick.digest?.digestId, digest.digestId);
          assert.strictEqual(rec.botMessages.length, 1);

          const manualReplay = yield* runtime.invokeRpc("digestNow", {
            nowMs: shanghaiMs(2026, 12, 3, 8, 2, 0),
          });
          assert.isTrue(manualReplay.ok);
          assert.strictEqual(rec.botMessages.length, 1);

          // Resolving an approval changes window fingerprint -> next digestNow emits updated revision.
          const resolvedRes = yield* runtime.invokeRpc("resolveApproval", {
            eventId: "req-merge-22",
          });
          assert.isTrue(resolvedRes.ok);
          const updatedDigest = yield* runtime.digestNow({
            nowMs: shanghaiMs(2026, 12, 3, 8, 10, 0),
          });
          assert.isTrue(updatedDigest.emitted);
          assert.strictEqual(updatedDigest.digest?.pendingApprovalCount, 0);
          assert.strictEqual(updatedDigest.digest?.revision, 2);

          // Acknowledge digest via RPC.
          const ackRes = yield* runtime.invokeRpc("acknowledgeDigest", {
            digestId: updatedDigest.digest!.digestId,
          });
          assert.isTrue(ackRes.ok);
          assert.isTrue(runtime.getDigestHistory(1)[0]?.acknowledged);
        }),
    );
  });

  describe("hot-reload via plugins.yml, isolated KV persistence, and disable cleanup", () => {
    it.effect(
      "hot-reloads plugins.yml config atomically, preserves previous config on error, persists across restart, and cleans up on disable",
      () =>
        Effect.gen(function* () {
          const tempDir = makeTempDir("cobyte-night-guard-");
          const pluginsYamlPath = NodePath.join(tempDir, "plugins.yml");
          const pluginsDataDir = NodePath.join(tempDir, "plugins-data");

          try {
            const configService = yield* makePluginConfigService(pluginsYamlPath);
            const store1 = createIsolatedDirNightGuardStore(pluginsDataDir);
            const rec = makeRecordingBridge(["surface:notify"]);
            const runtime1 = createNightGuardRuntime({
              enabled: false,
              store: store1,
              deliveryBridge: rec.bridge,
            });
            yield* runtime1.hydrate();

            // Absent plugins.yml entry -> stays default-disabled (pass-through).
            const initialReload = yield* runtime1.reloadFromPluginsYaml(configService);
            assert.isTrue(initialReload.ok);
            assert.isFalse(runtime1.isEnabled());
            const ignoredWhenDisabled = yield* runtime1.ingestEvent({
              eventId: "ev-off-1",
              kind: "task-completed",
              severity: "info",
              title: "Ignored while disabled",
              summary: "Plugin off",
              timestampMs: shanghaiMs(2026, 12, 2, 23, 30, 0),
            });
            assert.strictEqual(ignoredWhenDisabled.decision, "pass-through");

            // Enable and configure via plugins.yml -> takes effect immediately.
            const snap0 = yield* configService.read();
            const snap1 = yield* configService.updatePluginConfig({
              pluginId: NIGHT_GUARD_PLUGIN_ID,
              expectedMtimeMs: snap0.mtimeMs,
              enabled: true,
              config: {
                quietHours: {
                  enabled: true,
                  start: "23:00",
                  end: "08:00",
                  timezone: "Asia/Shanghai",
                },
                breakthrough: {
                  keywordWhitelist: ["URGENT"],
                },
                digest: {
                  channels: ["surface:notify"],
                },
              },
            });
            const reloaded1 = yield* runtime1.reloadFromPluginsYaml(configService);
            assert.isTrue(reloaded1.ok);
            assert.isTrue(runtime1.isEnabled());

            const folded = yield* runtime1.ingestEvent({
              eventId: "ev-persist-1",
              kind: "task-completed",
              severity: "info",
              projectId: "proj-x",
              projectName: "Project X",
              title: "Nightly build complete",
              summary: "Artifact ready",
              timestampMs: shanghaiMs(2026, 12, 3, 1, 0, 0),
            });
            assert.strictEqual(folded.decision, "folded");

            // Hot-reload new keyword + earlier quiet window without losing queued events.
            const snap2 = yield* configService.updatePluginConfig({
              pluginId: NIGHT_GUARD_PLUGIN_ID,
              expectedMtimeMs: snap1.mtimeMs,
              enabled: true,
              config: {
                quietHours: {
                  enabled: true,
                  start: "22:00",
                  end: "07:00",
                  timezone: "Asia/Shanghai",
                },
                breakthrough: {
                  keywordWhitelist: ["HOTFIX"],
                },
                digest: {
                  channels: ["surface:notify"],
                },
              },
            });
            const reloaded2 = yield* runtime1.reloadFromPluginsYaml(configService);
            assert.isTrue(reloaded2.ok);
            assert.strictEqual(runtime1.getConfig().quietHours.start, "22:00");
            assert.strictEqual(runtime1.listQueuedEvents().length, 1);

            const hotfixHit = yield* runtime1.ingestEvent({
              eventId: "ev-hotfix-1",
              kind: "task-completed",
              severity: "info",
              title: "HOTFIX deployed to staging",
              summary: "Requires verification",
              timestampMs: shanghaiMs(2026, 12, 3, 2, 0, 0),
            });
            assert.strictEqual(hotfixHit.decision, "breakthrough");
            assert.strictEqual(hotfixHit.reason, "keyword-whitelist:HOTFIX");

            // Invalid config hot-reload (bad timezone) -> keeps previous valid config intact.
            yield* configService.updatePluginConfig({
              pluginId: NIGHT_GUARD_PLUGIN_ID,
              expectedMtimeMs: snap2.mtimeMs,
              enabled: true,
              config: {
                quietHours: { timezone: "Invalid/Zone" },
              },
            });
            const invalidReload = yield* runtime1.reloadFromPluginsYaml(configService);
            assert.isFalse(invalidReload.ok);
            assert.isTrue(invalidReload.keptPrevious);
            assert.strictEqual(runtime1.getConfig().quietHours.timezone, "Asia/Shanghai");

            // Emit morning digest and dispose first runtime instance, then re-open isolated SQLite KV store.
            const emitted = yield* runtime1.checkAndEmitDueDigest(shanghaiMs(2026, 12, 3, 7, 5, 0));
            assert.isTrue(emitted.emitted);
            yield* runtime1.dispose();
            assert.isTrue(runtime1.isDisposed());

            // Second runtime hydrated from isolated SQLite KV remembers emitted digest (no duplicate resend!).
            const store2 = createIsolatedDirNightGuardStore(pluginsDataDir);
            const runtime2 = createNightGuardRuntime({
              enabled: true,
              config: {
                quietHours: {
                  enabled: true,
                  start: "22:00",
                  end: "07:00",
                  timezone: "Asia/Shanghai",
                },
              },
              store: store2,
              deliveryBridge: rec.bridge,
            });
            yield* runtime2.hydrate();
            assert.strictEqual(runtime2.listQueuedEvents().length, 2);
            assert.strictEqual(runtime2.getDigestHistory().length, 1);

            const afterRestart = yield* runtime2.checkAndEmitDueDigest(
              shanghaiMs(2026, 12, 3, 7, 10, 0),
            );
            assert.isFalse(afterRestart.emitted);
            assert.isTrue(afterRestart.alreadyEmitted);

            // Disable with purgeData -> clears persisted KV state and returns pass-through.
            yield* runtime2.setEnabled(false, { purgeData: true });
            assert.isFalse(runtime2.isEnabled());
            assert.strictEqual(runtime2.listQueuedEvents().length, 0);
            assert.strictEqual(runtime2.getDigestHistory().length, 0);
            yield* runtime2.dispose();

            // Re-open isolated store after purge -> confirms zero stale persisted rows remain.
            const store3 = createIsolatedDirNightGuardStore(pluginsDataDir);
            const persistedAfterPurge = yield* store3.load();
            assert.strictEqual(persistedAfterPurge.queuedEvents.length, 0);
            assert.strictEqual(persistedAfterPurge.digestHistory.length, 0);
            yield* store3.close();
          } finally {
            NodeFS.rmSync(tempDir, { recursive: true, force: true });
          }
        }),
    );

    it.effect(
      "activates via defineServerPlugin with scoped finalizer cleanup and HotReloadController dispose hook",
      () =>
        Effect.gen(function* () {
          const kvMap = new Map<string, string>();
          let registeredHooks = 0;
          let scheduledTasks = 0;

          const ctx: PluginServerContext = {
            pluginId: NIGHT_GUARD_PLUGIN_ID,
            manifest: NIGHT_GUARD_MANIFEST,
            getConfig: () =>
              Effect.succeed({
                quietHours: { start: "23:00", end: "08:00", timezone: "UTC" },
              }),
            hooks: {
              register: (_name, _handler) =>
                Effect.sync(() => {
                  registeredHooks += 1;
                }),
            },
            storage: {
              kv: {
                get: (ns, key) => Effect.sync(() => kvMap.get(`${ns}:${key}`)),
                set: (ns, key, val) =>
                  Effect.sync(() => {
                    kvMap.set(`${ns}:${key}`, val);
                  }),
                delete: (ns, key) =>
                  Effect.sync(() => {
                    kvMap.delete(`${ns}:${key}`);
                  }),
              },
            },
            scheduler: {
              schedule: () =>
                Effect.sync(() => {
                  scheduledTasks += 1;
                }),
            },
            broker: {
              authorize: () => Effect.succeed({ allowed: true, auditId: "audit-test" }),
            },
          };

          const scope = yield* Scope.make();
          // @effect-diagnostics-next-line anyUnknownInErrorContext:off -- CoByteServerPlugin.activate declares an unknown error channel in @cobyte/plugin-sdk.
          yield* nightGuardServerPlugin.activate(ctx).pipe(Scope.provide(scope), Effect.orDie);
          assert.strictEqual(registeredHooks, 1);
          assert.strictEqual(scheduledTasks, 1);
          assert.isDefined(getActiveNightGuardRuntime());

          // Closing the activation scope disposes the active runtime cleanly.
          yield* Scope.close(scope, Exit.void);
          assert.isUndefined(getActiveNightGuardRuntime());

          // Verify HotReloadController invokes exported dispose() when draining an old revision.
          const disposeEvents: Array<string> = [];
          const probeKey = "__cobyteNightGuardDisposeProbe";
          const globalProbe = globalThis as unknown as Record<string, unknown>;
          globalProbe[probeKey] = (tag: string) => {
            disposeEvents.push(tag);
          };
          try {
            const hostModules = makeHostModuleRegistry();
            const revisions = yield* makeRevisionManager({ graceMs: 1_000, forceReapMs: 60_000 });
            const controller = yield* makeHotReloadController({ hostModules, revisions });
            const entryPath = NodePath.join(NodeOS.tmpdir(), "cobyte-ng-hr", "server.cjs");

            const first = yield* controller.reloadFromSources(
              [
                {
                  manifest: { ...NIGHT_GUARD_MANIFEST, trust: "local-dev", entryMode: "prebuilt" },
                  entryPath,
                  entryMode: "prebuilt",
                  inlineSource: `exports.dispose = () => { globalThis.${probeKey}("v1-disposed"); };`,
                },
              ],
              { nowMs: 1_000 },
            );
            assert.strictEqual(first.status, "reloaded");
            const activeRev1 = yield* revisions.active();
            assert.deepStrictEqual(disposeEvents, []);

            const second = yield* controller.reloadFromSources(
              [
                {
                  manifest: { ...NIGHT_GUARD_MANIFEST, trust: "local-dev", entryMode: "prebuilt" },
                  entryPath,
                  entryMode: "prebuilt",
                  inlineSource: `exports.dispose = () => { globalThis.${probeKey}("v2-disposed"); }; exports.v = 2;`,
                },
              ],
              { nowMs: 2_000 },
            );
            assert.strictEqual(second.status, "reloaded");

            const evicted = yield* revisions.sweep(4_000);
            assert.include(evicted, activeRev1.rev);
            assert.deepStrictEqual(disposeEvents, ["v1-disposed"]);
            yield* revisions.assertInvariants();
          } finally {
            delete globalProbe[probeKey];
          }
        }),
    );

    it("supports createInMemoryNightGuardStore cleanly with unknown RPC guard", () => {
      const store = createInMemoryNightGuardStore();
      const runtime = createNightGuardRuntime({ enabled: true, store });
      assert.isTrue(runtime.isEnabled());
      assert.strictEqual(runtime.listQueuedEvents().length, 0);
    });
  });
});
