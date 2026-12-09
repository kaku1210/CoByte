import {
  BUILT_IN_COORDINATOR_ROLE_TEMPLATE_BY_ID,
  BUILT_IN_COORDINATOR_ROLE_TEMPLATE_CONFIG,
  BUILT_IN_COORDINATOR_ROLE_TEMPLATES,
  DEFAULT_COORDINATOR_REVIEW_SETTINGS,
  DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
  isBuiltInCoordinatorRoleTemplateId,
  isProviderAvailable,
  isProviderTextGenerationCapable,
  normalizeCoordinatorStrategy,
  resolveProviderInstanceEnabled,
  type CoordinatorAdvisoryState,
  type CoordinatorChildRuntimeMode,
  type CoordinatorConditionalRoute,
  type CoordinatorModelProfile,
  type CoordinatorReviewEnforcedAccessMode,
  type CoordinatorReviewMethod,
  type CoordinatorReviewSettings,
  type CoordinatorRoleTemplate,
  type CoordinatorRoleTemplateConfig,
  type CoordinatorRoleTemplateId,
  type CoordinatorStrategy,
  type CoordinatorThreadConfigInput,
  type CoordinatorTier,
  type CoordinatorTierModelOverrides,
  type ModelSelection,
  type ModelTargetOrigin,
  type ProjectId,
  type ProviderInstanceId,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
  type ResolvedCoordinatorConfiguration,
  type ResolvedCoordinatorTierModel,
  type SelectableCoordinatorStrategy,
  type ServerProvider,
  type ServerProviderModel,
  type ServerSettings,
  type TextGeneratorKind,
  type ThreadCoordinatorMode,
  type UsageLimitSourceSnapshots,
} from "@cobyte/contracts";
import {
  computeResolvedBindingRevision,
  supportsDeepReviewSandboxEnforcement,
} from "./aiReview.ts";
import { createModelSelection } from "./model.ts";
import { exhaustedHttpQuotaWindow } from "./usageLimits.ts";

export type CoordinatorTemplateSettingsSlice = Pick<
  ServerSettings,
  "coordinatorRoleTemplates" | "defaultCoordinatorRoleTemplateId"
>;

export type CoordinatorResolutionSettingsSlice = Pick<
  ServerSettings,
  | "coordinatorRoleTemplates"
  | "defaultCoordinatorRoleTemplateId"
  | "providerInstances"
  | "projectSettingsOverrides"
  | "providerModelPreferences"
  | "favorites"
  | "defaultModelSelection"
  | "fallbackModelSelection"
> & {
  readonly coordinatorModelProfiles?: Readonly<Record<string, CoordinatorModelProfile>> | undefined;
  readonly coordinatorReviewDefaults?: ServerSettings["coordinatorReviewDefaults"] | undefined;
  readonly textGenerators?: ServerSettings["textGenerators"] | undefined;
};

export interface ResolvedCoordinatorTemplateLookup {
  readonly template: CoordinatorRoleTemplate;
  readonly requestedTemplateId: CoordinatorRoleTemplateId;
  readonly templateFallbackUsed: boolean;
  readonly templateFallbackReason: string | null;
}

export interface ResolveCoordinatorModelsInput {
  readonly settings: CoordinatorResolutionSettingsSlice;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly projectId: ProjectId | null;
  readonly coordinatorMode?: ThreadCoordinatorMode | null | undefined;
  readonly templateId?: CoordinatorRoleTemplateId | undefined;
  readonly tierModelOverrides?: CoordinatorTierModelOverrides | null | undefined;
  readonly rootModelSelection?: ModelSelection | null | undefined;
  readonly callerTier?: "L0" | "L1" | undefined;
  readonly orchestrationCapableInstanceIds?: ReadonlySet<ProviderInstanceId> | undefined;
  /** Review-only connections are excluded from routine execution unless explicitly permitted. */
  readonly allowReviewOnly?: boolean | undefined;
  readonly extraReviewOnlyInstanceIds?: ReadonlySet<ProviderInstanceId> | undefined;
  readonly usageLimitSources?: UsageLimitSourceSnapshots | undefined;
  readonly now?: number | undefined;
}

/** Collects provider instance IDs designated strictly for independent review (excluded from routine execution). */
export function resolveReviewOnlyInstanceIds(
  settings: Pick<
    CoordinatorResolutionSettingsSlice,
    "coordinatorModelProfiles" | "coordinatorReviewDefaults"
  >,
  extraIds?: ReadonlyArray<ProviderInstanceId> | ReadonlySet<ProviderInstanceId> | undefined,
): ReadonlySet<ProviderInstanceId> {
  const result = new Set<ProviderInstanceId>();
  for (const id of settings.coordinatorReviewDefaults?.reviewOnlyInstanceIds ?? []) {
    result.add(id);
  }
  if (extraIds !== undefined) {
    for (const id of extraIds) {
      result.add(id);
    }
  }
  const profiles = settings.coordinatorModelProfiles;
  if (profiles) {
    for (const profile of Object.values(profiles)) {
      if (
        (profile.reviewOnly ||
          (profile.allowedRoles.length > 0 &&
            profile.allowedRoles.every((role) => role === "review" || role === "review_only"))) &&
        (profile.model === "*" || profile.model === "")
      ) {
        result.add(profile.providerInstanceId);
      }
    }
  }
  return result;
}

/** Checks whether a specific provider instance + model pair is marked review-only. */
export function isReviewOnlyModelTarget(
  settings: Pick<
    CoordinatorResolutionSettingsSlice,
    "coordinatorModelProfiles" | "coordinatorReviewDefaults"
  >,
  selection: Pick<ModelSelection, "instanceId" | "model">,
  extraReviewOnlyInstanceIds?:
    | ReadonlyArray<ProviderInstanceId>
    | ReadonlySet<ProviderInstanceId>
    | undefined,
): boolean {
  const instanceSet = resolveReviewOnlyInstanceIds(settings, extraReviewOnlyInstanceIds);
  if (instanceSet.has(selection.instanceId)) {
    return true;
  }
  const profiles = settings.coordinatorModelProfiles;
  if (!profiles) return false;
  for (const profile of Object.values(profiles)) {
    if (profile.providerInstanceId !== selection.instanceId) continue;
    if (profile.model !== "*" && profile.model.toLowerCase() !== selection.model.toLowerCase()) {
      continue;
    }
    if (
      profile.reviewOnly ||
      (profile.allowedRoles.length > 0 &&
        profile.allowedRoles.every((role) => role === "review" || role === "review_only"))
    ) {
      return true;
    }
  }
  return false;
}

export interface CoordinatorSelectableProviderGroup {
  readonly provider: ServerProvider;
  readonly models: ReadonlyArray<ServerProviderModel>;
}

function toRoleTemplate(
  id: CoordinatorRoleTemplateId,
  config: CoordinatorRoleTemplateConfig,
): CoordinatorRoleTemplate {
  return {
    id,
    builtIn: isBuiltInCoordinatorRoleTemplateId(id),
    name: config.name,
    description: config.description,
    mode: config.mode,
    tierModels: config.tierModels,
    preferDelegation: config.preferDelegation,
    delegationStrategy: config.delegationStrategy,
    instructions: config.instructions,
    externalCompactionTriggerTokens: config.externalCompactionTriggerTokens ?? null,
    conditionalRoutes: config.conditionalRoutes ?? [],
    ...(config.childRuntimeMode !== undefined ? { childRuntimeMode: config.childRuntimeMode } : {}),
    ...(config.reviewSettings !== undefined ? { reviewSettings: config.reviewSettings } : {}),
    ...(config.fallbackModelSelection !== undefined
      ? { fallbackModelSelection: config.fallbackModelSelection }
      : {}),
  };
}

/**
 * Resolves the effective child runtime mode for coordinator delegations:
 * thread override takes precedence over template config, defaulting to `"inherit"`.
 */
export function resolveEffectiveCoordinatorChildRuntimeMode(input: {
  readonly coordinatorMode?:
    | Pick<ThreadCoordinatorMode, "templateId" | "childRuntimeMode">
    | null
    | undefined;
  readonly template?: Pick<CoordinatorRoleTemplateConfig, "childRuntimeMode"> | null | undefined;
  readonly settings?: CoordinatorTemplateSettingsSlice | null | undefined;
}): CoordinatorChildRuntimeMode {
  if (input.coordinatorMode?.childRuntimeMode !== undefined) {
    return input.coordinatorMode.childRuntimeMode;
  }
  if (input.template !== undefined) {
    return input.template?.childRuntimeMode ?? "inherit";
  }
  if (input.settings != null) {
    return (
      resolveCoordinatorRoleTemplate(input.settings, input.coordinatorMode?.templateId).template
        .childRuntimeMode ?? "inherit"
    );
  }
  return "inherit";
}

/** Whether a template id exists in settings (or names a built-in template). */
export function hasCoordinatorRoleTemplate(
  settings: Pick<ServerSettings, "coordinatorRoleTemplates">,
  templateId: CoordinatorRoleTemplateId,
): boolean {
  return (
    isBuiltInCoordinatorRoleTemplateId(templateId) ||
    Object.hasOwn(settings.coordinatorRoleTemplates, templateId)
  );
}

/**
 * Lists all coordinator role templates available in this environment:
 * built-in templates first (incorporating any user overrides), followed by custom templates.
 */
export function resolveCoordinatorRoleTemplates(
  settings: Pick<ServerSettings, "coordinatorRoleTemplates">,
): ReadonlyArray<CoordinatorRoleTemplate> {
  const builtInTemplates = BUILT_IN_COORDINATOR_ROLE_TEMPLATES.map((builtIn) => {
    const override = Object.hasOwn(settings.coordinatorRoleTemplates, builtIn.id)
      ? settings.coordinatorRoleTemplates[builtIn.id]
      : undefined;
    return override !== undefined ? toRoleTemplate(builtIn.id, override) : builtIn;
  });

  const customTemplates = Object.entries(settings.coordinatorRoleTemplates)
    .filter(([id]) => !isBuiltInCoordinatorRoleTemplateId(id))
    .map(([id, config]) => toRoleTemplate(id as CoordinatorRoleTemplateId, config))
    .sort((left, right) => {
      const nameOrder = left.name.localeCompare(right.name);
      return nameOrder !== 0 ? nameOrder : left.id.localeCompare(right.id);
    });

  return [...builtInTemplates, ...customTemplates];
}

/**
 * Resolves a coordinator role template by id (defaulting to `settings.defaultCoordinatorRoleTemplateId`).
 * If a referenced custom template was deleted, falls back gracefully to the configured default
 * or built-in default template.
 */
export function resolveCoordinatorRoleTemplate(
  settings: CoordinatorTemplateSettingsSlice,
  templateId?: CoordinatorRoleTemplateId | undefined,
): ResolvedCoordinatorTemplateLookup {
  const requestedTemplateId = templateId ?? settings.defaultCoordinatorRoleTemplateId;
  const builtInMatch = BUILT_IN_COORDINATOR_ROLE_TEMPLATE_BY_ID.get(requestedTemplateId);
  if (builtInMatch !== undefined) {
    const override = Object.hasOwn(settings.coordinatorRoleTemplates, requestedTemplateId)
      ? settings.coordinatorRoleTemplates[requestedTemplateId]
      : undefined;
    return {
      template:
        override !== undefined ? toRoleTemplate(requestedTemplateId, override) : builtInMatch,
      requestedTemplateId,
      templateFallbackUsed: false,
      templateFallbackReason: null,
    };
  }

  if (Object.hasOwn(settings.coordinatorRoleTemplates, requestedTemplateId)) {
    const config = settings.coordinatorRoleTemplates[requestedTemplateId]!;
    return {
      template: toRoleTemplate(requestedTemplateId, config),
      requestedTemplateId,
      templateFallbackUsed: false,
      templateFallbackReason: null,
    };
  }

  // Fallback to defaultCoordinatorRoleTemplateId if it exists and differs; else built-in default.
  const defaultId = settings.defaultCoordinatorRoleTemplateId;
  const canUseConfiguredDefault =
    defaultId !== requestedTemplateId && hasCoordinatorRoleTemplate(settings, defaultId);
  const fallbackId = canUseConfiguredDefault ? defaultId : DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID;
  const fallbackBuiltIn = BUILT_IN_COORDINATOR_ROLE_TEMPLATE_BY_ID.get(fallbackId);
  const fallbackConfig = Object.hasOwn(settings.coordinatorRoleTemplates, fallbackId)
    ? settings.coordinatorRoleTemplates[fallbackId]!
    : (fallbackBuiltIn ?? BUILT_IN_COORDINATOR_ROLE_TEMPLATE_CONFIG);

  return {
    template: toRoleTemplate(fallbackId, fallbackConfig),
    requestedTemplateId,
    templateFallbackUsed: true,
    templateFallbackReason: `Coordinator role template "${requestedTemplateId}" was not found; falling back to "${fallbackId}".`,
  };
}

