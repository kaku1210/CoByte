import {
  detectClassDViolations,
  type ClassDViolation,
  type DeniedTelemetryPolicy,
  type SeamLookupEntry,
  type UpstreamChangeInput,
} from "./policy.ts";

export type UpstreamClass = "A" | "B" | "C" | "D";

/** Upstream absorption mode: direct cherry-pick, native AI idea-sync rewrite, plugin, or skipped. */
export type AbsorptionStrategy = "cherry-pick" | "idea-sync" | "plugin" | "skipped";

export type DriftRiskLevel = "low" | "medium" | "high";

export interface UpstreamClassification {
  readonly prSha: string;
  readonly classification: UpstreamClass;
  readonly recommendedStrategy: AbsorptionStrategy;
  readonly dClassHits: ReadonlyArray<string>;
  readonly dClassViolations?: ReadonlyArray<ClassDViolation> | undefined;
  readonly touchedSeams: ReadonlyArray<string>;
  readonly divergedFiles?: ReadonlyArray<string> | undefined;
  readonly requiresManualReview: boolean;
  readonly requiresReplayFixture?: boolean | undefined;
  readonly diffLineCount?: number | undefined;
  readonly driftRisk?: DriftRiskLevel | undefined;
  readonly signals?: ReadonlyArray<string> | undefined;
  readonly reason: string;
}

export interface ClassifyUpstreamOptions {
  readonly divergedFiles?: ReadonlySet<string> | undefined;
  readonly forceIdeaSync?: boolean | undefined;
}

export type ClassCExtensionPoint =
  | "panels"
  | "mcpTools"
  | "hooks"
  | "scheduler"
  | "settingsSection"
  | "statusBarItems"
  | "timelineRenderers"
  | "commands";

export interface ClassCEvaluationCard {
  readonly cardId: string;
  readonly prSha: string;
  readonly prNumber?: number | undefined;
  readonly title: string;
  readonly url?: string | undefined;
  readonly author?: string | undefined;
  readonly upstreamRepo: string;
  readonly generatedAt: string;
  readonly category: "C";
  readonly recommendedDecision: "port_as_plugin" | "idea_sync_plugin" | "skip_or_defer";
  readonly proposedPluginId: string;
  readonly proposedPluginDir: string;
  readonly valueAssessment: {
    readonly userValue: "high" | "medium" | "low";
    readonly coByteFit: "high" | "medium" | "low";
    readonly kernelPollutionRisk: "low" | "medium" | "high";
    readonly rationale: string;
  };
  readonly pluginArchitecture: {
    readonly recommendedExecutionTier: "declarative" | "sandboxed-ui" | "trusted-worker";
    readonly suggestedExtensionPoints: ReadonlyArray<ClassCExtensionPoint>;
    readonly requiredRpcScopes: ReadonlyArray<string>;
    readonly requiredStorage: "none" | "kv" | "isolated-sqlite";
    readonly touchedSeams: ReadonlyArray<string>;
    readonly requiresNewCoreSeam: boolean;
  };
  readonly ideaSyncBrief: {
    readonly problemStatement: string;
    readonly coreIdeaSummary: string;
    readonly avoidCopying: ReadonlyArray<string>;
    readonly verificationPlan: ReadonlyArray<string>;
  };
  readonly operatorActions: readonly ["approve_plugin_port", "defer", "skip"];
}

const CORE_RUNTIME_PATH_PATTERNS: ReadonlyArray<RegExp> = [
  /^apps\/server\/src\/orchestration-v2\//,
  /^packages\/client-runtime\//,
  /^apps\/server\/src\/ws\.ts$/,
  /^apps\/server\/src\/server\.ts$/,
  /^apps\/server\/src\/persistence\//,
  /^apps\/server\/src\/outboundHttp\.ts$/,
  /^apps\/server\/src\/auth\//,
  /^apps\/server\/src\/scheduling\//,
  /^apps\/server\/src\/scheduledTasks\//,
  /^apps\/desktop\/src\/(?:main|preload|boot)\.ts$/,
  /^apps\/desktop\/src\/backend\//,
  /^packages\/contracts\//,
  /^packages\/shared\//,
];

