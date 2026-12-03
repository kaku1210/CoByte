import {
  MAX_EXTERNAL_COMPACTION_MID_TURN_BREAK_TOKENS,
  MAX_EXTERNAL_COMPACTION_MID_TURN_MAX_TOOL_CALLS,
  MAX_EXTERNAL_COMPACTION_RAW_TOOL_RECENT_TURNS,
  MAX_EXTERNAL_COMPACTION_SUMMARY_MAX_TOKENS,
  MAX_EXTERNAL_COMPACTION_TRIGGER_TOKENS,
  MIN_EXTERNAL_COMPACTION_MID_TURN_BREAK_TOKENS,
  MIN_EXTERNAL_COMPACTION_MID_TURN_MAX_TOOL_CALLS,
  MIN_EXTERNAL_COMPACTION_RAW_TOOL_RECENT_TURNS,
  MIN_EXTERNAL_COMPACTION_SUMMARY_MAX_TOKENS,
  MIN_EXTERNAL_COMPACTION_TRIGGER_TOKENS,
  type ModelSelection,
  type ProviderExternalCompactionSettings,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  type ProviderOptionSelection,
  type ServerProvider,
  type UnifiedSettings,
} from "@cobyte/contracts";
import {
  readProviderExternalCompactionSettings,
  withDefaultExternalCompactionReasoningOption,
} from "@cobyte/shared/externalCompaction";
import {
  createModelSelection,
  readCustomModelEntries,
  resolveSelectableModel,
} from "@cobyte/shared/model";

import type { ProviderInstanceEntry } from "../../providerInstances";

export type ExternalCompactionIntegerBounds = {
  readonly min: number;
  readonly max: number;
};

export const EXTERNAL_COMPACTION_TRIGGER_BOUNDS: ExternalCompactionIntegerBounds = {
  min: MIN_EXTERNAL_COMPACTION_TRIGGER_TOKENS,
  max: MAX_EXTERNAL_COMPACTION_TRIGGER_TOKENS,
};

export const EXTERNAL_COMPACTION_RAW_TOOL_TURNS_BOUNDS: ExternalCompactionIntegerBounds = {
  min: MIN_EXTERNAL_COMPACTION_RAW_TOOL_RECENT_TURNS,
  max: MAX_EXTERNAL_COMPACTION_RAW_TOOL_RECENT_TURNS,
};

export const EXTERNAL_COMPACTION_SUMMARY_BUDGET_BOUNDS: ExternalCompactionIntegerBounds = {
  min: MIN_EXTERNAL_COMPACTION_SUMMARY_MAX_TOKENS,
  max: MAX_EXTERNAL_COMPACTION_SUMMARY_MAX_TOKENS,
};

export const EXTERNAL_COMPACTION_MID_TURN_BREAK_BOUNDS: ExternalCompactionIntegerBounds = {
  min: MIN_EXTERNAL_COMPACTION_MID_TURN_BREAK_TOKENS,
  max: MAX_EXTERNAL_COMPACTION_MID_TURN_BREAK_TOKENS,
};

export const EXTERNAL_COMPACTION_MID_TURN_MAX_TOOL_CALLS_BOUNDS: ExternalCompactionIntegerBounds = {
  min: MIN_EXTERNAL_COMPACTION_MID_TURN_MAX_TOOL_CALLS,
  max: MAX_EXTERNAL_COMPACTION_MID_TURN_MAX_TOOL_CALLS,
};

export function parseExternalCompactionInteger(
  raw: string,
  bounds: ExternalCompactionIntegerBounds,
): { readonly ok: true; readonly value: number } | { readonly ok: false } {
  const normalized = raw.replace(/[,\s_]+/gu, "").trim();
  if (!/^\d+$/u.test(normalized)) {
    return { ok: false };
  }
  const value = Number(normalized);
  if (!Number.isSafeInteger(value) || value < bounds.min || value > bounds.max) {
    return { ok: false };
  }
  return { ok: true, value };
}

export function parseOptionalExternalCompactionInteger(
  raw: string,
  bounds: ExternalCompactionIntegerBounds,
): { readonly ok: true; readonly value: number | null } | { readonly ok: false } {
  if (raw.trim().length === 0) {
    return { ok: true, value: null };
  }
  return parseExternalCompactionInteger(raw, bounds);
}