function providerUnavailabilityReason(input: {
  readonly provider: ServerProvider;
  readonly settings: CoordinatorResolutionSettingsSlice;
  readonly projectId: ProjectId | null;
  readonly orchestrationCapableInstanceIds?: ReadonlySet<ProviderInstanceId> | undefined;
  readonly allowReviewOnly?: boolean | undefined;
  readonly reviewOnlyInstanceIds?: ReadonlySet<ProviderInstanceId> | undefined;
  readonly usageLimitSources?: UsageLimitSourceSnapshots | undefined;
  readonly now?: number | undefined;
}): string | null {
  const {
    provider,
    settings,
    projectId,
    orchestrationCapableInstanceIds,
    allowReviewOnly,
    reviewOnlyInstanceIds,
    usageLimitSources,
    now,
  } = input;
  if (allowReviewOnly !== true && reviewOnlyInstanceIds?.has(provider.instanceId)) {
    return `Provider "${provider.instanceId}" is reserved for independent review and cannot run routine execution tasks.`;
  }
  if (
    orchestrationCapableInstanceIds !== undefined &&
    !orchestrationCapableInstanceIds.has(provider.instanceId)
  ) {
    return `Provider "${provider.instanceId}" does not support orchestrated tasks.`;
  }
  const projectOverride =
    projectId === null
      ? undefined
      : settings.projectSettingsOverrides[projectId]?.providerInstances?.[provider.instanceId]
          ?.enabled;
  if (projectOverride === false) {
    return `Provider "${provider.instanceId}" is disabled for this project.`;
  }
  const instanceConfig = Object.hasOwn(settings.providerInstances, provider.instanceId)
    ? settings.providerInstances[provider.instanceId]
    : undefined;
  const settingsEnabled =
    projectOverride ??
    (instanceConfig !== undefined ? resolveProviderInstanceEnabled(instanceConfig) : undefined);
  if (settingsEnabled === false) {
    return `Provider "${provider.instanceId}" is disabled.`;
  }
  if (!isProviderAvailable(provider)) {
    return (
      provider.unavailableReason ?? `Provider "${provider.instanceId}" is currently unavailable.`
    );
  }
  if (settingsEnabled !== true && !provider.enabled) {
    return `Provider "${provider.instanceId}" is disabled.`;
  }
  if (!provider.installed) {
    return `Provider "${provider.instanceId}" is not installed.`;
  }
  if (provider.status === "error" || provider.status === "disabled") {
    return provider.message ?? `Provider "${provider.instanceId}" status is ${provider.status}.`;
  }
  if (provider.auth.status === "unauthenticated") {
    return `Provider "${provider.instanceId}" is not authenticated.`;
  }
  const exhaustedHttpQuota = exhaustedHttpQuotaWindow(provider.instanceId, usageLimitSources, now);
  if (exhaustedHttpQuota !== undefined) {
    const detail = exhaustedHttpQuota.window.displayValue
      ? ` (${exhaustedHttpQuota.window.displayValue})`
      : "";
    return `Provider "${provider.instanceId}" quota exhausted (${exhaustedHttpQuota.window.label}${detail}).`;
  }
  return null;
}

function sanitizeSelectionOptions(
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  if (options === undefined || options.length === 0) {
    return undefined;
  }
  if (descriptors === undefined || descriptors.length === 0) {
    return options;
  }
  const byId = new Map(descriptors.map((descriptor) => [descriptor.id, descriptor]));
  const filtered: Array<ProviderOptionSelection> = [];
  for (const selection of options) {
    const descriptor = byId.get(selection.id);
    if (descriptor === undefined) continue;
    if (descriptor.type === "boolean") {
      if (typeof selection.value === "boolean") {
        filtered.push(selection);
      }
      continue;
    }
    if (
      typeof selection.value === "string" &&
      (descriptor.options.length === 0 ||
        descriptor.options.some((option) => option.id === selection.value))
    ) {
      filtered.push(selection);
    }
  }
  return filtered.length > 0 ? filtered : undefined;
}

function matchProviderModel(
  provider: ServerProvider,
  requestedModel: string,
): ServerProviderModel | undefined {
  const exact = provider.models.find(
    (model) => model.slug === requestedModel || model.aliases?.includes(requestedModel),
  );
  if (exact !== undefined) return exact;
  const lowered = requestedModel.toLowerCase();
  return provider.models.find(
    (model) =>
      model.slug.toLowerCase() === lowered ||
      model.aliases?.some((alias) => alias.toLowerCase() === lowered),
  );
}

function pickFirstVisibleProviderModel(
  provider: ServerProvider,
  settings: CoordinatorResolutionSettingsSlice,
): ModelSelection | null {
  if (provider.models.length === 0) return null;
  const preferences = settings.providerModelPreferences?.[provider.instanceId];
  const hiddenSet = new Set(preferences?.hiddenModels ?? []);
  const visible = provider.models.filter((model) => !hiddenSet.has(model.slug));
  const afterHidden = visible.length > 0 ? visible : provider.models;
  const nonLegacy = afterHidden.filter((model) => model.isLegacy !== true);
  const pool = nonLegacy.length > 0 ? nonLegacy : afterHidden;
  const first = pool[0];
  return first !== undefined ? createModelSelection(provider.instanceId, first.slug) : null;
}

/** Strips unset keys so empty override objects are omitted from persisted payloads. */
export function normalizeCoordinatorTierModelOverrides(
  overrides: CoordinatorTierModelOverrides | null | undefined,
): CoordinatorTierModelOverrides | undefined {
  if (!overrides) return undefined;
  const next: {
    L0?: ModelSelection | null;
    L1?: ModelSelection | null;
    L2?: ModelSelection | null;
  } = {};
  if (Object.hasOwn(overrides, "L0") && overrides.L0 !== undefined) {
    next.L0 = overrides.L0;
  }
  if (Object.hasOwn(overrides, "L1") && overrides.L1 !== undefined) {
    next.L1 = overrides.L1;
  }
  if (Object.hasOwn(overrides, "L2") && overrides.L2 !== undefined) {
    next.L2 = overrides.L2;
  }
  return next.L0 !== undefined || next.L1 !== undefined || next.L2 !== undefined ? next : undefined;
}

/**
 * Resolves effective AI Review settings layering session overrides -> template settings ->
 * server defaults. Unified `reviewModelSelection` acts as fallback/sync for both
 * `singleTurnModelSelection` and `deepReviewModelSelection`.
 */
export function resolveEffectiveCoordinatorReviewSettings(input: {
  readonly coordinatorMode?: Pick<ThreadCoordinatorMode, "reviewSettings"> | null | undefined;
  readonly template?: Pick<CoordinatorRoleTemplateConfig, "reviewSettings"> | null | undefined;
  readonly settings?:
    | Pick<CoordinatorResolutionSettingsSlice, "coordinatorReviewDefaults">
    | undefined;
}): CoordinatorReviewSettings {
  const defaults = input.settings?.coordinatorReviewDefaults ?? DEFAULT_COORDINATOR_REVIEW_SETTINGS;
  const tpl = input.template?.reviewSettings;
  const sess = input.coordinatorMode?.reviewSettings;

  const sessionPlanReview =
    sess !== undefined && sess.planReviewSource !== "default" ? sess.planReview : undefined;
  const sessionDeliveryReview =
    sess !== undefined && sess.deliveryReviewSource !== "default" ? sess.deliveryReview : undefined;

  const planReview = sessionPlanReview ?? tpl?.planReview ?? defaults.planReview ?? "auto";
  const deliveryReview =
    sessionDeliveryReview ?? tpl?.deliveryReview ?? defaults.deliveryReview ?? "auto";

  const reviewModelSelection =
    sess?.reviewModelSelection !== undefined
      ? sess.reviewModelSelection
      : tpl?.reviewModelSelection !== undefined
        ? tpl.reviewModelSelection
        : defaults.reviewModelSelection;

  const singleTurnModelSelection =
    sess?.singleTurnModelSelection !== undefined
      ? sess.singleTurnModelSelection
      : sess?.reviewModelSelection !== undefined
        ? sess.reviewModelSelection
        : tpl?.reviewModelSelection !== undefined
          ? tpl.reviewModelSelection
          : defaults.singleTurnModelSelection !== undefined
            ? defaults.singleTurnModelSelection
            : defaults.reviewModelSelection;

  const deepReviewModelSelection =
    sess?.deepReviewModelSelection !== undefined
      ? sess.deepReviewModelSelection
      : sess?.reviewModelSelection !== undefined
        ? sess.reviewModelSelection
        : tpl?.reviewModelSelection !== undefined
          ? tpl.reviewModelSelection
          : defaults.deepReviewModelSelection !== undefined
            ? defaults.deepReviewModelSelection
            : defaults.reviewModelSelection;

  return {
    ...defaults,
    ...sess,
    planReview,
    deliveryReview,
    ...(reviewModelSelection !== undefined ? { reviewModelSelection } : {}),
    ...(singleTurnModelSelection !== undefined ? { singleTurnModelSelection } : {}),
    ...(deepReviewModelSelection !== undefined ? { deepReviewModelSelection } : {}),
  };
}

/** Lists live available providers and their visible models for inline coordinator tier pickers. */
export function listSelectableCoordinatorProviderModels(input: {
  readonly settings: CoordinatorResolutionSettingsSlice;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly projectId: ProjectId | null;
  readonly orchestrationCapableInstanceIds?: ReadonlySet<ProviderInstanceId> | undefined;
  readonly allowReviewOnly?: boolean | undefined;
  readonly extraReviewOnlyInstanceIds?: ReadonlySet<ProviderInstanceId> | undefined;
}): ReadonlyArray<CoordinatorSelectableProviderGroup> {
  const reviewOnlyInstanceIds = resolveReviewOnlyInstanceIds(
    input.settings,
    input.extraReviewOnlyInstanceIds,
  );
  const groups: Array<CoordinatorSelectableProviderGroup> = [];
  for (const provider of input.providers) {
    const reason = providerUnavailabilityReason({
      provider,
      settings: input.settings,
      projectId: input.projectId,
      orchestrationCapableInstanceIds: input.orchestrationCapableInstanceIds,
      allowReviewOnly: input.allowReviewOnly,
      reviewOnlyInstanceIds,
    });
    if (reason !== null || provider.models.length === 0) {
      continue;
    }
    const preferences = input.settings.providerModelPreferences?.[provider.instanceId];
    const hiddenSet = new Set(preferences?.hiddenModels ?? []);
    const visible = provider.models.filter((model) => !hiddenSet.has(model.slug));
    const afterHidden = visible.length > 0 ? visible : provider.models;
    const nonLegacy = afterHidden.filter((model) => model.isLegacy !== true);
    const pool = nonLegacy.length > 0 ? nonLegacy : afterHidden;
    const models =
      input.allowReviewOnly === true
        ? pool
        : pool.filter(
            (model) =>
              !isReviewOnlyModelTarget(
                input.settings,
                { instanceId: provider.instanceId, model: model.slug },
                reviewOnlyInstanceIds,
              ),
          );
    if (models.length > 0) {
      groups.push({ provider, models });
    }
  }
  return groups;
}

