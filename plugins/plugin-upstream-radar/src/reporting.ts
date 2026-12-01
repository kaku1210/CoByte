// @effect-diagnostics nodeBuiltinImport:off -- Writes structured daily patrol reports and Class C evaluation cards to disk.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { UpstreamLedgerDecision } from "./ledger.ts";
import type { UpstreamChangeInput } from "./policy.ts";
import type { Stage2DispatchProposal, StageGateStatusSnapshot, RadarStage } from "./stageGate.ts";
import type {
  AbsorptionStrategy,
  ClassCEvaluationCard,
  DriftRiskLevel,
  UpstreamClass,
  UpstreamClassification,
} from "./triage.ts";

export type RadarTriggerKind = "manual" | "scheduled" | "cli";

export interface DailyReportTriagedItem {
  readonly prSha: string;
  readonly prNumber?: number | undefined;
  readonly title: string;
  readonly url?: string | undefined;
  readonly author?: string | undefined;
  readonly sourceKind?: "pr" | "commit" | undefined;
  readonly classification: UpstreamClass;
  readonly recommendedStrategy: AbsorptionStrategy;
  readonly decision: UpstreamLedgerDecision;
  readonly dClassHits: ReadonlyArray<string>;
  readonly touchedSeams: ReadonlyArray<string>;
  readonly divergedFiles: ReadonlyArray<string>;
  readonly requiresManualReview: boolean;
  readonly requiresReplayFixture: boolean;
  readonly driftRisk: DriftRiskLevel;
  readonly diffLineCount: number;
  readonly reason: string;
}

export interface UpstreamDailyReport {
  readonly schemaVersion: 1;
  readonly reportId: string;
  readonly generatedAt: string;
  readonly stage: RadarStage;
  readonly trigger: RadarTriggerKind;
  readonly upstreamRepo: string;
  readonly baseBranch: string;
  readonly baselineCommit?: string | undefined;
  readonly dryRun: boolean;
  readonly stage2Gate: StageGateStatusSnapshot;
  readonly summary: {
    readonly fetchedCount: number;
    readonly deduplicatedCount: number;
    readonly newlyTriagedCount: number;
    readonly ledgerAppendedCount: number;
    readonly countsByClass: Readonly<Record<UpstreamClass, number>>;
    readonly countsByStrategy: Readonly<Record<AbsorptionStrategy, number>>;
    readonly dClassBlockedCount: number;
    readonly manualReviewRequiredCount: number;
    readonly replayFixtureRequiredCount: number;
    readonly classCCardCount: number;
    readonly stage2ProposalCount: number;
  };
  readonly items: ReadonlyArray<DailyReportTriagedItem>;
  readonly deduplicatedShas: ReadonlyArray<string>;
  readonly classCEvaluationCards: ReadonlyArray<ClassCEvaluationCard>;
  readonly stage2Proposals: ReadonlyArray<Stage2DispatchProposal>;
  readonly warnings: ReadonlyArray<string>;
}

/**
 * Structurally compatible with @cobyte/plugin-ui-renderer/protocol JsonNode (12 frozen primitives).
 * Defined locally to avoid introducing unlocked workspace dependencies into plugin-upstream-radar.
 */
export type RadarPrimitiveName =
  | "Stack"
  | "Row"
  | "Card"
  | "Text"
  | "Badge"
  | "Tabs"
  | "Button"
  | "Toggle"
  | "Select"
  | "Progress"
  | "StreamLog"
  | "TerminalView";

export type RadarSemanticTone = "neutral" | "info" | "success" | "warning" | "error";

export interface RadarCardKpiItem {
  readonly labelI18n: string;
  readonly value?: string | number | undefined;
  readonly detailI18n?: string | undefined;
  readonly progressPct?: number | undefined;
  readonly tone?: RadarSemanticTone | undefined;
}

