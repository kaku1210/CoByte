import {
  BUILT_IN_COORDINATOR_ROLE_TEMPLATE_CONFIG,
  COORDINATOR_CONDITIONAL_ROUTE_CONDITION_MAX_LENGTH,
  COORDINATOR_CONDITIONAL_ROUTE_MAX_COUNT,
  COORDINATOR_ROLE_TEMPLATE_MAX_COUNT,
  CoordinatorRoleTemplateConfig,
  CoordinatorRoleTemplateId,
  DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
  DEFAULT_COORDINATOR_TIER_MODEL_SELECTIONS,
  isBuiltInCoordinatorRoleTemplateId,
  type CoordinatorChildRuntimeMode,
  type CoordinatorConditionalRoute,
  type CoordinatorDelegationStrategy,
  type CoordinatorRoleTemplate,
  type CoordinatorSceneMode,
  type CoordinatorTemplateReviewSettings,
  type CoordinatorTierModelSelections,
  type ModelSelection,
  type ServerProvider,
  type ServerSettings,
} from "@cobyte/contracts";
import type { CoordinatorResolutionSettingsSlice } from "@cobyte/shared/coordinator";
import { createModelSelection } from "@cobyte/shared/model";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";

import {
  EXTERNAL_COMPACTION_TRIGGER_BOUNDS,
  parseExternalCompactionInteger,
} from "./providerExternalCompaction.logic";

const decodeTemplateId = Schema.decodeUnknownOption(CoordinatorRoleTemplateId);
const decodeTemplateConfig = Schema.decodeUnknownOption(CoordinatorRoleTemplateConfig);

export interface CoordinatorRoleTemplateDraft {
  readonly mode: "create" | "edit";
  readonly id: string;
  readonly idManuallyEdited: boolean;
  readonly name: string;
  readonly description: string;
  readonly sceneMode: CoordinatorSceneMode;
  readonly preferDelegation: boolean;
  readonly delegationStrategy: CoordinatorDelegationStrategy;
  readonly instructions: string;
  readonly tierModels: CoordinatorTierModelSelections;
  readonly externalCompactionTriggerTokensInput: string;
  readonly childRuntimeMode?: CoordinatorChildRuntimeMode | undefined;
  readonly conditionalRoutes: ReadonlyArray<CoordinatorConditionalRoute>;
  readonly reviewSettings?: CoordinatorTemplateReviewSettings | undefined;
  readonly fallbackModelSelection?: ModelSelection | null | undefined;
}

export function isBuiltInTemplateCustomized(
  settings: Pick<ServerSettings, "coordinatorRoleTemplates">,
  templateId: CoordinatorRoleTemplateId = DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
): boolean {
  return (
    isBuiltInCoordinatorRoleTemplateId(templateId) &&
    Object.hasOwn(settings.coordinatorRoleTemplates, templateId)
  );
}

export function canCreateCoordinatorRoleTemplate(
  settings: Pick<ServerSettings, "coordinatorRoleTemplates">,
): boolean {
  return (
    Object.keys(settings.coordinatorRoleTemplates).length < COORDINATOR_ROLE_TEMPLATE_MAX_COUNT
  );
}

/** Derives a clean, unique template id slug from a human-readable template name. */
export function slugifyCoordinatorTemplateId(
  name: string,
  existingIds: ReadonlySet<string>,
): string {
  const base = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 48);
  const root = base.length > 0 ? base : "custom-template";
  if (!existingIds.has(root) && !isBuiltInCoordinatorRoleTemplateId(root)) {
    return root;
  }
  for (let suffix = 2; suffix <= 99; suffix += 1) {
    const candidate = `${root}-${suffix}`;
    if (!existingIds.has(candidate) && !isBuiltInCoordinatorRoleTemplateId(candidate)) {
      return candidate;
    }
  }
  return `${root}-${Date.now().toString(36).slice(-4)}`;
}

export function createEmptyCoordinatorTemplateDraft(
  existingIds: ReadonlySet<string>,
): CoordinatorRoleTemplateDraft {
  return {
    mode: "create",
    id: slugifyCoordinatorTemplateId("", existingIds),
    idManuallyEdited: false,
    name: "",
    description: "",
    sceneMode: BUILT_IN_COORDINATOR_ROLE_TEMPLATE_CONFIG.mode,
    preferDelegation: BUILT_IN_COORDINATOR_ROLE_TEMPLATE_CONFIG.preferDelegation,
    delegationStrategy: BUILT_IN_COORDINATOR_ROLE_TEMPLATE_CONFIG.delegationStrategy,
    instructions: "",
    tierModels: { ...DEFAULT_COORDINATOR_TIER_MODEL_SELECTIONS },
    externalCompactionTriggerTokensInput: "",
    conditionalRoutes: [],
  };
}