/**
 * Deterministically resolves L0/L1/L2 model selections against live available providers:
 * thread overrides take precedence over template pins, and unpinned tiers follow `rootModelSelection`.
 */
export function resolveCoordinatorModels(
  input: ResolveCoordinatorModelsInput,
): ResolvedCoordinatorConfiguration {
  const {
    settings,
    providers,
    projectId,
    coordinatorMode,
    rootModelSelection,
    orchestrationCapableInstanceIds,
    callerTier = "L0",
    allowReviewOnly = false,
    extraReviewOnlyInstanceIds,
    usageLimitSources,
    now,
  } = input;
  const effectiveTemplateId = input.templateId ?? coordinatorMode?.templateId;
  const tierModelOverrides =
    input.tierModelOverrides !== undefined
      ? input.tierModelOverrides
      : coordinatorMode?.tierModelOverrides;
  const templateLookup = resolveCoordinatorRoleTemplate(settings, effectiveTemplateId);
  const { template } = templateLookup;
  const reviewOnlyInstanceIds = resolveReviewOnlyInstanceIds(settings, extraReviewOnlyInstanceIds);

  const usableProviders: Array<ServerProvider> = [];
  const usableByInstanceId = new Map<ProviderInstanceId, ServerProvider>();
  const unavailableReasonByInstanceId = new Map<ProviderInstanceId, string>();

  for (const provider of providers) {
    const reason = providerUnavailabilityReason({
      provider,
      settings,
      projectId,
      orchestrationCapableInstanceIds,
      allowReviewOnly,
      reviewOnlyInstanceIds,
      usageLimitSources,
      now,
    });
    if (reason === null) {
      usableProviders.push(provider);
      usableByInstanceId.set(provider.instanceId, provider);
    } else {
      unavailableReasonByInstanceId.set(provider.instanceId, reason);
    }
  }

  const validateSelection = (
    selection: ModelSelection,
  ):
    | { readonly ok: true; readonly selection: ModelSelection }
    | { readonly ok: false; readonly reason: string } => {
    if (!allowReviewOnly && isReviewOnlyModelTarget(settings, selection, reviewOnlyInstanceIds)) {
      return {
        ok: false,
        reason: `Model "${selection.instanceId}/${selection.model}" is designated as review-only and cannot be selected for routine execution.`,
      };
    }
    const provider = usableByInstanceId.get(selection.instanceId);
    if (provider === undefined) {
      return {
        ok: false,
        reason:
          unavailableReasonByInstanceId.get(selection.instanceId) ??
          `Provider "${selection.instanceId}" is not available.`,
      };
    }
    const matched = matchProviderModel(provider, selection.model);
    if (matched === undefined) {
      return {
        ok: false,
        reason: `Configured model "${selection.model}" is not available on provider "${selection.instanceId}".`,
      };
    }
    const sanitizedOptions = sanitizeSelectionOptions(
      selection.options,
      matched.capabilities?.optionDescriptors,
    );
    const resolvedSelection = createModelSelection(
      provider.instanceId,
      matched.slug,
      sanitizedOptions,
    );
    if (
      !allowReviewOnly &&
      isReviewOnlyModelTarget(settings, resolvedSelection, reviewOnlyInstanceIds)
    ) {
      return {
        ok: false,
        reason: `Model "${resolvedSelection.instanceId}/${resolvedSelection.model}" is designated as review-only and cannot be selected for routine execution.`,
      };
    }
    const exhaustedHttpQuota = exhaustedHttpQuotaWindow(
      provider.instanceId,
      usageLimitSources,
      now,
      resolvedSelection.model,
    );
    if (exhaustedHttpQuota !== undefined) {
      const detail = exhaustedHttpQuota.window.displayValue
        ? ` (${exhaustedHttpQuota.window.displayValue})`
        : "";
      return {
        ok: false,
        reason: `Provider "${provider.instanceId}" quota exhausted for model "${resolvedSelection.model}" (${exhaustedHttpQuota.window.label}${detail}).`,
      };
    }
    return {
      ok: true,
      selection: resolvedSelection,
    };
  };

  const resolveBaselineSelection = ():
    | { readonly ok: true; readonly selection: ModelSelection }
    | { readonly ok: false; readonly reason: string } => {
    if (rootModelSelection !== undefined && rootModelSelection !== null) {
      return validateSelection(rootModelSelection);
    }
    if (settings.defaultModelSelection !== null) {
      const defaultCheck = validateSelection(settings.defaultModelSelection);
      if (defaultCheck.ok) {
        return defaultCheck;
      }
    }
    if (settings.fallbackModelSelection !== null) {
      const fallbackCheck = validateSelection(settings.fallbackModelSelection);
      if (fallbackCheck.ok) {
        return fallbackCheck;
      }
    }
    for (const provider of usableProviders) {
      const firstModel = pickFirstVisibleProviderModel(provider, settings);
      if (firstModel !== null) {
        return { ok: true, selection: firstModel };
      }
    }
    return {
      ok: false,
      reason: "No enabled and available provider models found.",
    };
  };

  const baseline = resolveBaselineSelection();

  const resolveBaselineTier = (tier: CoordinatorTier): ResolvedCoordinatorTierModel =>
    baseline.ok
      ? {
          tier,
          modelSelection: baseline.selection,
          configuredModelSelection: null,
          source: "root_thread",
          fallbackUsed: false,
          fallbackReason: null,
        }
      : {
          tier,
          modelSelection: null,
          configuredModelSelection: null,
          source: "unavailable",
          fallbackUsed: false,
          fallbackReason: baseline.reason,
        };

  const resolveConfiguredOrOverrideTier = (
    tier: CoordinatorTier,
    resolveUnpinned: () => ResolvedCoordinatorTierModel,
  ): ResolvedCoordinatorTierModel => {
    if (
      tierModelOverrides !== undefined &&
      tierModelOverrides !== null &&
      Object.hasOwn(tierModelOverrides, tier)
    ) {
      const override = tierModelOverrides[tier];
      if (override !== undefined) {
        if (override === null) {
          return resolveUnpinned();
        }
        const overrideCheck = validateSelection(override);
        if (overrideCheck.ok) {
          return {
            tier,
            modelSelection: overrideCheck.selection,
            configuredModelSelection: override,
            source: "thread_override",
            fallbackUsed: false,
            fallbackReason: null,
          };
        }
        return {
          tier,
          modelSelection: null,
          configuredModelSelection: override,
          source: "unavailable",
          fallbackUsed: false,
          fallbackReason: overrideCheck.reason,
        };
      }
    }

    const configured = template.tierModels[tier];
    if (configured !== null) {
      const configuredCheck = validateSelection(configured);
      if (configuredCheck.ok) {
        return {
          tier,
          modelSelection: configuredCheck.selection,
          configuredModelSelection: configured,
          source: "template_configured",
          fallbackUsed: false,
          fallbackReason: null,
        };
      }
      return {
        tier,
        modelSelection: null,
        configuredModelSelection: configured,
        source: "unavailable",
        fallbackUsed: false,
        fallbackReason: configuredCheck.reason,
      };
    }

    return resolveUnpinned();
  };

  const resolvedL0 = resolveConfiguredOrOverrideTier("L0", () => resolveBaselineTier("L0"));

  const resolveFollowL0Tier = (tier: "L1" | "L2"): ResolvedCoordinatorTierModel =>
    resolvedL0.modelSelection !== null
      ? {
          tier,
          modelSelection: resolvedL0.modelSelection,
          configuredModelSelection: null,
          source: "root_thread",
          fallbackUsed: false,
          fallbackReason: null,
        }
      : resolveBaselineTier(tier);

  const resolvedL1 =
    callerTier === "L1"
      ? resolveBaselineTier("L1")
      : resolveConfiguredOrOverrideTier("L1", () => resolveFollowL0Tier("L1"));
  const resolvedL2 = resolveConfiguredOrOverrideTier("L2", () => resolveFollowL0Tier("L2"));

  const conditionalRoutes = coordinatorMode?.conditionalRoutes ?? template.conditionalRoutes ?? [];
  const effectiveInstructions = coordinatorMode?.instructionsOverride ?? template.instructions;
  const effectiveReviewSettings = resolveEffectiveCoordinatorReviewSettings({
    coordinatorMode,
    template,
    settings,
  });
  const effectiveFallbackModelSelection: ModelSelection | null =
    coordinatorMode?.fallbackModelSelection !== undefined
      ? coordinatorMode.fallbackModelSelection
      : template.fallbackModelSelection !== undefined
        ? template.fallbackModelSelection
        : (settings.fallbackModelSelection ?? null);

  return {
    template,
    requestedTemplateId: templateLookup.requestedTemplateId,
    templateFallbackUsed: templateLookup.templateFallbackUsed,
    templateFallbackReason: templateLookup.templateFallbackReason,
    tiers: {
      L0: resolvedL0,
      L1: resolvedL1,
      L2: resolvedL2,
    },
    conditionalRoutes,
    effectiveInstructions,
    effectiveReviewSettings,
    effectiveFallbackModelSelection,
  };
}

export interface ResolveCoordinatorDelegationTargetInput {
  readonly coordinatorMode: ThreadCoordinatorMode | null | undefined;
  readonly settings: CoordinatorResolutionSettingsSlice;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly projectId: ProjectId | null;
  readonly rootModelSelection: ModelSelection;
  readonly callerTier: "L0" | "L1";
  readonly role?: string | undefined;
  readonly explicitTier?: "L1" | "L2" | undefined;
  readonly orchestrationCapableInstanceIds?: ReadonlySet<ProviderInstanceId> | undefined;
}

export type ResolvedCoordinatorDelegationTarget =
  | {
      readonly ok: true;
      readonly mode: "legacy_inherit";
    }
  | {
      readonly ok: true;
      readonly mode: "coordinator_resolved";
      readonly targetTier: "L1" | "L2" | "review";
      readonly modelSelection: ModelSelection;
      readonly expectedTarget: ModelSelection;
      readonly expectedSource: ModelTargetOrigin;
      readonly resolvedConfig: ResolvedCoordinatorConfiguration;
      readonly fallbackUsed?: boolean | undefined;
      readonly fallbackReason?: string | null | undefined;
    }
  | {
      readonly ok: false;
      readonly targetTier: "L1" | "L2" | "review";
      readonly expectedTarget: ModelSelection | null;
      readonly expectedSource: ModelTargetOrigin;
      readonly reason: string;
    };

const SUBSCRIPTION_EXECUTE_TIER_RANK: Record<CoordinatorModelProfile["tierClass"], number> = {
  economy: 0,
  standard: 1,
  unknown: 2,
  premium: 3,
};

function matchCoordinatorModelProfile(
  profiles: Readonly<Record<string, CoordinatorModelProfile>> | undefined,
  selection: Pick<ModelSelection, "instanceId" | "model">,
): CoordinatorModelProfile | undefined {
  if (!profiles) return undefined;
  const loweredModel = selection.model.toLowerCase();
  let wildcardMatch: CoordinatorModelProfile | undefined;
  for (const profile of Object.values(profiles)) {
    if (profile.providerInstanceId !== selection.instanceId) continue;
    if (profile.model.toLowerCase() === loweredModel) {
      return profile;
    }
    if (wildcardMatch === undefined && (profile.model === "*" || profile.model === "")) {
      wildcardMatch = profile;
    }
  }
  return wildcardMatch;
}

