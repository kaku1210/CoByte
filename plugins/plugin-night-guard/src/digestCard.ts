import {
  FROZEN_PRIMITIVE_NAMES,
  type CardKpiItem,
  type JsonNode,
  type PrimitiveName,
} from "@cobyte/plugin-ui-renderer/protocol";

import { NIGHT_GUARD_PLUGIN_ID } from "./config.ts";
import type { DockPanelUiCommand, MorningDigest, NightGuardStatusSnapshot } from "./types.ts";

const VALID_PRIMITIVES: ReadonlySet<string> = new Set<PrimitiveName>(FROZEN_PRIMITIVE_NAMES);
const FORBIDDEN_PROP_KEYS: ReadonlySet<string> = new Set([
  "className",
  "style",
  "dangerouslySetInnerHTML",
]);

function isPlainObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Validates a declarative UI tree against the 12 frozen primitives, closed props, and Control Plane max depth (8). */
export function validateDeclarativeJsonNode(
  node: unknown,
  depth = 0,
  maxDepth = 8,
): string | undefined {
  if (depth > maxDepth) {
    return `UI node nesting depth exceeds limit (${maxDepth}).`;
  }
  if (!isPlainObject(node)) {
    return "UI node must be a plain object.";
  }
  if (typeof node.t !== "string" || !VALID_PRIMITIVES.has(node.t)) {
    return `Unsupported plugin UI primitive "${String(node.t)}".`;
  }
  if (!isPlainObject(node.p)) {
    return `UI node "${node.t}" requires a plain props object "p".`;
  }
  for (const propKey of Object.keys(node.p)) {
    if (FORBIDDEN_PROP_KEYS.has(propKey)) {
      return `Forbidden styling prop "${propKey}" on primitive "${node.t}".`;
    }
  }
  if (node.c !== undefined) {
    if (!Array.isArray(node.c)) {
      return `UI node "${node.t}" children "c" must be an array.`;
    }
    for (const child of node.c) {
      const err = validateDeclarativeJsonNode(child, depth + 1, maxDepth);
      if (err) return err;
    }
  }
  return undefined;
}

