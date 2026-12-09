import {
  AuthSettingsWriteScope,
  DEFAULT_COORDINATOR_REVIEW_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  resolveEnvironmentMachineKind,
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
import { useState, type ReactNode } from "react";

import { useMergedSettings } from "../../hooks/useSettings";
import {
  getCustomModelOptionsByInstance,
  getTextGenerationModelOptionsByInstance,
  selectsPlanAgent,
} from "../../modelSelection";
import { providerInstanceEntriesFor, type ProviderInstanceEntry } from "../../providerInstances";
import { useEnvironmentProviders } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useTextGenerationTargets } from "../../textGenerators";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { settingsScopeEnvironmentLabels } from "./settingsScopeAxis";
import { useSettingsScope } from "./SettingsScopeContext";
import { useUpdateEnvironmentSettings } from "./useScopedSettings";

const DEFAULT_DRIVER_KIND = ProviderDriverKind.make("codex");

export interface AiReviewModelBindingsSettingsViewProps {
  readonly environmentId: EnvironmentId | null;
  readonly hasServerTargets: boolean;
  readonly settings: UnifiedSettings;
  readonly mixedReviewDefaults: boolean;
  readonly readOnly: boolean;
  readonly headerAction?: ReactNode;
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
  headerAction,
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
    const entry = textGenerationEntries.find((candidate) => candidate.instanceId === instanceId);
    if (!isTextGeneratorId(instanceId)) {
      if (entry !== undefined && entry.snapshot.supportsTextGeneration === false) {
        return gt(
          "Single-pass review requires a provider or text generator that supports text generation.",
        );
      }
      const matchedModel = entry?.models.find((candidate) => candidate.slug === model);
      if (matchedModel?.supportsTextGeneration === false) {
        return gt(
          "Single-pass review requires a provider or text generator that supports text generation.",
        );
      }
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
      (entry) =>
        entry.enabled &&
        entry.isAvailable &&
        (isTextGeneratorId(entry.instanceId) || entry.snapshot.supportsTextGeneration !== false),
    ) ??
    textGenerationEntries[0] ??
    null;