function findSubscriptionExecuteFallback(input: {
  readonly settings: CoordinatorResolutionSettingsSlice;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly projectId: ProjectId | null;
  readonly orchestrationCapableInstanceIds?: ReadonlySet<ProviderInstanceId> | undefined;
  readonly extraReviewOnlyInstanceIds?: ReadonlySet<ProviderInstanceId> | undefined;
}): { readonly selection: ModelSelection; readonly profile: CoordinatorModelProfile } | null {
  const profiles = input.settings.coordinatorModelProfiles;
  if (!profiles) return null;

  const reviewOnlyInstanceIds = resolveReviewOnlyInstanceIds(
    input.settings,
    input.extraReviewOnlyInstanceIds,
  );
  const usableByInstanceId = new Map<ProviderInstanceId, ServerProvider>();
  for (const provider of input.providers) {
    const reason = providerUnavailabilityReason({
      provider,
      settings: input.settings,
      projectId: input.projectId,
      orchestrationCapableInstanceIds: input.orchestrationCapableInstanceIds,
      allowReviewOnly: false,
      reviewOnlyInstanceIds,
    });
    if (reason === null) {
      usableByInstanceId.set(provider.instanceId, provider);
    }
  }

  const candidates: Array<{
    readonly key: string;
    readonly rank: number;
    readonly selection: ModelSelection;
    readonly profile: CoordinatorModelProfile;
  }> = [];

  for (const [key, profile] of Object.entries(profiles).sort(([a], [b]) => a.localeCompare(b))) {
    if (profile.billingMode !== "subscription") continue;
    if (profile.reviewOnly) continue;
    if (!profile.allowedRoles.includes("execute")) continue;

    const provider = usableByInstanceId.get(profile.providerInstanceId);
    if (provider === undefined || provider.models.length === 0) continue;

    let resolvedSelection: ModelSelection | null = null;
    if (profile.model === "*" || profile.model === "") {
      const preferences = input.settings.providerModelPreferences?.[provider.instanceId];
      const hiddenSet = new Set(preferences?.hiddenModels ?? []);
      const visible = provider.models.filter((model) => !hiddenSet.has(model.slug));
      const afterHidden = visible.length > 0 ? visible : provider.models;
      const nonLegacy = afterHidden.filter((model) => model.isLegacy !== true);
      const pool = nonLegacy.length > 0 ? nonLegacy : afterHidden;
      const eligibleModel = pool.find((model) => {
        const candidateSelection = { instanceId: provider.instanceId, model: model.slug };
        if (isReviewOnlyModelTarget(input.settings, candidateSelection, reviewOnlyInstanceIds)) {
          return false;
        }
        const matched = matchCoordinatorModelProfile(profiles, candidateSelection);
        return matched?.billingMode !== "pay_as_you_go";
      });
      if (eligibleModel !== undefined) {
        resolvedSelection = createModelSelection(provider.instanceId, eligibleModel.slug);
      }
    } else {
      const matchedModel = matchProviderModel(provider, profile.model);
      if (matchedModel !== undefined) {
        const candidateSelection = createModelSelection(provider.instanceId, matchedModel.slug);
        if (!isReviewOnlyModelTarget(input.settings, candidateSelection, reviewOnlyInstanceIds)) {
          resolvedSelection = candidateSelection;
        }
      }
    }

    if (resolvedSelection === null) continue;
    candidates.push({
      key,
      rank: SUBSCRIPTION_EXECUTE_TIER_RANK[profile.tierClass],
      selection: resolvedSelection,
      profile,
    });
  }

  if (candidates.length === 0) return null;
  candidates.sort((left, right) =>
    left.rank !== right.rank ? left.rank - right.rank : left.key.localeCompare(right.key),
  );
  const best = candidates[0]!;
  return { selection: best.selection, profile: best.profile };
}

function mapTierSourceToTargetOrigin(
  source: ResolvedCoordinatorTierModel["source"],
): ModelTargetOrigin {
  switch (source) {
    case "thread_override":
      return "thread_override";
    case "template_configured":
      return "template_configured";
    case "root_thread":
    case "dynamic_available":
    case "fallback_available":
    case "unavailable":
      return "follow_current";
  }
}

/**
 * Panel-aligned server target resolver used when a coordinator thread dispatches a task
 * or stage relay with omitted target fields. Prevents pinned economy tiers from silently
 * inheriting an expensive parent model, and fails loudly when a pinned target is unavailable.
 */
export function resolveCoordinatorDelegationTarget(
  input: ResolveCoordinatorDelegationTargetInput,
): ResolvedCoordinatorDelegationTarget {
  const { coordinatorMode, settings, providers, projectId, rootModelSelection, callerTier } = input;
  if (coordinatorMode?.enabled !== true) {
    return { ok: true, mode: "legacy_inherit" };
  }

  const extraReviewOnly = new Set(coordinatorMode.reviewSettings?.reviewOnlyInstanceIds ?? []);

  // Review steps resolve strictly via method-specific review bindings and NEVER fall through
  // to routine coordinator execution tiers when no review binding is configured.
  if (
    input.role === "review" ||
    input.role === "single_turn_review" ||
    input.role === "deep_review"
  ) {
    const method: CoordinatorReviewMethod =
      input.role === "single_turn_review" ? "single_turn" : "deep";
    const strictResolved = resolveCoordinatorReviewTarget({
      method,
      coordinatorMode,
      settings,
      providers,
      projectId,
      rootModelSelection,
      orchestrationCapableInstanceIds: input.orchestrationCapableInstanceIds,
    });
    if (!strictResolved.ok) {
      return {
        ok: false,
        targetTier: "review",
        expectedTarget: strictResolved.requestedBinding,
        expectedSource: "review_only",
        reason: strictResolved.reason,
      };
    }
    if (strictResolved.transportKind !== "workspace_agent") {
      return {
        ok: false,
        targetTier: "review",
        expectedTarget: strictResolved.requestedBinding,
        expectedSource: "review_only",
        reason: `Single-pass text-only reviewer "${strictResolved.resolvedBinding.instanceId}/${strictResolved.resolvedBinding.model}" must run through the isolated single-pass review dispatcher rather than workspace delegation.`,
      };
    }
    return {
      ok: true,
      mode: "coordinator_resolved",
      targetTier: "review",
      modelSelection: strictResolved.resolvedBinding,
      expectedTarget: strictResolved.requestedBinding,
      expectedSource: "review_only",
      resolvedConfig: strictResolved.resolvedConfig,
    };
  }

  const resolved = resolveCoordinatorModels({
    settings,
    providers,
    projectId,
    coordinatorMode,
    templateId: coordinatorMode.templateId,
    tierModelOverrides: coordinatorMode.tierModelOverrides,
    rootModelSelection,
    callerTier,
    allowReviewOnly: false,
    extraReviewOnlyInstanceIds: extraReviewOnly,
    orchestrationCapableInstanceIds: input.orchestrationCapableInstanceIds,
  });

  const overrides = coordinatorMode.tierModelOverrides;
  const hasExplicitL1Override =
    overrides !== undefined && Object.hasOwn(overrides, "L1") && overrides.L1 !== undefined;
  const hasTemplateL1Pin = resolved.template.tierModels.L1 !== null;
  const hasL2Pin =
    (overrides !== undefined && Object.hasOwn(overrides, "L2") && overrides.L2 != null) ||
    resolved.template.tierModels.L2 !== null;

  let targetTier: "L1" | "L2";
  if (callerTier === "L1") {
    targetTier = "L2";
  } else if (input.explicitTier !== undefined) {
    targetTier = input.explicitTier;
  } else if (hasExplicitL1Override || hasTemplateL1Pin) {
    targetTier = "L1";
  } else if (hasL2Pin) {
    // When only the economy/lightweight L2 tier is pinned (and L1 is not explicitly set to follow current),
    // omit-target dispatches resolve to L2 instead of silently falling back to the expensive L0 parent.
    targetTier = "L2";
  } else {
    targetTier = "L1";
  }

  const resolvedTier = resolved.tiers[targetTier];
  const expectedSource: ModelTargetOrigin =
    resolvedTier.source === "unavailable"
      ? overrides && Object.hasOwn(overrides, targetTier) && overrides[targetTier] != null
        ? "thread_override"
        : resolved.template.tierModels[targetTier] !== null
          ? "template_configured"
          : "follow_current"
      : mapTierSourceToTargetOrigin(resolvedTier.source);

  if (resolvedTier.source === "unavailable" || resolvedTier.modelSelection === null) {
    return {
      ok: false,
      targetTier,
      expectedTarget: resolvedTier.configuredModelSelection,
      expectedSource,
      reason:
        resolvedTier.fallbackReason ??
        `Configured ${targetTier} coordinator model is unavailable; dispatch did not start.`,
    };
  }

  // Guard against omit-target subtasks inheriting a pay-as-you-go parent model when a subscription
  // execution profile is available (prefer economy, then standard).
  if (expectedSource === "follow_current" && resolvedTier.source === "root_thread") {
    const parentProfile = matchCoordinatorModelProfile(
      settings.coordinatorModelProfiles,
      resolvedTier.modelSelection,
    );
    if (parentProfile?.billingMode === "pay_as_you_go") {
      const subscriptionFallback = findSubscriptionExecuteFallback({
        settings,
        providers,
        projectId,
        orchestrationCapableInstanceIds: input.orchestrationCapableInstanceIds,
        extraReviewOnlyInstanceIds: extraReviewOnly,
      });
      if (subscriptionFallback !== null) {
        const fallbackReason = `Guarded omit-target delegation from inheriting pay-as-you-go parent "${resolvedTier.modelSelection.instanceId}/${resolvedTier.modelSelection.model}"; routed to subscription ${subscriptionFallback.profile.tierClass} execute profile "${subscriptionFallback.selection.instanceId}/${subscriptionFallback.selection.model}".`;
        const guardedTier: ResolvedCoordinatorTierModel = {
          ...resolvedTier,
          modelSelection: subscriptionFallback.selection,
          source: "fallback_available",
          fallbackUsed: true,
          fallbackReason,
        };
        return {
          ok: true,
          mode: "coordinator_resolved",
          targetTier,
          modelSelection: subscriptionFallback.selection,
          expectedTarget: subscriptionFallback.selection,
          expectedSource,
          fallbackUsed: true,
          fallbackReason,
          resolvedConfig: {
            ...resolved,
            tiers: {
              ...resolved.tiers,
              [targetTier]: guardedTier,
            },
          },
        };
      }
    }
  }

  return {
    ok: true,
    mode: "coordinator_resolved",
    targetTier,
    modelSelection: resolvedTier.modelSelection,
    expectedTarget: resolvedTier.configuredModelSelection ?? resolvedTier.modelSelection,
    expectedSource,
    fallbackUsed: false,
    fallbackReason: null,
    resolvedConfig: resolved,
  };
}

export type ReviewTargetBlockedCode =
  | "missing_binding"
  | "binding_disabled"
  | "binding_unavailable"
  | "unsupported_isolation"
  | "workspace_capability_required"
  | "review_only_write_forbidden"
  | "repair_authorization_required"
  | "unsupported_sandbox_enforcement";

export interface ResolveCoordinatorReviewTargetInput {
  readonly method: CoordinatorReviewMethod;
  readonly coordinatorMode?: ThreadCoordinatorMode | null | undefined;
  readonly settings: CoordinatorResolutionSettingsSlice;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly projectId: ProjectId | null;
  readonly rootModelSelection?: ModelSelection | null | undefined;
  readonly orchestrationCapableInstanceIds?: ReadonlySet<ProviderInstanceId> | undefined;
  /** Optional explicit user override binding for a one-time request. */
  readonly explicitSelection?: ModelSelection | null | undefined;
  /** When true (user-authorized scoped repair), preserves strict `reviewOnly` exclusions. */
  readonly requireWriteAccess?: boolean | undefined;
  /**
   * Documented legacy migration fallback: only falls back to deprecated `reviewModelSelection`
   * when the method-specific binding (`singleTurnModelSelection` / `deepReviewModelSelection`)
   * is unset. Never falls back to routine execution tiers or the main chat model.
   */
  readonly allowLegacyReviewModelFallback?: boolean | undefined;
}

