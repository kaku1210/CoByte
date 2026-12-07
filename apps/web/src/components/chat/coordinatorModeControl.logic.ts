import {
  isReasoningSelect,
  selectableProviderOptionChoices,
} from "@cobyte/client-runtime/model-traits";
import {
  REASONING_EFFORT_OPTION_IDS,
  readSelectedEffortValue,
} from "@cobyte/client-runtime/state/thread-execution";
import {
  isCoordinatorEligibleThread,
  isLegacyThreadCoordinatorMode,
  isSubCoordinatorEligibleThread,
  normalizeCoordinatorStrategy,
  ProviderInstanceId,
  resolveThreadCoordinatorStrategy,
  SELECTABLE_COORDINATOR_STRATEGIES,
  type CoordinatorChildRuntimeMode,
  type CoordinatorConditionalRoute,
  type CoordinatorDelegationStrategy,
  type CoordinatorExecutionRoute,
  type CoordinatorReviewMode,
  type CoordinatorReviewRecord,
  type CoordinatorReviewSettings,
  type CoordinatorRoleTemplate,
  type CoordinatorRoleTemplateId,
  type CoordinatorSceneMode,
  type CoordinatorStrategy,
  type CoordinatorSwitchReceipt,
  type CoordinatorTier,
  type CoordinatorTierModelOverrides,
  type CoordinatorTierResolutionSource,
  type ModelSelection,
  type OrchestrationV2AppThreadLineage,
  type OrchestrationV2DelegatedFrom,
  type ProjectId,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
  type ResolvedCoordinatorConfiguration,
  type ResolvedCoordinatorTierModel,
  type RuntimeMode,
  type SelectableCoordinatorStrategy,
  type ServerProvider,
  type ServerProviderModel,
  type ThreadCoordinatorMode,
} from "@cobyte/contracts";
import {
  hasCoordinatorSessionTemplateModifications,
  listSelectableCoordinatorProviderModels,
  normalizeCoordinatorTierModelOverrides,
  resetCoordinatorSessionOverrides,
  resolveCoordinatorModels,
  resolveCoordinatorRoleTemplates,
  resolveEffectiveCoordinatorChildRuntimeMode,
  resolveEffectiveCoordinatorReviewSettings,
  type CoordinatorResolutionSettingsSlice,
  type CoordinatorSelectableProviderGroup,
} from "@cobyte/shared/coordinator";
import {
  createModelSelection,
  getProviderOptionCurrentValue,
  getProviderOptionDescriptors,
} from "@cobyte/shared/model";

export const COORDINATOR_TIERS: ReadonlyArray<CoordinatorTier> = ["L0", "L1", "L2"];

export type CoordinatorOverridableTier = CoordinatorTier;

/** True when collaboration mode owns model selection and the outer composer model picker must be frozen. */
export function isCollaborationModelPickerFrozen(
  coordinatorMode: ThreadCoordinatorMode | null | undefined,
): boolean {
  return (
    coordinatorMode?.enabled === true && resolveThreadCoordinatorStrategy(coordinatorMode) !== "off"
  );
}

export const COORDINATOR_CHILD_RUNTIME_MODES: ReadonlyArray<CoordinatorChildRuntimeMode> = [
  "inherit",
  "full-access",
  "auto",
  "auto-accept-edits",
  "approval-required",
];