const PROVIDER_AND_ADAPTER_PATH_PATTERNS: ReadonlyArray<RegExp> = [
  /^packages\/provider-/,
  /^packages\/effect-acp\//,
  /^packages\/effect-codex-app-server\//,
  /^packages\/source-control-/,
  /^packages\/secret-provider-/,
  /^apps\/server\/src\/provider\//,
  /^apps\/server\/src\/sourceControl\//,
  /^apps\/server\/src\/secrets\//,
  /^apps\/server\/src\/issues\//,
];

const PROVIDER_REPLAY_PATH_PATTERNS: ReadonlyArray<RegExp> = [
  /^packages\/provider-/,
  /^packages\/effect-acp\//,
  /^packages\/effect-codex-app-server\//,
  /^apps\/server\/src\/provider\//,
];

const SECURITY_OR_PERSISTENCE_PATH_PATTERNS: ReadonlyArray<RegExp> = [
  /^apps\/server\/src\/auth\//,
  /^apps\/server\/src\/persistence\//,
  /^apps\/server\/src\/outboundHttp\.ts$/,
  /^apps\/server\/src\/secrets\//,
  /^apps\/desktop\/src\/main\.ts$/,
];

const PLUGIN_SURFACE_SEAM_IDS: ReadonlySet<string> = new Set([
  "ui-slots-v01",
  "mcp-dynamic-bridge",
]);

const PRUNED_MOBILE_ONLY_RE = /^apps\/mobile\//;
const VERTICAL_FEATURE_PATH_PATTERNS: ReadonlyArray<RegExp> = [
  /^apps\/web\/src\/components\//,
  /^apps\/web\/src\/routes\//,
  /^apps\/server\/src\/mcp\//,
  /^plugins\//,
];

const FEATURE_TITLE_RE =
  /^(?:feat|feature)(?:\([^)]*\))?!?:\s|\b(?:new panel|new view|new tab|new widget|dashboard|mcp tool|integration|marketplace|sidebar tab)\b/i;
const FIX_OR_PERF_TITLE_RE =
  /^(?:fix|perf|security|hotfix|revert)(?:\([^)]*\))?!?:\s|\b(?:race|deadlock|crash|leak|cpu spike|reconnect|sqlite lock|timeout|ssrf|xss|injection|regression)\b/i;
const LARGE_DIFF_LINE_THRESHOLD = 250;
const LARGE_TOUCHED_FILE_THRESHOLD = 6;

function countChangedDiffLines(change: UpstreamChangeInput): number {
  if (change.additions !== undefined || change.deletions !== undefined) {
    return (change.additions ?? 0) + (change.deletions ?? 0);
  }
  if (!change.diffText.trim()) return 0;
  let count = 0;
  for (const line of change.diffText.split(/\r?\n/)) {
    if (
      (line.startsWith("+") && !line.startsWith("+++")) ||
      (line.startsWith("-") && !line.startsWith("---"))
    ) {
      count += 1;
    }
  }
  return count;
}

function matchesAnyPattern(files: ReadonlyArray<string>, patterns: ReadonlyArray<RegExp>): boolean {
  return files.some((file) => patterns.some((re) => re.test(file)));
}

function slugifyFeatureTitle(title: string): string {
  const cleaned = title
    .replace(/^(?:feat|feature|fix|chore|refactor|perf)(?:\([^)]*\))?!?:\s*/i, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36);
  return cleaned || "upstream-feature";
}

/**
 * Classifies an upstream PR/commit into A / B / C / D using Stage 1 D-class zero-telemetry
 * pre-filtering, seam-ledger intersection, local-divergence awareness, and semantic path signals.
 */
