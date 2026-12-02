import {
  DEFAULT_PROVIDER_EXTERNAL_COMPACTION_SETTINGS,
  DEFAULT_TEXT_GENERATION_REASONING_EFFORT,
  type CoordinatorRoleTemplateId,
  type ModelSelection,
  type ProviderExternalCompactionSettings,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
  type ServerSettings,
  type ThreadCoordinatorMode,
} from "@cobyte/contracts";
import { resolveCoordinatorRoleTemplate } from "./coordinator.ts";

export const EXTERNAL_COMPACTION_REASONING_OPTION_IDS: ReadonlySet<string> = new Set([
  "thought_level",
  "thinking_level",
  "reasoningEffort",
  "effort",
]);

const LIGHTWEIGHT_THINKING_CANDIDATES = [
  DEFAULT_TEXT_GENERATION_REASONING_EFFORT,
  "minimal",
  "none",
] as const;

function defaultReasoningOptionIdForDriver(driverKind: string | undefined): string | undefined {
  switch (driverKind) {
    case "antigravity":
      return "thought_level";
    case "codex":
      return "reasoningEffort";
    case "claudeAgent":
      return "effort";
    default:
      return undefined;
  }
}

/**
 * Injects a lightweight reasoning/thinking default (`"low"`) for external compaction summaries
 * when the user has not explicitly configured a reasoning option on `modelSelection`.
 * Preserves any explicit user thinking/reasoning option verbatim.
 */
export function withDefaultExternalCompactionReasoningOption(
  selection: ModelSelection,
  input?: {
    readonly driverKind?: string | undefined;
    readonly optionDescriptors?: ReadonlyArray<ProviderOptionDescriptor> | undefined;
  },
): ModelSelection {
  const existingOptions = selection.options ?? [];
  const reasoningDescriptor = input?.optionDescriptors?.find(
    (descriptor) =>
      descriptor.type === "select" &&
      (descriptor.role === "reasoning" ||
        EXTERNAL_COMPACTION_REASONING_OPTION_IDS.has(descriptor.id)),
  );
  const hasExplicitReasoningOption = existingOptions.some(
    (option) =>
      EXTERNAL_COMPACTION_REASONING_OPTION_IDS.has(option.id) ||
      (reasoningDescriptor !== undefined && option.id === reasoningDescriptor.id),
  );
  if (hasExplicitReasoningOption) {
    return selection;
  }

  let defaultOption: ProviderOptionSelection | undefined;
  if (reasoningDescriptor !== undefined && reasoningDescriptor.type === "select") {
    const supportedValue =
      reasoningDescriptor.options.length === 0
        ? DEFAULT_TEXT_GENERATION_REASONING_EFFORT
        : LIGHTWEIGHT_THINKING_CANDIDATES.find((candidate) =>
            reasoningDescriptor.options.some((opt) => opt.id === candidate),
          );
    if (supportedValue !== undefined) {
      defaultOption = { id: reasoningDescriptor.id, value: supportedValue };
    }
  } else if (input?.optionDescriptors === undefined) {
    const optionId = defaultReasoningOptionIdForDriver(input?.driverKind);
    if (optionId !== undefined) {
      defaultOption = { id: optionId, value: DEFAULT_TEXT_GENERATION_REASONING_EFFORT };
    }
  }

  if (defaultOption === undefined) {
    return selection;
  }
  return {
    ...selection,
    options: [...existingOptions, defaultOption],
  };
}

export type ExternalCompactionSettingsSlice = Pick<
  ServerSettings,
  "providerInstances" | "coordinatorRoleTemplates" | "defaultCoordinatorRoleTemplateId"
>;

export interface ResolvedExternalCompactionPolicy extends ProviderExternalCompactionSettings {
  readonly triggerSource: "provider_instance" | "coordinator_template";
  readonly providerTriggerContextTokens: number;
  readonly templateTriggerOverrideTokens: number | null;
}

/** Reads a provider instance's normalized external compaction settings with defaults. */
export function readProviderExternalCompactionSettings(
  instance: Pick<ProviderInstanceConfig, "externalCompaction"> | undefined,
): ProviderExternalCompactionSettings {
  const configured = instance?.externalCompaction;
  if (configured === undefined) {
    return DEFAULT_PROVIDER_EXTERNAL_COMPACTION_SETTINGS;
  }
  return {
    enabled: configured.enabled,
    triggerContextTokens: configured.triggerContextTokens,
    rawToolOutputRecentTurns: configured.rawToolOutputRecentTurns,
    modelSelection: configured.modelSelection,
    summaryMaxTokens: configured.summaryMaxTokens,
  };
}

/**
 * Resolves the effective external automatic compaction policy for a provider instance,
 * applying an optional `CoordinatorRoleTemplate.externalCompactionTriggerTokens` override
 * when coordinator mode is active on the thread.
 */
export function resolveExternalCompactionPolicy(input: {
  readonly settings: ExternalCompactionSettingsSlice;
  readonly instanceId: ProviderInstanceId;
  readonly coordinatorMode?:
    | Pick<ThreadCoordinatorMode, "enabled" | "templateId">
    | null
    | undefined;
  readonly templateId?: CoordinatorRoleTemplateId | null | undefined;
}): ResolvedExternalCompactionPolicy {
  const instance = Object.hasOwn(input.settings.providerInstances, input.instanceId)
    ? input.settings.providerInstances[input.instanceId]
    : undefined;
  const base = readProviderExternalCompactionSettings(instance);
  const templateId =
    input.templateId ??
    (input.coordinatorMode?.enabled === true ? input.coordinatorMode.templateId : null);
  const templateOverride =
    templateId !== null && templateId !== undefined
      ? (resolveCoordinatorRoleTemplate(input.settings, templateId).template
          .externalCompactionTriggerTokens ?? null)
      : null;

  if (templateOverride !== null) {
    return {
      ...base,
      triggerContextTokens: templateOverride,
      triggerSource: "coordinator_template",
      providerTriggerContextTokens: base.triggerContextTokens,
      templateTriggerOverrideTokens: templateOverride,
    };
  }

  return {
    ...base,
    triggerSource: "provider_instance",
    providerTriggerContextTokens: base.triggerContextTokens,
    templateTriggerOverrideTokens: null,
  };
}