/** Permission rank matching server `runtimeModeRank` (`approval-required < auto-accept-edits < auto < full-access`). */
function coordinatorRuntimeModeRank(mode: RuntimeMode): number {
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

export function isCoordinatorChildRuntimeModeAllowed(
  childMode: CoordinatorChildRuntimeMode,
  parentRuntimeMode: RuntimeMode | null | undefined,
): boolean {
  if (childMode === "inherit" || parentRuntimeMode == null) {
    return true;
  }
  return coordinatorRuntimeModeRank(childMode) <= coordinatorRuntimeModeRank(parentRuntimeMode);
}

type SelectOptionDescriptor = Extract<ProviderOptionDescriptor, { type: "select" }>;

export interface CoordinatorTierEffortControl {
  readonly descriptor: SelectOptionDescriptor;
  readonly choices: ReadonlyArray<SelectOptionDescriptor["options"][number]>;
  readonly currentValue: string;
  readonly currentLabel: string;
}

const PRIMARY_EFFORT_OPTION_PRIORITY: ReadonlyArray<string> = [
  "effort",
  "thought_level",
  "reasoningEffort",
  ...REASONING_EFFORT_OPTION_IDS.filter(
    (id) => id !== "effort" && id !== "thought_level" && id !== "reasoningEffort",
  ),
];

function findCoordinatorProviderModel(
  selection: Pick<ModelSelection, "instanceId" | "model"> | null | undefined,
  providers: ReadonlyArray<ServerProvider>,
): { readonly provider: ServerProvider; readonly model: ServerProviderModel } | null {
  if (!selection) return null;
  const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
  if (!provider) return null;
  const exact = provider.models.find(
    (candidate) =>
      candidate.slug === selection.model || candidate.aliases?.includes(selection.model),
  );
  if (exact) return { provider, model: exact };
  const lowered = selection.model.toLowerCase();
  const ciMatch = provider.models.find(
    (candidate) =>
      candidate.slug.toLowerCase() === lowered ||
      candidate.aliases?.some((alias) => alias.toLowerCase() === lowered),
  );
  return ciMatch ? { provider, model: ciMatch } : null;
}

function findPrimaryReasoningSelectDescriptor(
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
): SelectOptionDescriptor | null {
  const selectDescriptors = descriptors.filter(
    (descriptor): descriptor is SelectOptionDescriptor => descriptor.type === "select",
  );
  const byRole = selectDescriptors.find((descriptor) => descriptor.role === "reasoning");
  if (byRole) return byRole;
  for (const id of PRIMARY_EFFORT_OPTION_PRIORITY) {
    const matched = selectDescriptors.find((descriptor) => descriptor.id === id);
    if (matched) return matched;
  }
  return selectDescriptors.find(isReasoningSelect) ?? null;
}

/**
 * Resolves the primary reasoning/effort select control (`effort`, `thought_level`, `reasoningEffort`,
 * etc.) for a resolved coordinator tier model when it exposes at least 2 selectable choices.
 */
export function resolveCoordinatorModelEffortControl(
  selection: ModelSelection | null | undefined,
  providers: ReadonlyArray<ServerProvider>,
): CoordinatorTierEffortControl | null {
  if (!selection) return null;
  const found = findCoordinatorProviderModel(selection, providers);
  const rawDescriptors = found?.model.capabilities?.optionDescriptors;
  if (!found || !rawDescriptors || rawDescriptors.length === 0) {
    return null;
  }
  const descriptors = getProviderOptionDescriptors({
    caps: found.model.capabilities!,
    selections: selection.options,
  });
  const descriptor = findPrimaryReasoningSelectDescriptor(descriptors);
  if (!descriptor) return null;
  const choices = selectableProviderOptionChoices(descriptor);
  if (choices.length < 2) return null;
  const rawCurrent = getProviderOptionCurrentValue(descriptor, selection);
  const currentChoice =
    (typeof rawCurrent === "string"
      ? choices.find((choice) => choice.id === rawCurrent)
      : undefined) ??
    choices.find((choice) => choice.isDefault) ??
    choices[0]!;
  return {
    descriptor,
    choices,
    currentValue: currentChoice.id,
    currentLabel: currentChoice.label,
  };
}

/** Updates a model selection's reasoning/effort option while preserving all other options. */
export function updateModelSelectionEffort(
  selection: ModelSelection,
  providers: ReadonlyArray<ServerProvider>,
  nextEffortValue: string,
): ModelSelection {
  const control = resolveCoordinatorModelEffortControl(selection, providers);
  if (!control || !control.choices.some((choice) => choice.id === nextEffortValue)) {
    return selection;
  }
  const existingOptions = selection.options ?? [];
  const nextOptions: Array<ProviderOptionSelection> = existingOptions.some(
    (option) => option.id === control.descriptor.id,
  )
    ? existingOptions.map((option) =>
        option.id === control.descriptor.id
          ? { id: control.descriptor.id, value: nextEffortValue }
          : { ...option },
      )
    : [
        ...existingOptions.map((option) => ({ ...option })),
        { id: control.descriptor.id, value: nextEffortValue },
      ];
  return createModelSelection(selection.instanceId, selection.model, nextOptions);
}

/**
 * Builds the next `ModelSelection` for a tier model change, preserving compatible option values
 * (including equivalent reasoning effort across providers) or falling back to target defaults.
 */
export function buildCoordinatorTierModelSelection(input: {
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
  readonly previousSelection: ModelSelection | null | undefined;
  readonly providers: ReadonlyArray<ServerProvider>;
}): ModelSelection {
  const { instanceId, model, previousSelection, providers } = input;
  const prevOptions = previousSelection?.options;
  const targetFound = findCoordinatorProviderModel({ instanceId, model }, providers);
  const targetDescriptors = targetFound?.model.capabilities?.optionDescriptors ?? [];

  if (!prevOptions || prevOptions.length === 0) {
    return createModelSelection(instanceId, model);
  }

  const sameModel =
    previousSelection.instanceId === instanceId && previousSelection.model === model;
  if (sameModel && targetDescriptors.length === 0) {
    return createModelSelection(instanceId, model, prevOptions);
  }

  if (targetDescriptors.length === 0) {
    return createModelSelection(instanceId, model);
  }

  const preserved: Array<ProviderOptionSelection> = [];
  const preservedIds = new Set<string>();
  for (const descriptor of targetDescriptors) {
    const prev = prevOptions.find((option) => option.id === descriptor.id);
    if (!prev) continue;
    if (descriptor.type === "boolean") {
      if (typeof prev.value === "boolean") {
        preserved.push({ id: descriptor.id, value: prev.value });
        preservedIds.add(descriptor.id);
      }
      continue;
    }
    if (typeof prev.value === "string") {
      const choices = selectableProviderOptionChoices(descriptor);
      if (choices.length === 0 || choices.some((choice) => choice.id === prev.value)) {
        preserved.push({ id: descriptor.id, value: prev.value });
        preservedIds.add(descriptor.id);
      }
    }
  }

  const targetEffortDescriptor = findPrimaryReasoningSelectDescriptor(targetDescriptors);
  if (targetEffortDescriptor && !preservedIds.has(targetEffortDescriptor.id)) {
    const prevFound = findCoordinatorProviderModel(previousSelection, providers);
    const prevEffort = readSelectedEffortValue(
      previousSelection,
      prevFound?.model.capabilities?.optionDescriptors ?? [],
    );
    if (
      prevEffort !== null &&
      selectableProviderOptionChoices(targetEffortDescriptor).some(
        (choice) => choice.id === prevEffort,
      )
    ) {
      preserved.push({ id: targetEffortDescriptor.id, value: prevEffort });
    }
  }

  return createModelSelection(instanceId, model, preserved);
}

/**
 * Resolves the effective L0 selection to display/edit: when the thread's live resident main model
 * matches the resolved L0 model, prefer its live `options` so per-thread L0 effort edits reflect
 * immediately even when the active template pins L0 with default options.
 */
export function resolveEffectiveCoordinatorL0Selection(input: {
  readonly resolvedL0Selection: ModelSelection | null;
  readonly residentMainModelSelection: ModelSelection | null;
}): ModelSelection | null {
  const { resolvedL0Selection, residentMainModelSelection } = input;
  if (resolvedL0Selection === null) return null;
  if (
    residentMainModelSelection !== null &&
    residentMainModelSelection.instanceId === resolvedL0Selection.instanceId &&
    residentMainModelSelection.model === resolvedL0Selection.model
  ) {
    return residentMainModelSelection;
  }
  return resolvedL0Selection;
}

/**
 * Resolves the available L0 model selection (including options) that switching to `templateId`
 * should sync into the thread/draft root model selection, or `null` when the template leaves L0
 * unpinned or its pinned L0 model is currently unavailable.
 */
export function resolveCoordinatorTemplateL0SyncTarget(input: {
  readonly settings: CoordinatorResolutionSettingsSlice;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly projectId: ProjectId | null;
  readonly templateId: CoordinatorRoleTemplateId;
  readonly reviewSettings?: CoordinatorReviewSettings | undefined;
}): ModelSelection | null {
  const resolved = resolveCoordinatorModels({
    settings: input.settings,
    providers: input.providers,
    projectId: input.projectId,
    templateId: input.templateId,
    allowReviewOnly: false,
    extraReviewOnlyInstanceIds: new Set(input.reviewSettings?.reviewOnlyInstanceIds ?? []),
  });
  if (
    resolved.template.tierModels.L0 === null ||
    resolved.tiers.L0.source !== "template_configured" ||
    resolved.tiers.L0.modelSelection === null
  ) {
    return null;
  }
  return resolved.tiers.L0.modelSelection;
}

/**
 * Resolves the available pinned L0 model selection (including options) that Collaboration mode
 * should sync into the thread/draft root model selection while the outer model picker is locked.
 * Returns `null` when L0 follows `root_thread` or its pinned model is unavailable.
 */
export function resolveCollaborationPinnedL0SyncTarget(input: {
  readonly settings: CoordinatorResolutionSettingsSlice;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly projectId: ProjectId | null;
  readonly coordinatorMode?: ThreadCoordinatorMode | null | undefined;
  readonly templateId?: CoordinatorRoleTemplateId | undefined;
  readonly tierModelOverrides?: CoordinatorTierModelOverrides | null | undefined;
  readonly reviewSettings?: CoordinatorReviewSettings | undefined;
}): ModelSelection | null {
  const preResolvedReviewOnlyIds = new Set(
    input.reviewSettings?.reviewOnlyInstanceIds ??
      input.coordinatorMode?.reviewSettings?.reviewOnlyInstanceIds ??
      input.settings.coordinatorReviewDefaults?.reviewOnlyInstanceIds ??
      [],
  );
  const resolved = resolveCoordinatorModels({
    settings: input.settings,
    providers: input.providers,
    projectId: input.projectId,
    coordinatorMode: input.coordinatorMode,
    ...(input.templateId !== undefined ? { templateId: input.templateId } : {}),
    ...(input.tierModelOverrides !== undefined
      ? { tierModelOverrides: input.tierModelOverrides }
      : {}),
    allowReviewOnly: false,
    extraReviewOnlyInstanceIds: preResolvedReviewOnlyIds,
  });
  const l0 = resolved.tiers.L0;
  if (
    (l0.source !== "thread_override" && l0.source !== "template_configured") ||
    l0.modelSelection === null
  ) {
    return null;
  }
  return l0.modelSelection;
}

export const COORDINATOR_TIER_OPTION_TEMPLATE = "__template__";
export const COORDINATOR_TIER_OPTION_FOLLOW = "__follow__";
export const COORDINATOR_OPTION_AUTO = "__auto__";
export const COORDINATOR_OPTION_NONE = "__none__";
const COORDINATOR_TIER_OPTION_MODEL_PREFIX = "model:";

export function encodeCoordinatorTierModelOption(
  instanceId: ProviderInstanceId,
  model: string,
): string {
  return `${COORDINATOR_TIER_OPTION_MODEL_PREFIX}${JSON.stringify([instanceId, model])}`;
}

export function decodeCoordinatorTierOption(
  value: string,
):
  | { readonly kind: "template" }
  | { readonly kind: "follow" }
  | { readonly kind: "model"; readonly selection: ModelSelection }
  | null {
  if (value === COORDINATOR_TIER_OPTION_TEMPLATE) {
    return { kind: "template" };
  }
  if (value === COORDINATOR_TIER_OPTION_FOLLOW) {
    return { kind: "follow" };
  }
  if (!value.startsWith(COORDINATOR_TIER_OPTION_MODEL_PREFIX)) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(value.slice(COORDINATOR_TIER_OPTION_MODEL_PREFIX.length));
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === "string" &&
      parsed[0].length > 0 &&
      typeof parsed[1] === "string" &&
      parsed[1].length > 0
    ) {
      return {
        kind: "model",
        selection: createModelSelection(ProviderInstanceId.make(parsed[0]), parsed[1]),
      };
    }
  } catch {
    return null;
  }
  return null;
}