export type ResolvedCoordinatorReviewTarget =
  | {
      readonly ok: true;
      readonly method: "single_turn";
      readonly transportKind: "text_generator";
      readonly requestedBinding: ModelSelection;
      readonly resolvedBinding: ModelSelection;
      readonly bindingRevision: string;
      readonly enforcedAccessMode: CoordinatorReviewEnforcedAccessMode;
      readonly textGeneratorKind: TextGeneratorKind;
      readonly endpointHost: string;
      readonly bindingLabel: string;
    }
  | {
      readonly ok: true;
      readonly method: "single_turn";
      readonly transportKind: "provider_text_generation";
      readonly requestedBinding: ModelSelection;
      readonly resolvedBinding: ModelSelection;
      readonly bindingRevision: string;
      readonly enforcedAccessMode: CoordinatorReviewEnforcedAccessMode;
      readonly driverKind: string;
      readonly bindingLabel: string;
    }
  | {
      readonly ok: true;
      readonly method: "deep";
      readonly transportKind: "workspace_agent";
      readonly requestedBinding: ModelSelection;
      readonly resolvedBinding: ModelSelection;
      readonly bindingRevision: string;
      readonly enforcedAccessMode: CoordinatorReviewEnforcedAccessMode;
      readonly driverKind: string;
      readonly bindingLabel: string;
      readonly resolvedConfig: ResolvedCoordinatorConfiguration;
    }
  | {
      readonly ok: false;
      readonly method: CoordinatorReviewMethod;
      readonly blockedCode: ReviewTargetBlockedCode;
      readonly requestedBinding: ModelSelection | null;
      readonly reason: string;
    };

function extractEndpointHost(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl.trim();
  }
}

/**
 * Strictly resolves a review target for either `single_turn` or `deep` review in both ordinary chat
 * and coordinator mode. Produces ZERO fallback to routine tiers or the main chat model: any missing,
 * disabled, unavailable, or capability-mismatched binding returns a typed blocked result.
 */
export function resolveCoordinatorReviewTarget(
  input: ResolveCoordinatorReviewTargetInput,
): ResolvedCoordinatorReviewTarget {
  const { method, coordinatorMode, settings, providers, projectId } = input;
  const allowLegacy = input.allowLegacyReviewModelFallback !== false;
  const templateReviewModel = resolveCoordinatorRoleTemplate(settings, coordinatorMode?.templateId)
    .template.reviewSettings?.reviewModelSelection;

  const candidate: ModelSelection | null =
    input.explicitSelection ??
    (method === "single_turn"
      ? (coordinatorMode?.reviewSettings?.singleTurnModelSelection ??
        (allowLegacy ? coordinatorMode?.reviewSettings?.reviewModelSelection : undefined) ??
        templateReviewModel ??
        settings.coordinatorReviewDefaults?.singleTurnModelSelection ??
        (allowLegacy ? settings.coordinatorReviewDefaults?.reviewModelSelection : undefined) ??
        null)
      : (coordinatorMode?.reviewSettings?.deepReviewModelSelection ??
        (allowLegacy ? coordinatorMode?.reviewSettings?.reviewModelSelection : undefined) ??
        templateReviewModel ??
        settings.coordinatorReviewDefaults?.deepReviewModelSelection ??
        (allowLegacy ? settings.coordinatorReviewDefaults?.reviewModelSelection : undefined) ??
        null));

  if (candidate === null) {
    return {
      ok: false,
      method,
      blockedCode: "missing_binding",
      requestedBinding: null,
      reason:
        method === "single_turn"
          ? "No Single-pass review model is configured. Bind a configured provider or text generator in Settings → AI Review."
          : "No Deep review model is configured. Bind a workspace-capable provider connection in Settings → AI Review.",
    };
  }

  const textGenerators = settings.textGenerators ?? {};
  const matchedTextGenerator = Object.hasOwn(textGenerators, candidate.instanceId)
    ? textGenerators[candidate.instanceId]
    : undefined;

  if (method === "single_turn") {
    if (matchedTextGenerator !== undefined) {
      if (!matchedTextGenerator.enabled) {
        return {
          ok: false,
          method,
          blockedCode: "binding_disabled",
          requestedBinding: candidate,
          reason: `Configured Single-pass text-only connection "${matchedTextGenerator.label || candidate.instanceId}" is disabled.`,
        };
      }
      if (!matchedTextGenerator.baseUrl.trim() || !candidate.model.trim()) {
        return {
          ok: false,
          method,
          blockedCode: "binding_unavailable",
          requestedBinding: candidate,
          reason: `Configured Single-pass binding "${candidate.instanceId}/${candidate.model}" is incomplete.`,
        };
      }
      const endpointHost = extractEndpointHost(matchedTextGenerator.baseUrl);
      const resolvedBinding = createModelSelection(
        candidate.instanceId,
        candidate.model.trim(),
        candidate.options,
      );
      const bindingRevision = computeResolvedBindingRevision({
        transportKind: "text_generator",
        providerInstanceId: resolvedBinding.instanceId,
        model: resolvedBinding.model,
        driverKind: matchedTextGenerator.kind,
        endpointHost,
        enforcedAccessMode: "isolated_packet_only",
        options: resolvedBinding.options,
      });
      return {
        ok: true,
        method: "single_turn",
        transportKind: "text_generator",
        requestedBinding: candidate,
        resolvedBinding,
        bindingRevision,
        enforcedAccessMode: "isolated_packet_only",
        textGeneratorKind: matchedTextGenerator.kind,
        endpointHost,
        bindingLabel: `${matchedTextGenerator.label || candidate.instanceId} / ${resolvedBinding.model}`,
      };
    }

    const provider = providers.find((item) => item.instanceId === candidate.instanceId);
    if (provider === undefined) {
      return {
        ok: false,
        method,
        blockedCode: "binding_unavailable",
        requestedBinding: candidate,
        reason: `Configured Single-pass review provider "${candidate.instanceId}" is not available on this environment.`,
      };
    }
    const providerLabel = provider.displayName || provider.instanceId;
    const projectOverride =
      projectId === null
        ? undefined
        : settings.projectSettingsOverrides[projectId]?.providerInstances?.[provider.instanceId]
            ?.enabled;
    const instanceConfig = Object.hasOwn(settings.providerInstances, provider.instanceId)
      ? settings.providerInstances[provider.instanceId]
      : undefined;
    const settingsEnabled =
      projectOverride ??
      (instanceConfig !== undefined ? resolveProviderInstanceEnabled(instanceConfig) : undefined);
    if (
      projectOverride === false ||
      settingsEnabled === false ||
      (settingsEnabled !== true && !provider.enabled) ||
      provider.status === "disabled"
    ) {
      return {
        ok: false,
        method,
        blockedCode: "binding_disabled",
        requestedBinding: candidate,
        reason: `Configured Single-pass review provider "${providerLabel}" is disabled.`,
      };
    }
    if (!isProviderTextGenerationCapable(provider)) {
      return {
        ok: false,
        method,
        blockedCode: "unsupported_isolation",
        requestedBinding: candidate,
        reason: `Provider "${providerLabel}" does not support isolated single-pass text generation.`,
      };
    }
    if (
      !isProviderAvailable(provider) ||
      !provider.installed ||
      provider.status === "error" ||
      provider.auth.status === "unauthenticated"
    ) {
      const detail =
        provider.unavailableReason ??
        provider.message ??
        (!provider.installed
          ? `Provider "${providerLabel}" is not installed.`
          : provider.auth.status === "unauthenticated"
            ? `Provider "${providerLabel}" is not authenticated.`
            : `Provider "${providerLabel}" is currently unavailable.`);
      return {
        ok: false,
        method,
        blockedCode: "binding_unavailable",
        requestedBinding: candidate,
        reason: detail,
      };
    }
    const matchedModel = matchProviderModel(provider, candidate.model);
    if (matchedModel === undefined) {
      return {
        ok: false,
        method,
        blockedCode: "binding_unavailable",
        requestedBinding: candidate,
        reason: `Configured Single-pass review model "${candidate.model}" is not available on provider "${providerLabel}".`,
      };
    }
    if (matchedModel.supportsTextGeneration === false) {
      return {
        ok: false,
        method,
        blockedCode: "unsupported_isolation",
        requestedBinding: candidate,
        reason: `Model "${candidate.model}" on "${providerLabel}" does not support isolated single-pass text generation.`,
      };
    }
    const sanitizedOptions = sanitizeSelectionOptions(
      candidate.options,
      matchedModel.capabilities?.optionDescriptors,
    );
    const resolvedBinding = createModelSelection(
      provider.instanceId,
      matchedModel.slug,
      sanitizedOptions,
    );
    const bindingRevision = computeResolvedBindingRevision({
      transportKind: "provider_text_generation",
      providerInstanceId: resolvedBinding.instanceId,
      model: resolvedBinding.model,
      driverKind: provider.driver,
      enforcedAccessMode: "isolated_packet_only",
      options: resolvedBinding.options,
    });
    return {
      ok: true,
      method: "single_turn",
      transportKind: "provider_text_generation",
      requestedBinding: candidate,
      resolvedBinding,
      bindingRevision,
      enforcedAccessMode: "isolated_packet_only",
      driverKind: provider.driver,
      bindingLabel: `${providerLabel} / ${resolvedBinding.model}`,
    };
  }

  // Deep review requires a workspace-capable orchestration provider (never a text-only generator).
  if (matchedTextGenerator !== undefined) {
    return {
      ok: false,
      method,
      blockedCode: "workspace_capability_required",
      requestedBinding: candidate,
      reason: `Deep review requires a workspace-capable provider connection; text-only connection "${matchedTextGenerator.label || candidate.instanceId}" cannot inspect files or run checks.`,
    };
  }

  const extraReviewOnly = new Set(coordinatorMode?.reviewSettings?.reviewOnlyInstanceIds ?? []);
  const allowReviewOnly = input.requireWriteAccess !== true;
  if (
    !allowReviewOnly &&
    isReviewOnlyModelTarget(
      settings,
      candidate,
      resolveReviewOnlyInstanceIds(settings, extraReviewOnly),
    )
  ) {
    return {
      ok: false,
      method,
      blockedCode: "review_only_write_forbidden",
      requestedBinding: candidate,
      reason: `Model "${candidate.instanceId}/${candidate.model}" is marked review-only and cannot be used on a write/repair route.`,
    };
  }

  const resolvedConfig = resolveCoordinatorModels({
    settings,
    providers,
    projectId,
    templateId: coordinatorMode?.templateId,
    tierModelOverrides: { L1: candidate },
    rootModelSelection: input.rootModelSelection ?? null,
    callerTier: "L0",
    allowReviewOnly,
    extraReviewOnlyInstanceIds: extraReviewOnly,
    orchestrationCapableInstanceIds: input.orchestrationCapableInstanceIds,
  });

  const tier = resolvedConfig.tiers.L1;
  if (tier.source === "unavailable" || tier.modelSelection === null) {
    return {
      ok: false,
      method,
      blockedCode: "binding_unavailable",
      requestedBinding: candidate,
      reason:
        tier.fallbackReason ??
        `Configured Deep review model "${candidate.instanceId}/${candidate.model}" is unavailable.`,
    };
  }

  const provider = providers.find((item) => item.instanceId === tier.modelSelection!.instanceId);
  const driverKind = provider?.driver ?? "unknown";
  if (!supportsDeepReviewSandboxEnforcement(driverKind, input.requireWriteAccess === true)) {
    return {
      ok: false,
      method,
      blockedCode: "unsupported_sandbox_enforcement",
      requestedBinding: candidate,
      reason:
        input.requireWriteAccess === true
          ? `Provider driver "${driverKind}" cannot machine-enforce exclusive per-path write boundaries for scoped repair; dispatch was blocked to prevent broader write access.`
          : `Provider driver "${driverKind}" cannot machine-enforce a read-only workspace sandbox for deep review; dispatch was blocked.`,
    };
  }
  const enforcedAccessMode: CoordinatorReviewEnforcedAccessMode =
    input.requireWriteAccess === true ? "authorized_scoped_repair" : "scoped_readonly_workspace";
  const bindingRevision = computeResolvedBindingRevision({
    transportKind: "workspace_agent",
    providerInstanceId: tier.modelSelection.instanceId,
    model: tier.modelSelection.model,
    driverKind,
    enforcedAccessMode,
    options: tier.modelSelection.options,
  });

  return {
    ok: true,
    method: "deep",
    transportKind: "workspace_agent",
    requestedBinding: candidate,
    resolvedBinding: tier.modelSelection,
    bindingRevision,
    enforcedAccessMode,
    driverKind,
    bindingLabel: `${provider?.displayName ?? tier.modelSelection.instanceId} / ${tier.modelSelection.model}`,
    resolvedConfig,
  };
}