export function buildExternalCompactionSettingsUpdate(
  instance: Pick<ProviderInstanceConfig, "externalCompaction"> | undefined,
  patch: Partial<ProviderExternalCompactionSettings>,
): ProviderExternalCompactionSettings {
  const current = readProviderExternalCompactionSettings(instance);
  return {
    enabled: patch.enabled ?? current.enabled,
    triggerContextTokens: patch.triggerContextTokens ?? current.triggerContextTokens,
    rawToolOutputRecentTurns: patch.rawToolOutputRecentTurns ?? current.rawToolOutputRecentTurns,
    modelSelection:
      patch.modelSelection !== undefined ? patch.modelSelection : current.modelSelection,
    summaryMaxTokens: patch.summaryMaxTokens ?? current.summaryMaxTokens,
    midTurnBreakContextTokens:
      patch.midTurnBreakContextTokens !== undefined
        ? patch.midTurnBreakContextTokens
        : current.midTurnBreakContextTokens,
    midTurnMaxToolCalls:
      patch.midTurnMaxToolCalls !== undefined
        ? patch.midTurnMaxToolCalls
        : current.midTurnMaxToolCalls,
    midTurnMaxAutoContinuations:
      patch.midTurnMaxAutoContinuations ?? current.midTurnMaxAutoContinuations,
  };
}

export type ExternalCompactionTargetStatus =
  | { readonly status: "disabled" }
  | { readonly status: "missing_model" }
  | {
      readonly status: "unavailable";
      readonly reason: "not_found" | "disabled" | "unavailable" | "unsupported";
    }
  | { readonly status: "same_channel_warning" }
  | { readonly status: "ready" };

/**
 * Evaluates whether the selected external compaction target is valid and ready for text
 * generation without ever recommending silent fallback back to the primary provider channel.
 */
export function evaluateExternalCompactionTargetStatus(input: {
  readonly enabled: boolean;
  readonly modelSelection: ModelSelection | null;
  readonly currentInstanceId: ProviderInstanceId;
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings?: Pick<UnifiedSettings, "providerInstances" | "textGenerators"> | undefined;
}): ExternalCompactionTargetStatus {
  if (!input.enabled) {
    return { status: "disabled" };
  }
  const selection = input.modelSelection;
  if (selection === null || selection.model.trim().length === 0) {
    return { status: "missing_model" };
  }
  const entry = input.entries.find((candidate) => candidate.instanceId === selection.instanceId);
  if (!entry) {
    return { status: "unavailable", reason: "not_found" };
  }
  if (!entry.enabled) {
    return { status: "unavailable", reason: "disabled" };
  }
  if (!entry.isAvailable) {
    return { status: "unavailable", reason: "unavailable" };
  }
  const provider = input.providers.find(
    (candidate) => candidate.instanceId === selection.instanceId,
  );
  if (provider?.supportsTextGeneration === false) {
    return { status: "unavailable", reason: "unsupported" };
  }
  const isTextGenerator =
    input.settings !== undefined &&
    Object.hasOwn(input.settings.textGenerators, selection.instanceId);
  const instanceConfig = input.settings?.providerInstances[selection.instanceId]?.config;
  const isConfiguredCustomModel =
    instanceConfig !== null &&
    typeof instanceConfig === "object" &&
    "customModels" in instanceConfig &&
    readCustomModelEntries(
      (instanceConfig as { readonly customModels?: unknown }).customModels,
    ).some((customModel) => customModel.slug === selection.model);
  const matchedModel =
    entry.models.find((model) => model.slug === selection.model) ??
    provider?.models.find((model) => model.slug === selection.model);
  if (!isTextGenerator && matchedModel === undefined && !isConfiguredCustomModel) {
    return { status: "unavailable", reason: "not_found" };
  }
  if (matchedModel?.supportsTextGeneration === false) {
    return { status: "unavailable", reason: "unsupported" };
  }
  if (selection.instanceId === input.currentInstanceId) {
    return { status: "same_channel_warning" };
  }
  return { status: "ready" };
}

/**
 * Picks an initial picker anchor when no external compaction model has been saved yet.
 * Prefers a ready text-generation target on a different instance than the current provider.
 */