export function isCoordinatorOverridableTier(
  tier: CoordinatorTier,
): tier is CoordinatorOverridableTier {
  return tier === "L0" || tier === "L1" || tier === "L2";
}

export function resolveCoordinatorTierSelectValue(input: {
  readonly tier?: CoordinatorTier | undefined;
  readonly templateTierModel: ModelSelection | null;
  readonly overrideValue: ModelSelection | null | undefined;
  readonly resolved: ResolvedCoordinatorTierModel;
  readonly effectiveSelection?: ModelSelection | null | undefined;
}): string {
  if (input.overrideValue === undefined) {
    if (input.tier === "L0" && input.templateTierModel === null) {
      const active = input.effectiveSelection ?? input.resolved.modelSelection;
      return active !== null
        ? encodeCoordinatorTierModelOption(active.instanceId, active.model)
        : COORDINATOR_TIER_OPTION_TEMPLATE;
    }
    return COORDINATOR_TIER_OPTION_TEMPLATE;
  }
  if (input.overrideValue === null) {
    if (input.tier === "L0" && input.templateTierModel === null) {
      const active = input.effectiveSelection ?? input.resolved.modelSelection;
      return active !== null
        ? encodeCoordinatorTierModelOption(active.instanceId, active.model)
        : COORDINATOR_TIER_OPTION_TEMPLATE;
    }
    return input.templateTierModel === null
      ? COORDINATOR_TIER_OPTION_TEMPLATE
      : COORDINATOR_TIER_OPTION_FOLLOW;
  }
  const active = input.resolved.modelSelection ?? input.overrideValue;
  return encodeCoordinatorTierModelOption(active.instanceId, active.model);
}