/** Builds a single structured 12-primitive Morning Digest Card for Control Center and Right Dock rendering. */
export function buildMorningDigestCard(digest: MorningDigest): JsonNode {
  const kpi: Array<CardKpiItem> = [
    {
      labelI18n: "nightGuard.kpi.completed",
      value: digest.completedCount,
      tone: digest.completedCount > 0 ? "success" : "neutral",
    },
    {
      labelI18n: "nightGuard.kpi.failed",
      value: digest.failedCount,
      tone: digest.failedCount > 0 ? "error" : "success",
    },
    {
      labelI18n: "nightGuard.kpi.pendingApprovals",
      value: digest.pendingApprovalCount,
      tone: digest.pendingApprovalCount > 0 ? "warning" : "neutral",
    },
    {
      labelI18n: "nightGuard.kpi.artifacts",
      value: digest.artifactHighlights.length,
      tone: digest.artifactHighlights.length > 0 ? "info" : "neutral",
    },
  ];

  const children: Array<JsonNode> = [
    {
      k: `digest-meta-${digest.digestId}`,
      t: "Row",
      p: { justify: "between", gap: "sm" },
      c: [
        {
          k: "digest-window-text",
          t: "Text",
          p: {
            size: "sm",
            tone: "neutral",
            i18n: "Window {0} ({1} folded, {2} urgent)",
            i18nArgs: [digest.windowId, digest.foldedCount, digest.breakthroughCount],
          },
        },
        {
          k: "digest-ack-badge",
          t: "Badge",
          p: {
            tone: digest.acknowledged ? "success" : digest.failedCount > 0 ? "warning" : "info",
            i18n: digest.acknowledged
              ? "nightGuard.digest.acknowledged"
              : "nightGuard.digest.ready",
          },
        },
      ],
    },
  ];

  if (digest.projects.length === 0) {
    children.push({
      k: "digest-empty-notice",
      t: "Text",
      p: {
        size: "sm",
        tone: "neutral",
        i18n: "No overnight project events were queued during this quiet window.",
      },
    });
  } else {
    children.push({
      k: "digest-projects-section",
      t: "Stack",
      p: { gap: "sm" },
      c: [
        {
          k: "digest-projects-heading",
          t: "Text",
          p: { size: "sm", tone: "info", i18n: "nightGuard.section.projects" },
        },
        ...digest.projects.map((proj): JsonNode => ({
          k: `digest-project-${proj.projectId}`,
          t: "Row",
          p: { justify: "between", gap: "sm" },
          c: [
            {
              k: `digest-project-name-${proj.projectId}`,
              t: "Text",
              p: {
                size: "sm",
                tone: proj.failedCount > 0 ? "warning" : "neutral",
                i18n: "{0}: {1}",
                i18nArgs: [proj.projectName, proj.latestSummary],
              },
            },
            {
              k: `digest-project-counts-${proj.projectId}`,
              t: "Badge",
              p: {
                tone:
                  proj.failedCount > 0
                    ? "error"
                    : proj.pendingApprovalCount > 0
                      ? "warning"
                      : "success",
                i18n: "{0} ok / {1} fail / {2} pending",
                i18nArgs: [proj.completedCount, proj.failedCount, proj.pendingApprovalCount],
              },
            },
          ],
        })),
      ],
    });
  }

  if (digest.failures.length > 0) {
    children.push({
      k: "digest-failures-section",
      t: "Stack",
      p: { gap: "sm" },
      c: [
        {
          k: "digest-failures-heading",
          t: "Text",
          p: { size: "sm", tone: "error", i18n: "nightGuard.section.failures" },
        },
        ...digest.failures.map((item): JsonNode => ({
          k: `digest-failure-${item.eventId}`,
          t: "Row",
          p: { justify: "between", gap: "sm" },
          c: [
            {
              k: `digest-failure-text-${item.eventId}`,
              t: "Text",
              p: {
                size: "sm",
                tone: "error",
                i18n: "[{0}] {1}: {2}",
                i18nArgs: [item.projectName, item.title, item.summary],
              },
            },
            {
              k: `digest-failure-badge-${item.eventId}`,
              t: "Badge",
              p: {
                tone: item.severity === "critical" ? "error" : "warning",
                i18n: item.brokeThrough ? "nightGuard.badge.alerted" : "nightGuard.badge.queued",
              },
            },
          ],
        })),
      ],
    });
  }

  if (digest.pendingApprovals.length > 0) {
    children.push({
      k: "digest-approvals-section",
      t: "Stack",
      p: { gap: "sm" },
      c: [
        {
          k: "digest-approvals-heading",
          t: "Text",
          p: { size: "sm", tone: "warning", i18n: "nightGuard.section.pendingApprovals" },
        },
        ...digest.pendingApprovals.map((item): JsonNode => ({
          k: `digest-approval-${item.eventId}`,
          t: "Row",
          p: { justify: "between", gap: "sm" },
          c: [
            {
              k: `digest-approval-text-${item.eventId}`,
              t: "Text",
              p: {
                size: "sm",
                tone: "warning",
                i18n: "[{0}] {1}",
                i18nArgs: [item.projectName, item.title],
              },
            },
            {
              k: `digest-approval-risk-${item.eventId}`,
              t: "Badge",
              p: {
                tone: item.riskLevel === "high" ? "error" : "warning",
                i18n: item.riskLevel === "high" ? "nightGuard.risk.high" : "nightGuard.risk.normal",
              },
            },
          ],
        })),
      ],
    });
  }

  if (digest.artifactHighlights.length > 0) {
    children.push({
      k: "digest-artifacts-section",
      t: "Stack",
      p: { gap: "sm" },
      c: [
        {
          k: "digest-artifacts-heading",
          t: "Text",
          p: { size: "sm", tone: "info", i18n: "nightGuard.section.artifacts" },
        },
        ...digest.artifactHighlights.map((art, idx): JsonNode => ({
          k: `digest-artifact-${idx}-${art.name}`,
          t: "Text",
          p: {
            size: "sm",
            tone: "neutral",
            i18n: "[{0}] {1}{2}",
            i18nArgs: [
              art.projectName,
              art.name,
              art.summary ? `: ${art.summary}` : art.path ? ` (${art.path})` : "",
            ],
          },
        })),
      ],
    });
  }

  children.push({
    k: "digest-actions-row",
    t: "Row",
    p: { justify: "between", gap: "sm" },
    c: [
      {
        k: "digest-refresh-btn",
        t: "Button",
        p: {
          labelI18n: "nightGuard.action.digestNow",
          on: {
            action: "digestNow",
            ns: `plugins.${NIGHT_GUARD_PLUGIN_ID}.digestNow`,
          },
        },
      },
      {
        k: "digest-ack-btn",
        t: "Button",
        p: {
          labelI18n: "nightGuard.action.acknowledge",
          on: {
            action: "acknowledgeDigest",
            ns: `plugins.${NIGHT_GUARD_PLUGIN_ID}.acknowledgeDigest`,
          },
        },
      },
    ],
  });

  return {
    k: `night-guard-digest-card-${digest.digestId}`,
    t: "Card",
    p: {
      titleI18n: "nightGuard.digest.title",
      kpiColumns: 4,
      kpi,
    },
    c: children,
  };
}