  const singlePassActiveInstanceId =
    singleTurnSelection?.instanceId ?? singlePassFallbackEntry?.instanceId ?? null;
  const singlePassActiveModel = singleTurnSelection?.model ?? "";
  const singlePassActiveEntry =
    singlePassActiveInstanceId !== null
      ? textGenerationEntries.find((entry) => entry.instanceId === singlePassActiveInstanceId)
      : undefined;
  const singlePassDriverKind: ProviderDriverKind =
    singlePassActiveEntry?.driverKind ?? DEFAULT_DRIVER_KIND;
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
    (entry) =>
      entry.enabled &&
      entry.isAvailable &&
      (isTextGeneratorId(entry.instanceId) || entry.snapshot.supportsTextGeneration !== false),
  );
  const hasDeepTarget = deepReviewEntries.some((entry) => entry.enabled && entry.isAvailable);

  return (
    <SettingsSection id="ai-review" title={gt("AI Review")} headerAction={headerAction}>
      <SettingsRow
        settingKeys={["coordinatorReviewDefaults"]}
        mixed={mixedReviewDefaults}
        id={singlePassRowMeta?.id ?? "ai-review-single-pass-model"}
        title={singlePassRowMeta?.title ?? gt("Single-pass review model")}
        description={gt(
          "Single-turn packet review (no tools or workspace access). Supports configured providers and text generators, independent of your main chat model.",
        )}
        status={
          singlePassBindingStatus ??
          (hasServerTargets && !hasSinglePassTarget && singleTurnSelection === null
            ? gt("Enable a provider or text generator under Providers to bind single-pass review.")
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
              {gt("No text-generation-capable providers available.")}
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
              {!mixedReviewDefaults &&
              singleTurnSelection !== null &&
              singlePassBindingStatus === null &&
              singlePassActiveEntry &&
              !isTextGeneratorId(singleTurnSelection.instanceId) ? (
                <TraitsPicker
                  provider={singlePassDriverKind}
                  models={singlePassActiveEntry.models}
                  model={singleTurnSelection.model}
                  modelOptions={singleTurnSelection.options}
                  allowPromptInjectedEffort={false}
                  includePlanAgent={selectsPlanAgent(singleTurnSelection.options)}
                  triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                  onModelOptionsChange={(nextOptions) => {
                    updateSingleTurnModel(
                      createModelSelection(
                        singleTurnSelection.instanceId,
                        singleTurnSelection.model,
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

      <SettingsRow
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
  const gt = useGT();
  const setting = useSearchableSetting();
  const navigate = useNavigate();
  const { environment, connectedEnvironments, targets, target } = useSettingsScope();
  const [selectedEnvironmentId, setSelectedEnvironmentId] = useState<EnvironmentId | null>(
    () => environment?.environmentId ?? connectedEnvironments[0]?.environmentId ?? null,
  );
  const activeEnvironment =
    connectedEnvironments.find((entry) => entry.environmentId === selectedEnvironmentId) ??
    environment ??
    connectedEnvironments[0] ??
    null;
  const environmentId = activeEnvironment?.environmentId ?? null;
  const activeTarget =
    (environmentId !== null
      ? targets.find((candidate) => candidate.environmentId === environmentId)
      : null) ?? target;
  const settings = useMergedSettings(activeTarget?.settings ?? DEFAULT_SERVER_SETTINGS);
  const updateEnvironmentSettings = useUpdateEnvironmentSettings(environmentId);
  const writeAllowed = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const projectId: ProjectId | null = activeTarget?.projectId ?? null;
  const hasServerTargets = activeEnvironment !== null;

  const providersByEnvironment = useEnvironmentProviders();
  const serverProviders =
    (activeEnvironment?.serverConfig
      ? providersByEnvironment.get(activeEnvironment.environmentId)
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

  const environmentLabel = activeEnvironment?.label ?? "";
  const singlePassOptionsByInstance = getTextGenerationModelOptionsByInstance(
    settings,
    textGenerationTargets.providers,
  );
  const deepReviewOptionsByInstance = getCustomModelOptionsByInstance(
    settings,
    deepReviewProviders,
  );
  const buildSingleEnvironmentDisabledReason =
    (
      entries: ReadonlyArray<ProviderInstanceEntry>,
      optionsByInstance: ReadonlyMap<
        ProviderInstanceId,
        ReadonlyArray<{ readonly slug: string; readonly isUnavailable?: boolean | undefined }>
      >,
      allowTextGenerators: boolean,
    ) =>
    (instanceId: ProviderInstanceId, model: string): string | null => {
      const generator = Object.hasOwn(settings.textGenerators, instanceId)
        ? settings.textGenerators[instanceId]
        : undefined;
      if (generator !== undefined) {
        if (!allowTextGenerators) return null;
        if (!generator.enabled) {
          return gt("This text generator is disabled on {environment}.", {
            environment: environmentLabel,
          });
        }
        return null;
      }
      const entry = entries.find((candidate) => candidate.instanceId === instanceId);
      if (!entry?.enabled || !entry.isAvailable) {
        return gt("This provider is unavailable on {environment}.", {
          environment: environmentLabel,
        });
      }
      const options = optionsByInstance.get(instanceId);
      if (!options?.some((option) => option.slug === model && !option.isUnavailable)) {
        return gt("This model is unavailable on {environment}.", {
          environment: environmentLabel,
        });
      }
      return null;
    };

  const singlePassDisabledReason = buildSingleEnvironmentDisabledReason(
    textGenerationTargets.entries,
    singlePassOptionsByInstance,
    true,
  );
  const deepReviewDisabledReason = buildSingleEnvironmentDisabledReason(
    deepReviewEntries,
    deepReviewOptionsByInstance,
    false,
  );

  const headerAction =
    connectedEnvironments.length > 1 && activeEnvironment !== null ? (
      <Select
        value={activeEnvironment.environmentId}
        onValueChange={(nextId) => {
          if (nextId !== null) {
            setSelectedEnvironmentId(nextId as EnvironmentId);
          }
        }}
      >
        <SelectTrigger
          size="xs"
          className="h-7 w-auto max-w-52"
          aria-label={gt("AI Review environment")}
          data-testid="ai-review-environment-select"
        >
          <SelectValue>
            <span className="flex min-w-0 items-center gap-1.5">
              <EnvironmentMachineIcon
                kind={resolveEnvironmentMachineKind(activeEnvironment.serverConfig)}
                className="size-3.5 shrink-0"
              />
              <span className="truncate">{activeEnvironment.label}</span>
            </span>
          </SelectValue>
        </SelectTrigger>
        <SelectPopup align="end" alignItemWithTrigger={false}>
          {connectedEnvironments.map((entry) => {
            const { secondary } = settingsScopeEnvironmentLabels(entry, connectedEnvironments);
            return (
              <SelectItem
                key={entry.environmentId}
                value={entry.environmentId}
                label={entry.label}
                data-testid={`ai-review-environment-option-${entry.environmentId}`}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <EnvironmentMachineIcon
                    kind={resolveEnvironmentMachineKind(entry.serverConfig)}
                    className="size-3.5 shrink-0"
                  />
                  <span className="truncate">{entry.label}</span>
                  {secondary ? (
                    <span className="truncate text-2xs text-muted-foreground">{secondary}</span>
                  ) : null}
                </span>
              </SelectItem>
            );
          })}
        </SelectPopup>
      </Select>
    ) : undefined;

  return (
    <AiReviewModelBindingsSettingsView
      key={environmentId ?? "none"}
      environmentId={environmentId}
      hasServerTargets={hasServerTargets}
      settings={settings}
      mixedReviewDefaults={false}
      readOnly={!writeAllowed}
      headerAction={headerAction}
      textGenerationProviders={textGenerationTargets.providers}
      textGenerationEntries={textGenerationTargets.entries}
      deepReviewProviders={deepReviewProviders}
      deepReviewEntries={deepReviewEntries}
      singlePassDisabledReason={singlePassDisabledReason}
      deepReviewDisabledReason={deepReviewDisabledReason}
      singlePassRowMeta={setting("ai-review-single-pass-model")}
      deepReviewRowMeta={setting("ai-review-deep-model")}
      onUpdateReviewDefaults={(next) => {
        updateEnvironmentSettings({ coordinatorReviewDefaults: next });
      }}
      {...(environmentId
        ? {
            onOpenProviderSetup: (instanceId: ProviderInstanceId) => {
              void navigate({
                to: "/settings/$",
                params: { _splat: "providers" },
                search: { environmentId, instanceId },
              });
            },
          }
        : {})}
    />
  );
}