export const COORDINATOR_STRATEGIES: ReadonlyArray<SelectableCoordinatorStrategy> =
  SELECTABLE_COORDINATOR_STRATEGIES;

export const COORDINATOR_REVIEW_MODES: ReadonlyArray<CoordinatorReviewMode> = [
  "auto",
  "off",
  "single_turn",
  "deep",
];

function extractEditableCoordinatorPreferences(
  currentMode: ThreadCoordinatorMode | null | undefined,
): Partial<ThreadCoordinatorMode> {
  if (!currentMode) return {};
  return {
    ...(currentMode.scope === undefined ? {} : { scope: currentMode.scope }),
    ...(currentMode.childRuntimeMode === undefined
      ? {}
      : { childRuntimeMode: currentMode.childRuntimeMode }),
    ...(currentMode.reviewSettings === undefined
      ? {}
      : { reviewSettings: currentMode.reviewSettings }),
    ...(currentMode.residentMainModelSelection === undefined
      ? {}
      : { residentMainModelSelection: currentMode.residentMainModelSelection }),
    ...(currentMode.preferredLocale === undefined
      ? {}
      : { preferredLocale: currentMode.preferredLocale }),
    ...(currentMode.strategy === undefined ? {} : { strategy: currentMode.strategy }),
    ...(currentMode.tierModelOverrides === undefined
      ? {}
      : { tierModelOverrides: currentMode.tierModelOverrides }),
    ...(currentMode.conditionalRoutes === undefined
      ? {}
      : { conditionalRoutes: currentMode.conditionalRoutes }),
    ...(currentMode.fallbackModelSelection === undefined
      ? {}
      : { fallbackModelSelection: currentMode.fallbackModelSelection }),
    ...(currentMode.instructionsOverride === undefined
      ? {}
      : { instructionsOverride: currentMode.instructionsOverride }),
  };
}

export function buildCoordinatorToggleMode(input: {
  readonly enabled: boolean;
  readonly templateId: CoordinatorRoleTemplateId;
  readonly tierModelOverrides: CoordinatorTierModelOverrides | null | undefined;
  readonly currentMode?: ThreadCoordinatorMode | null | undefined;
  readonly rootModelSelection?: ModelSelection | null | undefined;
  readonly syncedResidentMainModelSelection?: ModelSelection | null | undefined;
  readonly clientLocale?: string | undefined;
}): ThreadCoordinatorMode {
  const normalizedOverrides = normalizeCoordinatorTierModelOverrides(input.tierModelOverrides);
  const strategy: SelectableCoordinatorStrategy = input.enabled
    ? input.currentMode?.strategy && input.currentMode.strategy !== "off"
      ? normalizeCoordinatorStrategy(input.currentMode.strategy)
      : "auto"
    : "off";
  const nextResidentMainModelSelection =
    input.enabled && strategy !== "off"
      ? input.currentMode?.stageModelSelection != null
        ? (input.currentMode.residentMainModelSelection ?? input.rootModelSelection ?? undefined)
        : (input.syncedResidentMainModelSelection ??
          input.rootModelSelection ??
          input.currentMode?.residentMainModelSelection ??
          undefined)
      : undefined;
  return {
    ...extractEditableCoordinatorPreferences(input.currentMode),
    enabled: input.enabled,
    strategy,
    source: "user_menu",
    templateId: input.templateId,
    ...(normalizedOverrides
      ? { tierModelOverrides: normalizedOverrides }
      : { tierModelOverrides: undefined }),
    ...(nextResidentMainModelSelection !== undefined
      ? { residentMainModelSelection: nextResidentMainModelSelection }
      : {}),
    ...(input.clientLocale ? { preferredLocale: input.clientLocale } : {}),
  };
}

