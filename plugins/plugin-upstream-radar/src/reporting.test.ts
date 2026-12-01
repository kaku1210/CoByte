// @effect-diagnostics nodeBuiltinImport:off -- Tests write daily patrol reports and Class C cards into temp directories.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import {
  buildClassCEvaluationCard,
  buildClassCEvaluationCardNode,
  buildRadarPanelTree,
  buildUpstreamDailyReport,
  classifyUpstreamChange,
  createDefaultStageGateState,
  DEFAULT_DENIED_TELEMETRY_POLICY,
  evaluateStageGateStatus,
  renderClassCEvaluationCardMarkdown,
  renderDailyReportMarkdown,
  writePatrolReportArtifacts,
  type RadarPanelJsonNode,
} from "./radar.ts";

const FROZEN_PRIMITIVES = new Set([
  "Stack",
  "Row",
  "Card",
  "Text",
  "Badge",
  "Tabs",
  "Button",
  "Toggle",
  "Select",
  "Progress",
  "StreamLog",
  "TerminalView",
]);

function assertOnlyFrozenPrimitives(node: RadarPanelJsonNode): void {
  assert.isTrue(FROZEN_PRIMITIVES.has(node.t), `Unexpected UI primitive "${node.t}"`);
  for (const child of node.c ?? []) {
    assertOnlyFrozenPrimitives(child);
  }
}