/** Builds the Control Center / Right Dock 12-primitive declarative panel tree for Night Guard. */
export function buildNightGuardPanelTree(
  status: NightGuardStatusSnapshot,
  latestDigest?: MorningDigest | undefined,
): JsonNode {
  const statusCard: JsonNode = {
    k: "night-guard-status-card",
    t: "Card",
    p: {
      titleI18n: "nightGuard.panel.overview",
      kpiColumns: 4,
      kpi: [
        {
          labelI18n: "nightGuard.kpi.mode",
          value: !status.enabled ? "Disabled" : status.quietWindow.isQuiet ? "Quiet" : "Active",
          tone: !status.enabled ? "neutral" : status.quietWindow.isQuiet ? "info" : "success",
        },
        {
          labelI18n: "nightGuard.kpi.window",
          value: `${status.config.quietHours.start}-${status.config.quietHours.end}`,
          tone: "neutral",
        },
        {
          labelI18n: "nightGuard.kpi.queued",
          value: status.queuedEventCount,
          tone: status.queuedEventCount > 0 ? "info" : "neutral",
        },
        {
          labelI18n: "nightGuard.kpi.pendingApprovals",
          value: status.pendingApprovalCount,
          tone: status.pendingApprovalCount > 0 ? "warning" : "neutral",
        },
      ],
    },
    c: [
      {
        k: "night-guard-controls-row",
        t: "Row",
        p: { justify: "between", gap: "sm" },
        c: [
          {
            k: "night-guard-quiet-toggle",
            t: "Toggle",
            p: {
              labelI18n: "nightGuard.control.quietNow",
              value: status.quietWindow.isQuiet,
              on: {
                action: "toggleQuietNow",
                ns: `plugins.${NIGHT_GUARD_PLUGIN_ID}.toggleQuietNow`,
              },
            },
          },
          {
            k: "night-guard-digest-now-btn",
            t: "Button",
            p: {
              labelI18n: "nightGuard.action.digestNow",
              on: {
                action: "digestNow",
                ns: `plugins.${NIGHT_GUARD_PLUGIN_ID}.digestNow`,
              },
            },
          },
        ],
      },
      {
        k: "night-guard-tz-row",
        t: "Row",
        p: { justify: "between", gap: "sm" },
        c: [
          {
            k: "night-guard-tz-text",
            t: "Text",
            p: {
              size: "sm",
              tone: "neutral",
              i18n: "Timezone: {0} ({1})",
              i18nArgs: [status.quietWindow.timezone, status.quietWindow.localTime],
            },
          },
          {
            k: "night-guard-reason-badge",
            t: "Badge",
            p: {
              tone: status.quietWindow.isQuiet ? "info" : "neutral",
              i18n: status.quietWindow.reason,
            },
          },
        ],
      },
    ],
  };

  return {
    k: "night-guard-panel-root",
    t: "Stack",
    p: { gap: "md" },
    c: latestDigest ? [statusCard, latestDigest.card] : [statusCard],
  };
}

/** Wraps a validated 12-primitive JsonNode in the Control Plane right-dock UI command envelope. */
export function buildDockPanelUiCommand(node: JsonNode): DockPanelUiCommand {
  const err = validateDeclarativeJsonNode(node);
  if (err) {
    throw new Error(`Invalid Night Guard JsonNode: ${err}`);
  }
  return {
    action: "open_dock_panel",
    pluginId: NIGHT_GUARD_PLUGIN_ID,
    node,
  };
}

/** Formats a Morning Digest into a concise plain-text summary for surface notifications and enabled bot channels. */
export function formatDigestPlainText(digest: MorningDigest): string {
  const lines: Array<string> = [
    `CoByte Morning Digest (${digest.windowId})`,
    `Completed: ${digest.completedCount} | Failed: ${digest.failedCount} | Pending Approvals: ${digest.pendingApprovalCount} | Scheduled Runs: ${digest.scheduledRunCount}`,
  ];

  if (digest.projects.length > 0) {
    lines.push("Projects:");
    for (const proj of digest.projects) {
      lines.push(
        `- ${proj.projectName}: ${proj.completedCount} ok, ${proj.failedCount} failed, ${proj.pendingApprovalCount} pending`,
      );
    }
  }

  if (digest.failures.length > 0) {
    lines.push("Failures:");
    for (const fail of digest.failures) {
      lines.push(`- [${fail.projectName}] ${fail.title}: ${fail.summary}`);
    }
  }

  if (digest.pendingApprovals.length > 0) {
    lines.push("Pending Approvals:");
    for (const item of digest.pendingApprovals) {
      lines.push(`- [${item.projectName}] (${item.riskLevel}) ${item.title}`);
    }
  }

  if (digest.artifactHighlights.length > 0) {
    lines.push("Key Artifacts:");
    for (const art of digest.artifactHighlights) {
      const detail = art.summary ?? art.path ?? "";
      lines.push(
        detail
          ? `- [${art.projectName}] ${art.name}: ${detail}`
          : `- [${art.projectName}] ${art.name}`,
      );
    }
  }

  return lines.join("\n");
}