export interface RadarPanelJsonNode {
  readonly k?: string | undefined;
  readonly t: RadarPrimitiveName;
  readonly p: {
    readonly gap?: "sm" | "md" | "lg" | undefined;
    readonly justify?: "start" | "between" | "center" | undefined;
    readonly tone?: RadarSemanticTone | undefined;
    readonly size?: "sm" | "md" | "lg" | undefined;
    readonly titleI18n?: string | undefined;
    readonly kpi?: ReadonlyArray<RadarCardKpiItem> | undefined;
    readonly kpiColumns?: 1 | 2 | 4 | undefined;
    readonly i18n?: string | undefined;
    readonly i18nArgs?: ReadonlyArray<unknown> | undefined;
    readonly labelI18n?: string | undefined;
    readonly value?: string | number | boolean | undefined;
    readonly sinkId?: string | undefined;
    readonly columns?: ReadonlyArray<string> | undefined;
    readonly on?: { readonly action: string; readonly ns?: string | undefined } | undefined;
  };
  readonly c?: ReadonlyArray<RadarPanelJsonNode> | undefined;
}

export interface BuildDailyReportInput {
  readonly generatedAt: string;
  readonly trigger: RadarTriggerKind;
  readonly upstreamRepo: string;
  readonly baseBranch: string;
  readonly baselineCommit?: string | undefined;
  readonly dryRun: boolean;
  readonly stage2Gate: StageGateStatusSnapshot;
  readonly fetchedCount: number;
  readonly deduplicatedShas: ReadonlyArray<string>;
  readonly ledgerAppendedCount: number;
  readonly triaged: ReadonlyArray<{
    readonly change: UpstreamChangeInput;
    readonly classification: UpstreamClassification;
    readonly decision: UpstreamLedgerDecision;
  }>;
  readonly classCEvaluationCards: ReadonlyArray<ClassCEvaluationCard>;
  readonly stage2Proposals: ReadonlyArray<Stage2DispatchProposal>;
  readonly warnings: ReadonlyArray<string>;
}

export function buildUpstreamDailyReport(input: BuildDailyReportInput): UpstreamDailyReport {
  const countsByClass: Record<UpstreamClass, number> = { A: 0, B: 0, C: 0, D: 0 };
  const countsByStrategy: Record<AbsorptionStrategy, number> = {
    "cherry-pick": 0,
    "idea-sync": 0,
    plugin: 0,
    skipped: 0,
  };

  let manualReviewRequiredCount = 0;
  let replayFixtureRequiredCount = 0;

  const items: Array<DailyReportTriagedItem> = [];
  for (const row of input.triaged) {
    const cls = row.classification;
    countsByClass[cls.classification] += 1;
    countsByStrategy[cls.recommendedStrategy] += 1;
    if (cls.requiresManualReview) manualReviewRequiredCount += 1;
    if (cls.requiresReplayFixture) replayFixtureRequiredCount += 1;

    items.push({
      prSha: row.change.prSha,
      ...(row.change.prNumber !== undefined ? { prNumber: row.change.prNumber } : {}),
      title: row.change.title,
      ...(row.change.url !== undefined ? { url: row.change.url } : {}),
      ...(row.change.author !== undefined ? { author: row.change.author } : {}),
      ...(row.change.sourceKind !== undefined ? { sourceKind: row.change.sourceKind } : {}),
      classification: cls.classification,
      recommendedStrategy: cls.recommendedStrategy,
      decision: row.decision,
      dClassHits: cls.dClassHits,
      touchedSeams: cls.touchedSeams,
      divergedFiles: cls.divergedFiles ?? [],
      requiresManualReview: cls.requiresManualReview,
      requiresReplayFixture: cls.requiresReplayFixture ?? false,
      driftRisk: cls.driftRisk ?? "low",
      diffLineCount: cls.diffLineCount ?? 0,
      reason: cls.reason,
    });
  }

  const datePart = input.generatedAt.slice(0, 10);
  const digest = NodeCrypto.createHash("sha256")
    .update(
      `${input.upstreamRepo}:${input.generatedAt}:${items.map((item) => item.prSha).join(",")}`,
    )
    .digest("hex")
    .slice(0, 8);

  return {
    schemaVersion: 1,
    reportId: `radar-${datePart}-${digest}`,
    generatedAt: input.generatedAt,
    stage: input.stage2Gate.activeStage,
    trigger: input.trigger,
    upstreamRepo: input.upstreamRepo,
    baseBranch: input.baseBranch,
    ...(input.baselineCommit !== undefined ? { baselineCommit: input.baselineCommit } : {}),
    dryRun: input.dryRun,
    stage2Gate: input.stage2Gate,
    summary: {
      fetchedCount: input.fetchedCount,
      deduplicatedCount: input.deduplicatedShas.length,
      newlyTriagedCount: items.length,
      ledgerAppendedCount: input.ledgerAppendedCount,
      countsByClass,
      countsByStrategy,
      dClassBlockedCount: countsByClass.D,
      manualReviewRequiredCount,
      replayFixtureRequiredCount,
      classCCardCount: input.classCEvaluationCards.length,
      stage2ProposalCount: input.stage2Proposals.length,
    },
    items,
    deduplicatedShas: input.deduplicatedShas,
    classCEvaluationCards: input.classCEvaluationCards,
    stage2Proposals: input.stage2Proposals,
    warnings: input.warnings,
  };
}

