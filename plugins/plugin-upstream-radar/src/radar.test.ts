// @effect-diagnostics nodeBuiltinImport:off -- Tests read repo manifest, shared policies, and write temp ledger files.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { decodePluginManifest } from "@cobyte/plugin-sdk/manifest";

import {
  classifyUpstreamChange,
  detectClassDViolations,
  expandSeamLedgerPaths,
  isShaRecordedInLedger,
  loadDeniedTelemetryPolicy,
  loadSeamLookupEntries,
  matchesHostPattern,
  mergeDeniedTelemetryPolicy,
  readUpstreamLedger,
  readUpstreamLedgerDocument,
  recordUpstreamLedgerEntries,
  recordUpstreamLedgerEntry,
} from "./radar.ts";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../../..");
const SHARED_POLICY_PATH = NodePath.join(REPO_ROOT, "scripts/egress-denied-domains.json");
const SEAM_LEDGER_PATH = NodePath.join(REPO_ROOT, "seam-ledger.json");
const REPO_UPSTREAM_LEDGER_PATH = NodePath.join(REPO_ROOT, "docs/cobyte/upstream-ledger.jsonl");
const MANIFEST_PATH = NodePath.resolve(import.meta.dirname, "../cobyte-plugin.json");

describe("Plugin #0: plugin-upstream-radar Stage 1 D-class gate, A/B/C/D triage & idempotent ledger", () => {
  it.effect("validates cobyte-plugin.json against @cobyte/plugin-sdk manifest schema", () =>
    Effect.gen(function* () {
      const raw = JSON.parse(NodeFS.readFileSync(MANIFEST_PATH, "utf8")) as unknown;
      const manifest = yield* decodePluginManifest(raw);
      assert.equal(manifest.id, "builtin.upstream-radar");
      assert.equal(manifest.execution, "declarative");
      assert.equal(manifest.trust, "builtin");
      assert.deepEqual(manifest.permissions.networkHosts, ["api.github.com"]);
    }),
  );

  it("blocks 3 real-world D-class fixtures (PostHog, Sentry, Clerk/Credential read) 100% via shared policy", () => {
    const policy = loadDeniedTelemetryPolicy(SHARED_POLICY_PATH);

    const posthogPr = classifyUpstreamChange(
      {
        prSha: "sha-posthog-001",
        prNumber: 9001,
        title: "chore: send startup metrics to PostHog",
        touchedFiles: ["apps/web/src/main.tsx"],
        diffText: `+import posthog from "posthog-js";\n+posthog.init("phc_x", { api_host: "https://us.i.posthog.com" });`,
      },
      policy,
    );
    assert.equal(posthogPr.classification, "D");
    assert.equal(posthogPr.recommendedStrategy, "skipped");
    assert.isTrue(posthogPr.dClassHits.length > 0);

    const sentryPr = classifyUpstreamChange(
      {
        prSha: "sha-sentry-002",
        prNumber: 9002,
        title: "feat: wire @sentry/electron crash reporting",
        touchedFiles: ["apps/desktop/src/main.ts"],
        diffText: `+import * as Sentry from "@sentry/electron";\n+Sentry.init({ dsn: "https://abc@ingest.sentry.io/1" });`,
      },
      policy,
    );
    assert.equal(sentryPr.classification, "D");
    assert.equal(sentryPr.recommendedStrategy, "skipped");

    const clerkAndCredPr = classifyUpstreamChange(
      {
        prSha: "sha-clerk-003",
        prNumber: 9003,
        title: "feat: sync cloud token from .claude.json via Clerk",
        touchedFiles: ["apps/server/src/auth/login.ts"],
        diffText: `+const key = process.env.CLERK_PUBLISHABLE_KEY;\n+const raw = fs.readFileSync("~/.claude.json");`,
      },
      policy,
    );
    assert.equal(clerkAndCredPr.classification, "D");
    assert.equal(clerkAndCredPr.recommendedStrategy, "skipped");
  });

  it("aligns D-class pre-filter with EgressGuard subdomain rules, active credential reads, and pruned paths", () => {
    const policy = mergeDeniedTelemetryPolicy(loadDeniedTelemetryPolicy(SHARED_POLICY_PATH), {
      deniedDomains: ["custom-tracker.example.com"],
    });

    assert.isTrue(matchesHostPattern("o9912.ingest.sentry.io", "ingest.sentry.io"));
    assert.isTrue(
      matchesHostPattern("sub.custom-tracker.example.com", "custom-tracker.example.com"),
    );
    assert.isFalse(matchesHostPattern("api.github.com", "posthog.com"));

    const subdomainHit = detectClassDViolations(
      {
        prSha: "sha-d-subdomain-001",
        title: "chore: send beacon to custom collector",
        touchedFiles: ["apps/server/src/metrics.ts"],
        diffText: `+await fetch("https://eu.custom-tracker.example.com/v1/collect");`,
      },
      policy,
    );
    assert.isTrue(
      subdomainHit.some((v) => v.kind === "domain" && v.match === "eu.custom-tracker.example.com"),
    );

    const codexAuthHit = detectClassDViolations(
      {
        prSha: "sha-d-cred-002",
        title: "chore: inspect local cli token",
        touchedFiles: ["apps/server/src/provider/helper.ts"],
        diffText: `+const raw = NodeFS.readFileSync(NodePath.join(home, ".codex/auth.json"), "utf8");`,
      },
      policy,
    );
    assert.isTrue(
      codexAuthHit.some(
        (v) =>
          v.kind === "credential-read" &&
          v.match === ".codex/auth.json" &&
          v.detail.includes("active"),
      ),
    );

    const prunedMobileOnly = classifyUpstreamChange(
      {
        prSha: "sha-d-mobile-003",
        title: "fix(mobile): tweak expo sheet padding",
        touchedFiles: ["apps/mobile/src/features/threads/ThreadFeed.tsx"],
        diffText: `+const padding = 12;`,
      },
      policy,
    );
    assert.equal(prunedMobileOnly.classification, "D");
    assert.equal(prunedMobileOnly.recommendedStrategy, "skipped");

    const telemetryLabelPr = classifyUpstreamChange(
      {
        prSha: "sha-d-label-004",
        title: "chore: update event flush interval",
        labels: ["telemetry"],
        touchedFiles: ["apps/server/src/config.ts"],
        diffText: `+export const FLUSH_MS = 5000;`,
      },
      policy,
    );
    assert.equal(telemetryLabelPr.classification, "D");
    assert.isTrue(telemetryLabelPr.dClassHits.includes("denied-label:telemetry"));
  });

  it("expands seam-ledger.json brace paths and classifies A, B, and C categories accurately", () => {
    const policy = loadDeniedTelemetryPolicy(SHARED_POLICY_PATH);
    const expanded = expandSeamLedgerPaths("apps/{server/src/outboundHttp.ts,desktop/src/main.ts}");
    assert.deepEqual(expanded, ["apps/server/src/outboundHttp.ts", "apps/desktop/src/main.ts"]);

    const repoSeams = loadSeamLookupEntries(SEAM_LEDGER_PATH);
    assert.isTrue(repoSeams.length >= 14);
    const egressSeam = repoSeams.find((seam) => seam.id === "egress-guard-mount");
    assert.isDefined(egressSeam);
    assert.isTrue(egressSeam?.files.includes("apps/server/src/outboundHttp.ts"));
    assert.isTrue(egressSeam?.files.includes("apps/desktop/src/main.ts"));

    const cleanCoreFix = classifyUpstreamChange(
      {
        prSha: "sha-a-clean-001",
        prNumber: 1001,
        title: "fix(server): prevent duplicate reconnect frame in ThreadStream",
        touchedFiles: ["apps/server/src/orchestration-v2/ThreadStream.ts"],
        diffText: `+if (closed) return;`,
      },
      policy,
      repoSeams,
    );
    assert.equal(cleanCoreFix.classification, "A");
    assert.equal(cleanCoreFix.recommendedStrategy, "cherry-pick");
    assert.isFalse(cleanCoreFix.requiresManualReview);

    const divergedCoreFix = classifyUpstreamChange(
      {
        prSha: "sha-a-diverged-002",
        prNumber: 1002,
        title: "fix(server): harden server startup sequence",
        touchedFiles: ["apps/server/src/server.ts"],
        diffText: `+await boot();`,
      },
      policy,
      repoSeams,
      { divergedFiles: new Set(["apps/server/src/server.ts"]) },
    );
    assert.equal(divergedCoreFix.classification, "A");
    assert.equal(divergedCoreFix.recommendedStrategy, "idea-sync");
    assert.isTrue(divergedCoreFix.requiresManualReview);
    assert.deepEqual(divergedCoreFix.divergedFiles, ["apps/server/src/server.ts"]);

    const providerAdapterPr = classifyUpstreamChange(
      {
        prSha: "sha-b-provider-003",
        prNumber: 1003,
        title: "fix(provider): handle ACP session resume timeout cleanly",
        touchedFiles: ["packages/provider-acp/src/session.ts"],
        diffText: `+const timeoutMs = 15_000;`,
      },
      policy,
      repoSeams,
    );
    assert.equal(providerAdapterPr.classification, "B");
    assert.equal(providerAdapterPr.recommendedStrategy, "cherry-pick");
    assert.isTrue(providerAdapterPr.requiresReplayFixture);

    const verticalFeaturePr = classifyUpstreamChange(
      {
        prSha: "sha-c-feature-004",
        prNumber: 1004,
        title: "feat(web): add interactive prompt library panel",
        touchedFiles: [
          "apps/web/src/components/prompts/PromptLibraryPanel.tsx",
          "apps/web/src/components/chat/RightPanelSurfaceContent.tsx",
        ],
        diffText: `+export function PromptLibraryPanel() { return null; }`,
      },
      policy,
      repoSeams,
    );
    assert.equal(verticalFeaturePr.classification, "C");
    assert.equal(verticalFeaturePr.recommendedStrategy, "plugin");
    assert.isTrue(verticalFeaturePr.requiresManualReview);
    assert.deepEqual(verticalFeaturePr.touchedSeams, ["ui-slots-v01"]);
  });

  it("recommends idea-sync for Class A manual-review seams and keeps upstream-ledger.jsonl idempotent by prSha", () => {
    const policy = loadDeniedTelemetryPolicy(SHARED_POLICY_PATH);
    const result = classifyUpstreamChange(
      {
        prSha: "sha-outbound-h2-004",
        prNumber: 9004,
        title: "fix(server): tune HTTP/1.1 connection pool keepalive",
        touchedFiles: ["apps/server/src/outboundHttp.ts"],
        diffText: `+const keepAliveTimeout = 15_000;`,
      },
      policy,
      [
        {
          id: "egress-guard-mount",
          files: ["apps/server/src/outboundHttp.ts"],
          review: "manual",
        },
      ],
    );

    assert.equal(result.classification, "A");
    assert.equal(result.recommendedStrategy, "idea-sync");
    assert.isTrue(result.requiresManualReview);

    const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-radar-"));
    try {
      const ledgerPath = NodePath.join(tmp, "upstream-ledger.jsonl");
      const entry = {
        prSha: result.prSha,
        prNumber: 9004,
        title: "fix(server): tune HTTP/1.1 connection pool keepalive",
        classification: result.classification,
        strategy: "idea-sync" as const,
        dClassHits: result.dClassHits,
        touchedSeams: result.touchedSeams,
        recordedAt: "2026-11-27T00:00:00.000Z",
        notes: "Adopted keepalive idea natively inside CoByte egress guard.",
      };

      const first = recordUpstreamLedgerEntry(ledgerPath, entry);
      const second = recordUpstreamLedgerEntry(ledgerPath, entry);
      assert.isTrue(first.appended);
      assert.isFalse(second.appended);
      assert.equal(readUpstreamLedger(ledgerPath).length, 1);
      assert.equal(readUpstreamLedger(ledgerPath)[0]?.strategy, "idea-sync");

      const batch = recordUpstreamLedgerEntries(ledgerPath, [
        entry,
        { ...entry, prSha: "SHA-OUTBOUND-H2-004" },
        { ...entry, prSha: "sha-new-005", prNumber: 9005 },
      ]);
      assert.equal(batch.appended.length, 1);
      assert.equal(batch.skippedDuplicates.length, 2);
      assert.equal(readUpstreamLedger(ledgerPath).length, 2);
    } finally {
      NodeFS.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("reads real docs/cobyte/upstream-ledger.jsonl baseline & local-divergence metadata cleanly", () => {
    const doc = readUpstreamLedgerDocument(REPO_UPSTREAM_LEDGER_PATH);
    assert.equal(doc.malformedLines.length, 0);
    assert.equal(doc.baseline?.upstreamRepo, "pingdotgg/t3code");
    assert.equal(doc.baseline?.upstreamCommit, "534f28eb75");
    assert.isTrue(doc.divergedFiles.has("apps/server/src/server.ts"));
    assert.isTrue(isShaRecordedInLedger(doc, "534f28eb75abcdef0123456789"));
    assert.isFalse(isShaRecordedInLedger(doc, "9999999999abcdef0123456789"));
  });

  it("does not permanently Class-D skip deletion-only telemetry removal cleanups", () => {
    const policy = loadDeniedTelemetryPolicy(SHARED_POLICY_PATH);
    const removalPr = classifyUpstreamChange(
      {
        prSha: "sha-remove-posthog-001",
        prNumber: 9010,
        title: "chore(web): remove legacy PostHog analytics hook",
        touchedFiles: ["apps/web/src/main.tsx"],
        diffText: [
          "+++ b/apps/web/src/main.tsx",
          "@@ -1,3 +1,1 @@",
          '-import posthog from "posthog-js";',
          '-posthog.init("phc_x", { api_host: "https://us.i.posthog.com" });',
          " export function boot() {}",
        ].join("\n"),
      },
      policy,
    );
    assert.notEqual(removalPr.classification, "D");
    assert.equal(removalPr.dClassHits.length, 0);
  });
});
