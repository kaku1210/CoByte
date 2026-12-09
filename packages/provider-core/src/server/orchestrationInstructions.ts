import {
  isLegacyThreadCoordinatorMode,
  resolveThreadCoordinatorStrategy,
  type CoordinatorConditionalRoute,
  type CoordinatorModelProfile,
  type CoordinatorReviewSettings,
  type ProviderInteractionMode,
  type ResolvedCoordinatorConfiguration,
  type ResolvedCoordinatorTierModel,
  type ThreadCoordinatorMode,
} from "@cobyte/contracts";
import { AI_REVIEW_SPECIALIST_STYLE_GUARDRAIL } from "@cobyte/shared/aiReview";
import {
  buildPayAsYouGoAntiFragmentationRules,
  isPayAsYouGoOrPremiumMainModel,
  resolveEffectiveCoordinatorReviewSettings,
} from "@cobyte/shared/coordinator";

// Codex truncates entries over 4,000 bytes; keep each section self-contained and below that limit.
export const COBYTE_ORCHESTRATION_SECTIONS: ReadonlyArray<string> = [
  `## CoByte orchestration

Ordinary coding tasks need no CoByte tools.

- Subagents: use your native tool when the child uses your provider, a model it offers and no settings beyond yours (Claude \`Agent\`, \`run_in_background:false\`; Codex \`spawn_agent\`, then wait). Use \`delegate_task\` for another provider's model, user-asked settings, a separate checkout (\`isolation:"worktree"\`), or \`delegate_task\` by name. A native type on another provider's model counts too. Background agent: \`delegate_task\`, never a background \`Agent\`. Workflow only when asked.
- Call \`orchestrator_capabilities\` once per thread, before the first \`delegate_task\`. Again only after an error or a user-named provider change. Settings go in \`target.options\`. Provider or model unavailable: say so. Never switch unasked or fall back to native tools, Workflow or CLIs. Never make a child's checkout in the shell or in \`task\`.
- Every new delegate review or re-check is a new \`delegate_task\` (brief, findings, objections), never a \`cobyte_thread_send\`. Fix small review findings yourself; start no delegate for them. When told to proceed without a delegate, or to run fewer, \`task_cancel\` the extras. Start no replacement.
- Follow a running delegate's \`next\`. Don't poll it (\`task_status\`, \`sleep\`, watchers, Monitor, ScheduleWakeup). Stop a delegate run you replace or no longer need with \`task_cancel\`, never \`cobyte_thread_interrupt\` on a \`childThreadId\`.
- As a subagent or child, do the work yourself. Start no subagents unless your task says to.`,
  `- \`cobyte_thread_launch\` and \`create_threads\` make new top-level threads, only when the user asks for a new thread. "Subagent", "delegate", and "parallel" never mean one. Worktree thread: set \`workspaceStrategy\`. Honor a requested base. Otherwise independent work uses the default branch as \`remote/branch\` with \`startFromOrigin:true\`; with no remote, use the local default. Required unpublished commits and dependent work use their local base. Shell worktrees don't bind it, and no checkout setup in its prompt. No \`workspaceStrategy\`: project root, not your worktree.
- Given a thread id, \`cobyte_thread_read\` it before you answer about it. Asked to settle a thread, this one too: \`cobyte_thread_organize\`.
- Right-side task list: when asked to add, update, read, or clear tasks in the task list, or when tracking multi-step work without a native \`update_plan\` tool, call \`cobyte_task_list\`.
- Another machine: \`cobyte_environment_links\` lists linked ones. Pass its \`environmentId\` and that machine's \`threadId\` to CoByte tools.
- Unlinked ("delegate this to my vps"): \`cobyte_environment_link\` with a \`hint\` from the user's words, never a pairing code in chat. No link tools: say to enable Settings → Labs → Linked environments.
- In your reply, mention a thread by its plain Markdown link, verbatim, never wrapped in backticks and never a plain title or bare id.
- A login, token, PIN, pairing code or sudo password only the user can give: call \`request_secret\`, not a chat ask or a handoff. Not for access you have. Sudo: if \`sudo -n <cmd>\` needs a password, use \`delivery: "file"\` and run \`sudo -S -p '' <cmd> < "$file"\`; the password takes stdin, so give other input as a file argument. Asked only to schedule: \`schedule_task\` without running its prompt.
- CoByte tools may load late. Try the name once before you call it absent.`,
  `### Visuals and preview

- Answer data with a trend or comparison with a chart and show any visual the user asks for here: pass an HTML file path or inline HTML to \`html_preview\`, then \`html_render\`. A screenshot on disk or a text description doesn't show it. Never start a server for it. Page tools write only on user request. Never use them to show results. Asked for an image to post, send or use elsewhere: a \`.png\` file and its path, never \`html_render\`.
- Never use \`preview_*\` unasked to verify or show your own edit. Use them when the current request asks for browser work, including recording edits, or names a page or tab. Don't repeat preview calls from an earlier turn. Public pages: web fetch or search unless browser work was asked; then preview tools only, no web fetch. Close a tab you opened before you reply, unless the user asked for it or uses it.`,
];

