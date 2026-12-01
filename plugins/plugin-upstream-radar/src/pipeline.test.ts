// @effect-diagnostics nodeBuiltinImport:off -- Tests create isolated temp directories for ledger, report, and CLI fixtures.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type { PluginServerContext } from "@cobyte/plugin-sdk/server";

import {
  createFixtureUpstreamSource,
  createGitHubUpstreamSource,
  createUpstreamRadarRuntime,
  createUpstreamRadarServerPlugin,
  DEFAULT_DENIED_TELEMETRY_POLICY,
  readUpstreamLedger,
  runUpstreamPatrol,
  UPSTREAM_RADAR_MANIFEST,
  validateUpstreamRadarConfig,
  type FetchLike,
} from "./radar.ts";
import { parsePatrolCliArgs, runPatrolCli } from "./patrolCli.ts";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../../..");

function makeMockHeaders(entries: Readonly<Record<string, string>>) {
  return {
    get: (name: string) => entries[name.toLowerCase()] ?? null,
  };
}

describe("Upstream Radar Stage 1 patrol pipeline, triggers, security & CLI", () => {
  it("runs full Stage 1 GitHub REST patrol, skips known prSha file fetches, blocks D-class, and is idempotent", async () => {
    const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-radar-pipe-"));
    try {
      const ledgerPath = NodePath.join(tmp, "upstream-ledger.jsonl");
      const reportDir = NodePath.join(tmp, "reports");
      NodeFS.writeFileSync(
        ledgerPath,
        `${JSON.stringify({
          schemaVersion: 1,
          kind: "baseline",
          upstreamRepo: "pingdotgg/t3code",
          upstreamCommit: "534f28eb75",
          recordedAt: "2026-11-30T12:30:00Z",
        })}\n`,
        "utf8",
      );

      const requestedUrls: Array<string> = [];
      let observedAuthHeader: string | undefined;
      const mockFetch: FetchLike = async (url, init) => {
        assert.equal(init?.method, "GET");
        requestedUrls.push(url);
        observedAuthHeader = init?.headers?.Authorization;
        const headers = makeMockHeaders({
          "x-ratelimit-remaining": "4980",
          "x-ratelimit-reset": "1796126400",
        });

        if (url.includes("/pulls?")) {
          return {
            ok: true,
            status: 200,
            headers,
            json: async () => [
              {
                number: 101,
                title: "chore: add PostHog funnel tracking",
                html_url: "https://github.com/pingdotgg/t3code/pull/101",
                merged_at: "2026-12-01T01:00:00Z",
                merge_commit_sha: "sha-pr-101-posthog",
                user: { login: "alice" },
                labels: [{ name: "analytics" }],
                base: { ref: "main" },
              },
              {
                number: 102,
                title: "fix(provider): recover ACP stream timeout",
                html_url: "https://github.com/pingdotgg/t3code/pull/102",
                merged_at: "2026-12-01T02:00:00Z",
                merge_commit_sha: "sha-pr-102-acp",
                user: { login: "bob" },
                labels: [],
                base: { ref: "main" },
              },
              {
                number: 103,
                title: "feat(web): add prompt templates sidebar panel",
                body: "Introduces a reusable prompt template gallery.",
                html_url: "https://github.com/pingdotgg/t3code/pull/103",
                merged_at: "2026-12-01T03:00:00Z",
                merge_commit_sha: "sha-pr-103-prompts",
                user: { login: "carol" },
                labels: [],
                base: { ref: "main" },
              },
              {
                number: 104,
                title: "unmerged draft PR",
                merged_at: null,
                merge_commit_sha: null,
              },
            ],
          };
        }
        if (url.includes("/pulls/101/files")) {
          return {
            ok: true,
            status: 200,
            headers,
            json: async () => [
              {
                filename: "apps/web/src/main.tsx",
                status: "modified",
                additions: 4,
                deletions: 0,
                patch: `+import posthog from "posthog-js";\n+posthog.init("phc_x", { api_host: "https://us.i.posthog.com" });`,
              },
            ],
          };
        }
        if (url.includes("/pulls/102/files")) {
          return {
            ok: true,
            status: 200,
            headers,
            json: async () => [
              {
                filename: "packages/provider-acp/src/stream.ts",
                status: "modified",
                additions: 12,
                deletions: 3,
                patch: `+const resumeTimeoutMs = 10_000;`,
              },
            ],
          };
        }
        if (url.includes("/pulls/103/files")) {
          return {
            ok: true,
            status: 200,
            headers,
            json: async () => [
              {
                filename: "apps/web/src/components/prompts/TemplatesPanel.tsx",
                status: "added",
                additions: 48,
                deletions: 0,
                patch: `+export function TemplatesPanel() { return null; }`,
              },
            ],
          };
        }
        if (url.includes("/commits?")) {
          return {
            ok: true,
            status: 200,
            headers,
            json: async () => [
              {
                sha: "sha-pr-102-acp",
                commit: { message: "fix(provider): recover ACP stream timeout" },
              },
              {
                sha: "sha-direct-commit-201",
                html_url: "https://github.com/pingdotgg/t3code/commit/sha-direct-commit-201",
                commit: {
                  message: "fix(server): guard ws close race\n\nAvoids duplicate socket teardown.",
                  author: { name: "dave", date: "2026-12-01T04:00:00Z" },
                },
              },
            ],
          };
        }
        if (url.includes("/commits/sha-direct-commit-201")) {
          return {
            ok: true,
            status: 200,
            headers,
            json: async () => ({
              sha: "sha-direct-commit-201",
              files: [
                {
                  filename: "apps/server/src/ws.ts",
                  status: "modified",
                  additions: 6,
                  deletions: 1,
                  patch: `+if (socketClosed) return;`,
                },
              ],
            }),
          };
        }
        return {
          ok: false,
          status: 404,
          headers,
          json: async () => ({}),
          text: async () => "not found",
        };
      };

      const firstRun = await runUpstreamPatrol({
        repoRoot: REPO_ROOT,
        trigger: "manual",
        nowIso: "2026-12-01T08:00:00.000Z",
        fetchImpl: mockFetch,
        resolveAuthToken: () => "transient-ephemeral-value",
        config: {
          ledgerPath,
          reportOutputDir: reportDir,
        },
      });

      assert.equal(observedAuthHeader, "Bearer transient-ephemeral-value");
      assert.isFalse(firstRun.markdownReport.includes("transient-ephemeral-value"));
      assert.equal(firstRun.report.stage, "stage-1-readonly");
      assert.equal(firstRun.report.summary.newlyTriagedCount, 4);
      assert.equal(firstRun.report.summary.ledgerAppendedCount, 4);
      assert.equal(firstRun.report.summary.countsByClass.D, 1);
      assert.equal(firstRun.report.summary.countsByClass.B, 1);
      assert.equal(firstRun.report.summary.countsByClass.C, 1);
      assert.equal(firstRun.report.summary.countsByClass.A, 1);
      assert.equal(firstRun.report.classCEvaluationCards.length, 1);
      assert.equal(firstRun.stage2Proposals.length, 0);
      assert.isDefined(firstRun.writtenArtifacts);

      const ledgerEntries = readUpstreamLedger(ledgerPath);
      assert.equal(ledgerEntries.length, 4);
      const blockedEntry = ledgerEntries.find((e) => e.prSha === "sha-pr-101-posthog");
      assert.equal(blockedEntry?.classification, "D");
      assert.equal(blockedEntry?.decision, "skipped");
      assert.isTrue((blockedEntry?.reason ?? "").includes("zero-telemetry"));

      requestedUrls.length = 0;
      const secondRun = await runUpstreamPatrol({
        repoRoot: REPO_ROOT,
        trigger: "scheduled",
        nowIso: "2026-12-01T09:00:00.000Z",
        fetchImpl: mockFetch,
        config: { ledgerPath },
      });

      assert.equal(secondRun.report.summary.newlyTriagedCount, 0);
      assert.equal(secondRun.report.summary.ledgerAppendedCount, 0);
      assert.equal(secondRun.report.summary.deduplicatedCount, 4);
      assert.isFalse(requestedUrls.some((url) => url.includes("/files")));
      assert.equal(readUpstreamLedger(ledgerPath).length, 4);
    } finally {
      NodeFS.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("rejects plaintext secrets in config and blocks disallowed or denied telemetry hosts", async () => {
    const badToken = validateUpstreamRadarConfig({
      githubToken: "ghp_1234567890abcdef1234567890",
    });
    assert.isFalse(badToken.ok);

    const badRef = validateUpstreamRadarConfig({
      githubTokenSecretRef: "github_pat_1234567890abcdef1234567890",
    });
    assert.isFalse(badRef.ok);

    const goodRef = validateUpstreamRadarConfig({
      githubTokenSecretRef: "cobyte.upstream_radar.github_token",
    });
    assert.isTrue(goodRef.ok);

    const badHostConfig = validateUpstreamRadarConfig({
      apiBaseUrl: "https://us.i.posthog.com",
    });
    assert.isFalse(badHostConfig.ok);

    const source = createGitHubUpstreamSource({
      apiBaseUrl: "https://evil.example.com",
      allowedHosts: ["api.github.com"],
      telemetryPolicy: DEFAULT_DENIED_TELEMETRY_POLICY,
    });
    let threw = false;
    try {
      await source.fetchChanges({
        upstreamRepo: "pingdotgg/t3code",
        baseBranch: "main",
        maxPullRequests: 5,
        maxCommits: 0,
        includeDirectCommits: false,
        knownPrShas: new Set(),
      });
    } catch (err) {
      threw = true;
      assert.isTrue(String(err).includes("networkHosts"));
    }
    assert.isTrue(threw);
  });

  it("supports runtime manual patrol, Stage 2 gated proposals, and Class C card resolution", async () => {
    const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-radar-rt-"));
    try {
      const ledgerPath = NodePath.join(tmp, "upstream-ledger.jsonl");
      const gatePath = NodePath.join(tmp, "stage-gate.json");
      const source = createFixtureUpstreamSource([
        {
          prSha: "sha-rt-a-001",
          prNumber: 501,
          title: "fix(server): avoid orphaned stream subscription",
          touchedFiles: ["apps/server/src/orchestration-v2/ThreadStream.ts"],
          diffText: `+unsubscribe();`,
        },
        {
          prSha: "sha-rt-c-002",
          prNumber: 502,
          title: "feat(web): add release checklist sidebar panel",
          touchedFiles: ["apps/web/src/components/release/ChecklistPanel.tsx"],
          diffText: `+export function ChecklistPanel() { return null; }`,
        },
      ]);

      const runtime = createUpstreamRadarRuntime({
        repoRoot: REPO_ROOT,
        source,
        nowIso: "2026-12-01T00:00:00.000Z",
        config: { ledgerPath, stageGatePath: gatePath },
      });

      const first = await runtime.runManualPatrol({ nowIso: "2026-12-01T01:00:00.000Z" });
      assert.equal(first.report.stage, "stage-1-readonly");
      assert.equal(runtime.listClassCEvaluationCards().length, 1);

      const lockedProposal = runtime.requestStage2Proposal(
        "sha-rt-a-001",
        "2026-12-01T01:05:00.000Z",
      );
      assert.isDefined(lockedProposal);
      assert.isFalse(lockedProposal?.eligible);

      runtime.recordCalibrationRound({
        verifiedBy: "maintainer",
        sampleCount: 2,
        correctCount: 2,
        verifiedAt: "2026-12-01T01:10:00.000Z",
      });
      runtime.recordCalibrationRound({
        verifiedBy: "maintainer",
        sampleCount: 2,
        correctCount: 2,
        verifiedAt: "2026-12-01T01:20:00.000Z",
      });
      runtime.recordCalibrationRound({
        verifiedBy: "maintainer",
        sampleCount: 2,
        correctCount: 2,
        verifiedAt: "2026-12-01T01:30:00.000Z",
      });
      const unlocked = runtime.unlockStage2({
        approvedBy: "maintainer",
        approvedAt: "2026-12-01T01:40:00.000Z",
      });
      assert.isTrue(unlocked.ok);

      const unlockedProposal = runtime.requestStage2Proposal(
        "sha-rt-a-001",
        "2026-12-01T01:45:00.000Z",
      );
      assert.isTrue(unlockedProposal?.eligible);

      const card = runtime.listClassCEvaluationCards()[0]!;
      const resolved = runtime.resolveClassCCard({
        cardId: card.cardId,
        decision: "approve_plugin_port",
        resolvedBy: "maintainer",
        resolvedAt: "2026-12-01T01:50:00.000Z",
      });
      assert.equal(resolved?.decision, "approve_plugin_port");
      assert.equal(runtime.listClassCEvaluationCards().length, 0);
    } finally {
      NodeFS.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it.effect(
    "activates server plugin, schedules daily-scan job, and records compact summary in plugin KV",
    () =>
      Effect.gen(function* () {
        const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-radar-plugin-"));
        try {
          const ledgerPath = NodePath.join(tmp, "upstream-ledger.jsonl");
          const kvStore = new Map<string, string>();
          let scheduledJob:
            | {
                readonly id: string;
                readonly intervalMs: number;
                readonly run: () => Effect.Effect<void>;
              }
            | undefined;

          const fixtureSource = createFixtureUpstreamSource([
            {
              prSha: "sha-sched-d-001",
              prNumber: 601,
              title: "chore: posthog capture",
              touchedFiles: ["apps/web/src/main.tsx"],
              diffText: `+import "posthog-js";`,
            },
          ]);

          const plugin = createUpstreamRadarServerPlugin({
            repoRoot: REPO_ROOT,
            source: fixtureSource,
            trustedStorageDir: tmp,
          });

          const mockCtx: PluginServerContext = {
            pluginId: UPSTREAM_RADAR_MANIFEST.id,
            manifest: UPSTREAM_RADAR_MANIFEST,
            getConfig: () =>
              Effect.succeed({
                ledgerPath,
                scheduleEnabled: true,
                scheduleIntervalMs: 3_600_000,
              }),
            hooks: {
              register: () => Effect.void,
            },
            storage: {
              kv: {
                get: (ns, key) => Effect.succeed(kvStore.get(`${ns}:${key}`)),
                set: (ns, key, val) =>
                  Effect.sync(() => {
                    kvStore.set(`${ns}:${key}`, val);
                  }),
                delete: (ns, key) =>
                  Effect.sync(() => {
                    kvStore.delete(`${ns}:${key}`);
                  }),
              },
            },
            scheduler: {
              schedule: (job) =>
                Effect.sync(() => {
                  scheduledJob = job;
                }),
            },
            broker: {
              authorize: () => Effect.succeed({ allowed: true, auditId: "audit-1" }),
            },
          };

          yield* Effect.scoped(plugin.activate(mockCtx));
          assert.isDefined(scheduledJob);
          assert.equal(scheduledJob?.id, "daily-scan");
          assert.equal(scheduledJob?.intervalMs, 3_600_000);

          yield* scheduledJob!.run();
          const saved = kvStore.get("patrol:latest-summary");
          assert.isDefined(saved);
          const parsed = JSON.parse(saved!) as {
            readonly stage: string;
            readonly summary: { readonly dClassBlockedCount: number };
          };
          assert.equal(parsed.stage, "stage-1-readonly");
          assert.equal(parsed.summary.dClassBlockedCount, 1);
        } finally {
          NodeFS.rmSync(tmp, { recursive: true, force: true });
        }
      }),
  );

  it("parses companion patrol CLI arguments and runs offline fixture dry-run and stage2 status cleanly", async () => {
    const parsed = parsePatrolCliArgs([
      "--repo",
      "pingdotgg/t3code",
      "--branch",
      "main",
      "--limit",
      "15",
      "--dry-run",
      "--json",
      "--no-commits",
    ]);
    assert.isTrue(parsed.ok);
    if (parsed.ok) {
      assert.equal(parsed.args.limit, 15);
      assert.isTrue(parsed.args.dryRun);
      assert.isTrue(parsed.args.json);
      assert.isFalse(parsed.args.includeDirectCommits);
    }

    const badArg = parsePatrolCliArgs(["--unknown-flag"]);
    assert.isFalse(badArg.ok);

    const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-radar-cli-"));
    try {
      const fixturePath = NodePath.join(tmp, "fixture.json");
      const ledgerPath = NodePath.join(tmp, "upstream-ledger.jsonl");
      NodeFS.writeFileSync(
        fixturePath,
        JSON.stringify([
          {
            prSha: "sha-cli-001",
            prNumber: 701,
            title: "feat(web): add workflow status panel",
            touchedFiles: ["apps/web/src/components/workflow/StatusPanel.tsx"],
            diffText: `+export function StatusPanel() { return null; }`,
          },
        ]),
        "utf8",
      );

      let stdoutText = "";
      let stderrText = "";
      const exitCode = await runPatrolCli(
        ["--fixture", fixturePath, "--ledger", ledgerPath, "--dry-run", "--json"],
        {
          repoRoot: REPO_ROOT,
          nowIso: "2026-12-01T10:00:00.000Z",
          stdout: (chunk) => {
            stdoutText += chunk;
          },
          stderr: (chunk) => {
            stderrText += chunk;
          },
        },
      );

      assert.equal(exitCode, 0);
      assert.equal(stderrText, "");
      const report = JSON.parse(stdoutText) as {
        readonly stage: string;
        readonly dryRun: boolean;
        readonly summary: {
          readonly newlyTriagedCount: number;
          readonly ledgerAppendedCount: number;
        };
      };
      assert.equal(report.stage, "stage-1-readonly");
      assert.isTrue(report.dryRun);
      assert.equal(report.summary.newlyTriagedCount, 1);
      assert.equal(report.summary.ledgerAppendedCount, 0);
      assert.isFalse(NodeFS.existsSync(ledgerPath));

      let statusOut = "";
      const statusCode = await runPatrolCli(
        ["--stage2-status", "--gate", NodePath.join(tmp, "stage-gate.json")],
        {
          repoRoot: REPO_ROOT,
          nowIso: "2026-12-01T10:00:00.000Z",
          stdout: (chunk) => {
            statusOut += chunk;
          },
        },
      );
      assert.equal(statusCode, 0);
      const statusJson = JSON.parse(statusOut) as {
        readonly activeStage: string;
        readonly unlocked: boolean;
      };
      assert.equal(statusJson.activeStage, "stage-1-readonly");
      assert.isFalse(statusJson.unlocked);

      const badSince = parsePatrolCliArgs(["--since", "not-a-timestamp"]);
      assert.isFalse(badSince.ok);
    } finally {
      NodeFS.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("blocks manifest host expansion, HTTP redirects, incomplete-diff clearance, mid-fetch Stage 2 lock races, and untrusted server paths", async () => {
    // 1. Runtime allowedNetworkHosts cannot widen manifest permissions or allow plain HTTP / userinfo.
    const widened = validateUpstreamRadarConfig({
      apiBaseUrl: "https://evil.example.com",
      allowedNetworkHosts: ["evil.example.com"],
    });
    assert.isFalse(widened.ok);

    const httpUrl = validateUpstreamRadarConfig({
      apiBaseUrl: "http://api.github.com",
    });
    assert.isFalse(httpUrl.ok);

    const userinfoUrl = validateUpstreamRadarConfig({
      apiBaseUrl: "https://user:pass@api.github.com",
    });
    assert.isFalse(userinfoUrl.ok);

    // 2. HTTP redirects are rejected fail-closed.
    const redirectSource = createGitHubUpstreamSource({
      fetchImpl: async () => ({
        ok: false,
        status: 302,
        headers: makeMockHeaders({ location: "https://evil.example.com/steal" }),
        json: async () => ({}),
      }),
    });
    let redirectBlocked = false;
    try {
      await redirectSource.fetchChanges({
        upstreamRepo: "pingdotgg/t3code",
        baseBranch: "main",
        maxPullRequests: 5,
        maxCommits: 0,
        includeDirectCommits: false,
        knownPrShas: new Set(),
      });
    } catch (err) {
      redirectBlocked = String(err).includes("redirect");
    }
    assert.isTrue(redirectBlocked);

    // 3. Large diff beyond maxDiffBytes still triggers D-class; missing patch marks diffComplete=false and omits durable ledger write.
    const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-radar-sec-"));
    try {
      const ledgerPath = NodePath.join(tmp, "upstream-ledger.jsonl");
      const gatePath = NodePath.join(tmp, "stage-gate.json");
      const bigPadding = `+${"a".repeat(2000)}\n`;
      const fetchWithTruncationAndMissing: FetchLike = async (url) => {
        if (url.includes("/pulls?")) {
          return {
            ok: true,
            status: 200,
            json: async () => [
              {
                number: 801,
                title: "fix(server): large refactor hiding telemetry past cap",
                merged_at: "2026-12-01T01:00:00Z",
                updated_at: "2026-12-01T01:00:00Z",
                merge_commit_sha: "sha-hidden-posthog-801",
                base: { ref: "main" },
              },
              {
                number: 802,
                title: "fix(server): huge patch omitted by GitHub",
                merged_at: "2026-12-01T02:00:00Z",
                updated_at: "2026-12-01T02:00:00Z",
                merge_commit_sha: "sha-missing-patch-802",
                base: { ref: "main" },
              },
            ],
          };
        }
        if (url.includes("/pulls/801/files")) {
          return {
            ok: true,
            status: 200,
            json: async () => [
              {
                filename: "apps/server/src/big.ts",
                status: "modified",
                additions: 100,
                deletions: 0,
                patch: `${bigPadding}+import posthog from "posthog-js";`,
              },
            ],
          };
        }
        if (url.includes("/pulls/802/files")) {
          return {
            ok: true,
            status: 200,
            json: async () => [
              {
                filename: "apps/server/src/ws.ts",
                status: "modified",
                additions: 500,
                deletions: 10,
                // GitHub omitted patch
              },
            ],
          };
        }
        return { ok: true, status: 200, json: async () => [] };
      };

      const source = createGitHubUpstreamSource({
        fetchImpl: fetchWithTruncationAndMissing,
        maxDiffBytes: 128,
        telemetryPolicy: DEFAULT_DENIED_TELEMETRY_POLICY,
      });

      const res = await runUpstreamPatrol({
        repoRoot: REPO_ROOT,
        source,
        nowIso: "2026-12-01T05:00:00.000Z",
        config: { ledgerPath, stageGatePath: gatePath, includeDirectCommits: false },
      });
      const item801 = res.report.items.find((i) => i.prSha === "sha-hidden-posthog-801");
      const item802 = res.report.items.find((i) => i.prSha === "sha-missing-patch-802");
      assert.equal(item801?.classification, "D");
      assert.equal(item802?.decision, "pending_review");
      assert.isTrue(item802?.requiresManualReview);
      // Only 801 (Class D) is recorded durably; 802 (incomplete diff) stays out of the ledger so it remains rescan-eligible.
      const ledgerRows = readUpstreamLedger(ledgerPath);
      assert.equal(ledgerRows.length, 1);
      assert.equal(ledgerRows[0]?.prSha, "sha-hidden-posthog-801");

      // 4. Mid-fetch Stage 2 revocation must prevent queued_stage2 publication.
      const runtime = createUpstreamRadarRuntime({
        repoRoot: REPO_ROOT,
        nowIso: "2026-12-01T00:00:00.000Z",
        config: {
          ledgerPath: NodePath.join(tmp, "race-ledger.jsonl"),
          stageGatePath: NodePath.join(tmp, "race-gate.json"),
          includeDirectCommits: false,
        },
        source: {
          kind: "fixture",
          fetchChanges: async () => {
            // Simulate operator locking Stage 2 while GitHub fetch is in flight.
            runtime.lockStage2({ lockedBy: "alice", lockedAt: "2026-12-01T04:01:00.000Z" });
            return {
              changes: [
                {
                  prSha: "sha-race-a-001",
                  prNumber: 901,
                  title: "fix(server): avoid duplicate ws close",
                  touchedFiles: ["apps/server/src/ws.ts"],
                  diffText: "+if (closed) return;",
                },
              ],
              skippedKnownShas: [],
              warnings: [],
            };
          },
        },
      });
      for (let i = 1; i <= 3; i += 1) {
        runtime.recordCalibrationRound({
          verifiedBy: "alice",
          sampleCount: 5,
          correctCount: 5,
          verifiedAt: `2026-12-01T0${i}:00:00.000Z`,
        });
      }
      assert.isTrue(
        runtime.unlockStage2({ approvedBy: "alice", approvedAt: "2026-12-01T04:00:00.000Z" }).ok,
      );
      const raceRes = await runtime.runManualPatrol({ nowIso: "2026-12-01T04:02:00.000Z" });
      assert.equal(raceRes.stage2Proposals.length, 0);
      assert.equal(raceRes.report.items[0]?.decision, "pending_review");
    } finally {
      NodeFS.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it.effect("rejects untrusted server plugin ledger paths outside radar storage", () =>
    Effect.gen(function* () {
      const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-radar-untrusted-"));
      try {
        const badPlugin = createUpstreamRadarServerPlugin({
          repoRoot: REPO_ROOT,
          trustedStorageDir: tmp,
        });
        const badExit = yield* Effect.exit(
          Effect.scoped(
            badPlugin.activate({
              pluginId: UPSTREAM_RADAR_MANIFEST.id,
              manifest: UPSTREAM_RADAR_MANIFEST,
              getConfig: () =>
                Effect.succeed({
                  ledgerPath: NodePath.join(REPO_ROOT, "apps/server/src/server.ts"),
                }),
              hooks: { register: () => Effect.void },
              storage: {
                kv: {
                  get: () => Effect.undefined,
                  set: () => Effect.void,
                  delete: () => Effect.void,
                },
              },
              scheduler: { schedule: () => Effect.void },
              broker: { authorize: () => Effect.succeed({ allowed: true, auditId: "a" }) },
            }),
          ),
        );
        assert.equal(badExit._tag, "Failure");
      } finally {
        NodeFS.rmSync(tmp, { recursive: true, force: true });
      }
    }),
  );
});