function formatChangeRef(item: {
  readonly prNumber?: number | undefined;
  readonly prSha: string;
  readonly url?: string | undefined;
}): string {
  const label =
    item.prNumber !== undefined
      ? `PR #${item.prNumber} (${item.prSha.slice(0, 8)})`
      : item.prSha.slice(0, 10);
  return item.url ? `[${label}](${item.url})` : `\`${label}\``;
}

/** Renders a one-page Markdown Class C Pluginization Evaluation Card for human / UI / Bot review. */
export function renderClassCEvaluationCardMarkdown(card: ClassCEvaluationCard): string {
  const lines: Array<string> = [
    `# Class C Pluginization Evaluation Card: ${card.title}`,
    "",
    `- **Card ID**: \`${card.cardId}\``,
    `- **Upstream Source**: \`${card.upstreamRepo}\` · ${formatChangeRef(card)}`,
    ...(card.author ? [`- **Author**: \`${card.author}\``] : []),
    `- **Generated At**: ${card.generatedAt}`,
    `- **Recommended Decision**: \`${card.recommendedDecision}\``,
    `- **Proposed Plugin**: \`${card.proposedPluginId}\` (\`${card.proposedPluginDir}\`)`,
    "",
    "## Value & Architecture Fit",
    "",
    "| Dimension | Rating |",
    "| --- | --- |",
    `| User Value | ${card.valueAssessment.userValue} |`,
    `| CoByte Microkernel Fit | ${card.valueAssessment.coByteFit} |`,
    `| Kernel Pollution Risk | ${card.valueAssessment.kernelPollutionRisk} |`,
    `| Execution Tier | \`${card.pluginArchitecture.recommendedExecutionTier}\` |`,
    `| Storage Policy | \`${card.pluginArchitecture.requiredStorage}\` |`,
    `| Requires New Core Seam | ${card.pluginArchitecture.requiresNewCoreSeam ? "yes (review required)" : "no"} |`,
    "",
    `> ${card.valueAssessment.rationale}`,
    "",
    "## Suggested Plugin Surface",
    "",
    `- **Extension Points**: ${card.pluginArchitecture.suggestedExtensionPoints.map((p) => `\`${p}\``).join(", ")}`,
    `- **RPC Scopes**: ${card.pluginArchitecture.requiredRpcScopes.map((s) => `\`${s}\``).join(", ")}`,
    `- **Touched Seams**: ${card.pluginArchitecture.touchedSeams.length > 0 ? card.pluginArchitecture.touchedSeams.map((s) => `\`${s}\``).join(", ") : "none"}`,
    "",
    "## Idea-Sync Implementation Brief",
    "",
    `- **Problem**: ${card.ideaSyncBrief.problemStatement}`,
    `- **Summary**: ${card.ideaSyncBrief.coreIdeaSummary}`,
    "",
    "### Guardrails (Do Not Copy)",
    ...card.ideaSyncBrief.avoidCopying.map((item) => `- ${item}`),
    "",
    "### Verification Plan",
    ...card.ideaSyncBrief.verificationPlan.map((item) => `- ${item}`),
    "",
    `### Operator Actions`,
    `- Available decisions: ${card.operatorActions.map((a) => `\`${a}\``).join(" | ")}`,
    "",
  ];
  return lines.join("\n");
}

/** Renders a structured daily patrol report in GitHub-flavored Markdown. */
export function renderDailyReportMarkdown(report: UpstreamDailyReport): string {
  const s = report.summary;
  const lines: Array<string> = [
    `# CoByte Upstream Radar Daily Patrol (${report.generatedAt.slice(0, 10)})`,
    "",
    `- **Report ID**: \`${report.reportId}\``,
    `- **Upstream**: \`${report.upstreamRepo}\` (\`${report.baseBranch}\`)${report.baselineCommit ? ` · baseline \`${report.baselineCommit}\`` : ""}`,
    `- **Stage**: \`${report.stage}\`${report.dryRun ? " (dry-run)" : ""} · **Trigger**: \`${report.trigger}\``,
    `- **Stage 1 -> Stage 2 Gate**: ${report.stage2Gate.unlocked ? "UNLOCKED (proposals require human approval)" : "LOCKED (Stage 1 read-only)"} - ${report.stage2Gate.reason}`,
    "",
    "## Summary Metrics",
    "",
    "| Metric | Count |",
    "| --- | ---: |",
    `| Fetched Candidates | ${s.fetchedCount} |`,
    `| Deduplicated by \`prSha\` | ${s.deduplicatedCount} |`,
    `| Newly Triaged | ${s.newlyTriagedCount} |`,
    `| Ledger Entries Appended | ${s.ledgerAppendedCount} |`,
    `| Class A (Core Fix / Seam) | ${s.countsByClass.A} |`,
    `| Class B (Provider / Adapter) | ${s.countsByClass.B} |`,
    `| Class C (Plugin Evaluation) | ${s.countsByClass.C} |`,
    `| Class D (Blocked Redline) | ${s.countsByClass.D} |`,
    `| Manual Review Required | ${s.manualReviewRequiredCount} |`,
    `| Replay Fixture Required | ${s.replayFixtureRequiredCount} |`,
    "",
  ];

  const classes: ReadonlyArray<{ readonly key: UpstreamClass; readonly heading: string }> = [
    { key: "D", heading: "Class D - Zero-Telemetry & Credential Redlines (Auto-Skipped)" },
    { key: "A", heading: "Class A - Core Fixes & High-Sensitivity Seams" },
    { key: "B", heading: "Class B - Provider, SourceControl & Secret Adapters" },
    { key: "C", heading: "Class C - Vertical Features (Pluginization Evaluation Required)" },
  ];

  for (const section of classes) {
    const group = report.items.filter((item) => item.classification === section.key);
    lines.push(`## ${section.heading}`, "");
    if (group.length === 0) {
      lines.push("_None in this patrol run._", "");
      continue;
    }
    for (const item of group) {
      const tags: Array<string> = [
        `strategy=\`${item.recommendedStrategy}\``,
        `decision=\`${item.decision}\``,
      ];
      if (item.requiresManualReview) tags.push("manual-review");
      if (item.requiresReplayFixture) tags.push("replay-fixture");
      if (item.touchedSeams.length > 0) tags.push(`seams=${item.touchedSeams.join(",")}`);
      if (item.dClassHits.length > 0) tags.push(`hits=${item.dClassHits.join(",")}`);
      lines.push(`- ${formatChangeRef(item)} **${item.title}** (${tags.join(" · ")})`);
      lines.push(`  - ${item.reason}`);
    }
    lines.push("");
  }

  if (report.classCEvaluationCards.length > 0) {
    lines.push("## Class C Pluginization Evaluation Cards", "");
    for (const card of report.classCEvaluationCards) {
      lines.push(
        `- \`${card.cardId}\` -> \`${card.proposedPluginId}\` (\`${card.proposedPluginDir}\`) · fit=${card.valueAssessment.coByteFit} · tier=\`${card.pluginArchitecture.recommendedExecutionTier}\` · ext=${card.pluginArchitecture.suggestedExtensionPoints.join(",")}`,
      );
    }
    lines.push("");
  }

  if (report.stage2Proposals.length > 0) {
    lines.push("## Stage 2 Isolated-Worktree Proposals (Pending Human Approval)", "");
    for (const proposal of report.stage2Proposals) {
      lines.push(
        `- \`${proposal.proposalId}\` [Class ${proposal.classification} / \`${proposal.strategy}\`] branch \`${proposal.suggestedBranch}\` - ${proposal.title}`,
      );
    }
    lines.push("");
  }

  if (report.warnings.length > 0) {
    lines.push("## Warnings", "");
    for (const warning of report.warnings) {
      lines.push(`- ${warning}`);
    }
    lines.push("");
  }

  return lines.join("\n");
}