export function createEditCoordinatorTemplateDraft(
  template: CoordinatorRoleTemplate,
): CoordinatorRoleTemplateDraft {
  return {
    mode: "edit",
    id: template.id,
    idManuallyEdited: true,
    name: template.name,
    description: template.description,
    sceneMode: template.mode,
    preferDelegation: template.preferDelegation,
    delegationStrategy: template.delegationStrategy,
    instructions: template.instructions,
    tierModels: {
      L0: template.tierModels.L0,
      L1: template.tierModels.L1,
      L2: template.tierModels.L2,
    },
    externalCompactionTriggerTokensInput:
      template.externalCompactionTriggerTokens !== undefined &&
      template.externalCompactionTriggerTokens !== null
        ? String(template.externalCompactionTriggerTokens)
        : "",
    ...(template.childRuntimeMode !== undefined
      ? { childRuntimeMode: template.childRuntimeMode }
      : {}),
    conditionalRoutes: [...(template.conditionalRoutes ?? [])],
    ...(template.reviewSettings !== undefined ? { reviewSettings: template.reviewSettings } : {}),
    ...(template.fallbackModelSelection !== undefined
      ? { fallbackModelSelection: template.fallbackModelSelection }
      : {}),
  };
}

export type CoordinatorTemplateValidationResult =
  | {
      readonly ok: true;
      readonly id: CoordinatorRoleTemplateId;
      readonly config: CoordinatorRoleTemplateConfig;
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

export function validateCoordinatorTemplateDraft(
  draft: CoordinatorRoleTemplateDraft,
  existingIds: ReadonlySet<string>,
): CoordinatorTemplateValidationResult {
  const trimmedName = draft.name.trim();
  if (trimmedName.length === 0) {
    // oxlint-disable-next-line cobyte/no-untranslated-copy -- interfaceCopy key translated via uiText() at call site
    return { ok: false, error: "Template name is required." };
  }
  const decodedId = decodeTemplateId(draft.id.trim());
  if (Option.isNone(decodedId)) {
    // oxlint-disable-next-line cobyte/no-untranslated-copy -- interfaceCopy key translated via uiText() at call site
    return { ok: false, error: "Template ID must be a non-empty identifier (max 64 characters)." };
  }
  const id = decodedId.value;
  if (draft.mode === "create") {
    if (isBuiltInCoordinatorRoleTemplateId(id) || existingIds.has(id)) {
      // oxlint-disable-next-line cobyte/no-untranslated-copy -- interfaceCopy key translated via uiText() at call site
      return { ok: false, error: `Template ID "${id}" already exists.` };
    }
  }
  const trimmedCompactionTrigger = draft.externalCompactionTriggerTokensInput.trim();
  let externalCompactionTriggerTokens: number | null = null;
  if (trimmedCompactionTrigger.length > 0) {
    const parsedTrigger = parseExternalCompactionInteger(
      trimmedCompactionTrigger,
      EXTERNAL_COMPACTION_TRIGGER_BOUNDS,
    );
    if (!parsedTrigger.ok) {
      return {
        ok: false,
        error: msg(
          "External compaction trigger override must be a whole number between 10,000 and 1,000,000.",
        ),
      };
    }
    externalCompactionTriggerTokens = parsedTrigger.value;
  }
  const sanitizedConditionalRoutes = draft.conditionalRoutes
    .map((route) => ({
      ...route,
      condition: route.condition
        .trim()
        .slice(0, COORDINATOR_CONDITIONAL_ROUTE_CONDITION_MAX_LENGTH),
    }))
    .filter((route) => route.condition.length > 0)
    .slice(0, COORDINATOR_CONDITIONAL_ROUTE_MAX_COUNT);

  const decodedConfig = decodeTemplateConfig({
    name: trimmedName,
    description: draft.description.trim(),
    mode: draft.sceneMode,
    tierModels: draft.tierModels,
    preferDelegation: draft.preferDelegation,
    delegationStrategy: draft.delegationStrategy,
    instructions: draft.instructions.trim(),
    externalCompactionTriggerTokens,
    ...(draft.childRuntimeMode !== undefined ? { childRuntimeMode: draft.childRuntimeMode } : {}),
    conditionalRoutes: sanitizedConditionalRoutes,
    ...(draft.reviewSettings !== undefined ? { reviewSettings: draft.reviewSettings } : {}),
    ...(draft.fallbackModelSelection !== undefined
      ? { fallbackModelSelection: draft.fallbackModelSelection }
      : {}),
  });
  if (Option.isNone(decodedConfig)) {
    return {
      ok: false,
      // oxlint-disable-next-line cobyte/no-untranslated-copy -- interfaceCopy key translated via uiText() at call site
      error: "Check template field lengths (name <= 80, description <= 240, instructions <= 2000).",
    };
  }
  return {
    ok: true,
    id,
    config: decodedConfig.value,
  };
}

/**
 * Picks a fallback initial model selection from currently available live providers when
 * a user switches a tier from "Follows current" to an explicit pin. Never hardcodes model names.
 */
export function pickInitialExplicitTierModel(
  providers: ReadonlyArray<ServerProvider>,
  preferred: ModelSelection | null | undefined,
): ModelSelection | null {
  if (preferred !== null && preferred !== undefined) {
    return preferred;
  }
  const candidateProvider =
    providers.find((provider) => provider.enabled && provider.models.length > 0) ??
    providers.find((provider) => provider.models.length > 0);
  const firstModel = candidateProvider?.models[0];
  if (!candidateProvider || !firstModel) {
    return null;
  }
  return createModelSelection(candidateProvider.instanceId, firstModel.slug);
}

/**
 * Builds an ephemeral settings slice containing the unsaved template draft so the editor dialog
 * can render a live tier resolution preview before saving.
 */
export function buildDraftCoordinatorPreviewSettings(
  settings: CoordinatorResolutionSettingsSlice,
  draft: CoordinatorRoleTemplateDraft,
): {
  readonly settings: CoordinatorResolutionSettingsSlice;
  readonly templateId: CoordinatorRoleTemplateId;
} {
  const decodedId = decodeTemplateId(draft.id.trim());
  const previewId = Option.isSome(decodedId)
    ? decodedId.value
    : CoordinatorRoleTemplateId.make("__draft_preview__");
  const parsedPreviewTrigger =
    draft.externalCompactionTriggerTokensInput.trim().length > 0
      ? parseExternalCompactionInteger(
          draft.externalCompactionTriggerTokensInput,
          EXTERNAL_COMPACTION_TRIGGER_BOUNDS,
        )
      : null;
  const config: CoordinatorRoleTemplateConfig = {
    name: draft.name.trim() || "Untitled template",
    description: draft.description.trim(),
    mode: draft.sceneMode,
    tierModels: draft.tierModels,
    preferDelegation: draft.preferDelegation,
    delegationStrategy: draft.delegationStrategy,
    instructions: draft.instructions.trim(),
    externalCompactionTriggerTokens: parsedPreviewTrigger?.ok ? parsedPreviewTrigger.value : null,
    ...(draft.childRuntimeMode !== undefined ? { childRuntimeMode: draft.childRuntimeMode } : {}),
    conditionalRoutes: draft.conditionalRoutes.filter((route) => route.condition.trim().length > 0),
    ...(draft.reviewSettings !== undefined ? { reviewSettings: draft.reviewSettings } : {}),
    ...(draft.fallbackModelSelection !== undefined
      ? { fallbackModelSelection: draft.fallbackModelSelection }
      : {}),
  };
  return {
    templateId: previewId,
    settings: {
      ...settings,
      coordinatorRoleTemplates: {
        ...settings.coordinatorRoleTemplates,
        [previewId]: config,
      },
    },
  };
}

export function summarizeTierOverrides(tierModels: CoordinatorTierModelSelections): string {
  const configuredTiers: Array<string> = [];
  if (tierModels.L0 !== null) configuredTiers.push("L0");
  if (tierModels.L1 !== null) configuredTiers.push("L1");
  if (tierModels.L2 !== null) configuredTiers.push("L2");
  if (configuredTiers.length === 0) {
    // oxlint-disable-next-line cobyte/no-untranslated-copy -- interfaceCopy key translated via uiText() at call site
    return "All tiers follow current";
  }
  // oxlint-disable-next-line cobyte/no-untranslated-copy -- tier summary key translated via uiText() at call site
  return `Custom ${configuredTiers.join(" / ")}`;
}
