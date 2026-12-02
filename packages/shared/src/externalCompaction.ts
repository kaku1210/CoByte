import {
  DEFAULT_PROVIDER_EXTERNAL_COMPACTION_SETTINGS,
  type CoordinatorRoleTemplateId,
  type ProviderExternalCompactionSettings,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  type ServerSettings,
  type ThreadCoordinatorMode,
} from "@cobyte/contracts";
import { resolveCoordinatorRoleTemplate } from "./coordinator.ts";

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
