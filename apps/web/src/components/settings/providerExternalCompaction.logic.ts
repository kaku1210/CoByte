import {
  MAX_EXTERNAL_COMPACTION_RAW_TOOL_RECENT_TURNS,
  MAX_EXTERNAL_COMPACTION_SUMMARY_MAX_TOKENS,
  MAX_EXTERNAL_COMPACTION_TRIGGER_TOKENS,
  MIN_EXTERNAL_COMPACTION_RAW_TOOL_RECENT_TURNS,
  MIN_EXTERNAL_COMPACTION_SUMMARY_MAX_TOKENS,
  MIN_EXTERNAL_COMPACTION_TRIGGER_TOKENS,
  type ModelSelection,
  type ProviderExternalCompactionSettings,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  type ServerProvider,
  type UnifiedSettings,
} from "@cobyte/contracts";
import { readProviderExternalCompactionSettings } from "@cobyte/shared/externalCompaction";
import { createModelSelection, readCustomModelEntries } from "@cobyte/shared/model";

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
