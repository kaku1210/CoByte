import {
  DEFAULT_EXTERNAL_COMPACTION_RAW_TOOL_RECENT_TURNS,
  DEFAULT_EXTERNAL_COMPACTION_SUMMARY_MAX_TOKENS,
  DEFAULT_EXTERNAL_COMPACTION_TRIGGER_TOKENS,
  type EnvironmentId,
  type ProviderExternalCompactionSettings,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  type ServerProvider,
  type UnifiedSettings,
} from "@cobyte/contracts";
import { readProviderExternalCompactionSettings } from "@cobyte/shared/externalCompaction";
import { createModelSelection } from "@cobyte/shared/model";
import { AlertTriangleIcon, XIcon } from "lucide-react";
import { useRef, useState } from "react";
import { useGT } from "gt-react";

import { getTextGenerationModelOptionsByInstance, selectsPlanAgent } from "../../modelSelection";
import { useTextGenerationTargets } from "../../textGenerators";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import {
  buildExternalCompactionSettingsUpdate,
  canConfigureExternalCompactionModelTraits,
  evaluateExternalCompactionTargetStatus,
  EXTERNAL_COMPACTION_RAW_TOOL_TURNS_BOUNDS,
  EXTERNAL_COMPACTION_SUMMARY_BUDGET_BOUNDS,
  EXTERNAL_COMPACTION_TRIGGER_BOUNDS,
  type ExternalCompactionIntegerBounds,
  parseExternalCompactionInteger,
  pickExternalCompactionModelSelection,
  pickInitialExternalCompactionAnchor,
  resolveExternalCompactionEffectiveModelOptions,
} from "./providerExternalCompaction.logic";

