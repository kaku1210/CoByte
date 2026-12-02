import {
  DEFAULT_COORDINATOR_REVIEW_SETTINGS,
  ProviderDriverKind,
  type CoordinatorReviewSettings,
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type ProviderInstanceId,
  type ServerProvider,
  type UnifiedSettings,
} from "@cobyte/contracts";
import { createModelSelection, pickModelSelection } from "@cobyte/shared/model";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";

import {
  getCustomModelOptionsByInstance,
  getTextGenerationModelOptionsByInstance,
  selectsPlanAgent,
} from "../../modelSelection";
import { providerInstanceEntriesFor, type ProviderInstanceEntry } from "../../providerInstances";
import { useEnvironmentProviders } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { useTextGenerationTargets } from "../../textGenerators";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { toastManager } from "../ui/toast";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useSettingsScope } from "./SettingsScopeContext";
import { useScopedModelDisabledReason } from "./useScopedModelAvailability";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useScopedSettingsWriteAllowed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

const DEFAULT_DRIVER_KIND = ProviderDriverKind.make("codex");

export interface AiReviewModelBindingsSettingsViewProps {
  readonly environmentId: EnvironmentId | null;
  readonly hasServerTargets: boolean;
  readonly settings: UnifiedSettings;
  readonly mixedReviewDefaults: boolean;
  readonly readOnly: boolean;
  readonly textGenerationProviders: ReadonlyArray<ServerProvider>;
  readonly textGenerationEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly deepReviewProviders: ReadonlyArray<ServerProvider>;
  readonly deepReviewEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly singlePassDisabledReason: (
    instanceId: ProviderInstanceId,
    model: string,
  ) => string | null;
  readonly deepReviewDisabledReason: (
    instanceId: ProviderInstanceId,
    model: string,
  ) => string | null;
  readonly onUpdateReviewDefaults: (next: CoordinatorReviewSettings) => void;
  readonly onOpenProviderSetup?: (instanceId: ProviderInstanceId) => void;
  readonly singlePassRowMeta?: { readonly id?: string; readonly title: string };
  readonly deepReviewRowMeta?: { readonly id?: string; readonly title: string };
}