export function buildCoordinatorStrategyChangeMode(input: {
  readonly strategy: CoordinatorStrategy;
  readonly templateId: CoordinatorRoleTemplateId;
  readonly tierModelOverrides: CoordinatorTierModelOverrides | null | undefined;
  readonly currentMode?: ThreadCoordinatorMode | null | undefined;
  readonly rootModelSelection?: ModelSelection | null | undefined;
  readonly syncedResidentMainModelSelection?: ModelSelection | null | undefined;
  readonly clientLocale?: string | undefined;
}): ThreadCoordinatorMode {
  const normalizedStrategy = normalizeCoordinatorStrategy(input.strategy);
  const enabled = normalizedStrategy !== "off";
  const normalizedOverrides = normalizeCoordinatorTierModelOverrides(input.tierModelOverrides);
  const nextResidentMainModelSelection = enabled
    ? input.currentMode?.stageModelSelection != null
      ? (input.currentMode.residentMainModelSelection ?? input.rootModelSelection ?? undefined)
      : (input.syncedResidentMainModelSelection ??
        input.rootModelSelection ??
        input.currentMode?.residentMainModelSelection ??
        undefined)
    : undefined;
  return {
    ...extractEditableCoordinatorPreferences(input.currentMode),
    enabled,
    strategy: normalizedStrategy,
    source: "user_menu",
    templateId: input.templateId,
    ...(normalizedOverrides
      ? { tierModelOverrides: normalizedOverrides }
      : { tierModelOverrides: undefined }),
    ...(nextResidentMainModelSelection !== undefined
      ? { residentMainModelSelection: nextResidentMainModelSelection }
      : {}),
    ...(input.clientLocale ? { preferredLocale: input.clientLocale } : {}),
  };
}

export function buildCoordinatorTemplateSwitchMode(input: {
  readonly enabled: boolean;
  readonly templateId: CoordinatorRoleTemplateId;
  readonly currentMode?: ThreadCoordinatorMode | null | undefined;
  readonly syncedResidentMainModelSelection?: ModelSelection | null | undefined;
  readonly clientLocale?: string | undefined;
}): ThreadCoordinatorMode {
  const base: ThreadCoordinatorMode = {
    ...extractEditableCoordinatorPreferences(input.currentMode),
    enabled: input.enabled,
    templateId: input.templateId,
    source: "user_menu",
    ...(input.syncedResidentMainModelSelection != null
      ? { residentMainModelSelection: input.syncedResidentMainModelSelection }
      : {}),
    ...(input.clientLocale ? { preferredLocale: input.clientLocale } : {}),
  };
  const reset = resetCoordinatorSessionOverrides(base);
  return {
    ...reset,
    tierModelOverrides: undefined,
  };
}

export function buildCoordinatorResetSessionMode(input: {
  readonly enabled: boolean;
  readonly templateId: CoordinatorRoleTemplateId;
  readonly currentMode?: ThreadCoordinatorMode | null | undefined;
  readonly syncedResidentMainModelSelection?: ModelSelection | null | undefined;
  readonly clientLocale?: string | undefined;
}): ThreadCoordinatorMode {
  return buildCoordinatorTemplateSwitchMode(input);
}

export function buildCoordinatorChildRuntimeModeChangeMode(input: {
  readonly enabled: boolean;
  readonly templateId: CoordinatorRoleTemplateId;
  readonly childRuntimeMode: CoordinatorChildRuntimeMode;
  readonly currentMode?: ThreadCoordinatorMode | null | undefined;
  readonly clientLocale?: string | undefined;
}): ThreadCoordinatorMode {
  return {
    ...extractEditableCoordinatorPreferences(input.currentMode),
    enabled: input.enabled,
    templateId: input.templateId,
    childRuntimeMode: input.childRuntimeMode,
    source: "user_menu",
    ...(input.clientLocale ? { preferredLocale: input.clientLocale } : {}),
  };
}

export function buildCoordinatorResidentModelUpdateMode(input: {
  readonly enabled: boolean;
  readonly templateId: CoordinatorRoleTemplateId;
  readonly residentMainModelSelection: ModelSelection;
  readonly currentMode?: ThreadCoordinatorMode | null | undefined;
  readonly clientLocale?: string | undefined;
}): ThreadCoordinatorMode {
  return {
    ...extractEditableCoordinatorPreferences(input.currentMode),
    enabled: input.enabled,
    templateId: input.templateId,
    residentMainModelSelection: input.residentMainModelSelection,
    source: "user_menu",
    ...(input.clientLocale ? { preferredLocale: input.clientLocale } : {}),
  };
}

export function buildCoordinatorTierOverrideMode(input: {
  readonly enabled: boolean;
  readonly templateId: CoordinatorRoleTemplateId;
  readonly currentOverrides: CoordinatorTierModelOverrides | null | undefined;
  readonly tier: CoordinatorOverridableTier;
  readonly templateTierModel: ModelSelection | null;
  readonly nextValue: ModelSelection | null | undefined;
  readonly currentMode?: ThreadCoordinatorMode | null | undefined;
  readonly clientLocale?: string | undefined;
}): ThreadCoordinatorMode {
  const draft: {
    L0?: ModelSelection | null | undefined;
    L1?: ModelSelection | null | undefined;
    L2?: ModelSelection | null | undefined;
  } = {
    ...input.currentOverrides,
  };
  if (input.nextValue === undefined) {
    delete draft[input.tier];
  } else if (input.nextValue === null && input.templateTierModel === null) {
    delete draft[input.tier];
  } else {
    draft[input.tier] = input.nextValue;
  }
  const normalizedOverrides = normalizeCoordinatorTierModelOverrides(draft);
  return {
    ...extractEditableCoordinatorPreferences(input.currentMode),
    enabled: input.enabled,
    templateId: input.templateId,
    source: "user_menu",
    ...(normalizedOverrides
      ? { tierModelOverrides: normalizedOverrides }
      : { tierModelOverrides: undefined }),
    ...(input.tier === "L0" && input.nextValue != null
      ? { residentMainModelSelection: input.nextValue }
      : {}),
    ...(input.clientLocale ? { preferredLocale: input.clientLocale } : {}),
  };
}