describe("Upstream Radar structured daily reports & Class C pluginization evaluation cards", () => {
  it("builds Class C pluginization cards for UI panel and MCP tool upstream features", () => {
    const mcpFeature = {
      prSha: "ccc999888777666",
      prNumber: 778,
      title: "feat(mcp): add scheduled prompt audit MCP tool and dashboard panel",
      body: "Adds an MCP tool to inspect recurring prompt runs and a right-sidebar summary view.",
      url: "https://github.com/pingdotgg/t3code/pull/778",
      author: "upstream-dev",
      touchedFiles: [
        "apps/server/src/mcp/tools/promptAudit.ts",
        "apps/server/src/mcp/McpHttpServer.ts",
        "apps/web/src/components/audit/PromptAuditPanel.tsx",
      ],
      diffText: `+export const promptAuditTool = {};`,
    };

    const cls = classifyUpstreamChange(mcpFeature, DEFAULT_DENIED_TELEMETRY_POLICY, [
      {
        id: "mcp-dynamic-bridge",
        files: ["apps/server/src/mcp/McpHttpServer.ts"],
        review: "manual",
      },
    ]);
    assert.equal(cls.classification, "C");

    const card = buildClassCEvaluationCard(mcpFeature, cls, {
      upstreamRepo: "pingdotgg/t3code",
      generatedAt: "2026-12-01T08:00:00.000Z",
    });

    assert.equal(card.cardId, "eval-c-pr-778");
    assert.equal(card.category, "C");
    assert.isTrue(card.proposedPluginId.startsWith("official."));
    assert.isTrue(card.proposedPluginDir.startsWith("plugins/plugin-"));
    assert.isTrue(card.pluginArchitecture.suggestedExtensionPoints.includes("mcpTools"));
    assert.isTrue(card.pluginArchitecture.suggestedExtensionPoints.includes("panels"));
    assert.isTrue(card.pluginArchitecture.suggestedExtensionPoints.includes("scheduler"));
    assert.equal(card.pluginArchitecture.recommendedExecutionTier, "trusted-worker");
    assert.deepEqual(card.pluginArchitecture.touchedSeams, ["mcp-dynamic-bridge"]);

    const cardMarkdown = renderClassCEvaluationCardMarkdown(card);
    assert.isTrue(cardMarkdown.includes("# Class C Pluginization Evaluation Card:"));
    assert.isTrue(cardMarkdown.includes("eval-c-pr-778"));
    assert.isTrue(cardMarkdown.includes("mcp-dynamic-bridge"));
    assert.isTrue(cardMarkdown.includes("approve_plugin_port"));

    const cardNode = buildClassCEvaluationCardNode(card);
    assertOnlyFrozenPrimitives(cardNode);
  });

  it("renders structured daily report markdown, declarative 12-primitive panel tree, and writes disk artifacts", () => {
    const gateStatus = evaluateStageGateStatus(
      createDefaultStageGateState({ nowIso: "2026-12-01T08:00:00.000Z" }),
      "2026-12-01T08:00:00.000Z",
    );

    const dChange = {
      prSha: "ddd000111222",
      prNumber: 801,
      title: "chore: send crash dumps to sentry",
      touchedFiles: ["apps/server/src/index.ts"],
      diffText: `+import * as Sentry from "@sentry/node";`,
    };
    const dCls = classifyUpstreamChange(dChange, DEFAULT_DENIED_TELEMETRY_POLICY);

    const cChange = {
      prSha: "ccc000111222",
      prNumber: 802,
      title: "feat(web): add snippet bookmarks sidebar view",
      touchedFiles: ["apps/web/src/components/snippets/BookmarksPanel.tsx"],
      diffText: `+export function BookmarksPanel() { return null; }`,
    };
    const cCls = classifyUpstreamChange(cChange, DEFAULT_DENIED_TELEMETRY_POLICY);
    const cCard = buildClassCEvaluationCard(cChange, cCls, {
      upstreamRepo: "pingdotgg/t3code",
      generatedAt: "2026-12-01T08:00:00.000Z",
    });

    const report = buildUpstreamDailyReport({
      generatedAt: "2026-12-01T08:00:00.000Z",
      trigger: "scheduled",
      upstreamRepo: "pingdotgg/t3code",
      baseBranch: "main",
      baselineCommit: "534f28eb75",
      dryRun: false,
      stage2Gate: gateStatus,
      fetchedCount: 3,
      deduplicatedShas: ["existing-sha-000"],
      ledgerAppendedCount: 2,
      triaged: [
        { change: dChange, classification: dCls, decision: "skipped" },
        { change: cChange, classification: cCls, decision: "needs_plugin_eval" },
      ],
      classCEvaluationCards: [cCard],
      stage2Proposals: [],
      warnings: [],
    });

    assert.equal(report.stage, "stage-1-readonly");
    assert.equal(report.summary.fetchedCount, 3);
    assert.equal(report.summary.deduplicatedCount, 1);
    assert.equal(report.summary.newlyTriagedCount, 2);
    assert.equal(report.summary.countsByClass.D, 1);
    assert.equal(report.summary.countsByClass.C, 1);
    assert.equal(report.summary.classCCardCount, 1);

    const markdown = renderDailyReportMarkdown(report);
    assert.isTrue(markdown.includes("CoByte Upstream Radar Daily Patrol (2026-12-01)"));
    assert.isTrue(markdown.includes("LOCKED (Stage 1 read-only)"));
    assert.isTrue(markdown.includes("Class D - Zero-Telemetry & Credential Redlines"));
    assert.isTrue(markdown.includes("Class C Pluginization Evaluation Cards"));

    const panelTree = buildRadarPanelTree(report);
    assertOnlyFrozenPrimitives(panelTree);

    const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-radar-report-"));
    try {
      const written = writePatrolReportArtifacts(tmp, report);
      assert.isTrue(NodeFS.existsSync(written.reportJsonPath));
      assert.isTrue(NodeFS.existsSync(written.reportMarkdownPath));
      assert.isTrue(NodeFS.existsSync(NodePath.join(tmp, "latest-daily-report.json")));
      assert.isTrue(NodeFS.existsSync(NodePath.join(tmp, "latest-daily-report.md")));
      assert.equal(written.cardPaths.length, 1);
      assert.isTrue(NodeFS.existsSync(written.cardPaths[0]!.jsonPath));
      assert.isTrue(NodeFS.existsSync(written.cardPaths[0]!.markdownPath));
    } finally {
      NodeFS.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