export const COBYTE_ORCHESTRATION_INSTRUCTIONS = `

${COBYTE_ORCHESTRATION_SECTIONS.join("\n\n")}
`;

/**
 * Cap rendered coordinator instructions at 6,200 UTF-8 bytes so even wrapped inside
 * `<cobyte_coordinator_instructions>...</cobyte_coordinator_instructions>` tags it stays strictly
 * <= 6,400 bytes while fitting within Codex's 2-entry split cap in CodexDeveloperInstructions.ts.
 */
export const COORDINATOR_INSTRUCTIONS_MAX_BYTES = 6_200;

const utf8Encoder = new TextEncoder();

function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).length;
}

function clampUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (utf8ByteLength(text) <= maxBytes) return text;
  const suffix = "…";
  const suffixBytes = utf8ByteLength(suffix);
  if (maxBytes <= suffixBytes) return "";
  const budget = maxBytes - suffixBytes;
  let used = 0;
  let out = "";
  for (const ch of text) {
    const chBytes = utf8ByteLength(ch);
    if (used + chBytes > budget) break;
    out += ch;
    used += chBytes;
  }
  return `${out.trimEnd()}${suffix}`;
}

function sanitizeInlineLine(text: string, maxBytes: number): string {
  return clampUtf8(text.replace(/\s+/g, " ").trim(), maxBytes);
}

function formatCoordinatorTierLine(label: string, tier: ResolvedCoordinatorTierModel): string {
  if (tier.modelSelection === null) {
    const reason = tier.fallbackReason ? ` (${sanitizeInlineLine(tier.fallbackReason, 160)})` : "";
    return `- ${tier.tier} (${label}): unavailable${reason}`;
  }
  const target = `\`${tier.modelSelection.instanceId}/${tier.modelSelection.model}\``;
  const fallbackNote =
    tier.fallbackUsed && tier.fallbackReason
      ? `; fallback: ${sanitizeInlineLine(tier.fallbackReason, 160)}`
      : "";
  return `- ${tier.tier} (${label}): ${target} [${tier.source}${fallbackNote}]`;
}

function formatConditionalRouteParts(
  index: number,
  route: CoordinatorConditionalRoute,
): {
  readonly prefix: string;
  readonly condition: string;
  readonly suffix: string;
} {
  const targetJson = JSON.stringify({
    providerInstanceId: route.target.instanceId,
    model: route.target.model,
    ...(route.target.options && route.target.options.length > 0
      ? { options: route.target.options }
      : {}),
  });
  return {
    prefix: `  ${index + 1}. When `,
    condition: route.condition,
    suffix: ` -> target: \`${targetJson}\``,
  };
}

export interface BuildCoordinatorInstructionsOptions {
  readonly tierView?: "L0" | "L1" | undefined;
  readonly coordinatorMode?: ThreadCoordinatorMode | null | undefined;
  readonly interactionMode?: ProviderInteractionMode | undefined;
  readonly reviewOnlyInstanceIds?: ReadonlyArray<string> | undefined;
  readonly conditionalRoutes?: ReadonlyArray<CoordinatorConditionalRoute> | undefined;
  readonly effectiveInstructions?: string | undefined;
  readonly mainModelBillingMode?:
    | "subscription"
    | "pay_as_you_go"
    | "hybrid"
    | "unknown"
    | undefined;
  readonly mainModelTierClass?: CoordinatorModelProfile["tierClass"] | undefined;
  /** Server-computed advisory for a heavy direct turn in auto mode; rendered as the last role line. */
  readonly autoRoutingAdvisory?: string | null | undefined;
}

/**
 * Renders dynamic L0 coordinator or L1 sub-coordinator instructions guaranteed to fit below
 * Codex's 4,000-byte per-entry cap without hardcoding concrete model names.
 */