/** Builds a 12-primitive declarative JsonNode tree for the Upstream Radar right panel. */
export function buildRadarPanelTree(report?: UpstreamDailyReport | undefined): RadarPanelJsonNode {
  const s = report?.summary;
  const stageUnlocked = report?.stage2Gate.unlocked ?? false;
  return {
    k: "upstream-radar-root",
    t: "Stack",
    p: { gap: "md" },
    c: [
      {
        k: "upstream-radar-header",
        t: "Row",
        p: { justify: "between", gap: "sm" },
        c: [
          {
            k: "upstream-radar-stage-badge",
            t: "Badge",
            p: {
              i18n: stageUnlocked ? "radar.stage.stage2Gated" : "radar.stage.stage1Readonly",
              tone: stageUnlocked ? "warning" : "info",
            },
          },
          {
            k: "upstream-radar-run-btn",
            t: "Button",
            p: {
              labelI18n: "radar.action.runPatrol",
              on: { action: "runPatrol", ns: "plugins.builtin.upstream-radar.runPatrol" },
            },
          },
        ],
      },
      {
        k: "upstream-radar-kpi",
        t: "Card",
        p: {
          titleI18n: "radar.panel.summaryTitle",
          kpiColumns: 4,
          kpi: [
            {
              labelI18n: "radar.kpi.triaged",
              value: s?.newlyTriagedCount ?? 0,
              tone: "info",
            },
            {
              labelI18n: "radar.kpi.classAB",
              value: (s?.countsByClass.A ?? 0) + (s?.countsByClass.B ?? 0),
              tone: "warning",
            },
            {
              labelI18n: "radar.kpi.classCCards",
              value: s?.classCCardCount ?? 0,
              tone: "neutral",
            },
            {
              labelI18n: "radar.kpi.classDBlocked",
              value: s?.dClassBlockedCount ?? 0,
              tone: "success",
            },
          ],
        },
        c: [
          {
            k: "upstream-radar-gate-note",
            t: "Text",
            p: {
              i18n: report?.stage2Gate.reason ?? "radar.gate.defaultLocked",
              size: "sm",
              tone: "neutral",
            },
          },
        ],
      },
      {
        k: "upstream-radar-stream",
        t: "StreamLog",
        p: {
          sinkId: "upstream-radar-triage-log",
          columns: ["prSha", "classification", "strategy", "decision", "reason"],
        },
      },
    ],
  };
}