export function AiReviewModelBindingsSettingsView({
  environmentId,
  hasServerTargets,
  settings,
  mixedReviewDefaults,
  readOnly,
  textGenerationProviders,
  textGenerationEntries,
  deepReviewProviders,
  deepReviewEntries,
  singlePassDisabledReason,
  deepReviewDisabledReason,
  onUpdateReviewDefaults,
  onOpenProviderSetup,
  singlePassRowMeta,
  deepReviewRowMeta,
}: AiReviewModelBindingsSettingsViewProps) {
  const gt = useGT();

  const currentDefaults: CoordinatorReviewSettings =
    settings.coordinatorReviewDefaults ?? DEFAULT_COORDINATOR_REVIEW_SETTINGS;
  const singleTurnSelection = currentDefaults.singleTurnModelSelection ?? null;
  const deepReviewSelection = currentDefaults.deepReviewModelSelection ?? null;

  const isTextGeneratorId = (instanceId: ProviderInstanceId): boolean =>
    Object.hasOwn(settings.textGenerators, instanceId);

  const resolveSinglePassDisabledReason = (
    instanceId: ProviderInstanceId,
    model: string,
  ): string | null => {
    if (!isTextGeneratorId(instanceId)) {
      return gt(
        "Single-pass review requires an isolated text-only connection configured under Providers → Text generators.",
      );
    }
    return singlePassDisabledReason(instanceId, model);
  };

  const resolveDeepReviewDisabledReason = (
    instanceId: ProviderInstanceId,
    model: string,
  ): string | null => {
    if (isTextGeneratorId(instanceId)) {
      return gt(
        "Deep review requires a workspace-capable agent provider, not a text-only generator.",
      );
    }
    return deepReviewDisabledReason(instanceId, model);
  };

  const singlePassFallbackEntry =
    textGenerationEntries.find(
      (entry) => isTextGeneratorId(entry.instanceId) && entry.enabled && entry.isAvailable,
    ) ??
    textGenerationEntries.find((entry) => isTextGeneratorId(entry.instanceId)) ??
    textGenerationEntries[0] ??
    null;

  const singlePassActiveInstanceId =
    singleTurnSelection?.instanceId ?? singlePassFallbackEntry?.instanceId ?? null;
  const singlePassActiveModel = singleTurnSelection?.model ?? "";
  const singlePassModelOptions = getTextGenerationModelOptionsByInstance(
    settings,
    textGenerationProviders,
    singlePassActiveInstanceId ?? undefined,
    singlePassActiveModel || undefined,
  );
  const singlePassBindingStatus =
    !mixedReviewDefaults && singleTurnSelection !== null
      ? resolveSinglePassDisabledReason(singleTurnSelection.instanceId, singleTurnSelection.model)
      : null;

  const deepFallbackEntry =
    deepReviewEntries.find((entry) => entry.enabled && entry.isAvailable) ??
    deepReviewEntries[0] ??
    null;
  const deepActiveInstanceId =
    deepReviewSelection?.instanceId ?? deepFallbackEntry?.instanceId ?? null;
  const deepActiveModel = deepReviewSelection?.model ?? "";
  const deepActiveEntry =
    deepActiveInstanceId !== null
      ? deepReviewEntries.find((entry) => entry.instanceId === deepActiveInstanceId)
      : undefined;
  const deepDriverKind: ProviderDriverKind = deepActiveEntry?.driverKind ?? DEFAULT_DRIVER_KIND;
  const deepModelOptions = getCustomModelOptionsByInstance(
    settings,
    deepReviewProviders,
    deepActiveInstanceId ?? undefined,
    deepActiveModel || undefined,
  );
  const deepBindingStatus =
    !mixedReviewDefaults && deepReviewSelection !== null
      ? resolveDeepReviewDisabledReason(deepReviewSelection.instanceId, deepReviewSelection.model)
      : null;

  const updateSingleTurnModel = (next: ModelSelection | null) => {
    onUpdateReviewDefaults({
      ...currentDefaults,
      singleTurnModelSelection: next,
    });
  };

  const updateDeepReviewModel = (next: ModelSelection | null) => {
    onUpdateReviewDefaults({
      ...currentDefaults,
      deepReviewModelSelection: next,
    });
  };

  const hasSinglePassTarget = textGenerationEntries.some(
    (entry) => isTextGeneratorId(entry.instanceId) && entry.enabled,
  );
  const hasDeepTarget = deepReviewEntries.some((entry) => entry.enabled && entry.isAvailable);

  return (
    <SettingsSection id="ai-review" title={gt("AI Review")}>
      <SettingsRow
        serverScoped
        settingKeys={["coordinatorReviewDefaults"]}
        mixed={mixedReviewDefaults}
        id={singlePassRowMeta?.id ?? "ai-review-single-pass-model"}
        title={singlePassRowMeta?.title ?? gt("Single-pass review model")}
        description={gt(
          "Isolated text-only connection for single-pass review (no tools or workspace access). Independent of your main chat model.",
        )}
        status={
          singlePassBindingStatus ??
          (hasServerTargets && !hasSinglePassTarget && singleTurnSelection === null
            ? gt("Configure a text generator under Providers to enable single-pass review.")
            : null)
        }
        resetAction={
          !readOnly && hasServerTargets && singleTurnSelection !== null ? (
            <SettingResetButton
              ariaLabel={gt("Clear single-pass review model")}
              onClick={() => updateSingleTurnModel(null)}
            />
          ) : null
        }
        control={
          !hasServerTargets ? (
            <span className="text-sm text-muted-foreground">
              {gt("Connect an environment to choose a single-pass review model.")}
            </span>
          ) : singlePassActiveInstanceId === null ? (
            <span className="text-sm text-muted-foreground">
              {gt("No text generators available.")}
            </span>
          ) : (
            <div
              className="flex flex-wrap items-center justify-end gap-1.5"
              data-testid="ai-review-single-pass-picker"
            >
              <ProviderModelPicker
                environmentId={environmentId}
                activeInstanceId={singlePassActiveInstanceId}
                model={singlePassActiveModel}
                lockedProvider={null}
                disabled={readOnly}
                instanceEntries={textGenerationEntries}
                modelOptionsByInstance={singlePassModelOptions}
                triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                triggerAriaLabel={gt("Single-pass review model")}
                {...(mixedReviewDefaults
                  ? { triggerLabel: gt("Mixed", { $context: "values differ across targets" }) }
                  : singleTurnSelection === null
                    ? { triggerLabel: gt("Not configured") }
                    : {})}
                getModelDisabledReason={resolveSinglePassDisabledReason}
                {...(onOpenProviderSetup ? { onOpenProviderSetup } : {})}
                onInstanceModelChange={(instanceId, model) => {
                  const reason = resolveSinglePassDisabledReason(instanceId, model);
                  if (reason) {
                    toastManager.add({
                      type: "error",
                      title: gt("Single-pass review model not saved"),
                      description: reason,
                    });
                    return;
                  }
                  updateSingleTurnModel(
                    pickModelSelection(
                      mixedReviewDefaults ? null : singleTurnSelection,
                      instanceId,
                      model,
                    ),
                  );
                }}
              />
            </div>
          )
        }
      />

      <SettingsRow
        serverScoped
        settingKeys={["coordinatorReviewDefaults"]}
        mixed={mixedReviewDefaults}
        id={deepReviewRowMeta?.id ?? "ai-review-deep-model"}
        title={deepReviewRowMeta?.title ?? gt("Deep review model")}
        description={gt(
          "Workspace-capable agent connection for deep review with read-only inspection and verification checks. Independent of your main chat model.",
        )}
        status={
          deepBindingStatus ??
          (hasServerTargets && !hasDeepTarget && deepReviewSelection === null
            ? gt("Enable a workspace-capable agent provider to bind deep review.")
            : null)
        }
        resetAction={
          !readOnly && hasServerTargets && deepReviewSelection !== null ? (
            <SettingResetButton
              ariaLabel={gt("Clear deep review model")}
              onClick={() => updateDeepReviewModel(null)}
            />
          ) : null
        }
        control={
          !hasServerTargets ? (
            <span className="text-sm text-muted-foreground">
              {gt("Connect an environment to choose a deep review model.")}
            </span>
          ) : deepActiveInstanceId === null ? (
            <span className="text-sm text-muted-foreground">
              {gt("No workspace-capable providers available.")}
            </span>
          ) : (
            <div
              className="flex flex-wrap items-center justify-end gap-1.5"
              data-testid="ai-review-deep-picker"
            >
              <ProviderModelPicker
                environmentId={environmentId}
                activeInstanceId={deepActiveInstanceId}
                model={deepActiveModel}
                lockedProvider={null}
                disabled={readOnly}
                instanceEntries={deepReviewEntries}
                modelOptionsByInstance={deepModelOptions}
                triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                triggerAriaLabel={gt("Deep review model")}
                {...(mixedReviewDefaults
                  ? { triggerLabel: gt("Mixed", { $context: "values differ across targets" }) }
                  : deepReviewSelection === null
                    ? { triggerLabel: gt("Not configured") }
                    : {})}
                getModelDisabledReason={resolveDeepReviewDisabledReason}
                {...(onOpenProviderSetup ? { onOpenProviderSetup } : {})}
                onInstanceModelChange={(instanceId, model) => {
                  const reason = resolveDeepReviewDisabledReason(instanceId, model);
                  if (reason) {
                    toastManager.add({
                      type: "error",
                      title: gt("Deep review model not saved"),
                      description: reason,
                    });
                    return;
                  }
                  updateDeepReviewModel(
                    pickModelSelection(
                      mixedReviewDefaults ? null : deepReviewSelection,
                      instanceId,
                      model,
                    ),
                  );
                }}
              />
              {!mixedReviewDefaults &&
              deepReviewSelection !== null &&
              deepBindingStatus === null &&
              deepActiveEntry ? (
                <TraitsPicker
                  provider={deepDriverKind}
                  models={deepActiveEntry.models}
                  model={deepReviewSelection.model}
                  modelOptions={deepReviewSelection.options}
                  allowPromptInjectedEffort={false}
                  includePlanAgent={selectsPlanAgent(deepReviewSelection.options)}
                  triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                  onModelOptionsChange={(nextOptions) => {
                    updateDeepReviewModel(
                      createModelSelection(
                        deepReviewSelection.instanceId,
                        deepReviewSelection.model,
                        nextOptions,
                      ),
                    );
                  }}
                />
              ) : null}
            </div>
          )
        }
      />
    </SettingsSection>
  );
}