/**
 * Best-effort host runtime locale (for example `"zh-CN"` or `"en-US"`) used as a fallback when an
 * MCP caller enables coordinator mode without supplying an explicit `preferredLocale`.
 */
export function resolveHostDefaultLocale(): string | undefined {
  try {
    const locale = Intl.DateTimeFormat().resolvedOptions().locale?.trim();
    return locale && locale.length > 0 ? locale : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Merges an ergonomic MCP coordinator/AI-Review configuration input onto an existing thread's
 * `ThreadCoordinatorMode` (or initializes one for a new thread), preserving runtime state.
 */
export function buildThreadCoordinatorModeFromConfig(input: {
  readonly config: CoordinatorThreadConfigInput;
  readonly currentMode?: ThreadCoordinatorMode | null | undefined;
  readonly rootModelSelection?: ModelSelection | null | undefined;
  readonly settings?:
    | Pick<ServerSettings, "defaultCoordinatorRoleTemplateId" | "coordinatorReviewDefaults">
    | undefined;
  readonly defaultLocale?: string | undefined;
}): ThreadCoordinatorMode {
  const { config, currentMode, rootModelSelection, settings, defaultLocale } = input;

  let enabled: boolean;
  let strategy: SelectableCoordinatorStrategy;
  if (config.enabled === false) {
    enabled = false;
    strategy = "off";
  } else if (config.strategy !== undefined) {
    strategy = normalizeCoordinatorStrategy(config.strategy);
    enabled = strategy !== "off";
  } else if (config.enabled === true) {
    enabled = true;
    const normalizedCurrent =
      currentMode?.strategy !== undefined
        ? normalizeCoordinatorStrategy(currentMode.strategy)
        : undefined;
    strategy =
      normalizedCurrent !== undefined && normalizedCurrent !== "off" ? normalizedCurrent : "auto";
  } else {
    enabled = currentMode?.enabled ?? false;
    strategy =
      currentMode?.strategy !== undefined
        ? normalizeCoordinatorStrategy(currentMode.strategy)
        : enabled
          ? "auto"
          : "off";
  }

  const templateId =
    config.templateId ??
    currentMode?.templateId ??
    settings?.defaultCoordinatorRoleTemplateId ??
    DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID;

  const tierModelOverrides =
    config.tierModelOverrides === null
      ? undefined
      : config.tierModelOverrides !== undefined
        ? normalizeCoordinatorTierModelOverrides(config.tierModelOverrides)
        : currentMode?.tierModelOverrides;

  const conditionalRoutes =
    config.conditionalRoutes !== undefined
      ? config.conditionalRoutes
      : currentMode?.conditionalRoutes;

  const fallbackModelSelection =
    config.fallbackModelSelection !== undefined
      ? config.fallbackModelSelection
      : currentMode?.fallbackModelSelection;

  const instructionsOverride =
    config.instructionsOverride !== undefined
      ? config.instructionsOverride
      : currentMode?.instructionsOverride;

  const childRuntimeMode = config.childRuntimeMode ?? currentMode?.childRuntimeMode;

  const hasReviewUpdate =
    config.planReview !== undefined ||
    config.deliveryReview !== undefined ||
    config.reviewScope !== undefined;
  const baseReview: CoordinatorReviewSettings =
    currentMode?.reviewSettings ??
    settings?.coordinatorReviewDefaults ??
    DEFAULT_COORDINATOR_REVIEW_SETTINGS;
  const reviewSettings: CoordinatorReviewSettings | undefined = hasReviewUpdate
    ? {
        ...baseReview,
        planReview: config.planReview ?? baseReview.planReview ?? "auto",
        deliveryReview: config.deliveryReview ?? baseReview.deliveryReview ?? "auto",
        ...(config.reviewScope !== undefined ? { scope: config.reviewScope } : {}),
        ...(config.planReview !== undefined
          ? {
              planReviewScope: config.reviewScope ?? baseReview.planReviewScope ?? "thread",
              planReviewSource: "user_instruction" as const,
            }
          : {}),
        ...(config.deliveryReview !== undefined
          ? {
              deliveryReviewScope: config.reviewScope ?? baseReview.deliveryReviewScope ?? "thread",
              deliveryReviewSource: "user_instruction" as const,
            }
          : {}),
      }
    : currentMode?.reviewSettings;

  const residentMainModelSelection = enabled
    ? currentMode?.stageModelSelection != null
      ? (currentMode.residentMainModelSelection ?? rootModelSelection ?? undefined)
      : (rootModelSelection ?? currentMode?.residentMainModelSelection ?? undefined)
    : currentMode?.residentMainModelSelection;

  const preferredLocale =
    config.preferredLocale ??
    currentMode?.preferredLocale ??
    (defaultLocale?.trim() ? defaultLocale.trim() : undefined);

  return {
    ...currentMode,
    enabled,
    strategy,
    source: "user_instruction",
    templateId,
    ...(tierModelOverrides !== undefined
      ? { tierModelOverrides }
      : { tierModelOverrides: undefined }),
    ...(conditionalRoutes !== undefined ? { conditionalRoutes } : {}),
    ...(fallbackModelSelection !== undefined ? { fallbackModelSelection } : {}),
    ...(instructionsOverride !== undefined ? { instructionsOverride } : {}),
    ...(childRuntimeMode !== undefined ? { childRuntimeMode } : {}),
    ...(residentMainModelSelection !== undefined ? { residentMainModelSelection } : {}),
    ...(preferredLocale !== undefined ? { preferredLocale } : {}),
    ...(reviewSettings !== undefined ? { reviewSettings } : {}),
  };
}

export interface CoordinatorMainModelCostDisciplineInput {
  readonly billingMode?: "subscription" | "pay_as_you_go" | "hybrid" | "unknown" | undefined;
  readonly tierClass?: CoordinatorModelProfile["tierClass"] | undefined;
}

/**
 * Reports whether the resident L0 main model uses pay-as-you-go billing where fragmented serial
 * tool calls and verbose child dumps multiply per-request cost (subscription tiers return false).
 */
export function isPayAsYouGoOrPremiumMainModel(
  input: CoordinatorMainModelCostDisciplineInput | undefined,
): boolean {
  if (!input) return false;
  return input.billingMode === "pay_as_you_go";
}

/** Turn-item shapes the auto-routing guardrail counts as read-only recon work. */
export const ReconReadTurnItem = {
  isReconReadType: (type: string): boolean =>
    type === "file_search" || type === "web_search" || type === "dynamic_tool",
  /** Driver-agnostic read-family tool names; MCP-prefixed variants match on the bare suffix. */
  isReconReadTool: (toolName: string | null | undefined): boolean => {
    if (toolName === null || toolName === undefined) return false;
    const bare = toolName.replace(/^mcp__[a-z0-9_]+__/iu, "");
    return new Set([
      "read",
      "readfile",
      "glob",
      "grep",
      "search",
      "cobyte_thread_read",
      "task_status",
    ]).has(bare.toLowerCase());
  },
} as const;

/** Counts completed read-only recon items in a turn (searches plus read-family tool calls). */
export function countReconReadItems(
  items: ReadonlyArray<{ readonly type: string; readonly toolName?: string | null }>,
): number {
  let count = 0;
  for (const item of items) {
    if (item.type === "dynamic_tool") {
      if (ReconReadTurnItem.isReconReadTool(item.toolName)) count += 1;
    } else if (ReconReadTurnItem.isReconReadType(item.type)) {
      count += 1;
    }
  }
  return count;
}

/** Counts completed direct shell/edit execution items in a turn. */
export function countDirectExecutionOps(items: ReadonlyArray<{ readonly type: string }>): number {
  let count = 0;
  for (const item of items) {
    if (item.type === "command_execution" || item.type === "file_change") {
      count += 1;
    }
  }
  return count;
}

/** Output tokens of a completed turn from host usage records (turn-accumulated, else provider-reported). */
export function turnOutputTokens(input: {
  readonly turnTokenUsage?:
    | { readonly usageStatus: string; readonly outputTokens?: number | undefined }
    | null
    | undefined;
  readonly tokenUsage?: { readonly outputTokens?: number | undefined } | null | undefined;
}): number {
  const { turnTokenUsage, tokenUsage } = input;
  if (turnTokenUsage !== null && turnTokenUsage !== undefined) {
    if (turnTokenUsage.usageStatus === "complete") return turnTokenUsage.outputTokens ?? 0;
  }
  return tokenUsage?.outputTokens ?? 0;
}

/** Triggers non-PAYG auto-routing advisory once combined direct ops exceed 6 (>= 7). */
export const AUTO_ROUTING_RECON_READ_THRESHOLD = 7;
export const AUTO_ROUTING_PAYG_DIRECT_TOOL_THRESHOLD = 2;
export const AUTO_ROUTING_OUTPUT_TOKEN_THRESHOLD = 12_000;

/** Repeat the advisory when output reaches 150% of the last emitted reading. */
const AUTO_ROUTING_ADVISORY_OUTPUT_MULTIPLIER = 1.5;

export function shouldSuppressAutoRoutingAdvisory(
  advisoryState: CoordinatorAdvisoryState | null | undefined,
  reconReads: number,
  outputTokens: number,
  directExecutionOps = 0,
): boolean {
  return (
    advisoryState != null &&
    reconReads <= advisoryState.reconReads &&
    directExecutionOps <= (advisoryState.directExecutionOps ?? 0) &&
    outputTokens < Math.ceil(advisoryState.outputTokens * AUTO_ROUTING_ADVISORY_OUTPUT_MULTIPLIER)
  );
}

export interface AutoRoutingGuardrailInput {
  /** Resolved thread strategy; the advisory only fires on `auto`. */
  readonly strategy: CoordinatorStrategy | "legacy" | "off";
  readonly activeRoute: string | null | undefined;
  /** True when the user explicitly pinned the `direct` route; suppresses the advisory. */
  readonly explicitDirectOverride: boolean;
  readonly reconReads: number;
  readonly directExecutionOps?: number;
  readonly outputTokens: number;
  readonly payAsYouGoOrPremiumMainModel?: boolean;
  readonly reconReadThreshold?: number;
  readonly outputTokenThreshold?: number;
}

/**
 * Advisory-only auto-routing guardrail: in `auto` mode stuck on the default `direct` route,
 * a heavy single turn (> 6 recon reads/ops, i.e. >= 7; >= 2 for pay-as-you-go L0; or >= 12k
 * output tokens) asks L0 to switch to `background_split`. Returns the compact
 * advisory line, or `null` when no nudge applies.
 */
export function evaluateAutoRoutingGuardrail(input: AutoRoutingGuardrailInput): string | null {
  const effectiveRoute = input.activeRoute ?? "direct";
  if (input.strategy !== "auto" || effectiveRoute !== "direct" || input.explicitDirectOverride) {
    return null;
  }
  const directOps = Math.max(0, Math.floor(input.directExecutionOps ?? 0));
  const totalDirectOps = input.reconReads + directOps;
  const isPayg = input.payAsYouGoOrPremiumMainModel === true;
  const opThreshold =
    input.reconReadThreshold ??
    (isPayg ? AUTO_ROUTING_PAYG_DIRECT_TOOL_THRESHOLD : AUTO_ROUTING_RECON_READ_THRESHOLD);
  const tokenThreshold = input.outputTokenThreshold ?? AUTO_ROUTING_OUTPUT_TOKEN_THRESHOLD;
  if (totalDirectOps < opThreshold && input.outputTokens < tokenThreshold) return null;
  const outputK = Math.round(input.outputTokens / 1000);
  if (isPayg) {
    const opsSummary =
      directOps > 0
        ? `${input.reconReads} recon reads, ${directOps} direct shell/edit ops`
        : `${input.reconReads} recon reads`;
    return (
      `- Advisory (pay-as-you-go L0): STOP continuing in direct mode (${opsSummary}, ` +
      `${outputK}k output tokens). Offload remaining recon, routine edits, and shell/verification chores to L2/L1 via \`delegate_task\` (\`background_split\`); reserve L0 strictly for high-value architecture/root-cause analysis, trade-offs, and final acceptance.`
    );
  }
  if (directOps > 0) {
    return (
      `- Advisory: this turn is already heavy in direct mode (${input.reconReads} recon reads, ` +
      `${directOps} direct shell/edit ops, ${outputK}k output tokens). Consider \`background_split\` via \`delegate_task\` for the remaining work instead of continuing directly.`
    );
  }
  return (
    `- Advisory: this turn is already heavy in direct mode (${input.reconReads} recon reads, ` +
    `${outputK}k output tokens). Consider \`background_split\` via \`delegate_task\` for the remaining work instead of continuing directly.`
  );
}

/**
 * Builds compact, high-density anti-fragmentation rules for pay-as-you-go
 * L0 coordinator sessions while staying well within Codex's per-entry byte budget.
 */
export function buildPayAsYouGoAntiFragmentationRules(
  sceneMode: "code" | "general" = "code",
): ReadonlyArray<string> {
  if (sceneMode === "general") {
    return [
      "- Cost discipline (pay-as-you-go L0, minimize turns & context):",
      "  - Reserve L0 for strategy, trade-offs, framing, and acceptance (<=2 quick local tool calls); delegate recon, drafting, and routine chores to L2/L1.",
      "  - Bundle recon: merge multi-file reads, corpus searches, or web research into 1 L2 recon subtask; no serial L0 searches or large-document reads.",
      "  - No raw dumps: require subtasks to return structured summaries only (conclusion, key findings, edge cases, exact refs, verification; <=8000 chars), never paste full docs.",
      "  - Batch & spot-check: launch independent subtasks in parallel; spot-read <=80 lines only if needed; batch minor closing edits in 1 turn.",
      "  - No L0 ops loops: delegate repetitive multi-step batch/publishing/polling loops to L2/L1 (`background_split`).",
    ];
  }
  return [
    "- Cost discipline (pay-as-you-go L0, minimize turns & context):",
    "  - Reserve L0 for architecture/root-cause/trade-offs/acceptance (<=2 quick local tool calls); delegate recon, routine edits, and shell/test chores to L2/L1.",
    "  - Bundle recon: merge multi-file reads, repo search, or web research into 1 L2 recon subtask; no serial L0 searches or large-file reads.",
    "  - No raw dumps: require subtasks to return structured summaries only (conclusion, key findings, edge cases, exact file:line, verification; <=8000 chars), never paste full files.",
    "  - Batch & spot-check: launch independent subtasks in parallel; spot-read <=80 lines only if needed; batch minor closing edits in 1 turn.",
    "  - No L0 ops loops: delegate multi-step Bash/ops (git merges, worktrees, packaging, CI polling) to L2/L1 (`background_split`).",
  ];
}

function modelSelectionsDeepEqual(
  left: ModelSelection | null | undefined,
  right: ModelSelection | null | undefined,
): boolean {
  if ((left ?? null) === null && (right ?? null) === null) return true;
  if (!left || !right) return false;
  if (left.instanceId !== right.instanceId) return false;
  if (left.model !== right.model) return false;
  const leftOpts = left.options ?? [];
  const rightOpts = right.options ?? [];
  if (leftOpts.length !== rightOpts.length) return false;
  const sortedLeft = [...leftOpts].sort((a, b) => a.id.localeCompare(b.id));
  const sortedRight = [...rightOpts].sort((a, b) => a.id.localeCompare(b.id));
  return sortedLeft.every(
    (opt, idx) => opt.id === sortedRight[idx]?.id && opt.value === sortedRight[idx]?.value,
  );
}

function conditionalRoutesDeepEqual(
  left: ReadonlyArray<CoordinatorConditionalRoute>,
  right: ReadonlyArray<CoordinatorConditionalRoute>,
): boolean {
  if (left.length !== right.length) return false;
  return left.every((item, idx) => {
    const other = right[idx];
    return (
      other !== undefined &&
      item.id === other.id &&
      item.enabled === other.enabled &&
      item.condition === other.condition &&
      modelSelectionsDeepEqual(item.target, other.target)
    );
  });
}

/**
 * Reports whether the thread's session-only draft overrides differ from the backing template
 * configuration so the Web UI can offer Save to Template / Save as New / Reset Session actions.
 */
export function hasCoordinatorSessionTemplateModifications(input: {
  readonly coordinatorMode: ThreadCoordinatorMode | null | undefined;
  readonly template: CoordinatorRoleTemplateConfig;
  readonly settings?:
    | Pick<
        CoordinatorResolutionSettingsSlice,
        "coordinatorReviewDefaults" | "fallbackModelSelection"
      >
    | undefined;
}): boolean {
  const { coordinatorMode, template, settings } = input;
  if (!coordinatorMode) return false;

  const overrides = coordinatorMode.tierModelOverrides;
  if (overrides) {
    for (const tier of ["L0", "L1", "L2"] as const) {
      if (Object.hasOwn(overrides, tier) && overrides[tier] !== undefined) {
        if (!modelSelectionsDeepEqual(overrides[tier] ?? null, template.tierModels[tier])) {
          return true;
        }
      }
    }
  }

  if (
    coordinatorMode.conditionalRoutes !== undefined &&
    coordinatorMode.conditionalRoutes !== null
  ) {
    if (
      !conditionalRoutesDeepEqual(
        coordinatorMode.conditionalRoutes,
        template.conditionalRoutes ?? [],
      )
    ) {
      return true;
    }
  }

  if (
    coordinatorMode.instructionsOverride !== undefined &&
    coordinatorMode.instructionsOverride !== null &&
    coordinatorMode.instructionsOverride.trim() !== template.instructions.trim()
  ) {
    return true;
  }

  if (coordinatorMode.fallbackModelSelection !== undefined) {
    const templateEffectiveFallback =
      template.fallbackModelSelection !== undefined
        ? template.fallbackModelSelection
        : (settings?.fallbackModelSelection ?? null);
    if (
      !modelSelectionsDeepEqual(coordinatorMode.fallbackModelSelection, templateEffectiveFallback)
    ) {
      return true;
    }
  }

  if (
    coordinatorMode.childRuntimeMode !== undefined &&
    coordinatorMode.childRuntimeMode !== (template.childRuntimeMode ?? "inherit")
  ) {
    return true;
  }

  if (coordinatorMode.reviewSettings !== undefined) {
    const templateReview = resolveEffectiveCoordinatorReviewSettings({
      template,
      settings,
    });
    const sessionReview = resolveEffectiveCoordinatorReviewSettings({
      coordinatorMode,
      template,
      settings,
    });
    if (
      sessionReview.planReview !== templateReview.planReview ||
      sessionReview.deliveryReview !== templateReview.deliveryReview
    ) {
      return true;
    }
    const templateReviewModel =
      template.reviewSettings?.reviewModelSelection ??
      templateReview.reviewModelSelection ??
      templateReview.singleTurnModelSelection ??
      templateReview.deepReviewModelSelection ??
      null;
    const sessionReviewModel =
      coordinatorMode.reviewSettings.reviewModelSelection !== undefined
        ? coordinatorMode.reviewSettings.reviewModelSelection
        : (sessionReview.reviewModelSelection ??
          sessionReview.singleTurnModelSelection ??
          sessionReview.deepReviewModelSelection ??
          null);
    if (!modelSelectionsDeepEqual(sessionReviewModel, templateReviewModel)) {
      return true;
    }
  }

  return false;
}

/**
 * Extracts a full `CoordinatorRoleTemplateConfig` from the active session's overrides merged onto
 * `baseTemplate` so the user can persist session edits back into the template or save a new one.
 */
export function extractCoordinatorTemplateConfigFromSession(input: {
  readonly coordinatorMode: ThreadCoordinatorMode | null | undefined;
  readonly baseTemplate: CoordinatorRoleTemplateConfig;
  readonly settings?:
    | Pick<
        CoordinatorResolutionSettingsSlice,
        "coordinatorReviewDefaults" | "fallbackModelSelection"
      >
    | undefined;
  readonly name?: string | undefined;
  readonly description?: string | undefined;
}): CoordinatorRoleTemplateConfig {
  const { coordinatorMode, baseTemplate, settings } = input;
  const overrides = coordinatorMode?.tierModelOverrides;
  const resolveTierPin = (tier: CoordinatorTier): ModelSelection | null => {
    if (overrides && Object.hasOwn(overrides, tier) && overrides[tier] !== undefined) {
      return overrides[tier] ?? null;
    }
    return baseTemplate.tierModels[tier];
  };

  const effectiveReview = resolveEffectiveCoordinatorReviewSettings({
    coordinatorMode,
    template: baseTemplate,
    settings,
  });
  const unifiedReviewModel =
    coordinatorMode?.reviewSettings?.reviewModelSelection !== undefined
      ? coordinatorMode.reviewSettings.reviewModelSelection
      : (baseTemplate.reviewSettings?.reviewModelSelection ??
        effectiveReview.reviewModelSelection ??
        effectiveReview.singleTurnModelSelection ??
        effectiveReview.deepReviewModelSelection ??
        null);

  const conditionalRoutes =
    coordinatorMode?.conditionalRoutes !== undefined && coordinatorMode.conditionalRoutes !== null
      ? [...coordinatorMode.conditionalRoutes]
      : [...(baseTemplate.conditionalRoutes ?? [])];

  const instructions =
    coordinatorMode?.instructionsOverride !== undefined &&
    coordinatorMode.instructionsOverride !== null
      ? coordinatorMode.instructionsOverride.trim()
      : baseTemplate.instructions;

  const fallbackModelSelection =
    coordinatorMode?.fallbackModelSelection !== undefined
      ? coordinatorMode.fallbackModelSelection
      : baseTemplate.fallbackModelSelection;

  const childRuntimeMode = coordinatorMode?.childRuntimeMode ?? baseTemplate.childRuntimeMode;

  return {
    name: input.name?.trim() || baseTemplate.name,
    description:
      input.description !== undefined ? input.description.trim() : baseTemplate.description,
    mode: baseTemplate.mode,
    tierModels: {
      L0: resolveTierPin("L0"),
      L1: resolveTierPin("L1"),
      L2: resolveTierPin("L2"),
    },
    preferDelegation: baseTemplate.preferDelegation,
    delegationStrategy: baseTemplate.delegationStrategy,
    instructions,
    ...(baseTemplate.externalCompactionTriggerTokens !== undefined
      ? { externalCompactionTriggerTokens: baseTemplate.externalCompactionTriggerTokens }
      : {}),
    ...(childRuntimeMode !== undefined ? { childRuntimeMode } : {}),
    conditionalRoutes,
    reviewSettings: {
      planReview: effectiveReview.planReview,
      deliveryReview: effectiveReview.deliveryReview,
      reviewModelSelection: unifiedReviewModel,
    },
    ...(fallbackModelSelection !== undefined ? { fallbackModelSelection } : {}),
  };
}

/** Strips session-only template draft overrides from `ThreadCoordinatorMode`, returning to template inheritance. */
export function resetCoordinatorSessionOverrides(
  mode: ThreadCoordinatorMode,
): ThreadCoordinatorMode {
  const {
    tierModelOverrides: _tiers,
    conditionalRoutes: _routes,
    fallbackModelSelection: _fallback,
    instructionsOverride: _instructions,
    childRuntimeMode: _childRuntime,
    reviewSettings: _review,
    clearSessionOverrides: _clear,
    ...rest
  } = mode;
  const activeOneTimeOverride =
    mode.reviewSettings?.oneTimeOverride != null &&
    mode.reviewSettings.oneTimeOverride.consumedAt == null
      ? mode.reviewSettings.oneTimeOverride
      : undefined;
  const activeRepairGrant =
    mode.reviewSettings?.authorizedRepairGrant != null &&
    mode.reviewSettings.authorizedRepairGrant.consumedAt == null
      ? mode.reviewSettings.authorizedRepairGrant
      : undefined;
  return {
    ...rest,
    clearSessionOverrides: true,
    ...(activeOneTimeOverride !== undefined || activeRepairGrant !== undefined
      ? {
          reviewSettings: {
            planReview: "auto",
            deliveryReview: "auto",
            planReviewSource: "default",
            deliveryReviewSource: "default",
            ...(activeOneTimeOverride !== undefined
              ? { oneTimeOverride: activeOneTimeOverride }
              : {}),
            ...(activeRepairGrant !== undefined
              ? { authorizedRepairGrant: activeRepairGrant }
              : {}),
          },
        }
      : {}),
  };
}

const QUOTA_OR_UNAVAILABLE_CODES = new Set([
  "usage_limit",
  "usagelimitexceeded",
  "api_error_402",
  "api_error_429",
  "billing_error",
  "rate_limit_error",
  "rate_limit_exceeded",
  "insufficient_quota",
  "insufficient_balance",
  "payment_required",
  "billing_hard_limit_reached",
  "provider_unavailable",
  "model_unavailable",
  "provider_disabled",
  "binding_disabled",
  "binding_unavailable",
  "service_unavailable",
  "overloaded_error",
  "gateway_timeout",
  "bad_gateway",
  "subscription_sharing_usage_limit_exceeded",
  "subscription_sharing_workplace_individual_usage_limit_exceeded",
]);

const QUOTA_OR_UNAVAILABLE_HTTP_STATUSES = new Set([402, 429, 502, 503, 504]);

const QUOTA_OR_UNAVAILABLE_MESSAGE_PATTERNS: ReadonlyArray<RegExp> = [
  /\busage[_\s-]?limit\b/i,
  /\bquota[_\s-]?(?:exceeded|exhausted|reached|limit)\b/i,
  /\bexceeded your current quota\b/i,
  /\brate[_\s-]?limit(?:ed|s|\s+exceeded|\s+error)?\b/i,
  /\btoo many requests\b/i,
  /\binsufficient[_\s-]?(?:balance|quota|credits?|funds)\b/i,
  /\bcredit balance is too low\b/i,
  /\bout of credits\b/i,
  /\bpayment required\b/i,
  /\bbilling hard limit\b/i,
  /\bservice unavailable\b/i,
  /\bbad gateway\b/i,
  /\bgateway timeout\b/i,
  /\b(?:server|model|api|service)\s+(?:is\s+)?overloaded\b/i,
  /\boverloaded_error\b/i,
  /\bprovider\s+(?:"[^"]+"\s+|\S+\s+)?(?:is\s+)?(?:disabled|unavailable|not installed|not authenticated|disconnected|not registered|cannot run)\b/i,
  /\bmodel\s+(?:"[^"]+"\s+|\S+\s+)?(?:is\s+)?(?:unavailable|not available)\b/i,
  /\b(?:http\s*|status(?:\s+code)?\s*[:=]?\s*)(?:402|429|502|503|504)\b/i,
  /\bapi\s+error:\s*(?:402|429|502|503|504)\b/i,
  /\b(?:402|429|502|503|504)\s+(?:payment required|too many requests|bad gateway|service unavailable|gateway timeout)\b/i,
  /\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH)\b/,
];

const NON_FAILOVER_ERROR_CODES = new Set([
  "invalid_request",
  "capability_denied",
  "task_not_found",
  "parent_not_active",
  "missing_binding",
  "unsupported_isolation",
  "workspace_capability_required",
  "review_only_write_forbidden",
  "repair_authorization_required",
  "unsupported_sandbox_enforcement",
]);

/**
 * Classifies whether an error, provider failure, status code, or message represents a genuine
 * quota/usage-limit/billing/provider-availability failure eligible for 3-stage non-L0 failover.
 * Normal code, test, tool, syntax, schema, or validation errors strictly return `false`.
 */
export function isQuotaOrServiceUnavailableError(errorOrMessageOrStatus: unknown): boolean {
  if (errorOrMessageOrStatus === null || errorOrMessageOrStatus === undefined) {
    return false;
  }
  if (typeof errorOrMessageOrStatus === "number") {
    return QUOTA_OR_UNAVAILABLE_HTTP_STATUSES.has(errorOrMessageOrStatus);
  }
  if (typeof errorOrMessageOrStatus === "string") {
    const trimmed = errorOrMessageOrStatus.trim();
    if (trimmed.length === 0) return false;
    if (QUOTA_OR_UNAVAILABLE_CODES.has(trimmed.toLowerCase())) return true;
    return QUOTA_OR_UNAVAILABLE_MESSAGE_PATTERNS.some((pattern) => pattern.test(trimmed));
  }
  if (typeof errorOrMessageOrStatus === "object") {
    const record = errorOrMessageOrStatus as Record<string, unknown>;
    if (typeof record.class === "string" && record.class.toLowerCase() === "usage_limit") {
      return true;
    }
    const status =
      typeof record.status === "number"
        ? record.status
        : typeof record.statusCode === "number"
          ? record.statusCode
          : undefined;
    if (status !== undefined && QUOTA_OR_UNAVAILABLE_HTTP_STATUSES.has(status)) {
      return true;
    }
    if (typeof record.code === "string") {
      const normalizedCode = record.code.trim().toLowerCase();
      if (NON_FAILOVER_ERROR_CODES.has(normalizedCode)) return false;
      if (QUOTA_OR_UNAVAILABLE_CODES.has(normalizedCode)) return true;
    }
    if (typeof record.blockedCode === "string") {
      const normalizedBlocked = record.blockedCode.trim().toLowerCase();
      if (NON_FAILOVER_ERROR_CODES.has(normalizedBlocked)) return false;
      if (QUOTA_OR_UNAVAILABLE_CODES.has(normalizedBlocked)) return true;
    }
    for (const key of ["detail", "message", "reason"] as const) {
      const text = record[key];
      if (typeof text === "string" && isQuotaOrServiceUnavailableError(text)) {
        return true;
      }
    }
    if (record.cause !== undefined && record.cause !== errorOrMessageOrStatus) {
      return isQuotaOrServiceUnavailableError(record.cause);
    }
  }
  return false;
}

export type NonL0FailoverStage = "primary" | "fallback" | "l0";

export interface NonL0FailoverCandidate {
  readonly stage: NonL0FailoverStage;
  readonly selection: ModelSelection;
}

export interface BuildNonL0FailoverChainInput {
  readonly primary: ModelSelection | null | undefined;
  readonly fallback: ModelSelection | null | undefined;
  readonly l0: ModelSelection | null | undefined;
  readonly isReview?: boolean | undefined;
  readonly implementationModels?: ReadonlyArray<ModelSelection> | undefined;
  readonly providers?: ReadonlyArray<ServerProvider> | undefined;
  readonly modelAliases?:
    | Readonly<Record<string, string>>
    | ReadonlyMap<string, string>
    | undefined;
}

function lookupFailoverModelAlias(
  model: string,
  modelAliases?: Readonly<Record<string, string>> | ReadonlyMap<string, string>,
): string | undefined {
  if (!modelAliases) return undefined;
  if (modelAliases instanceof Map) {
    const exact = modelAliases.get(model);
    if (exact !== undefined && exact.trim().length > 0) return exact.trim();
    const lowered = model.toLowerCase();
    for (const [key, value] of modelAliases.entries()) {
      if (key.trim().toLowerCase() === lowered && value.trim().length > 0) {
        return value.trim();
      }
    }
    return undefined;
  }
  const record = modelAliases as Readonly<Record<string, string>>;
  if (Object.hasOwn(record, model)) {
    const exact = record[model];
    if (exact !== undefined && exact.trim().length > 0) return exact.trim();
  }
  const lowered = model.toLowerCase();
  for (const [key, value] of Object.entries(record)) {
    if (key.trim().toLowerCase() === lowered && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

function canonicalizeFailoverModel(
  selection: ModelSelection,
  options?: Pick<BuildNonL0FailoverChainInput, "providers" | "modelAliases">,
): string {
  const trimmed = selection.model.trim();
  const aliased = lookupFailoverModelAlias(trimmed, options?.modelAliases) ?? trimmed;
  const provider = options?.providers?.find(
    (candidate) => candidate.instanceId === selection.instanceId,
  );
  if (provider !== undefined) {
    const matched = matchProviderModel(provider, aliased) ?? matchProviderModel(provider, trimmed);
    if (matched !== undefined) {
      return matched.slug.trim().toLowerCase();
    }
  }
  return aliased.toLowerCase();
}

function sameFailoverModelTarget(
  left: ModelSelection,
  right: ModelSelection,
  options?: Pick<BuildNonL0FailoverChainInput, "providers" | "modelAliases">,
): boolean {
  if (left.instanceId !== right.instanceId) return false;
  return canonicalizeFailoverModel(left, options) === canonicalizeFailoverModel(right, options);
}

/**
 * Builds the 3-stage failover candidate chain for non-L0 tasks:
 * `primary -> fallback (skipped if null, duplicate, or review self-review) -> l0 (skipped if review self-review)`.
 */
export function buildNonL0FailoverChain(
  input: BuildNonL0FailoverChainInput,
): ReadonlyArray<NonL0FailoverCandidate> {
  const canonicalizeOptions = {
    providers: input.providers,
    modelAliases: input.modelAliases,
  };
  const chain: Array<NonL0FailoverCandidate> = [];
  const pushUnique = (stage: NonL0FailoverStage, selection: ModelSelection | null | undefined) => {
    if (!selection) return;
    if (
      chain.some((entry) =>
        sameFailoverModelTarget(entry.selection, selection, canonicalizeOptions),
      )
    ) {
      return;
    }
    chain.push({ stage, selection });
  };
  const collidesWithImplementation = (selection: ModelSelection): boolean =>
    input.isReview === true &&
    (input.implementationModels ?? []).some((impl) =>
      sameFailoverModelTarget(impl, selection, canonicalizeOptions),
    );

  pushUnique("primary", input.primary);

  if (input.fallback && !collidesWithImplementation(input.fallback)) {
    pushUnique("fallback", input.fallback);
  }

  if (input.l0 && !collidesWithImplementation(input.l0)) {
    pushUnique("l0", input.l0);
  }

  return chain;
}

/** Formats the standardized failover notice persisted on delegated runs and review verdicts. */
export function formatNonL0FailoverNotice(input: {
  readonly primary: ModelSelection | null | undefined;
  readonly selected: ModelSelection;
  readonly reason?: string | null | undefined;
  readonly runtimeQuotaHit?: boolean | undefined;
}): string {
  const primaryLabel = input.primary
    ? `${input.primary.instanceId}/${input.primary.model}`
    : "configured target";
  const selectedLabel = `${input.selected.instanceId}/${input.selected.model}`;
  const cleanReason = input.reason?.replace(/\s+/g, " ").trim();
  if (input.runtimeQuotaHit) {
    return cleanReason
      ? `⚠️ Primary model ${primaryLabel} hit quota/unavailable (${cleanReason}); switched to fallback ${selectedLabel}`
      : `⚠️ Primary model ${primaryLabel} hit quota/unavailable; switched to fallback ${selectedLabel}`;
  }
  return cleanReason
    ? `⚠️ Primary model ${primaryLabel} unavailable (${cleanReason}); switched to fallback ${selectedLabel}`
    : `⚠️ Primary model ${primaryLabel} unavailable; switched to fallback ${selectedLabel}`;
}
