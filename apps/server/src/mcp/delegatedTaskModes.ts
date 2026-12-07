import {
  type CoordinatorChildRuntimeMode,
  type ModelSelection,
  OrchestratorMcpFailure,
  type OrchestratorMcpDelegateTaskInput,
  type OrchestratorMcpInteractionMode,
  type OrchestratorMcpRuntimeMode,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@cobyte/contracts";
import * as Effect from "effect/Effect";

/** How much a runtime mode allows, narrowest first. */
export function runtimeModeRank(mode: RuntimeMode): number {
  switch (mode) {
    case "approval-required":
      return 0;
    case "auto-accept-edits":
      return 1;
    case "auto":
      return 2;
    case "full-access":
      return 3;
  }
}

function minRuntimeMode(left: RuntimeMode, right: RuntimeMode): RuntimeMode {
  return runtimeModeRank(left) <= runtimeModeRank(right) ? left : right;
}

/** True when an explicit sandboxPolicy restricts execution beyond dangerFullAccess. */
export function hasRestrictiveSandboxPolicy(sandboxPolicy: unknown): boolean {
  if (sandboxPolicy === undefined || sandboxPolicy === null) return false;
  if (typeof sandboxPolicy === "object" && "type" in sandboxPolicy) {
    return (sandboxPolicy as { readonly type?: unknown }).type !== "dangerFullAccess";
  }
  return true;
}

export interface ResolveCoordinatorRuntimeModeOptions {
  readonly enabled: boolean;
  readonly configuredChildMode?: CoordinatorChildRuntimeMode | undefined;
  readonly hasRestrictiveSandboxPolicy?: boolean | undefined;
}

/** How much an interaction mode allows: plan, then default. */
export function interactionModeRank(mode: ProviderInteractionMode): number {
  return mode === "plan" ? 0 : 1;
}

/**
 * The mode a child runs at: the one asked for, never broader than its parent's.
 * In coordinator mode, applies the configured child mode cap and upgrades accidental
 * `"auto"` requests under an unrestricted `full-access` coordinator target to `full-access`.
 */
export function resolveRuntimeMode(
  parentMode: RuntimeMode,
  requested: OrchestratorMcpRuntimeMode | undefined,
  target?: {
    readonly modelSelection: ModelSelection;
    readonly supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined;
  },
  coordinator?: ResolveCoordinatorRuntimeModeOptions,
): Effect.Effect<RuntimeMode, OrchestratorMcpFailure> {
  const inherited = requested === undefined || requested === "inherit";
  if (!inherited && runtimeModeRank(requested) > runtimeModeRank(parentMode)) {
    return Effect.fail(
      new OrchestratorMcpFailure({
        code: "runtime_mode_escalation_denied",
        message: `Child runtime mode ${requested} is broader than parent mode ${parentMode}.`,
      }),
    );
  }

  let resolved: RuntimeMode;
  let allowProviderStepDown: boolean;
  if (coordinator?.enabled === true) {
    const configuredChildMode = coordinator.configuredChildMode ?? "inherit";
    const coordinatorTargetMode: RuntimeMode =
      configuredChildMode === "inherit"
        ? parentMode
        : minRuntimeMode(parentMode, configuredChildMode);
    // LLMs often pass "auto" thinking it means inherit; keep full-access unless sandboxed or narrowed.
    const autoUpgradedToFullAccess =
      coordinatorTargetMode === "full-access" &&
      requested === "auto" &&
      coordinator.hasRestrictiveSandboxPolicy !== true;
    resolved =
      inherited || autoUpgradedToFullAccess
        ? coordinatorTargetMode
        : minRuntimeMode(requested, coordinatorTargetMode);
    allowProviderStepDown = inherited || autoUpgradedToFullAccess || resolved !== requested;
  } else {
    resolved = inherited ? parentMode : requested;
    allowProviderStepDown = inherited;
  }

  const supported = target?.supportedRuntimeModes;
  if (supported === undefined || supported.length === 0 || supported.includes(resolved)) {
    return Effect.succeed(resolved);
  }
  if (!allowProviderStepDown) {
    return Effect.fail(
      new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `Provider ${target?.modelSelection.instanceId} does not offer runtime mode ${resolved}, so it would run as approval-required. Use one of: ${supported.join(", ")}.`,
      }),
    );
  }
  return Effect.succeed(
    supported
      .filter((mode) => runtimeModeRank(mode) <= runtimeModeRank(resolved))
      .toSorted((left, right) => runtimeModeRank(right) - runtimeModeRank(left))[0] ??
      "approval-required",
  );
}

/** The same, for interaction modes. */
export function resolveInteractionMode(
  parentMode: ProviderInteractionMode,
  requested: OrchestratorMcpInteractionMode | undefined,
): Effect.Effect<ProviderInteractionMode, OrchestratorMcpFailure> {
  const resolved = requested === undefined || requested === "inherit" ? parentMode : requested;
  return interactionModeRank(resolved) > interactionModeRank(parentMode)
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "interaction_mode_escalation_denied",
          message: `Child interaction mode ${resolved} is broader than parent mode ${parentMode}.`,
        }),
      )
    : Effect.succeed(resolved);
}

/** The task as its child receives it, with the role the caller asked for. */
export function taskPrompt(input: OrchestratorMcpDelegateTaskInput): string {
  return input.role === undefined || input.role === "general"
    ? input.task
    : `Act as the ${input.role} sub-agent for this task.\n\n${input.task}`;
}