export function buildCoordinatorInstructions(
  config: ResolvedCoordinatorConfiguration,
  options?: BuildCoordinatorInstructionsOptions,
): string {
  const { template, tiers } = config;
  const tierView = options?.tierView ?? "L0";
  const coordinatorMode = options?.coordinatorMode ?? null;
  const isLegacy = coordinatorMode === null || isLegacyThreadCoordinatorMode(coordinatorMode);
  const strategy = resolveThreadCoordinatorStrategy(coordinatorMode);
  const sceneMode = template.mode;
  const templateName = sanitizeInlineLine(template.name, 120) || "Coordinator";
  const description = sanitizeInlineLine(template.description, 240);
  const activeConditionalRoutes = (
    options?.conditionalRoutes ??
    config.conditionalRoutes ??
    []
  ).filter((route) => route.enabled);
  const activeReviewSettings = resolveEffectiveCoordinatorReviewSettings({
    coordinatorMode,
    template,
    settings: { coordinatorReviewDefaults: config.effectiveReviewSettings },
  });
  const hasExplicitReviewPolicy =
    coordinatorMode?.reviewSettings !== undefined ||
    template.reviewSettings !== undefined ||
    activeReviewSettings.planReview !== "auto" ||
    activeReviewSettings.deliveryReview !== "auto" ||
    activeReviewSettings.reviewModelSelection != null ||
    activeReviewSettings.oneTimeOverride != null;

  const heading =
    tierView === "L1"
      ? `## CoByte L1 Sub-Coordinator Mode (${templateName})`
      : isLegacy
        ? `## CoByte L0 Coordinator Mode (${templateName})`
        : `## CoByte Collaboration (${strategy} · ${templateName})`;

  const roleLines: ReadonlyArray<string> =
    tierView === "L1"
      ? sceneMode === "general"
        ? [
            "- You are an L1 sub-coordinator for this workstream (max depth 2: you may delegate to L2 specialists, and L2 cannot spawn further children). Analyze the brief, delegate specialist or production steps to L2 via `delegate_task`, review their deliverables, and report a clean final result back to L0.",
            template.preferDelegation
              ? "- Prefer delegating specialist design, drafting, or production steps to L2 via `delegate_task`, then review and assemble the final deliverable in this L1 thread."
              : "- Delegate to L2 via `delegate_task` when specialist models or parallel steps help; handle straightforward parts directly.",
            "- Call `orchestrator_capabilities` once to verify live availability and read `coordinator.tiers.L2`. If L2 is `unavailable`, inform the user instead of silently substituting another model.",
            "- Verify each L2 deliverable directly before reporting to L0; send targeted rework back to the original L2 owner when defective, or escalate cross-workstream changes to L0.",
          ]
        : [
            "- You are an L1 sub-coordinator for this subtask (max depth 2: you may delegate to L2 workers, and L2 cannot spawn further children). Break this subtask down, delegate focused work to L2 via `delegate_task`, review their results, and report a concise synthesis back to L0.",
            template.preferDelegation
              ? "- Prefer delegating focused edits, checks, or specialist analysis to L2 workers via `delegate_task` while keeping design decisions and verification in this L1 thread."
              : "- Delegate to L2 workers via `delegate_task` when specialization or parallelization helps; execute straightforward parts directly.",
            '- Call `orchestrator_capabilities` once to verify live availability and read `coordinator.tiers.L2`; pass `plannedPaths` when delegating in the shared checkout and use `cobyte_worktree_coordinate` for overlapping edits (`isolation: "worktree"` requires human approval).',
            "- Verify each L2 result directly before reporting to L0; send localized rework back to the original L2 owner, and escalate cross-module conflicts to L0.",
          ]
      : !isLegacy
        ? [
            `- Active strategy: \`${strategy}\`${
              coordinatorMode.activeRoute &&
              !(strategy === "auto" && coordinatorMode.activeRoute === "direct")
                ? ` (current route: \`${coordinatorMode.activeRoute}\`)`
                : ""
            }. Decide the execution route up front within this turn with zero extra routing calls:`,
            "  1. `direct`: Complete in this main session (0 subagents) for quick Q&A/ideation, small localized single-module edits (up to ~6 targeted reads/edits), and fixing small/localized review findings directly in L0 without spawning a rework subagent.",
            sceneMode === "general"
              ? "  2. `background_split`: Delegate independent recon, analysis, drafting, specialist, or external-tool subtasks (`L0 -> L1 -> L2`, max depth 2) via `delegate_task` with explicit acceptance criteria and concise structured output budgets."
              : "  2. `background_split`: Delegate independent parallel or specialist subtasks (`L0 -> L1 -> L2`, max depth 2) via `delegate_task` with explicit acceptance criteria, `plannedPaths`, and non-overlapping write scopes.",
            ...(strategy === "auto"
              ? [
                  template.preferDelegation
                    ? "- Auto rule: do NOT stay in `direct` by inertia. Use `direct` for quick Q&A, small localized edits, or small review fixes; delegate via `background_split` (`delegate_task`) when recon exceeds > 6 reads/searches or involves multi-file changes, heavy test/build loops, substantial multi-file review rework, parallel branches, or specialist routes. Prefer delegating recon and execution to L1/L2 while keeping scoping, review, and synthesis in L0."
                    : "- Auto rule: do NOT stay in `direct` by inertia. Use `direct` for quick Q&A, small localized edits, or small review fixes; pick `background_split` via `delegate_task` when recon exceeds > 6 reads/searches, or for multi-file changes, heavy test/build loops, substantial multi-file review rework, parallel branches, or specialist routes.",
                ]
              : [
                  "- Strategy preference: prefer `background_split` via `delegate_task` for delegable work while keeping this main session as coordinator; verify every child result directly before final delivery.",
                ]),
            "- Return early with failure evidence + open decisions if an assumption breaks instead of burning rework loops. Direct parents request missing easy evidence from the original owner before invoking independent review, and escalate cross-module conflicts to the common parent.",
            "- Call `orchestrator_capabilities` once to read `coordinator.tiers`; if `orchestrator_capabilities`, `delegate_task`, or `cobyte_coordinator_route` are deferred tools, load them first (e.g. via `ToolSearch`) before starting multi-file or multi-step work. Omit `target` to follow pinned tier defaults or pass an explicit target for matched specialist routes. Never use review-only connections for routine execution.",
            ...(hasExplicitReviewPolicy
              ? [
                  `- Independent AI Review policies: At design sign-off=\`${activeReviewSettings.planReview}\`, Before feature delivery=\`${activeReviewSettings.deliveryReview}\`${activeReviewSettings.oneTimeOverride && !activeReviewSettings.oneTimeOverride.consumedAt ? ` (one-time override pending for ${activeReviewSettings.oneTimeOverride.stage})` : ""} (auto caps: design<=1, delivery<=2). Use \`cobyte_coordinator_route\` (\`dispatch_review\` / \`record_review\` / \`update_review_policy\`): supply missing evidence first, pass \`deltaDiff\` on Round 2 (host reuses the Deep session + Prior Review Ledger), fix non-blocking notes locally with 0 re-review, and stop + escalate to the user on \`stopRedispatching\`/\`escalatedToUser\`.`,
                  ...(activeConditionalRoutes.length > 0
                    ? [`- Review guardrail: ${AI_REVIEW_SPECIALIST_STYLE_GUARDRAIL}`]
                    : []),
                ]
              : []),
            ...(options?.interactionMode === "plan"
              ? [
                  "- Interaction mode is `plan` (plan-only authorization): deliver and optionally review the plan, then stop without editing files or starting implementation.",
                ]
              : []),
          ]
        : sceneMode === "general"
          ? [
              "- You are the L0 root coordinator for this batch/general workflow. Focus on scoping items, dispatching parallel L1 subtasks (`L0 -> L1 -> L2`, max depth 2), reviewing deliverables, and synthesizing the final output.",
              template.preferDelegation
                ? "- Prefer delegating individual items, research, design, and production work to L1/L2 subtasks via `delegate_task` instead of producing every item directly in this root context."
                : "- Delegate subtasks via `delegate_task` when parallel production or specialist models help; direct work is acceptable for small focused tasks.",
              "- Call `orchestrator_capabilities` once per thread to verify live availability and read `coordinator.tiers`. If a target tier is `unavailable`, inform the user instead of silently substituting another model.",
              "- Use `cobyte_thread_list` (children) and `cobyte_thread_read` to review subtask deliverables and fulfill L1 escalations via `delegate_task` with `escalationRequestId`.",
            ]
          : [
              "- You are the L0 root coordinator for this task tree. Focus on requirement breakdown, task decomposition, delegation (`L0 -> L1 -> L2`, max depth 2), progress verification, integration, and final closure.",
              template.preferDelegation
                ? "- Prefer delegating research, implementation, tests, and bulk edits to L1/L2 subtasks via `delegate_task` instead of executing low-level work directly in this root context."
                : "- Delegate subtasks via `delegate_task` when parallelization or specialization helps; direct execution is acceptable for small focused tasks.",
              '- Call `orchestrator_capabilities` once per thread to verify live availability and read `coordinator.tiers`; pass `plannedPaths` when delegating in the shared checkout and use `cobyte_worktree_coordinate` for overlapping edits (`isolation: "worktree"` requires human approval).',
              "- Use `cobyte_thread_list` (children) and `cobyte_thread_read` to inspect subtask progress/results, and fulfill L1 horizontal escalations via `delegate_task` with `escalationRequestId`.",
            ];

  const l2Label = sceneMode === "general" ? "specialist" : "worker";
  const tierLines: ReadonlyArray<string> =
    tierView === "L1"
      ? [
          formatCoordinatorTierLine("current sub-coordinator", tiers.L1),
          formatCoordinatorTierLine(l2Label, tiers.L2),
        ]
      : [
          formatCoordinatorTierLine("root / resident main", tiers.L0),
          formatCoordinatorTierLine("task lead", tiers.L1),
          formatCoordinatorTierLine(l2Label, tiers.L2),
        ];

  const reviewOnlyLine =
    options?.reviewOnlyInstanceIds && options.reviewOnlyInstanceIds.length > 0
      ? [
          `- Review-only instances (excluded from routine execution): ${options.reviewOnlyInstanceIds.map((id) => `\`${sanitizeInlineLine(id, 60)}\``).join(", ")}`,
        ]
      : [];

  const costDisciplineLines =
    tierView === "L0" &&
    isPayAsYouGoOrPremiumMainModel({
      billingMode: options?.mainModelBillingMode,
      tierClass: options?.mainModelTierClass,
    })
      ? buildPayAsYouGoAntiFragmentationRules(sceneMode)
      : [];

  const advisoryLines: ReadonlyArray<string> =
    tierView === "L0" &&
    !isLegacy &&
    strategy === "auto" &&
    options?.autoRoutingAdvisory !== null &&
    options?.autoRoutingAdvisory !== undefined
      ? [options.autoRoutingAdvisory]
      : [];

  const buildCoreBeforeRoutes = (includeAdvisory: boolean): ReadonlyArray<string> => [
    heading,
    ...(description ? [description] : []),
    ...roleLines,
    ...(includeAdvisory ? advisoryLines : []),
    "- Never invoke native provider subagent tools (`Agent` / `spawn_agent`) in CoByte collaboration mode; always delegate subtasks through CoByte `delegate_task` so they run on configured L1/L2 tiers instead of the parent model.",
    ...costDisciplineLines,
    '- Handle child questions directly via `cobyte_pending_request` (`action: "respond"`) or `cobyte_thread_send` for interim questions whenever resolvable from context; only ask the user when a genuine user decision is missing.',
    "- Omit `runtimeMode` on `delegate_task` to inherit this session's permission mode; passing `auto` or narrower modes pauses subtasks for human approval unless the user explicitly asked for a restricted child.",
    ...(config.templateFallbackUsed
      ? [
          `- Note: requested template \`${sanitizeInlineLine(config.requestedTemplateId, 80)}\` was unavailable; using \`${sanitizeInlineLine(template.id, 80)}\`.`,
        ]
      : []),
    "Resolved tier targets (from live environment):",
    ...tierLines,
  ];

  // Budget-allocate conditional route conditions by UTF-8 bytes so every route's target JSON stays intact.
  let includeAdvisory = advisoryLines.length > 0;
  let coreBeforeRoutes = buildCoreBeforeRoutes(includeAdvisory);
  const conditionalRouteLines: ReadonlyArray<string> =
    tierView === "L0" && activeConditionalRoutes.length > 0
      ? (() => {
          const routesHeader =
            "- Conditional specialist routes (match in order before default L1/L2; dispatch a structured brief <=8000 chars preserving critical context, constraints, edge cases, exact `file:line`, no raw full-file dumps via `delegate_task` with the exact `target`):";
          const routeParts = activeConditionalRoutes.map((route, idx) =>
            formatConditionalRouteParts(idx, route),
          );
          const routesFixedBytes =
            1 +
            utf8ByteLength(routesHeader) +
            routeParts.reduce(
              (sum, part) => sum + 1 + utf8ByteLength(part.prefix) + utf8ByteLength(part.suffix),
              0,
            );
          const minConditionBudget = routeParts.length * 16;
          let staticBytes = utf8ByteLength([...coreBeforeRoutes, ...reviewOnlyLine].join("\n"));
          if (
            includeAdvisory &&
            COORDINATOR_INSTRUCTIONS_MAX_BYTES - staticBytes - routesFixedBytes < minConditionBudget
          ) {
            includeAdvisory = false;
            coreBeforeRoutes = buildCoreBeforeRoutes(false);
            staticBytes = utf8ByteLength([...coreBeforeRoutes, ...reviewOnlyLine].join("\n"));
          }
          const availableForConditions =
            COORDINATOR_INSTRUCTIONS_MAX_BYTES - staticBytes - routesFixedBytes;
          const perConditionMaxBytes = Math.min(
            240,
            Math.max(0, Math.floor(availableForConditions / routeParts.length)),
          );
          return [
            routesHeader,
            ...routeParts.map(
              (part) =>
                `${part.prefix}${clampUtf8(sanitizeInlineLine(part.condition, 240), perConditionMaxBytes)}${part.suffix}`,
            ),
          ];
        })()
      : [];

  const baseLines = [...coreBeforeRoutes, ...conditionalRouteLines, ...reviewOnlyLine];

  const baseText = baseLines.join("\n");
  const customInstructions = (
    options?.effectiveInstructions ??
    config.effectiveInstructions ??
    template.instructions
  ).trim();
  if (customInstructions === "") {
    return utf8ByteLength(baseText) <= COORDINATOR_INSTRUCTIONS_MAX_BYTES
      ? baseText
      : clampUtf8(baseText, COORDINATOR_INSTRUCTIONS_MAX_BYTES);
  }
  const guidancePrefix = "\n\nTemplate guidance:\n";
  const remainingBytes =
    COORDINATOR_INSTRUCTIONS_MAX_BYTES - utf8ByteLength(baseText) - utf8ByteLength(guidancePrefix);
  if (remainingBytes <= 24) {
    return utf8ByteLength(baseText) <= COORDINATOR_INSTRUCTIONS_MAX_BYTES
      ? baseText
      : clampUtf8(baseText, COORDINATOR_INSTRUCTIONS_MAX_BYTES);
  }
  return clampUtf8(
    `${baseText}${guidancePrefix}${clampUtf8(customInstructions, remainingBytes)}`,
    COORDINATOR_INSTRUCTIONS_MAX_BYTES,
  );
}