export function buildCoordinatorConditionalRoutesMode(input: {
  readonly enabled: boolean;
  readonly templateId: CoordinatorRoleTemplateId;
  readonly conditionalRoutes: ReadonlyArray<CoordinatorConditionalRoute>;
  readonly currentMode?: ThreadCoordinatorMode | null | undefined;
  readonly clientLocale?: string | undefined;
}): ThreadCoordinatorMode {
  return {
    ...extractEditableCoordinatorPreferences(input.currentMode),
    enabled: input.enabled,
    templateId: input.templateId,
    conditionalRoutes: [...input.conditionalRoutes],
    source: "user_menu",
    ...(input.clientLocale ? { preferredLocale: input.clientLocale } : {}),
  };
}

export function buildCoordinatorFallbackModelMode(input: {
  readonly enabled: boolean;
  readonly templateId: CoordinatorRoleTemplateId;
  readonly fallbackModelSelection: ModelSelection | null;
  readonly currentMode?: ThreadCoordinatorMode | null | undefined;
  readonly clientLocale?: string | undefined;
}): ThreadCoordinatorMode {
  return {
    ...extractEditableCoordinatorPreferences(input.currentMode),
    enabled: input.enabled,
    templateId: input.templateId,
    fallbackModelSelection: input.fallbackModelSelection,
    source: "user_menu",
    ...(input.clientLocale ? { preferredLocale: input.clientLocale } : {}),
  };
}

export function buildCoordinatorReviewSettingsMode(input: {
  readonly enabled: boolean;
  readonly templateId: CoordinatorRoleTemplateId;
  readonly currentMode?: ThreadCoordinatorMode | null | undefined;
  readonly reviewSettings: CoordinatorReviewSettings;
  readonly clientLocale?: string | undefined;
}): ThreadCoordinatorMode {
  const strategy: CoordinatorStrategy =
    input.currentMode?.strategy ?? (input.enabled ? "auto" : "off");
  return {
    ...extractEditableCoordinatorPreferences(input.currentMode),
    enabled: input.enabled,
    strategy,
    source: "user_menu",
    templateId: input.templateId,
    reviewSettings: input.reviewSettings,
    ...(input.clientLocale ? { preferredLocale: input.clientLocale } : {}),
  };
}

export function buildCoordinatorUnifiedReviewerModelMode(input: {
  readonly enabled: boolean;
  readonly templateId: CoordinatorRoleTemplateId;
  readonly currentMode?: ThreadCoordinatorMode | null | undefined;
  readonly reviewSettings: CoordinatorReviewSettings;
  readonly reviewModelSelection: ModelSelection | null;
  readonly clientLocale?: string | undefined;
}): ThreadCoordinatorMode {
  return buildCoordinatorReviewSettingsMode({
    enabled: input.enabled,
    templateId: input.templateId,
    currentMode: input.currentMode,
    reviewSettings: {
      ...input.reviewSettings,
      reviewModelSelection: input.reviewModelSelection,
      singleTurnModelSelection: input.reviewModelSelection,
      deepReviewModelSelection: input.reviewModelSelection,
    },
    clientLocale: input.clientLocale,
  });
}

export function buildCoordinatorApplyFallbackToL0Mode(input: {
  readonly currentMode: ThreadCoordinatorMode;
  readonly fallbackSelection: ModelSelection;
  readonly clientLocale?: string | undefined;
}): ThreadCoordinatorMode {
  const nextOverrides = normalizeCoordinatorTierModelOverrides({
    ...input.currentMode.tierModelOverrides,
    L0: input.fallbackSelection,
  });
  return {
    ...extractEditableCoordinatorPreferences(input.currentMode),
    enabled: input.currentMode.enabled,
    templateId: input.currentMode.templateId,
    source: "user_menu",
    ...(nextOverrides ? { tierModelOverrides: nextOverrides } : {}),
    residentMainModelSelection: input.fallbackSelection,
    ...(input.clientLocale ? { preferredLocale: input.clientLocale } : {}),
  };
}

export interface CoordinatorControlThreadSlice {
  readonly lineage: OrchestrationV2AppThreadLineage;
  readonly delegatedFrom?: OrchestrationV2DelegatedFrom | null | undefined;
}

/**
 * Resolves whether a thread can show the coordinator control and which tier view it operates in:
 * - `"L0"` for persistent L0 root threads and new drafts
 * - `"L1"` for persistent direct L1 subtasks/subagents (opt-in sub-coordinator)
 * - `null` for L2 children, side chats, temporary threads, workflow steps, and remotely delegated threads
 */