/** Builds a 12-primitive declarative JsonNode card for one Class C Pluginization Evaluation Card. */
export function buildClassCEvaluationCardNode(card: ClassCEvaluationCard): RadarPanelJsonNode {
  return {
    k: card.cardId,
    t: "Card",
    p: {
      titleI18n: card.title,
      kpiColumns: 4,
      kpi: [
        { labelI18n: "radar.card.class", value: "C", tone: "info" },
        {
          labelI18n: "radar.card.fit",
          value: card.valueAssessment.coByteFit.toUpperCase(),
          tone: card.valueAssessment.coByteFit === "high" ? "success" : "warning",
        },
        {
          labelI18n: "radar.card.tier",
          value: card.pluginArchitecture.recommendedExecutionTier,
          tone: "neutral",
        },
        {
          labelI18n: "radar.card.risk",
          value: card.valueAssessment.kernelPollutionRisk.toUpperCase(),
          tone: card.valueAssessment.kernelPollutionRisk === "high" ? "error" : "success",
        },
      ],
    },
    c: [
      {
        k: `${card.cardId}-rationale`,
        t: "Text",
        p: { i18n: card.valueAssessment.rationale, size: "sm", tone: "neutral" },
      },
      {
        k: `${card.cardId}-actions`,
        t: "Row",
        p: { justify: "between", gap: "sm" },
        c: [
          {
            k: `${card.cardId}-approve`,
            t: "Button",
            p: {
              labelI18n: "radar.card.approvePluginPort",
              on: {
                action: `approve_plugin_port:${card.cardId}`,
                ns: "plugins.builtin.upstream-radar.resolveClassCCard",
              },
            },
          },
          {
            k: `${card.cardId}-skip`,
            t: "Button",
            p: {
              labelI18n: "radar.card.skip",
              on: {
                action: `skip:${card.cardId}`,
                ns: "plugins.builtin.upstream-radar.resolveClassCCard",
              },
            },
          },
        ],
      },
    ],
  };
}