export function pickInitialExternalCompactionAnchor(input: {
  readonly currentInstanceId: ProviderInstanceId;
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
  readonly defaultTextGenerationSelection?: ModelSelection | null;
}): ModelSelection | null {
  const readyEntries = input.entries.filter(
    (entry) => entry.enabled && entry.isAvailable && entry.models.length > 0,
  );
  const preferredDefault = input.defaultTextGenerationSelection;
  if (
    preferredDefault &&
    preferredDefault.instanceId !== input.currentInstanceId &&
    readyEntries.some((entry) => entry.instanceId === preferredDefault.instanceId)
  ) {
    return preferredDefault;
  }
  const alternateEntry =
    readyEntries.find((entry) => entry.instanceId !== input.currentInstanceId) ?? readyEntries[0];
  if (!alternateEntry) {
    return null;
  }
  const firstModel =
    alternateEntry.models.find((model) => model.supportsTextGeneration !== false) ??
    alternateEntry.models[0];
  if (!firstModel) {
    return null;
  }
  return createModelSelection(alternateEntry.instanceId, firstModel.slug);
}

function findEntryModelOptionDescriptors(
  entry: Pick<ProviderInstanceEntry, "driverKind" | "models">,
  model: string,
) {
  const resolvedSlug = resolveSelectableModel(entry.driverKind, model, entry.models);
  const matched =
    entry.models.find((candidate) => candidate.slug === model) ??
    entry.models.find((candidate) => candidate.slug === resolvedSlug);
  return matched?.capabilities?.optionDescriptors;
}

/**
 * Returns whether the summarizer model's strength / trait controls can be edited alongside the
 * model picker (excludes missing, unavailable, disabled, and plain text-generator targets).
 */
export function canConfigureExternalCompactionModelTraits(input: {
  readonly selection: ModelSelection | null;
  readonly targetStatus: ExternalCompactionTargetStatus;
  readonly entry: Pick<ProviderInstanceEntry, "enabled" | "isAvailable"> | undefined;
  readonly settings: Pick<UnifiedSettings, "textGenerators">;
}): boolean {
  if (input.selection === null || input.entry === undefined) {
    return false;
  }
  if (!input.entry.enabled || !input.entry.isAvailable) {
    return false;
  }
  if (Object.hasOwn(input.settings.textGenerators, input.selection.instanceId)) {
    return false;
  }
  return (
    input.targetStatus.status === "ready" || input.targetStatus.status === "same_channel_warning"
  );
}

/**
 * Computes the effective options shown in the summarizer model's strength picker so legacy
 * selections with omitted reasoning options reflect the runtime lightweight default.
 */
export function resolveExternalCompactionEffectiveModelOptions(input: {
  readonly selection: ModelSelection;
  readonly entry: Pick<ProviderInstanceEntry, "driverKind" | "models"> | undefined;
  readonly isTextGenerator: boolean;
}): ReadonlyArray<ProviderOptionSelection> | undefined {
  if (input.isTextGenerator || input.entry === undefined) {
    return input.selection.options;
  }
  return withDefaultExternalCompactionReasoningOption(input.selection, {
    driverKind: input.entry.driverKind,
    optionDescriptors: findEntryModelOptionDescriptors(input.entry, input.selection.model),
  }).options;
}

/**
 * Builds the persisted `ModelSelection` when picking a summarizer model: preserves saved options
 * if the same target is re-selected, and seeds lightweight reasoning defaults for newly picked
 * provider models.
 */
export function pickExternalCompactionModelSelection(input: {
  readonly current: ModelSelection | null;
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
  readonly entries: ReadonlyArray<
    Pick<ProviderInstanceEntry, "instanceId" | "driverKind" | "models">
  >;
  readonly settings: Pick<UnifiedSettings, "textGenerators">;
}): ModelSelection {
  if (input.current?.instanceId === input.instanceId && input.current.model === input.model) {
    return input.current;
  }
  const base = createModelSelection(input.instanceId, input.model);
  if (Object.hasOwn(input.settings.textGenerators, input.instanceId)) {
    return base;
  }
  const entry = input.entries.find((candidate) => candidate.instanceId === input.instanceId);
  if (entry === undefined) {
    return base;
  }
  return withDefaultExternalCompactionReasoningOption(base, {
    driverKind: entry.driverKind,
    optionDescriptors: findEntryModelOptionDescriptors(entry, input.model),
  });
}