export function resolveCoordinatorControlTier(input: {
  readonly routeKind: "server" | "draft";
  readonly thread: CoordinatorControlThreadSlice | null | undefined;
}): "L0" | "L1" | null {
  if (input.routeKind === "draft") {
    return "L0";
  }
  if (!input.thread) {
    return null;
  }
  const subject = {
    lineage: input.thread.lineage,
    delegatedFrom: input.thread.delegatedFrom ?? undefined,
  };
  if (isCoordinatorEligibleThread(subject)) {
    return "L0";
  }
  if (isSubCoordinatorEligibleThread(subject)) {
    return "L1";
  }
  return null;
}

export function isThreadCoordinatorControlVisible(input: {
  readonly routeKind: "server" | "draft";
  readonly thread: CoordinatorControlThreadSlice | null | undefined;
}): boolean {
  return resolveCoordinatorControlTier(input) !== null;
}

export interface CoordinatorControlState {
  readonly enabled: boolean;
  readonly strategy: SelectableCoordinatorStrategy;
  readonly isLegacy: boolean;
  readonly activeRoute: CoordinatorExecutionRoute | null;
  readonly switchReceipt: CoordinatorSwitchReceipt | null;
  readonly residentMainModelSelection: ModelSelection | null;
  readonly stageModelSelection: ModelSelection | null;
  readonly childRuntimeMode: CoordinatorChildRuntimeMode;
  readonly reviewSettings: CoordinatorReviewSettings;
  readonly unifiedReviewerModelSelection: ModelSelection | null;
  readonly latestReview: CoordinatorReviewRecord | null;
  readonly conditionalRoutes: ReadonlyArray<CoordinatorConditionalRoute>;
  readonly effectiveFallbackModelSelection: ModelSelection | null;
  readonly effectiveInstructions: string;
  readonly callerTier: "L0" | "L1";
  readonly visibleTiers: ReadonlyArray<CoordinatorTier>;
  readonly selectedTemplateId: CoordinatorRoleTemplateId;
  readonly tierModelOverrides: CoordinatorTierModelOverrides | undefined;
  readonly hasThreadOverrides: boolean;
  readonly hasSessionModifications: boolean;
  readonly templates: ReadonlyArray<CoordinatorRoleTemplate>;
  readonly selectableProviderGroups: ReadonlyArray<CoordinatorSelectableProviderGroup>;
  readonly reviewSelectableProviderGroups: ReadonlyArray<CoordinatorSelectableProviderGroup>;
  readonly resolved: ResolvedCoordinatorConfiguration;
  readonly hasAnyFallback: boolean;
  readonly hasUnavailableTier: boolean;
}

export function resolveCoordinatorControlState(input: {
  readonly coordinatorMode: ThreadCoordinatorMode | null | undefined;
  readonly settings: CoordinatorResolutionSettingsSlice;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly projectId: ProjectId | null;
  readonly rootModelSelection?: ModelSelection | null | undefined;
  readonly callerTier?: "L0" | "L1" | undefined;
  readonly inheritedRootTemplateId?: CoordinatorRoleTemplateId | null | undefined;
}): CoordinatorControlState {
  const callerTier = input.callerTier ?? "L0";
  const visibleTiers: ReadonlyArray<CoordinatorTier> =
    callerTier === "L1" ? ["L2"] : COORDINATOR_TIERS;
  const enabled = input.coordinatorMode?.enabled === true;
  const strategy = resolveThreadCoordinatorStrategy(input.coordinatorMode);
  const isLegacy = isLegacyThreadCoordinatorMode(input.coordinatorMode);
  const activeRoute = enabled ? (input.coordinatorMode?.activeRoute ?? null) : null;
  const switchReceipt = input.coordinatorMode?.switchReceipt ?? null;
  const stageModelSelection = input.coordinatorMode?.stageModelSelection ?? null;
  // Preserve stored residentMainModelSelection only while a stage relay temporarily overrides the thread model.
  const residentMainModelSelection =
    stageModelSelection !== null
      ? (input.coordinatorMode?.residentMainModelSelection ?? input.rootModelSelection ?? null)
      : (input.rootModelSelection ?? input.coordinatorMode?.residentMainModelSelection ?? null);
  const selectedTemplateId =
    input.coordinatorMode?.templateId ??
    (callerTier === "L1" && input.inheritedRootTemplateId
      ? input.inheritedRootTemplateId
      : input.settings.defaultCoordinatorRoleTemplateId);
  const tierModelOverrides = normalizeCoordinatorTierModelOverrides(
    input.coordinatorMode?.tierModelOverrides,
  );
  const templates = resolveCoordinatorRoleTemplates(input.settings);
  const preResolvedReviewOnlyIds = new Set(
    input.coordinatorMode?.reviewSettings?.reviewOnlyInstanceIds ??
      input.settings.coordinatorReviewDefaults?.reviewOnlyInstanceIds ??
      [],
  );
  const selectableProviderGroups = listSelectableCoordinatorProviderModels({
    settings: input.settings,
    providers: input.providers,
    projectId: input.projectId,
    extraReviewOnlyInstanceIds: preResolvedReviewOnlyIds,
  });
  const reviewSelectableProviderGroups = listSelectableCoordinatorProviderModels({
    settings: input.settings,
    providers: input.providers,
    projectId: input.projectId,
    allowReviewOnly: true,
    extraReviewOnlyInstanceIds: preResolvedReviewOnlyIds,
  });
  const resolved = resolveCoordinatorModels({
    settings: input.settings,
    providers: input.providers,
    projectId: input.projectId,
    coordinatorMode: input.coordinatorMode,
    templateId: selectedTemplateId,
    tierModelOverrides,
    rootModelSelection: residentMainModelSelection,
    callerTier,
    allowReviewOnly: false,
    extraReviewOnlyInstanceIds: preResolvedReviewOnlyIds,
  });
  const reviewSettings: CoordinatorReviewSettings = resolveEffectiveCoordinatorReviewSettings({
    coordinatorMode: input.coordinatorMode,
    template: resolved.template,
    settings: input.settings,
  });
  const unifiedReviewerModelSelection =
    reviewSettings.reviewModelSelection ??
    reviewSettings.singleTurnModelSelection ??
    reviewSettings.deepReviewModelSelection ??
    null;
  const childRuntimeMode = resolveEffectiveCoordinatorChildRuntimeMode({
    coordinatorMode: input.coordinatorMode,
    template: resolved.template,
  });
  const hasThreadOverrides = visibleTiers.some(
    (tier) =>
      isCoordinatorOverridableTier(tier) &&
      tierModelOverrides !== undefined &&
      Object.hasOwn(tierModelOverrides, tier),
  );
  const hasSessionModifications = hasCoordinatorSessionTemplateModifications({
    coordinatorMode: input.coordinatorMode,
    template: resolved.template,
    settings: input.settings,
  });
  const hasAnyFallback =
    resolved.templateFallbackUsed || visibleTiers.some((tier) => resolved.tiers[tier].fallbackUsed);
  const hasUnavailableTier = visibleTiers.some(
    (tier) => resolved.tiers[tier].source === "unavailable",
  );
  return {
    enabled,
    strategy: strategy === "legacy" ? "background_split" : strategy,
    isLegacy,
    activeRoute,
    switchReceipt,
    residentMainModelSelection,
    stageModelSelection,
    childRuntimeMode,
    reviewSettings,
    unifiedReviewerModelSelection,
    latestReview: input.coordinatorMode?.latestReview ?? null,
    conditionalRoutes: resolved.conditionalRoutes,
    effectiveFallbackModelSelection: resolved.effectiveFallbackModelSelection,
    effectiveInstructions: resolved.effectiveInstructions,
    callerTier,
    visibleTiers,
    selectedTemplateId,
    tierModelOverrides,
    hasThreadOverrides,
    hasSessionModifications,
    templates,
    selectableProviderGroups,
    reviewSelectableProviderGroups,
    resolved,
    hasAnyFallback,
    hasUnavailableTier,
  };
}