export interface WrittenPatrolArtifacts {
  readonly reportJsonPath: string;
  readonly reportMarkdownPath: string;
  readonly cardPaths: ReadonlyArray<{
    readonly cardId: string;
    readonly jsonPath: string;
    readonly markdownPath: string;
  }>;
}

/** Persists daily-report.json, daily-report.md, and per-card Class C evaluation files under reportDir. */
export function writePatrolReportArtifacts(
  reportDir: string,
  report: UpstreamDailyReport,
): WrittenPatrolArtifacts {
  NodeFS.mkdirSync(reportDir, { recursive: true });
  const reportJsonPath = NodePath.join(reportDir, `${report.reportId}.json`);
  const reportMarkdownPath = NodePath.join(reportDir, `${report.reportId}.md`);
  const latestJsonPath = NodePath.join(reportDir, "latest-daily-report.json");
  const latestMarkdownPath = NodePath.join(reportDir, "latest-daily-report.md");

  const jsonBody = `${JSON.stringify(report, null, 2)}\n`;
  const mdBody = renderDailyReportMarkdown(report);

  NodeFS.writeFileSync(reportJsonPath, jsonBody, "utf8");
  NodeFS.writeFileSync(reportMarkdownPath, mdBody, "utf8");
  NodeFS.writeFileSync(latestJsonPath, jsonBody, "utf8");
  NodeFS.writeFileSync(latestMarkdownPath, mdBody, "utf8");

  const cardPaths: Array<{
    readonly cardId: string;
    readonly jsonPath: string;
    readonly markdownPath: string;
  }> = [];

  if (report.classCEvaluationCards.length > 0) {
    const cardsDir = NodePath.join(reportDir, "class-c-cards");
    NodeFS.mkdirSync(cardsDir, { recursive: true });
    for (const card of report.classCEvaluationCards) {
      const safeName = card.cardId.replace(/[^A-Za-z0-9._-]/g, "_");
      const cardJsonPath = NodePath.join(cardsDir, `${safeName}.json`);
      const cardMdPath = NodePath.join(cardsDir, `${safeName}.md`);
      NodeFS.writeFileSync(cardJsonPath, `${JSON.stringify(card, null, 2)}\n`, "utf8");
      NodeFS.writeFileSync(cardMdPath, renderClassCEvaluationCardMarkdown(card), "utf8");
      cardPaths.push({ cardId: card.cardId, jsonPath: cardJsonPath, markdownPath: cardMdPath });
    }
  }

  return {
    reportJsonPath,
    reportMarkdownPath,
    cardPaths,
  };
}
