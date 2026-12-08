import { assert, describe, it } from "@effect/vitest";
import {
  CoordinatorRoleTemplateId,
  DEFAULT_COORDINATOR_REVIEW_SETTINGS,
  ProviderInstanceId,
  type ResolvedCoordinatorConfiguration,
} from "@cobyte/contracts";
import { evaluateAutoRoutingGuardrail } from "@cobyte/shared/coordinator";

import {
  buildAiReviewPolicyInstructions,
  buildCoordinatorInstructions,
  COORDINATOR_INSTRUCTIONS_MAX_BYTES,
  COBYTE_DEVICE_TOOL_INSTRUCTIONS,
  COBYTE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH,
  COBYTE_ORCHESTRATION_INSTRUCTIONS,
  cobyteAcpPromptWithInstructions,
  cobyteOrchestrationPrompt,
  cobyteOrchestrationSystemPrompt,
  wrapInlineCoordinatorInstructions,
} from "./orchestrationInstructions.ts";

describe("T3 device instructions", () => {
  it("route device work through device_open and give Claude the line that loads the tools", () => {
    for (const intent of ["`device_list`", "`device_open`", "`agent-device`", "ssh", "`hostId`"]) {
      assert.include(COBYTE_DEVICE_TOOL_INSTRUCTIONS, intent);
    }
    assert.notInclude(COBYTE_DEVICE_TOOL_INSTRUCTIONS, "ToolSearch");
    const loadLine =
      " Load them with ToolSearch `select:mcp__cobyte__device_list,mcp__cobyte__device_open,mcp__cobyte__device_screenshot,mcp__cobyte__device_close`.";
    assert.include(COBYTE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH, loadLine);
    assert.equal(
      COBYTE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH.replace(loadLine, ""),
      COBYTE_DEVICE_TOOL_INSTRUCTIONS,
    );
  });

  it("open the app before the returned command's snapshots, screenshots and input", () => {
    assert.include(
      COBYTE_DEVICE_TOOL_INSTRUCTIONS,
      "its snapshots, screenshots and input need `open <app>` first,",
    );
  });

  it("keep the failure rule from taking over or closing a session another thread holds", () => {
    // agent-device's DEVICE_IN_USE advice is to rerun with the owner's --session or close it first.
    assert.include(
      COBYTE_DEVICE_TOOL_INSTRUCTIONS,
      "follow its advice once, but never reuse or close another session; if it still fails,",
    );
  });

  it("reach OpenCode and Cursor only when the session holds device access", () => {
    assert.include(cobyteOrchestrationSystemPrompt(true, true), COBYTE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(cobyteOrchestrationSystemPrompt(true, false), "## CoByte devices");
    assert.isUndefined(cobyteOrchestrationSystemPrompt(false, true));

    const firstRun = (hasDeviceTools: boolean) =>
      cobyteOrchestrationPrompt({
        prompt: "Check the login screen.",
        hasCoByteMcp: true,
        hasDeviceTools,
        orchestrationDelivered: false,
        deviceInstructionsDelivered: false,
      });
    assert.include(firstRun(true), COBYTE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(firstRun(false), "## CoByte devices");

    const laterRun = (deviceInstructionsDelivered: boolean) =>
      cobyteOrchestrationPrompt({
        prompt: "Check the login screen.",
        hasCoByteMcp: true,
        hasDeviceTools: true,
        orchestrationDelivered: true,
        deviceInstructionsDelivered,
      });
    assert.include(laterRun(false), COBYTE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(laterRun(false), COBYTE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(laterRun(true), "Check the login screen.");

    // A provider's own guidance reaches a conversation that already had the rest.
    const providerRun = (providerInstructionsDelivered: boolean) =>
      cobyteOrchestrationPrompt({
        prompt: "Check the login screen.",
        hasCoByteMcp: true,
        hasDeviceTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), COBYTE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = {
      interactionMode: "default",
      hasCoByteMcp: true,
      hasDeviceTools: false,
    } as const;
    const withDevices = cobyteAcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    assert.include(withDevices, COBYTE_DEVICE_TOOL_INSTRUCTIONS);
    assert.equal(
      cobyteAcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
    assert.notInclude(
      cobyteAcpPromptWithInstructions({ prompt: "Hi.", state }),
      "## CoByte devices",
    );
  });
});

function makeCoordinatorConfig(
  overrides?: Partial<ResolvedCoordinatorConfiguration>,
): ResolvedCoordinatorConfiguration {
  const providerA = ProviderInstanceId.make("provider-alpha");
  const providerB = ProviderInstanceId.make("provider-beta");
  const templateId = CoordinatorRoleTemplateId.make("default");
  return {
    template: {
      id: templateId,
      builtIn: true,
      name: "Default Coordinator",
      description: "Break work down and delegate.",
      mode: "code",
      tierModels: { L0: null, L1: null, L2: null },
      preferDelegation: true,
      delegationStrategy: "tiered",
      instructions: "Always verify tests before reporting back.",
    },
    requestedTemplateId: templateId,
    templateFallbackUsed: false,
    templateFallbackReason: null,
    tiers: {
      L0: {
        tier: "L0",
        modelSelection: { instanceId: providerA, model: "custom-root-model" },
        configuredModelSelection: null,
        source: "root_thread",
        fallbackUsed: false,
        fallbackReason: null,
      },
      L1: {
        tier: "L1",
        modelSelection: { instanceId: providerB, model: "custom-lead-model" },
        configuredModelSelection: { instanceId: providerB, model: "custom-lead-model" },
        source: "template_configured",
        fallbackUsed: false,
        fallbackReason: null,
      },
      L2: {
        tier: "L2",
        modelSelection: null,
        configuredModelSelection: { instanceId: providerA, model: "offline-model" },
        source: "unavailable",
        fallbackUsed: false,
        fallbackReason: "Configured provider is disabled.",
      },
    },
    conditionalRoutes: [],
    effectiveInstructions: "Always verify tests before reporting back.",
    effectiveReviewSettings: DEFAULT_COORDINATOR_REVIEW_SETTINGS,
    effectiveFallbackModelSelection: null,
    ...overrides,
  };
}

describe("coordinator instructions", () => {
  it("renders L0 code mode instructions with tier models, unavailable notes, and fallback warning", () => {
    const config = makeCoordinatorConfig({
      requestedTemplateId: CoordinatorRoleTemplateId.make("deleted-template"),
      templateFallbackUsed: true,
      templateFallbackReason: "Template was deleted.",
    });
    const rendered = buildCoordinatorInstructions(config);

    assert.include(rendered, "## CoByte L0 Coordinator Mode (Default Coordinator)");
    assert.include(rendered, "Prefer delegating research, implementation, tests, and bulk edits");
    assert.include(rendered, "`plannedPaths`");
    assert.include(rendered, "`cobyte_worktree_coordinate`");
    assert.include(rendered, "`escalationRequestId`");
    assert.include(rendered, "`cobyte_pending_request`");
    assert.include(rendered, "Omit `runtimeMode` on `delegate_task`");
    assert.include(rendered, "`provider-alpha/custom-root-model` [root_thread]");
    assert.include(rendered, "`provider-beta/custom-lead-model` [template_configured]");
    assert.include(rendered, "- L2 (worker): unavailable (Configured provider is disabled.)");
    assert.include(rendered, "requested template `deleted-template` was unavailable");
    assert.include(rendered, "Always verify tests before reporting back.");
    assert.isAtMost(new TextEncoder().encode(rendered).length, COORDINATOR_INSTRUCTIONS_MAX_BYTES);
  });

  it("adapts L0 code mode copy when preferDelegation=false and custom instructions are empty", () => {
    const base = makeCoordinatorConfig();
    const rendered = buildCoordinatorInstructions({
      ...base,
      effectiveInstructions: "",
      template: {
        ...base.template,
        preferDelegation: false,
        instructions: "",
      },
    });

    assert.include(rendered, "direct execution is acceptable for small focused tasks");
    assert.notInclude(rendered, "Template guidance:");
  });

  it("omits code/worktree wording in general scene mode for both L0 and L1", () => {
    const base = makeCoordinatorConfig();
    const generalConfig: ResolvedCoordinatorConfiguration = {
      ...base,
      effectiveInstructions: "Keep output artifacts structured per episode.",
      template: {
        ...base.template,
        name: "General Batch Collaboration",
        mode: "general",
        instructions: "Keep output artifacts structured per episode.",
      },
      tiers: {
        ...base.tiers,
        L2: {
          tier: "L2",
          modelSelection: {
            instanceId: ProviderInstanceId.make("provider-beta"),
            model: "c-model",
          },
          configuredModelSelection: {
            instanceId: ProviderInstanceId.make("provider-beta"),
            model: "c-model",
          },
          source: "template_configured",
          fallbackUsed: false,
          fallbackReason: null,
        },
      },
    };

    const l0General = buildCoordinatorInstructions(generalConfig, { tierView: "L0" });
    assert.include(l0General, "## CoByte L0 Coordinator Mode (General Batch Collaboration)");
    assert.include(l0General, "batch/general workflow");
    assert.include(l0General, "- L2 (specialist): `provider-beta/c-model` [template_configured]");
    assert.notInclude(l0General, "plannedPaths");
    assert.notInclude(l0General, "cobyte_worktree_coordinate");
    assert.notInclude(l0General, "worktree");
    assert.notInclude(l0General, "tests");
    assert.include(l0General, "Keep output artifacts structured per episode.");

    const l1General = buildCoordinatorInstructions(generalConfig, { tierView: "L1" });
    assert.include(l1General, "## CoByte L1 Sub-Coordinator Mode (General Batch Collaboration)");
    assert.include(l1General, "L1 sub-coordinator");
    assert.include(l1General, "- L2 (specialist): `provider-beta/c-model` [template_configured]");
    assert.notInclude(l1General, "L0 (root coordinator)");
    assert.notInclude(l1General, "escalationRequestId");
    assert.notInclude(l1General, "plannedPaths");
    assert.notInclude(l1General, "cobyte_worktree_coordinate");
    assert.notInclude(l1General, "worktree");
    assert.notInclude(l1General, "tests");
  });

  it("renders L1 sub-coordinator code mode instructions without L0-only lines", () => {
    const base = makeCoordinatorConfig();
    const l1Code = buildCoordinatorInstructions(base, { tierView: "L1" });
    assert.include(l1Code, "## CoByte L1 Sub-Coordinator Mode (Default Coordinator)");
    assert.include(l1Code, "L1 sub-coordinator");
    assert.include(l1Code, "`plannedPaths`");
    assert.include(l1Code, "`cobyte_worktree_coordinate`");
    assert.notInclude(l1Code, "L0 (coordinator)");
    assert.notInclude(l1Code, "escalationRequestId");
    assert.isAtMost(new TextEncoder().encode(l1Code).length, COORDINATOR_INSTRUCTIONS_MAX_BYTES);
  });

  it("clamps long CJK custom instructions safely within COORDINATOR_INSTRUCTIONS_MAX_BYTES", () => {
    const base = makeCoordinatorConfig();
    const longCjk = "协调器模板自定义指令：拆分任务并委派给合适层级。".repeat(200);
    const rendered = buildCoordinatorInstructions({
      ...base,
      effectiveInstructions: longCjk,
      template: {
        ...base.template,
        instructions: longCjk,
      },
    });
    const bytes = new TextEncoder().encode(rendered).length;

    assert.isAtMost(bytes, COORDINATOR_INSTRUCTIONS_MAX_BYTES);
    assert.isTrue(rendered.endsWith("…"));
    // Verify valid UTF-16 (no unpaired surrogates).
    assert.equal(
      new TextDecoder("utf-8", { fatal: true }).decode(new TextEncoder().encode(rendered)),
      rendered,
    );
  });

  it("wraps inline coordinator instructions in a dedicated tag", () => {
    const wrapped = wrapInlineCoordinatorInstructions("  ## Title\nBody  ");
    assert.equal(
      wrapped,
      "<cobyte_coordinator_instructions>\n## Title\nBody\n</cobyte_coordinator_instructions>",
    );
  });

  it("injects compact anti-fragmentation cost rules only for pay-as-you-go L0 coordinators", () => {
    const base = makeCoordinatorConfig();
    const paygL0 = buildCoordinatorInstructions(base, {
      tierView: "L0",
      mainModelBillingMode: "pay_as_you_go",
      mainModelTierClass: "standard",
    });
    assert.include(paygL0, "Cost discipline (pay-as-you-go L0");
    assert.notInclude(paygL0, "pay-as-you-go/premium");
    assert.include(paygL0, "1 L2 recon subtask");
    assert.include(paygL0, "<=8000 chars");
    assert.include(paygL0, "edge cases");
    assert.include(paygL0, "<=80 lines");
    assert.include(paygL0, "No L0 ops loops");
    assert.isAtMost(new TextEncoder().encode(paygL0).length, COORDINATOR_INSTRUCTIONS_MAX_BYTES);

    const subscriptionPremiumL0 = buildCoordinatorInstructions(base, {
      tierView: "L0",
      mainModelBillingMode: "subscription",
      mainModelTierClass: "premium",
    });
    assert.notInclude(subscriptionPremiumL0, "Cost discipline (pay-as-you-go");

    const subscriptionStandardL0 = buildCoordinatorInstructions(base, {
      tierView: "L0",
      mainModelBillingMode: "subscription",
      mainModelTierClass: "standard",
    });
    assert.notInclude(subscriptionStandardL0, "Cost discipline (pay-as-you-go");

    const paygL1 = buildCoordinatorInstructions(base, {
      tierView: "L1",
      mainModelBillingMode: "pay_as_you_go",
      mainModelTierClass: "premium",
    });
    assert.notInclude(paygL1, "Cost discipline (pay-as-you-go");
  });

  it("guides strategy=auto with relaxed direct/review-fix rules and reminds deferred-tool loading", () => {
    const base = makeCoordinatorConfig();
    const autoDirect = buildCoordinatorInstructions(base, {
      tierView: "L0",
      coordinatorMode: {
        enabled: true,
        strategy: "auto",
        activeRoute: "direct",
        templateId: base.template.id,
      },
      mainModelBillingMode: "pay_as_you_go",
      mainModelTierClass: "premium",
    });

    assert.include(autoDirect, "- Active strategy: `auto`. Decide the execution route up front");
    assert.notInclude(autoDirect, "(current route: `direct`)");
    assert.include(autoDirect, "do NOT stay in `direct` by inertia");
    assert.include(autoDirect, "fixing small/localized review findings directly in L0");
    assert.include(autoDirect, "up to ~6 targeted reads/edits");
    assert.include(autoDirect, "> 6 reads/searches");
    assert.include(autoDirect, "substantial multi-file review rework");
    // Keep non-PAYG guardrail boundary aligned with instruction copy: <= 6 silent, >= 7 triggers.
    const guardrailBase = {
      strategy: "auto" as const,
      activeRoute: "direct" as const,
      explicitDirectOverride: false,
      outputTokens: 0,
      payAsYouGoOrPremiumMainModel: false,
    };
    assert.isNull(evaluateAutoRoutingGuardrail({ ...guardrailBase, reconReads: 5 }));
    assert.isNull(evaluateAutoRoutingGuardrail({ ...guardrailBase, reconReads: 6 }));
    assert.include(
      evaluateAutoRoutingGuardrail({ ...guardrailBase, reconReads: 7 }) ?? "",
      "7 recon reads",
    );
    assert.include(autoDirect, "`ToolSearch`");
    assert.include(autoDirect, "Prefer delegating recon and execution to L1/L2");
    assert.isAtMost(
      new TextEncoder().encode(autoDirect).length,
      COORDINATOR_INSTRUCTIONS_MAX_BYTES,
    );

    const autoSplit = buildCoordinatorInstructions(base, {
      tierView: "L0",
      coordinatorMode: {
        enabled: true,
        strategy: "auto",
        activeRoute: "background_split",
        templateId: base.template.id,
      },
    });
    assert.include(autoSplit, "(current route: `background_split`)");
  });

  it("preserves full template guidance alongside auto strategy, cost discipline, review policy, and advisory", () => {
    const templateGuidance =
      "L0 runs on a no-cache pay-as-you-go channel. Keep ONLY pure discussion, planning, trade-offs, and tiny edits (<=3 tool calls with no tests/scripts) direct in L0. Any task requiring tests/regressions, packaging, shell scripts, large file reads, or >3 tool calls MUST be delegated to L2 or L1 via background_split or model_relay with concise briefs.";
    const base = makeCoordinatorConfig({
      effectiveInstructions: templateGuidance,
      template: {
        ...makeCoordinatorConfig().template,
        instructions: templateGuidance,
      },
    });
    const rendered = buildCoordinatorInstructions(base, {
      tierView: "L0",
      coordinatorMode: {
        enabled: true,
        strategy: "auto",
        activeRoute: "direct",
        templateId: base.template.id,
        reviewSettings: {
          planReview: "auto",
          deliveryReview: "single_turn",
          scope: "task",
        },
      },
      mainModelBillingMode: "pay_as_you_go",
      mainModelTierClass: "premium",
      autoRoutingAdvisory:
        "- Advisory: this turn is already heavy in direct mode (18 recon reads, 8k output tokens). Consider `background_split` via `delegate_task` for the remaining work instead of continuing directly.",
    });

    assert.include(rendered, "Template guidance:\n" + templateGuidance);
    assert.include(rendered, "- Advisory: this turn is already heavy in direct mode");
    assert.include(rendered, "Never invoke native provider subagent tools");
    assert.include(rendered, "<=2 quick local tool calls");
    const systemSection = rendered.split("Template guidance:")[0]!;
    assert.notInclude(systemSection, "model_relay");
    assert.notInclude(systemSection, "split_and_relay");
    assert.notInclude(systemSection, "handoff_stage");
    assert.notInclude(systemSection, "return_to_main");
    assert.isAtMost(new TextEncoder().encode(rendered).length, COORDINATOR_INSTRUCTIONS_MAX_BYTES);
  });

  it("injects enabled conditional specialist routes, session instructions override, and review aesthetic guardrail", () => {
    const providerC = ProviderInstanceId.make("provider-gamma");
    const base = makeCoordinatorConfig({
      conditionalRoutes: [
        {
          id: "r1",
          enabled: true,
          condition: "UI layout, CSS polish, or game art styling",
          target: {
            instanceId: providerC,
            model: "gemini-3-pro",
            options: [{ id: "reasoningEffort", value: "high" }],
          },
        },
        {
          id: "r2",
          enabled: false,
          condition: "Disabled rule that must not render",
          target: { instanceId: providerC, model: "ignored-model" },
        },
      ],
      effectiveInstructions: "Session override guidance takes precedence.",
    });

    const rendered = buildCoordinatorInstructions(base, {
      tierView: "L0",
      coordinatorMode: {
        enabled: true,
        strategy: "auto",
        templateId: base.template.id,
        reviewSettings: {
          planReview: "single_turn",
          deliveryReview: "single_turn",
        },
      },
    });

    assert.include(rendered, "Conditional specialist routes");
    assert.include(rendered, "<=8000 chars");
    assert.include(rendered, "UI layout, CSS polish, or game art styling");
    assert.include(
      rendered,
      '{"providerInstanceId":"provider-gamma","model":"gemini-3-pro","options":[{"id":"reasoningEffort","value":"high"}]}',
    );
    assert.notInclude(rendered, "Disabled rule that must not render");
    assert.include(rendered, "Session override guidance takes precedence.");
    assert.include(rendered, "Respect creative, aesthetic, and gameplay style choices");
    assert.notInclude(rendered, "model_relay");
    assert.notInclude(rendered, "handoff_stage");
    assert.isAtMost(new TextEncoder().encode(rendered).length, COORDINATOR_INSTRUCTIONS_MAX_BYTES);
  });

  it("suppresses buildAiReviewPolicyInstructions when strategy is off unless a one-time override is pending", () => {
    const templateId = CoordinatorRoleTemplateId.make("default");
    assert.isUndefined(
      buildAiReviewPolicyInstructions({
        enabled: false,
        strategy: "off",
        templateId,
        reviewSettings: {
          planReview: "single_turn",
          deliveryReview: "single_turn",
        },
      }),
    );

    const withOneTime = buildAiReviewPolicyInstructions(
      {
        enabled: false,
        strategy: "off",
        templateId,
        reviewSettings: {
          planReview: "off",
          deliveryReview: "off",
          oneTimeOverride: {
            stage: "delivery",
            method: "single_turn",
            requestedAt: "2026-12-07T10:00:00.000Z" as never,
          },
        },
      },
      { hasActiveConditionalRoutes: true },
    );
    assert.isDefined(withOneTime);
    assert.include(withOneTime!, "Pending one-time override: stage=`delivery`");
    assert.include(withOneTime!, "Respect creative, aesthetic, and gameplay style choices");
  });

  it("renders template-inherited review policy when session reviewSettings is omitted", () => {
    const base = makeCoordinatorConfig({
      template: {
        ...makeCoordinatorConfig().template,
        reviewSettings: {
          planReview: "off",
          deliveryReview: "deep",
        },
      },
      effectiveReviewSettings: {
        planReview: "off",
        deliveryReview: "deep",
      },
    });
    const rendered = buildCoordinatorInstructions(base, {
      tierView: "L0",
      coordinatorMode: {
        enabled: true,
        strategy: "auto",
        templateId: base.template.id,
      },
    });
    assert.include(rendered, "At design sign-off=`off`, Before feature delivery=`deep`");

    const policyFromEffective = buildAiReviewPolicyInstructions(
      {
        enabled: false,
        strategy: "off",
        templateId: base.template.id,
      },
      {
        effectiveReviewSettings: {
          planReview: "off",
          deliveryReview: "deep",
          oneTimeOverride: {
            stage: "delivery",
            method: "deep",
            requestedAt: "2026-12-07T10:00:00.000Z" as never,
          },
        },
      },
    );
    assert.isDefined(policyFromEffective);
    assert.include(
      policyFromEffective!,
      "- At design sign-off: `off`; Before feature delivery: `deep`.",
    );
  });

  it("never slices any of 5 max-length CJK specialist route target JSON blocks under heavy template instructions", () => {
    const longCjkCondition =
      "前端界面视觉排版、动画细节、游戏美术风格与复杂组件样式微调需求场景描述"
        .repeat(8)
        .slice(0, 240);
    const routes = Array.from({ length: 5 }, (_, idx) => {
      const target = {
        instanceId: ProviderInstanceId.make(`provider-specialist-cluster-region-${idx + 1}`),
        model: `gemini-4-specialist-ultra-preview-2026-route-${idx + 1}`,
        options: [
          { id: "reasoningEffort", value: "high" },
          { id: "serviceTier", value: "priority" },
          { id: "thinkingBudget", value: "32768" },
        ],
      };
      return {
        id: `route-${idx + 1}`,
        enabled: true,
        condition: `${idx + 1}号规则：${longCjkCondition}`.slice(0, 240),
        target,
      };
    });
    const longTemplateInstructions = "严格遵守模块化边界、回归测试与最小变更原则。"
      .repeat(100)
      .slice(0, 2000);
    const base = makeCoordinatorConfig({
      conditionalRoutes: routes,
      effectiveInstructions: longTemplateInstructions,
      template: {
        ...makeCoordinatorConfig().template,
        instructions: longTemplateInstructions,
      },
    });

    const rendered = buildCoordinatorInstructions(base, {
      tierView: "L0",
      coordinatorMode: {
        enabled: true,
        strategy: "auto",
        activeRoute: "direct",
        templateId: base.template.id,
        reviewSettings: {
          planReview: "single_turn",
          deliveryReview: "deep",
        },
      },
      mainModelBillingMode: "pay_as_you_go",
      mainModelTierClass: "premium",
      autoRoutingAdvisory:
        "- Advisory: heavy turn detected in direct mode; prefer `background_split` via `delegate_task`.",
    });

    const totalBytes = new TextEncoder().encode(rendered).length;
    assert.isAtMost(totalBytes, COORDINATOR_INSTRUCTIONS_MAX_BYTES);
    const wrapped = wrapInlineCoordinatorInstructions(rendered);
    assert.isAtMost(new TextEncoder().encode(wrapped).length, 6_400);

    const extractedTargets = Array.from(rendered.matchAll(/-> target: `([^`]+)`/g)).map(
      (m) => m[1]!,
    );
    assert.equal(extractedTargets.length, 5);
    for (const [idx, route] of routes.entries()) {
      const expectedTargetJson = JSON.stringify({
        providerInstanceId: route.target.instanceId,
        model: route.target.model,
        options: route.target.options,
      });
      assert.equal(extractedTargets[idx], expectedTargetJson);
      const parsed = JSON.parse(extractedTargets[idx]!) as {
        providerInstanceId: string;
        model: string;
        options: Array<{ id: string; value: string }>;
      };
      assert.equal(parsed.providerInstanceId, route.target.instanceId);
      assert.equal(parsed.model, route.target.model);
      assert.equal(parsed.options.length, 3);
    }

    // Under an oversized autoRoutingAdvisory that would squeeze routes, advisory is dropped before
    // any conditional route target JSON is ever truncated.
    const hugeAdvisory = `- Advisory: ${"请将重型多文件分析与实现委派给子代理。".repeat(30)}`;
    const renderedTight = buildCoordinatorInstructions(base, {
      tierView: "L0",
      coordinatorMode: {
        enabled: true,
        strategy: "auto",
        activeRoute: "direct",
        templateId: base.template.id,
        reviewSettings: {
          planReview: "single_turn",
          deliveryReview: "deep",
        },
      },
      mainModelBillingMode: "pay_as_you_go",
      mainModelTierClass: "premium",
      autoRoutingAdvisory: hugeAdvisory,
    });
    assert.isAtMost(
      new TextEncoder().encode(wrapInlineCoordinatorInstructions(renderedTight)).length,
      6_400,
    );
    assert.notInclude(renderedTight, hugeAdvisory);
    const tightTargets = Array.from(renderedTight.matchAll(/-> target: `([^`]+)`/g)).map(
      (m) => m[1]!,
    );
    assert.equal(tightTargets.length, 5);
    for (const raw of tightTargets) {
      assert.doesNotThrow(() => JSON.parse(raw));
    }
  });
});