export function classifyUpstreamChange(
  change: UpstreamChangeInput,
  policy: DeniedTelemetryPolicy,
  seams: ReadonlyArray<SeamLookupEntry> = [],
  options?: ClassifyUpstreamOptions,
): UpstreamClassification {
  const dClassViolations = detectClassDViolations(change, policy);
  const dClassHits = dClassViolations.map((v) => v.hitKey);
  const diffLineCount = countChangedDiffLines(change);
  const normalizedFiles = change.touchedFiles.map((f) => f.replace(/\\/g, "/"));

  if (dClassHits.length > 0) {
    return {
      prSha: change.prSha,
      classification: "D",
      recommendedStrategy: "skipped",
      dClassHits,
      dClassViolations,
      touchedSeams: [],
      divergedFiles: [],
      requiresManualReview: false,
      requiresReplayFixture: false,
      diffLineCount,
      driftRisk: "low",
      signals: ["stage1-d-class-gate"],
      reason: `Stage 1 zero-telemetry gate blocked D-class change (${dClassHits.join(", ")}).`,
    };
  }

  // Wave 1 pruned React Native apps/mobile; mobile-only changes are automatically skipped as Class D.
  if (
    normalizedFiles.length > 0 &&
    normalizedFiles.every((file) => PRUNED_MOBILE_ONLY_RE.test(file))
  ) {
    const mobileHits = normalizedFiles.map((file) => `denied-path:${file}`);
    return {
      prSha: change.prSha,
      classification: "D",
      recommendedStrategy: "skipped",
      dClassHits: mobileHits,
      dClassViolations: normalizedFiles.map((file) => ({
        kind: "path" as const,
        hitKey: `denied-path:${file}`,
        match: file,
        source: "hosted-boundary" as const,
        detail: "Pruned legacy apps/mobile workspace is excluded from CoByte core.",
      })),
      touchedSeams: [],
      divergedFiles: [],
      requiresManualReview: false,
      requiresReplayFixture: false,
      diffLineCount,
      driftRisk: "low",
      signals: ["pruned-mobile-only"],
      reason: "Stage 1 gate skipped apps/mobile-only change (pruned in CoByte Wave 1).",
    };
  }

  const touchedSeams: Array<string> = [];
  const manualSeams: Array<string> = [];
  let touchesDivergedSeam = false;
  for (const seam of seams) {
    if (seam.files.some((sf) => normalizedFiles.includes(sf))) {
      touchedSeams.push(seam.id);
      if (seam.review === "manual") manualSeams.push(seam.id);
      if (seam.mode === "diverged") touchesDivergedSeam = true;
    }
  }

  const divergedFiles = options?.divergedFiles
    ? normalizedFiles.filter((file) => options.divergedFiles!.has(file))
    : [];

  const signals: Array<string> = [];
  const touchesCoreRuntime = matchesAnyPattern(normalizedFiles, CORE_RUNTIME_PATH_PATTERNS);
  const touchesProviderOrAdapter = matchesAnyPattern(
    normalizedFiles,
    PROVIDER_AND_ADAPTER_PATH_PATTERNS,
  );
  const requiresReplayFixture = matchesAnyPattern(normalizedFiles, PROVIDER_REPLAY_PATH_PATTERNS);
  const touchesSecurityOrPersistence = matchesAnyPattern(
    normalizedFiles,
    SECURITY_OR_PERSISTENCE_PATH_PATTERNS,
  );
  const touchesVerticalFeaturePath = matchesAnyPattern(
    normalizedFiles,
    VERTICAL_FEATURE_PATH_PATTERNS,
  );
  const hasFeatureTitle = FEATURE_TITLE_RE.test(change.title);
  const hasFixOrPerfTitle = FIX_OR_PERF_TITLE_RE.test(change.title);
  const isLargeChange =
    diffLineCount >= LARGE_DIFF_LINE_THRESHOLD ||
    normalizedFiles.length >= LARGE_TOUCHED_FILE_THRESHOLD;

  if (touchesCoreRuntime) signals.push("core-runtime");
  if (touchesProviderOrAdapter) signals.push("provider-or-adapter");
  if (requiresReplayFixture) signals.push("requires-replay-fixture");
  if (touchesSecurityOrPersistence) signals.push("security-or-persistence");
  if (divergedFiles.length > 0 || touchesDivergedSeam) signals.push("local-divergence");
  if (manualSeams.length > 0) signals.push("manual-seam");
  if (hasFeatureTitle) signals.push("feature-title");
  if (hasFixOrPerfTitle) signals.push("fix-or-perf-title");
  if (isLargeChange) signals.push("large-diff");

  const manualNonPluginSeams = manualSeams.filter((id) => !PLUGIN_SURFACE_SEAM_IDS.has(id));
  const onlyPluginSurfaceManualSeams = manualSeams.length > 0 && manualNonPluginSeams.length === 0;

  const isIncompleteDiff = change.diffComplete === false;
  const finalize = (result: UpstreamClassification): UpstreamClassification => {
    if (!isIncompleteDiff) return result;
    const incompleteSignals = [...(result.signals ?? []), "incomplete-diff"];
    const detail = change.incompleteReasons?.length
      ? ` (${change.incompleteReasons.join("; ")})`
      : "";
    return {
      ...result,
      recommendedStrategy:
        result.classification === "A" || result.classification === "B"
          ? "idea-sync"
          : result.recommendedStrategy,
      requiresManualReview: true,
      driftRisk: "high",
      signals: incompleteSignals,
      reason: `${result.reason} Incomplete diff${detail}; routed to manual review and kept eligible for rescan.`,
    };
  };

  // Class A priority 1: high-sensitivity core manual-review seams always require idea-sync + review.
  if (manualNonPluginSeams.length > 0) {
    return finalize({
      prSha: change.prSha,
      classification: "A",
      recommendedStrategy: "idea-sync",
      dClassHits: [],
      dClassViolations: [],
      touchedSeams,
      divergedFiles,
      requiresManualReview: true,
      requiresReplayFixture,
      diffLineCount,
      driftRisk: "high",
      signals,
      reason: `Touches high-sensitivity manual-review seam(s): ${touchedSeams.join(", ")}. Prefer idea-sync and manual review.`,
    });
  }

  // Class C priority: vertical new feature (new panel, MCP tool, integration) must not bloat core.
  if (
    hasFeatureTitle &&
    !hasFixOrPerfTitle &&
    !touchesCoreRuntime &&
    !touchesProviderOrAdapter &&
    (touchesVerticalFeaturePath || onlyPluginSurfaceManualSeams || normalizedFiles.length === 0)
  ) {
    return finalize({
      prSha: change.prSha,
      classification: "C",
      recommendedStrategy: "plugin",
      dClassHits: [],
      dClassViolations: [],
      touchedSeams,
      divergedFiles,
      requiresManualReview: true,
      requiresReplayFixture: false,
      diffLineCount,
      driftRisk: touchedSeams.length > 0 ? "medium" : "low",
      signals,
      reason:
        "Upstream vertical feature candidate. Produce a Class C pluginization evaluation card before porting as a CoByte plugin.",
    });
  }

  // Class B: isolated provider, ACP, source-control, issue-tracker, or secret-provider adapters.
  if (touchesProviderOrAdapter && !touchesCoreRuntime && manualSeams.length === 0) {
    const preferIdeaSync =
      options?.forceIdeaSync === true ||
      divergedFiles.length > 0 ||
      touchesDivergedSeam ||
      isLargeChange;
    return finalize({
      prSha: change.prSha,
      classification: "B",
      recommendedStrategy: preferIdeaSync ? "idea-sync" : "cherry-pick",
      dClassHits: [],
      dClassViolations: [],
      touchedSeams,
      divergedFiles,
      requiresManualReview: preferIdeaSync,
      requiresReplayFixture,
      diffLineCount,
      driftRisk: divergedFiles.length > 0 ? "medium" : "low",
      signals,
      reason: requiresReplayFixture
        ? `Provider/ACP adapter update (${preferIdeaSync ? "idea-sync" : "cherry-pick"}); verify with recorded replay fixtures.`
        : `Isolated adapter update (${preferIdeaSync ? "idea-sync" : "cherry-pick"}).`,
    });
  }

  // Class A priority 2: core runtime fixes, performance/security patches, or manual UI/MCP seam fixes.
  if (
    touchesCoreRuntime ||
    hasFixOrPerfTitle ||
    manualSeams.length > 0 ||
    divergedFiles.length > 0 ||
    touchedSeams.length > 0
  ) {
    const preferIdeaSync =
      options?.forceIdeaSync === true ||
      manualSeams.length > 0 ||
      divergedFiles.length > 0 ||
      touchesDivergedSeam ||
      touchesSecurityOrPersistence ||
      isLargeChange;
    const driftRisk: DriftRiskLevel =
      manualSeams.length > 0 || divergedFiles.length > 0
        ? "high"
        : touchedSeams.length > 0 || isLargeChange
          ? "medium"
          : "low";
    return finalize({
      prSha: change.prSha,
      classification: "A",
      recommendedStrategy: preferIdeaSync ? "idea-sync" : "cherry-pick",
      dClassHits: [],
      dClassViolations: [],
      touchedSeams,
      divergedFiles,
      requiresManualReview: preferIdeaSync,
      requiresReplayFixture,
      diffLineCount,
      driftRisk,
      signals,
      reason: preferIdeaSync
        ? `Core change intersecting ${divergedFiles.length > 0 ? `diverged file(s) (${divergedFiles.join(", ")})` : touchedSeams.length > 0 ? `seam(s) (${touchedSeams.join(", ")})` : "high-impact runtime paths"}. Port natively via idea-sync.`
        : "Isolated core fix without manual-seam or local-divergence conflicts; eligible for clean single-PR cherry-pick or idea-sync.",
    });
  }

  // Default fallback: unclassified non-core vertical surface requires Class C plugin evaluation.
  return finalize({
    prSha: change.prSha,
    classification: "C",
    recommendedStrategy: "plugin",
    dClassHits: [],
    dClassViolations: [],
    touchedSeams,
    divergedFiles,
    requiresManualReview: true,
    requiresReplayFixture: false,
    diffLineCount,
    driftRisk: "low",
    signals: [...signals, "default-class-c-eval"],
    reason:
      "Does not intersect core runtime or adapter paths. Evaluate via Class C pluginization card before deciding whether to port as a plugin or skip.",
  });
}