function ExternalCompactionNumberInput(props: {
  readonly id: string;
  readonly ariaLabel: string;
  readonly testId: string;
  readonly value: number;
  readonly bounds: ExternalCompactionIntegerBounds;
  readonly invalidMessage: string;
  readonly suffix?: string;
  readonly disabled?: boolean;
  readonly onCommit: (next: number) => void;
}) {
  const [draft, setDraft] = useState(String(props.value));
  const [previousValue, setPreviousValue] = useState(props.value);
  const [error, setError] = useState<string | null>(null);
  const skipNextBlurCommitRef = useRef(false);

  if (props.value !== previousValue) {
    setPreviousValue(props.value);
    setDraft(String(props.value));
    setError(null);
  }

  const commit = () => {
    if (skipNextBlurCommitRef.current) {
      skipNextBlurCommitRef.current = false;
      return;
    }
    const parsed = parseExternalCompactionInteger(draft, props.bounds);
    if (!parsed.ok) {
      setError(props.invalidMessage);
      return;
    }
    setError(null);
    setDraft(String(parsed.value));
    if (parsed.value !== props.value) {
      props.onCommit(parsed.value);
    }
  };

  return (
    <div className="flex w-full min-w-0 flex-col items-end gap-1 @min-[32rem]/settings-row:w-auto">
      <div className="flex w-full min-w-0 items-center justify-end gap-2 @min-[32rem]/settings-row:w-auto">
        <Input
          id={props.id}
          size="sm"
          font="mono"
          type="text"
          inputMode="numeric"
          className="w-full @min-[32rem]/settings-row:w-32"
          value={draft}
          disabled={props.disabled}
          aria-label={props.ariaLabel}
          aria-invalid={error !== null || undefined}
          data-testid={props.testId}
          onChange={(event) => {
            skipNextBlurCommitRef.current = false;
            setDraft(event.target.value);
            if (error !== null) setError(null);
          }}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              skipNextBlurCommitRef.current = false;
              event.currentTarget.blur();
            } else if (event.key === "Escape") {
              skipNextBlurCommitRef.current = true;
              setDraft(String(props.value));
              setError(null);
              event.currentTarget.blur();
            }
          }}
        />
        {props.suffix ? (
          <span className="shrink-0 text-xs text-muted-foreground">{props.suffix}</span>
        ) : null}
      </div>
      {error ? (
        <p role="alert" className="text-right text-2xs font-medium text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}

export function ProviderExternalCompactionSection(props: {
  readonly instanceId: ProviderInstanceId;
  readonly instance: ProviderInstanceConfig;
  readonly environmentId: EnvironmentId | null;
  readonly settings: UnifiedSettings;
  readonly serverProviders: ReadonlyArray<ServerProvider>;
  readonly readOnly?: boolean;
  readonly onChange: (next: ProviderExternalCompactionSettings) => void;
}) {
  const gt = useGT();
  const readOnly = props.readOnly === true;
  const current = readProviderExternalCompactionSettings(props.instance);

  const textGenerationProviders = props.serverProviders.filter(
    (provider) => provider.supportsTextGeneration !== false,
  );
  const targets = useTextGenerationTargets({
    environmentId: props.environmentId,
    settings: props.settings,
    providers: textGenerationProviders,
    projectId: null,
    selections: [current.modelSelection, props.settings.textGenerationModelSelection],
  });

  const anchorSelection =
    current.modelSelection ??
    pickInitialExternalCompactionAnchor({
      currentInstanceId: props.instanceId,
      entries: targets.entries,
      defaultTextGenerationSelection: props.settings.textGenerationModelSelection,
    });

  const modelOptionsByInstance = getTextGenerationModelOptionsByInstance(
    props.settings,
    targets.providers,
    anchorSelection?.instanceId ?? null,
    anchorSelection?.model ?? null,
  );

  const targetStatus = evaluateExternalCompactionTargetStatus({
    enabled: current.enabled,
    modelSelection: current.modelSelection,
    currentInstanceId: props.instanceId,
    entries: targets.entries,
    providers: targets.providers,
    settings: props.settings,
  });

  const activeTargetEntry =
    current.modelSelection !== null
      ? targets.entries.find(
          (candidate) => candidate.instanceId === current.modelSelection?.instanceId,
        )
      : undefined;

  const showModelTraitsPicker = canConfigureExternalCompactionModelTraits({
    selection: current.modelSelection,
    targetStatus,
    entry: activeTargetEntry,
    settings: props.settings,
  });

  const effectiveModelOptions =
    current.modelSelection !== null && showModelTraitsPicker && activeTargetEntry !== undefined
      ? resolveExternalCompactionEffectiveModelOptions({
          selection: current.modelSelection,
          entry: activeTargetEntry,
          isTextGenerator: Object.hasOwn(
            props.settings.textGenerators,
            current.modelSelection.instanceId,
          ),
        })
      : current.modelSelection?.options;

  const applyPatch = (patch: Partial<ProviderExternalCompactionSettings>) => {
    props.onChange(buildExternalCompactionSettingsUpdate(props.instance, patch));
  };

  const targetWarningText =
    targetStatus.status === "missing_model"
      ? gt(
          "Choose a summarizer model to activate external compaction. Until one is selected, turns continue normally without external compaction.",
        )
      : targetStatus.status === "unavailable"
        ? gt(
            "The configured summarizer model is currently unavailable or disabled. External compaction will skip safely without falling back to this provider.",
          )
        : targetStatus.status === "same_channel_warning"
          ? gt(
              "The selected summarizer uses this same provider instance. Choose a lower-cost or cached provider to avoid paying full channel input rates.",
            )
          : null;

  return (
    <SettingsSection
      title={gt("External compaction")}
      inert={readOnly}
      aria-disabled={readOnly || undefined}
      className={readOnly ? "opacity-50 select-none" : undefined}
      data-testid="provider-external-compaction-section"
    >
      <SettingsRow
        title={gt("Automatic external compaction")}
        description={gt(
          "For pay-per-token or uncached channels: fold older tool outputs and summarize long sessions with a separate model at turn boundaries instead of running expensive self-compaction.",
        )}
        control={
          <Switch
            checked={current.enabled}
            disabled={readOnly}
            aria-label={gt("Enable automatic external compaction")}
            data-testid="provider-external-compaction-enabled-switch"
            onCheckedChange={(checked) => applyPatch({ enabled: Boolean(checked) })}
          />
        }
      />

      {current.enabled ? (
        <>
          <SettingsRow
            title={gt("Summarizer model")}
            description={gt(
              "Fast low-cost model used to build the 4-section continuation summary for long turns and model-relay returns. Never falls back silently to this channel.",
            )}
            status={
              targetWarningText ? (
                <div
                  role="status"
                  data-testid="provider-external-compaction-target-warning"
                  className="flex items-start gap-1.5 text-warning"
                >
                  <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                  <span>{targetWarningText}</span>
                </div>
              ) : null
            }
            control={
              anchorSelection !== null ? (
                <div className="flex flex-wrap items-center justify-end gap-1.5">
                  <ProviderModelPicker
                    environmentId={props.environmentId}
                    activeInstanceId={anchorSelection.instanceId}
                    model={anchorSelection.model}
                    lockedProvider={null}
                    instanceEntries={targets.entries}
                    modelOptionsByInstance={modelOptionsByInstance}
                    triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                    triggerAriaLabel={gt("External compaction summarizer model")}
                    {...(current.modelSelection === null
                      ? { triggerLabel: gt("Choose model") }
                      : {})}
                    disabled={readOnly}
                    onInstanceModelChange={(selectedInstanceId, selectedModel) => {
                      applyPatch({
                        modelSelection: pickExternalCompactionModelSelection({
                          current: current.modelSelection,
                          instanceId: selectedInstanceId,
                          model: selectedModel,
                          entries: targets.entries,
                          settings: props.settings,
                        }),
                      });
                    }}
                  />
                  {showModelTraitsPicker &&
                  current.modelSelection !== null &&
                  activeTargetEntry !== undefined ? (
                    <TraitsPicker
                      provider={activeTargetEntry.driverKind}
                      models={activeTargetEntry.models}
                      model={current.modelSelection.model}
                      modelOptions={effectiveModelOptions}
                      allowPromptInjectedEffort={false}
                      includePlanAgent={selectsPlanAgent(effectiveModelOptions)}
                      disabled={readOnly}
                      triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                      onModelOptionsChange={(nextOptions) => {
                        const activeSelection = current.modelSelection;
                        if (activeSelection === null) return;
                        applyPatch({
                          modelSelection: createModelSelection(
                            activeSelection.instanceId,
                            activeSelection.model,
                            nextOptions,
                          ),
                        });
                      }}
                    />
                  ) : null}
                  {current.modelSelection !== null ? (
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost-muted"
                      disabled={readOnly}
                      aria-label={gt("Clear summarizer model")}
                      data-testid="provider-external-compaction-clear-model"
                      onClick={() => applyPatch({ modelSelection: null })}
                    >
                      <XIcon className="size-3.5" />
                    </Button>
                  ) : null}
                </div>
              ) : (
                <span className="text-xs text-muted-foreground">
                  {gt("No text generation models available.")}
                </span>
              )
            }
          />

          <SettingsRow
            title={
              <label htmlFor={`provider-instance-${props.instanceId}-compaction-trigger`}>
                {gt("Trigger threshold")}
              </label>
            }
            description={gt(
              "Start external compaction at the turn boundary once context reaches this token count (10,000–1,000,000; default {defaultTokens}). Coordinator role templates can override this value.",
              { defaultTokens: DEFAULT_EXTERNAL_COMPACTION_TRIGGER_TOKENS },
            )}
            resetAction={
              current.triggerContextTokens !== DEFAULT_EXTERNAL_COMPACTION_TRIGGER_TOKENS ? (
                <SettingResetButton
                  ariaLabel={gt("Reset external compaction trigger threshold to default")}
                  disabled={readOnly}
                  onClick={() =>
                    applyPatch({ triggerContextTokens: DEFAULT_EXTERNAL_COMPACTION_TRIGGER_TOKENS })
                  }
                />
              ) : null
            }
            control={
              <ExternalCompactionNumberInput
                id={`provider-instance-${props.instanceId}-compaction-trigger`}
                ariaLabel={gt("External compaction trigger threshold in tokens")}
                testId="provider-external-compaction-trigger-input"
                value={current.triggerContextTokens}
                bounds={EXTERNAL_COMPACTION_TRIGGER_BOUNDS}
                suffix={gt("tokens")}
                disabled={readOnly}
                invalidMessage={gt("Enter a whole number between 10,000 and 1,000,000.")}
                onCommit={(value) => applyPatch({ triggerContextTokens: value })}
              />
            }
          />

          <SettingsRow
            title={
              <label htmlFor={`provider-instance-${props.instanceId}-compaction-raw-turns`}>
                {gt("Keep raw tool outputs")}
              </label>
            }
            description={gt(
              "Preserve raw tool outputs for the latest N turns while folding older verbose outputs before summarizing (0–20; default {defaultTurns}).",
              { defaultTurns: DEFAULT_EXTERNAL_COMPACTION_RAW_TOOL_RECENT_TURNS },
            )}
            resetAction={
              current.rawToolOutputRecentTurns !==
              DEFAULT_EXTERNAL_COMPACTION_RAW_TOOL_RECENT_TURNS ? (
                <SettingResetButton
                  ariaLabel={gt("Reset raw tool-output retention window to default")}
                  disabled={readOnly}
                  onClick={() =>
                    applyPatch({
                      rawToolOutputRecentTurns: DEFAULT_EXTERNAL_COMPACTION_RAW_TOOL_RECENT_TURNS,
                    })
                  }
                />
              ) : null
            }
            control={
              <ExternalCompactionNumberInput
                id={`provider-instance-${props.instanceId}-compaction-raw-turns`}
                ariaLabel={gt("Recent turns to keep raw tool outputs")}
                testId="provider-external-compaction-raw-turns-input"
                value={current.rawToolOutputRecentTurns}
                bounds={EXTERNAL_COMPACTION_RAW_TOOL_TURNS_BOUNDS}
                suffix={gt("turns")}
                disabled={readOnly}
                invalidMessage={gt("Enter a whole number between 0 and 20.")}
                onCommit={(value) => applyPatch({ rawToolOutputRecentTurns: value })}
              />
            }
          />

          <SettingsRow
            title={
              <label htmlFor={`provider-instance-${props.instanceId}-compaction-summary-budget`}>
                {gt("Continuation summary budget")}
              </label>
            }
            description={gt(
              "Maximum token budget for the 4-section structured continuation summary (2,000–120,000; default {defaultBudget}).",
              { defaultBudget: DEFAULT_EXTERNAL_COMPACTION_SUMMARY_MAX_TOKENS },
            )}
            resetAction={
              current.summaryMaxTokens !== DEFAULT_EXTERNAL_COMPACTION_SUMMARY_MAX_TOKENS ? (
                <SettingResetButton
                  ariaLabel={gt("Reset continuation summary budget to default")}
                  disabled={readOnly}
                  onClick={() =>
                    applyPatch({
                      summaryMaxTokens: DEFAULT_EXTERNAL_COMPACTION_SUMMARY_MAX_TOKENS,
                    })
                  }
                />
              ) : null
            }
            control={
              <ExternalCompactionNumberInput
                id={`provider-instance-${props.instanceId}-compaction-summary-budget`}
                ariaLabel={gt("Continuation summary budget in tokens")}
                testId="provider-external-compaction-summary-budget-input"
                value={current.summaryMaxTokens}
                bounds={EXTERNAL_COMPACTION_SUMMARY_BUDGET_BOUNDS}
                suffix={gt("tokens")}
                disabled={readOnly}
                invalidMessage={gt("Enter a whole number between 2,000 and 120,000.")}
                onCommit={(value) => applyPatch({ summaryMaxTokens: value })}
              />
            }
          />
        </>
      ) : null}
    </SettingsSection>
  );
}