/* oxlint-disable cobyte/no-untranslated-copy -- returns interfaceCopy keys translated via uiText() at call sites */
export function formatCoordinatorModelSelectionLabel(
  selection: ModelSelection | null,
  providers: ReadonlyArray<ServerProvider>,
): string {
  if (selection === null) {
    return "Unavailable";
  }
  const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
  const providerLabel = provider?.displayName ?? selection.instanceId;
  const model = provider?.models.find(
    (candidate) =>
      candidate.slug === selection.model || candidate.aliases?.includes(selection.model),
  );
  const modelLabel = model?.name ?? selection.model;
  return `${providerLabel} · ${modelLabel}`;
}

export function formatCoordinatorModelShortName(
  selection: ModelSelection | null,
  providers: ReadonlyArray<ServerProvider>,
): string {
  if (selection === null) {
    return "Unavailable";
  }
  const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
  const model = provider?.models.find(
    (candidate) =>
      candidate.slug === selection.model || candidate.aliases?.includes(selection.model),
  );
  return model?.name ?? selection.model;
}

export function coordinatorTierRoleLabel(tier: CoordinatorTier): string {
  switch (tier) {
    case "L0":
      return "L0 Coordinator";
    case "L1":
      return "L1 Task Lead";
    case "L2":
      return "L2 Worker";
  }
}

export function coordinatorTierShortRoleLabel(tier: CoordinatorTier): string {
  switch (tier) {
    case "L0":
      return "Plan & coordinate";
    case "L1":
      return "Module lead";
    case "L2":
      return "Light execution";
  }
}

export function coordinatorSceneModeLabel(mode: CoordinatorSceneMode): string {
  switch (mode) {
    case "code":
      return "Code";
    case "general":
      return "General";
  }
}

export function coordinatorTierSourceLabel(source: CoordinatorTierResolutionSource): string {
  switch (source) {
    case "thread_override":
      return "This thread";
    case "template_configured":
      return "Pinned";
    case "root_thread":
      return "Follows current";
    case "dynamic_available":
      return "Follows current";
    case "fallback_available":
      return "Fallback";
    case "unavailable":
      return "Unavailable";
  }
}

export function coordinatorTierShortSourceLabel(source: CoordinatorTierResolutionSource): string {
  switch (source) {
    case "thread_override":
      return "This thread";
    case "template_configured":
      return "Pinned";
    case "root_thread":
      return "Follows current";
    case "dynamic_available":
      return "Follows current";
    case "fallback_available":
      return "Fallback";
    case "unavailable":
      return "Unavailable";
  }
}

export function coordinatorDelegationStrategyLabel(
  strategy: CoordinatorDelegationStrategy,
): string {
  switch (strategy) {
    case "tiered":
      return "Tiered models (L0 / L1 / L2)";
    case "inherit_root":
      return "Inherit L0 model";
  }
}

export function coordinatorDelegationStrategyShortLabel(
  strategy: CoordinatorDelegationStrategy,
): string {
  switch (strategy) {
    case "tiered":
      return "Tiered models";
    case "inherit_root":
      return "Inherit main model";
  }
}
/* oxlint-enable cobyte/no-untranslated-copy */