/** Builds a structured one-page Class C value and pluginization evaluation card. */
export function buildClassCEvaluationCard(
  change: UpstreamChangeInput,
  classification: UpstreamClassification,
  options: {
    readonly upstreamRepo: string;
    readonly generatedAt: string;
  },
): ClassCEvaluationCard {
  const normalizedFiles = change.touchedFiles.map((f) => f.replace(/\\/g, "/"));
  const slug = slugifyFeatureTitle(change.title);
  const cardId = `eval-c-${change.prNumber !== undefined ? `pr-${change.prNumber}` : change.prSha.slice(0, 8)}`;

  const extensionPoints = new Set<ClassCExtensionPoint>();
  const rpcScopes = new Set<string>(["orchestration:read"]);
  let requiredStorage: "none" | "kv" | "isolated-sqlite" = "none";
  let executionTier: "declarative" | "sandboxed-ui" | "trusted-worker" = "declarative";

  const combinedText =
    `${change.title}\n${change.body ?? ""}\n${normalizedFiles.join("\n")}`.toLowerCase();

  if (
    normalizedFiles.some((f) => f.startsWith("apps/web/src/components/")) ||
    /\b(?:panels?|sidebar|dashboards?|views?|drawers?|inspectors?)\b/.test(combinedText)
  ) {
    extensionPoints.add("panels");
  }
  if (
    normalizedFiles.some((f) => f.startsWith("apps/server/src/mcp/")) ||
    /\bmcp\b/.test(combinedText)
  ) {
    extensionPoints.add("mcpTools");
    executionTier = "trusted-worker";
  }
  if (/\b(?:settings?|preferences?|configs?)\b/.test(combinedText)) {
    extensionPoints.add("settingsSection");
    requiredStorage = "kv";
  }
  if (/\b(?:status bar|statusbar|indicators?|badges?|metrics?)\b/.test(combinedText)) {
    extensionPoints.add("statusBarItems");
  }
  if (/\b(?:timeline|cards?|approvals?|diff card)\b/.test(combinedText)) {
    extensionPoints.add("timelineRenderers");
  }
  if (/\b(?:schedul\w*|cron|poll\w*|periodic|recurring|patrol|watcher)\b/.test(combinedText)) {
    extensionPoints.add("scheduler");
    requiredStorage = "kv";
    executionTier = "trusted-worker";
  }
  if (/\b(?:hooks?|intercept\w*|guards?|before|after)\b/.test(combinedText)) {
    extensionPoints.add("hooks");
    executionTier = "trusted-worker";
  }
  if (/\b(?:commands?|palette|shortcuts?|actions?)\b/.test(combinedText)) {
    extensionPoints.add("commands");
  }
  if (/\b(?:history|sqlite|index|archive|analytics|memory)\b/.test(combinedText)) {
    requiredStorage = "isolated-sqlite";
    executionTier = "trusted-worker";
  }
  if (/\b(?:write|mutate|dispatch|execute|send|create|delete)\b/.test(combinedText)) {
    rpcScopes.add("orchestration:operate");
  }
  if (extensionPoints.size === 0) {
    extensionPoints.add("panels");
    extensionPoints.add("commands");
  }

  const touchesCoreOutsideSeams =
    normalizedFiles.some((f) => CORE_RUNTIME_PATH_PATTERNS.some((re) => re.test(f))) &&
    classification.touchedSeams.length === 0;
  const kernelPollutionRisk: "low" | "medium" | "high" = touchesCoreOutsideSeams
    ? "high"
    : classification.touchedSeams.length > 0
      ? "medium"
      : "low";

  const hasConcreteSurface =
    extensionPoints.has("panels") ||
    extensionPoints.has("mcpTools") ||
    extensionPoints.has("scheduler") ||
    extensionPoints.has("timelineRenderers");
  const userValue: "high" | "medium" | "low" = hasConcreteSurface ? "high" : "medium";
  const coByteFit: "high" | "medium" | "low" = touchesCoreOutsideSeams ? "medium" : "high";

  const recommendedDecision: ClassCEvaluationCard["recommendedDecision"] = touchesCoreOutsideSeams
    ? "idea_sync_plugin"
    : "port_as_plugin";

  const bodySummary = (change.body ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !line.startsWith("#"));

  return {
    cardId,
    prSha: change.prSha,
    ...(change.prNumber !== undefined ? { prNumber: change.prNumber } : {}),
    title: change.title,
    ...(change.url !== undefined ? { url: change.url } : {}),
    ...(change.author !== undefined ? { author: change.author } : {}),
    upstreamRepo: options.upstreamRepo,
    generatedAt: options.generatedAt,
    category: "C",
    recommendedDecision,
    proposedPluginId: `official.${slug}`,
    proposedPluginDir: `plugins/plugin-${slug}`,
    valueAssessment: {
      userValue,
      coByteFit,
      kernelPollutionRisk,
      rationale: touchesCoreOutsideSeams
        ? "Feature provides value but touches core paths outside the 14 registered seams; extract the core idea cleanly as an isolated plugin."
        : "Feature fits CoByte's microkernel extension points cleanly without adding core monolith debt.",
    },
    pluginArchitecture: {
      recommendedExecutionTier: executionTier,
      suggestedExtensionPoints: [...extensionPoints],
      requiredRpcScopes: [...rpcScopes],
      requiredStorage,
      touchedSeams: classification.touchedSeams,
      requiresNewCoreSeam: touchesCoreOutsideSeams,
    },
    ideaSyncBrief: {
      problemStatement: bodySummary ?? change.title,
      coreIdeaSummary: `Upstream change modifies ${normalizedFiles.length} file(s) (${classification.diffLineCount ?? 0} diff lines); re-implement the user-facing workflow natively under plugins/plugin-${slug}.`,
      avoidCopying: [
        "Do not mechanically git-merge or copy upstream monolith wiring into apps/server or apps/web core.",
        "Do not copy any commercial telemetry, Clerk auth, or hardcoded .t3/.t3-plus/.bytedock paths.",
        "Mount any MCP tools exclusively through the mcp-dynamic-bridge seam (never McpHttpServer.layerTools).",
      ],
      verificationPlan: [
        "Validate cobyte-plugin.json against @cobyte/plugin-sdk manifest schema.",
        "Add unit tests covering core feature semantics and reverse-dependency boundaries.",
        "Run node scripts/check-zero-telemetry.ts and node scripts/check-seams.ts --base develop.",
      ],
    },
    operatorActions: ["approve_plugin_port", "defer", "skip"],
  };
}