export function AiReviewModelBindingsSettings() {
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const navigate = useNavigate();
  const { environment, connectedEnvironments, target } = useSettingsScope();
  const environmentId = environment?.environmentId ?? null;
  const projectId: ProjectId | null = target?.projectId ?? null;
  const hasServerTargets = connectedEnvironments.length > 0;
  const mixedReviewDefaults = useScopedSettingsMixed(["coordinatorReviewDefaults"]);
  const writeAllowed = useScopedSettingsWriteAllowed();

  const providersByEnvironment = useEnvironmentProviders();
  const serverProviders =
    (environment?.serverConfig
      ? providersByEnvironment.get(environment.environmentId)
      : undefined) ?? EMPTY_SERVER_PROVIDERS;

  const currentDefaults = settings.coordinatorReviewDefaults ?? DEFAULT_COORDINATOR_REVIEW_SETTINGS;

  const textGenerationTargets = useTextGenerationTargets({
    environmentId,
    settings,
    providers: serverProviders.filter((provider) => provider.supportsTextGeneration !== false),
    projectId,
    selections: [currentDefaults.singleTurnModelSelection],
  });

  const deepReviewProviders = serverProviders.filter(
    (provider) => !Object.hasOwn(settings.textGenerators, provider.instanceId),
  );
  const deepReviewEntries = providerInstanceEntriesFor(deepReviewProviders, settings, projectId);

  const singlePassDisabledReason = useScopedModelDisabledReason(
    settings,
    textGenerationTargets.entries,
    true,
  );
  const deepReviewDisabledReason = useScopedModelDisabledReason(settings, deepReviewEntries);

  return (
    <AiReviewModelBindingsSettingsView
      environmentId={environmentId}
      hasServerTargets={hasServerTargets}
      settings={settings}
      mixedReviewDefaults={mixedReviewDefaults}
      readOnly={!writeAllowed}
      textGenerationProviders={textGenerationTargets.providers}
      textGenerationEntries={textGenerationTargets.entries}
      deepReviewProviders={deepReviewProviders}
      deepReviewEntries={deepReviewEntries}
      singlePassDisabledReason={singlePassDisabledReason}
      deepReviewDisabledReason={deepReviewDisabledReason}
      singlePassRowMeta={setting("ai-review-single-pass-model")}
      deepReviewRowMeta={setting("ai-review-deep-model")}
      onUpdateReviewDefaults={(next) => {
        updateSettings({ coordinatorReviewDefaults: next });
      }}
      {...(environmentId
        ? {
            onOpenProviderSetup: (instanceId: ProviderInstanceId) => {
              void navigate({
                to: "/settings/providers",
                search: { environmentId, instanceId },
              });
            },
          }
        : {})}
    />
  );
}