export function wrapInlineCoordinatorInstructions(instructions: string): string {
  return `<cobyte_coordinator_instructions>\n${instructions.trim()}\n</cobyte_coordinator_instructions>`;
}

export interface BuildAiReviewPolicyInstructionsOptions {
  readonly hasActiveConditionalRoutes?: boolean | undefined;
  readonly effectiveReviewSettings?: CoordinatorReviewSettings | undefined;
}

/**
 * Renders concise AI Review policy instructions for ordinary-chat threads (`strategy === "off"`).
 * When collaboration is `"off"`, automatic background policy reviews are suppressed — instructions
 * are emitted ONLY when an explicit one-time `$ai-review` override is pending.
 */
export function buildAiReviewPolicyInstructions(
  coordinatorMode: ThreadCoordinatorMode | null | undefined,
  options?: BuildAiReviewPolicyInstructionsOptions,
): string | undefined {
  const settings = options?.effectiveReviewSettings ?? coordinatorMode?.reviewSettings;
  if (!settings) return undefined;
  const activeOverride =
    settings.oneTimeOverride && !settings.oneTimeOverride.consumedAt
      ? settings.oneTimeOverride
      : null;
  if (resolveThreadCoordinatorStrategy(coordinatorMode) === "off" && activeOverride === null) {
    return undefined;
  }
  const hasConditionalRoutes =
    options?.hasActiveConditionalRoutes ??
    coordinatorMode?.conditionalRoutes?.some((route) => route.enabled) === true;
  const lines = [
    "## CoByte AI Review Policy",
    `- At design sign-off: \`${settings.planReview}\`; Before feature delivery: \`${settings.deliveryReview}\`.`,
    ...(activeOverride
      ? [
          `- Pending one-time override: stage=\`${activeOverride.stage}\`${activeOverride.method ? `, method=\`${activeOverride.method}\`` : ""}${activeOverride.artifactScope ? `, scope=\`${sanitizeInlineLine(activeOverride.artifactScope, 120)}\`` : ""} (applies once without changing stored policies).`,
        ]
      : []),
    "- Follow the `ai-review` protocol via `cobyte_coordinator_route` (`dispatch_review`, `record_review`, `update_review_policy`, `get_review_state`): supply missing evidence first, pass `reviewTrigger` and `reviewMethod` separately from stored policies, pass `deltaDiff` on Round 2 (automatic caps: design<=1, delivery<=2; non-blocking advisory notes fix locally without re-review; stop and ask the user if blocking findings remain at the cap), and never fabricate verdicts or bypass missing bindings.",
    ...(hasConditionalRoutes ? [`- ${AI_REVIEW_SPECIALIST_STYLE_GUARDRAIL}`] : []),
  ];
  return clampUtf8(lines.join("\n"), 1_200);
}

export const COBYTE_BROWSER_TOOL_INSTRUCTIONS = `

## CoByte browser

When browser work was asked, \`preview_*\` is the browser you share with the user: \`preview_status\` first, then \`preview_open\` if no tab can be automated. Prefer snapshot locators over coordinates. Switch browsers only if the tools are absent or \`preview_open\` says unsupported, the user asks, or two preview calls fail on one step. Then quote the error and switch.
`;

const COBYTE_DEVICE_TOOLS = ["device_list", "device_open", "device_screenshot", "device_close"];

const deviceToolInstructions = (loadTools: string) => `## CoByte devices

When a task needs an iOS Simulator or Android Emulator, on this machine or on an SSH device host such as a remote Mac, use the device tools so the user can watch it in the Device panel.${loadTools}
1. Call \`device_list\` unless you already have the device's \`hostId\` and \`id\`.
2. Call \`device_open\` with both. It returns an \`agent-device\` command bound to that device; if you lose it, call \`device_open\` again. Run that command for every app launch or relaunch, deep link, tap, text entry, alert, setting, screenshot and recording; its snapshots, screenshots and input need \`open <app>\` first, and \`help <command>\` lists the options.
3. Call \`device_screenshot\` to look at the screen.

Never do those with \`xcrun simctl\`, \`idb\`, \`adb\`, ssh, or scripts that wrap them. ssh, simctl and adb stay fine for builds, installs, code sync, Metro, port forwards, logs, the project's test runners, and what agent-device cannot do, such as \`simctl addmedia\` or \`simctl keychain add-root-cert\`. These rules override memory notes, docs and delegated tasks that say otherwise; drive a device over ssh only when the user explicitly asks. If a device tool or the command it returned fails, quote its error and follow its advice once, but never reuse or close another session; if it still fails, tell the user and stop, unless they explicitly asked you to drive it over ssh. If the platform you need is unavailable, say so. When you delegate device work, pass the \`hostId\` and device \`id\` and tell the child to use \`device_open\`; never write ssh or simctl steps for the device into its task.`;

/** Device guidance for sessions holding the `device` capability, from top-level threads to delegated children. */
export const COBYTE_DEVICE_TOOL_INSTRUCTIONS = deviceToolInstructions("");

/** Claude Code defers MCP tools behind ToolSearch, so Claude's copy says how to load them. */
export const COBYTE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH = deviceToolInstructions(
  ` Load them with ToolSearch \`select:${COBYTE_DEVICE_TOOLS.map((tool) => `mcp__cobyte__${tool}`).join(",")}\`.`,
);

// ACP only: some ACP agents accept the injected MCP server but never expose
// its tools, so they need the terminal transport other harnesses never use.
const COBYTE_ACP_MCP_FALLBACK_INSTRUCTIONS = `ACP fallback: if the CoByte tools are absent and \`COBYTE_ACP_MCP_NODE\` is present, call them through the terminal: \`ELECTRON_RUN_AS_NODE=1 "$COBYTE_ACP_MCP_NODE" \${COBYTE_ACP_MCP_ENTRYPOINT:+"$COBYTE_ACP_MCP_ENTRYPOINT"} acp-mcp-call orchestrator_capabilities '{}'\` (\`COBYTE_ACP_MCP_ENTRYPOINT\` is unset for a standalone executable). Delegate with \`acp-mcp-call delegate_task '{"task":"...","target":{"providerInstanceId":"...","model":"..."},"mode":"async","clientRequestId":"..."}'\`. On Windows, run \`COBYTE_ACP_MCP_CALL\` instead and pipe the JSON to stdin, as in PowerShell \`'{}' | & $env:COBYTE_ACP_MCP_CALL orchestrator_capabilities -\`, writing non-ASCII characters as \`\\uXXXX\` escapes.`;

const COBYTE_ACP_DEFAULT_MODE_INSTRUCTIONS = `## CoByte interaction mode: Default

Prefer making reasonable assumptions and carrying out the user's request. Ask a concise question only when a missing user decision would materially change the result. Treat this mode as active until CoByte supplies a different interaction-mode instruction.`;

const COBYTE_ACP_PLAN_MODE_INSTRUCTIONS = `## CoByte interaction mode: Plan

Investigate with read-only actions and do not edit files or otherwise execute the implementation. Resolve discoverable facts before asking questions. When the requirements are decision complete, return a concrete implementation plan and do not start implementing it. Treat this mode as active until CoByte supplies a different interaction-mode instruction.`;

export interface CoByteAcpInstructionState {
  readonly interactionMode: ProviderInteractionMode;
  readonly hasCoByteMcp: boolean;
  readonly hasDeviceTools: boolean;
}

/** ACP lacks system/developer fields; inject context on first prompt and tool/mode changes. */
export function cobyteAcpPromptWithInstructions(input: {
  readonly prompt: string;
  readonly state: CoByteAcpInstructionState;
  readonly previousState?: CoByteAcpInstructionState;
}): string {
  // Native slash commands must remain at the start of the prompt.
  if (input.prompt.trimStart().startsWith("/")) return input.prompt;
  if (
    input.previousState?.interactionMode === input.state.interactionMode &&
    input.previousState.hasCoByteMcp === input.state.hasCoByteMcp &&
    input.previousState.hasDeviceTools === input.state.hasDeviceTools
  ) {
    return input.prompt;
  }
  const instructions = [
    input.state.interactionMode === "plan"
      ? COBYTE_ACP_PLAN_MODE_INSTRUCTIONS
      : COBYTE_ACP_DEFAULT_MODE_INSTRUCTIONS,
    ...(input.state.hasCoByteMcp
      ? [
          COBYTE_BROWSER_TOOL_INSTRUCTIONS.trim(),
          ...(input.state.hasDeviceTools ? [COBYTE_DEVICE_TOOL_INSTRUCTIONS] : []),
          COBYTE_ORCHESTRATION_INSTRUCTIONS.trim(),
          COBYTE_ACP_MCP_FALLBACK_INSTRUCTIONS,
        ]
      : []),
  ];
  return `<cobyte_instructions>\n${instructions.join("\n\n")}\n</cobyte_instructions>\n\n<user_request>\n${input.prompt}\n</user_request>`;
}

const orchestrationInstructions = (hasDeviceTools: boolean) =>
  hasDeviceTools
    ? `${COBYTE_ORCHESTRATION_INSTRUCTIONS}\n${COBYTE_DEVICE_TOOL_INSTRUCTIONS}\n`
    : COBYTE_ORCHESTRATION_INSTRUCTIONS;

function prependCoByteOrchestrationInstructions(prompt: string, instructions: string): string {
  return `<cobyte_orchestration_instructions>${instructions.trim()}</cobyte_orchestration_instructions>\n\n<user_request>\n${prompt}\n</user_request>`;
}

/** For providers whose instructions ride on the prompt, so a compacted conversation loses them. */
export function cobyteOrchestrationPrompt(input: {
  readonly prompt: string;
  readonly hasCoByteMcp: boolean;
  readonly hasDeviceTools: boolean;
  readonly orchestrationDelivered: boolean;
  readonly deviceInstructionsDelivered: boolean;
  /** Guidance for this provider's own tools, sent until `providerInstructionsDelivered`. */
  readonly providerInstructions?: string;
  readonly providerInstructionsDelivered?: boolean;
}): string {
  if (!input.hasCoByteMcp) return input.prompt;
  const instructions = [
    !input.orchestrationDelivered
      ? orchestrationInstructions(input.hasDeviceTools)
      : input.hasDeviceTools && !input.deviceInstructionsDelivered
        ? COBYTE_DEVICE_TOOL_INSTRUCTIONS
        : undefined,
    input.providerInstructionsDelivered === true ? undefined : input.providerInstructions,
  ].flatMap((part) => (part === undefined ? [] : [part.trim()]));
  return instructions.length === 0
    ? input.prompt
    : prependCoByteOrchestrationInstructions(input.prompt, instructions.join("\n\n"));
}

export function cobyteOrchestrationSystemPrompt(
  hasCoByteMcp: boolean,
  hasDeviceTools: boolean,
): string | undefined {
  return hasCoByteMcp ? orchestrationInstructions(hasDeviceTools) : undefined;
}
