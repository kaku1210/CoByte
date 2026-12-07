import {
  DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
  GENERAL_BATCH_COORDINATOR_ROLE_TEMPLATE_ID,
  type CoordinatorChildRuntimeMode,
  type CoordinatorReviewMode,
  type CoordinatorRoleTemplate,
  type CoordinatorRoleTemplateId,
  type CoordinatorStrategy,
  type CoordinatorSwitchReceiptStatus,
  type CoordinatorTier,
  type CoordinatorTierModelOverrides,
  type CoordinatorTierResolutionSource,
  type ModelSelection,
  type ProjectId,
  type ResolvedCoordinatorConfiguration,
  type RuntimeMode,
  type ServerProvider,
  type ThreadCoordinatorMode,
} from "@cobyte/contracts";
import type {
  CoordinatorResolutionSettingsSlice,
  CoordinatorSelectableProviderGroup,
} from "@cobyte/shared/coordinator";
import {
  COORDINATOR_SCENE_MODE_LABELS,
  COORDINATOR_STRATEGY_DESCRIPTIONS,
  COORDINATOR_TIER_ROLE_LABELS,
  COORDINATOR_TIER_SHORT_ROLE_LABELS,
  COORDINATOR_TIER_SOURCE_LABELS,
  coordinatorReviewModeLabel,
  coordinatorReviewStageLabel,
  coordinatorRouteLabel,
  coordinatorStrategyLabel,
  coordinatorSwitchDeliveryDescription,
  coordinatorSwitchReceiptLabel,
} from "@cobyte/shared/coordinatorCopy";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useLocale, useMessages } from "gt-react";
import {
  AlertTriangleIcon,
  ArrowRightLeftIcon,
  CheckCircle2Icon,
  CheckIcon,
  ChevronDownIcon,
  ClockIcon,
  LayersIcon,
  RotateCcwIcon,
  Settings2Icon,
} from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import {
  Select,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../ui/select";
import { Switch } from "../ui/switch";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ComposerControl, ComposerControlIcon, type ComposerControlSize } from "./ComposerControl";
import { useComposerMenuProps } from "./composerEventScope";
import {
  buildCoordinatorChildRuntimeModeChangeMode,
  buildCoordinatorResidentModelUpdateMode,
  buildCoordinatorReviewSettingsMode,
  buildCoordinatorStrategyChangeMode,
  buildCoordinatorTemplateSwitchMode,
  buildCoordinatorTierModelSelection,
  buildCoordinatorTierOverrideMode,
  buildCoordinatorToggleMode,
  COORDINATOR_CHILD_RUNTIME_MODES,
  COORDINATOR_REVIEW_MODES,
  COORDINATOR_STRATEGIES,
  COORDINATOR_TIER_OPTION_FOLLOW,
  COORDINATOR_TIER_OPTION_TEMPLATE,
  COORDINATOR_TIERS,
  decodeCoordinatorTierOption,
  encodeCoordinatorTierModelOption,
  formatCoordinatorModelSelectionLabel,
  formatCoordinatorModelShortName,
  isCoordinatorChildRuntimeModeAllowed,
  isCoordinatorOverridableTier,
  resolveCoordinatorControlState,
  resolveCoordinatorModelEffortControl,
  resolveCoordinatorTemplateL0SyncTarget,
  resolveCoordinatorTierSelectValue,
  resolveEffectiveCoordinatorL0Selection,
  updateModelSelectionEffort,
  type CoordinatorOverridableTier,
} from "./coordinatorModeControl.logic";
import { runtimeModeConfig } from "./runtimeModeConfig";

function sourceBadgeClassName(source: CoordinatorTierResolutionSource): string {
  switch (source) {
    case "thread_override":
      return "border-primary/40 bg-primary/15 text-primary";
    case "template_configured":
      return "border-primary/30 bg-primary/10 text-primary";
    case "root_thread":
    case "dynamic_available":
      return "border-border bg-muted/70 text-muted-foreground";
    case "fallback_available":
      return "border-warning/40 bg-warning/15 text-warning-foreground";
    case "unavailable":
      return "border-destructive/30 bg-destructive/10 text-destructive";
  }
}

function compactSourcePillClassName(source: CoordinatorTierResolutionSource): string {
  switch (source) {
    case "thread_override":
      return "bg-primary/15 text-primary";
    case "template_configured":
      return "bg-primary/10 text-primary";
    case "root_thread":
    case "dynamic_available":
      return "bg-muted text-muted-foreground";
    case "fallback_available":
      return "bg-warning/15 text-warning-foreground";
    case "unavailable":
      return "bg-destructive/10 text-destructive";
  }
}

function switchReceiptBadgeClassName(status: CoordinatorSwitchReceiptStatus): string {
  switch (status) {
    case "adopted":
      return "border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400";
    case "delivered":
      return "border-primary/30 bg-primary/10 text-primary";
    case "pending":
      return "border-warning/40 bg-warning/15 text-warning-foreground";
    case "saved_for_next_task":
      return "border-border bg-muted/70 text-muted-foreground";
  }
}

function useTemplateDisplayName() {
  const gt = useGT();
  return (template: Pick<CoordinatorRoleTemplate, "id" | "name" | "builtIn">): string => {
    if (!template.builtIn) {
      return template.name;
    }
    if (template.id === DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID) {
      return gt("Code Coordinator");
    }
    if (template.id === GENERAL_BATCH_COORDINATOR_ROLE_TEMPLATE_ID) {
      return gt("General Batch Coordinator");
    }
    return template.name;
  };
}

export function CoordinatorTierPreviewList({
  resolved,
  providers,
  tiers = COORDINATOR_TIERS,
  compact = false,
  variant = "cards",
  testIdPrefix = "coordinator-preview",
  tierModelOverrides,
  residentMainModelSelection,
  selectableProviderGroups,
  disabled = false,
  onTierModelOverrideChange,
  onTierEffortChange,
}: {
  readonly resolved: ResolvedCoordinatorConfiguration;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly tiers?: ReadonlyArray<CoordinatorTier>;
  readonly compact?: boolean;
  readonly variant?: "cards" | "compact-table";
  readonly testIdPrefix?: string;
  readonly tierModelOverrides?: CoordinatorTierModelOverrides | undefined;
  readonly residentMainModelSelection?: ModelSelection | null | undefined;
  readonly selectableProviderGroups?: ReadonlyArray<CoordinatorSelectableProviderGroup> | undefined;
  readonly disabled?: boolean;
  readonly onTierModelOverrideChange?:
    | ((tier: CoordinatorOverridableTier, nextValue: ModelSelection | null | undefined) => void)
    | undefined;
  readonly onTierEffortChange?: ((tier: CoordinatorTier, nextEffort: string) => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();

  if (variant === "compact-table") {
    return (
      <div className="space-y-1.5" data-testid={`${testIdPrefix}-tiers`}>
        {resolved.templateFallbackUsed && resolved.templateFallbackReason ? (
          <div
            data-testid={`${testIdPrefix}-template-fallback`}
            className="flex items-start gap-1.5 rounded-md border border-warning/40 bg-warning/10 px-2 py-1.5 text-2xs text-warning-foreground"
          >
            <AlertTriangleIcon className="mt-0.5 size-3 shrink-0" aria-hidden />
            <span>{resolved.templateFallbackReason}</span>
          </div>
        ) : null}

        <div className="space-y-1.5">
          {tiers.map((tier) => {
            const item = resolved.tiers[tier];
            const effectiveSelection =
              tier === "L0"
                ? resolveEffectiveCoordinatorL0Selection({
                    resolvedL0Selection: item.modelSelection,
                    residentMainModelSelection: residentMainModelSelection ?? null,
                  })
                : item.modelSelection;
            const shortModelLabel = formatCoordinatorModelShortName(effectiveSelection, providers);
            const fullModelLabel = formatCoordinatorModelSelectionLabel(
              effectiveSelection,
              providers,
            );
            const effortControl = resolveCoordinatorModelEffortControl(
              effectiveSelection,
              providers,
            );
            const sourceLabel = m(COORDINATOR_TIER_SOURCE_LABELS[item.source]);
            const showWarningReason =
              (item.fallbackUsed || item.source === "unavailable") && item.fallbackReason !== null;
            const roleLabel = m(COORDINATOR_TIER_SHORT_ROLE_LABELS[tier]);
            const editableTier =
              onTierModelOverrideChange && isCoordinatorOverridableTier(tier) ? tier : null;

            return (
              <div key={tier} data-testid={`${testIdPrefix}-tier-${tier}`} className="space-y-1">
                <div className="grid grid-cols-[minmax(4.25rem,auto)_minmax(0,1fr)_auto] items-center gap-2">
                  <span className="text-2xs font-medium text-muted-foreground">{roleLabel}</span>
                  <div className="flex min-w-0 items-center gap-1">
                    {editableTier !== null ? (
                      (() => {
                        const templateTierModel = resolved.template.tierModels[editableTier];
                        const overrideValue =
                          tierModelOverrides && Object.hasOwn(tierModelOverrides, editableTier)
                            ? tierModelOverrides[editableTier]
                            : undefined;
                        const selectValue = resolveCoordinatorTierSelectValue({
                          templateTierModel,
                          overrideValue,
                          resolved: item,
                        });
                        const providerGroups = selectableProviderGroups ?? [];
                        const templateShortName =
                          templateTierModel !== null
                            ? formatCoordinatorModelShortName(templateTierModel, providers)
                            : "";

                        return (
                          <div className="min-w-0 flex-1">
                            <Select
                              value={selectValue}
                              disabled={disabled}
                              onValueChange={(nextValue) => {
                                if (nextValue === null) return;
                                const decoded = decodeCoordinatorTierOption(nextValue);
                                if (decoded === null) return;
                                if (decoded.kind === "template") {
                                  onTierModelOverrideChange?.(editableTier, undefined);
                                } else if (decoded.kind === "follow") {
                                  onTierModelOverrideChange?.(editableTier, null);
                                } else {
                                  onTierModelOverrideChange?.(
                                    editableTier,
                                    buildCoordinatorTierModelSelection({
                                      instanceId: decoded.selection.instanceId,
                                      model: decoded.selection.model,
                                      previousSelection: item.modelSelection,
                                      providers,
                                    }),
                                  );
                                }
                              }}
                            >
                              <Tooltip>
                                <SelectTrigger
                                  size="xs"
                                  disabled={disabled}
                                  aria-label={gt("Choose model for {role}", { role: roleLabel })}
                                  data-testid={`${testIdPrefix}-picker-${editableTier}`}
                                  className="min-w-0 w-full"
                                >
                                  <TooltipTrigger
                                    render={
                                      <span
                                        data-testid={`${testIdPrefix}-model-${editableTier}`}
                                        className={cn(
                                          "min-w-0 flex-1 truncate text-left font-mono font-medium",
                                          item.modelSelection === null && "text-destructive",
                                        )}
                                      >
                                        {item.modelSelection === null
                                          ? gt("Unavailable")
                                          : shortModelLabel}
                                      </span>
                                    }
                                  />
                                </SelectTrigger>
                                <TooltipPopup side="top">
                                  {item.modelSelection === null
                                    ? (item.fallbackReason ?? gt("Unavailable"))
                                    : fullModelLabel}
                                </TooltipPopup>
                              </Tooltip>
                              <SelectPopup
                                align="end"
                                alignItemWithTrigger={false}
                                matchTriggerWidth={false}
                                className="min-w-48 max-w-64"
                              >
                                <SelectGroup>
                                  {templateTierModel !== null ? (
                                    <>
                                      <SelectItem
                                        value={COORDINATOR_TIER_OPTION_TEMPLATE}
                                        data-testid={`${testIdPrefix}-option-${editableTier}-template`}
                                      >
                                        <span className="truncate">
                                          {gt("Use template ({model})", {
                                            model: templateShortName,
                                          })}
                                        </span>
                                      </SelectItem>
                                      <SelectItem
                                        value={COORDINATOR_TIER_OPTION_FOLLOW}
                                        data-testid={`${testIdPrefix}-option-${editableTier}-follow`}
                                      >
                                        <span className="truncate">
                                          {gt("Follow current thread")}
                                        </span>
                                      </SelectItem>
                                    </>
                                  ) : (
                                    <SelectItem
                                      value={COORDINATOR_TIER_OPTION_TEMPLATE}
                                      data-testid={`${testIdPrefix}-option-${editableTier}-follow`}
                                    >
                                      <span className="truncate">
                                        {gt("Follow current thread")}
                                      </span>
                                    </SelectItem>
                                  )}
                                </SelectGroup>
                                {providerGroups.map((group) => (
                                  <SelectGroup key={group.provider.instanceId}>
                                    <SelectGroupLabel>
                                      {group.provider.displayName}
                                    </SelectGroupLabel>
                                    {group.models.map((model) => (
                                      <SelectItem
                                        key={`${group.provider.instanceId}:${model.slug}`}
                                        value={encodeCoordinatorTierModelOption(
                                          group.provider.instanceId,
                                          model.slug,
                                        )}
                                        data-testid={`${testIdPrefix}-option-${editableTier}-${group.provider.instanceId}-${model.slug}`}
                                      >
                                        <span className="truncate">{model.name}</span>
                                      </SelectItem>
                                    ))}
                                  </SelectGroup>
                                ))}
                              </SelectPopup>
                            </Select>
                          </div>
                        );
                      })()
                    ) : item.modelSelection === null ? (
                      <span
                        data-testid={`${testIdPrefix}-model-${tier}`}
                        className="min-w-0 flex-1 truncate font-mono text-xs font-medium text-destructive"
                      >
                        {gt("Unavailable")}
                      </span>
                    ) : (
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <span
                              data-testid={`${testIdPrefix}-model-${tier}`}
                              className="min-w-0 flex-1 truncate px-1.5 font-mono text-xs font-medium text-foreground"
                            >
                              {shortModelLabel}
                            </span>
                          }
                        />
                        <TooltipPopup side="top">{fullModelLabel}</TooltipPopup>
                      </Tooltip>
                    )}

                    {effortControl !== null && onTierEffortChange !== undefined ? (
                      <Select
                        value={effortControl.currentValue}
                        disabled={disabled}
                        onValueChange={(nextEffort) => {
                          if (nextEffort === null || nextEffort === effortControl.currentValue) {
                            return;
                          }
                          onTierEffortChange(tier, nextEffort);
                        }}
                      >
                        <SelectTrigger
                          size="xs"
                          disabled={disabled}
                          aria-label={gt("Reasoning intensity for {role}", { role: roleLabel })}
                          data-testid={`${testIdPrefix}-effort-${tier}`}
                          className="w-auto min-w-0 max-w-24 shrink-0"
                        >
                          <SelectValue>
                            {(value: string | null) =>
                              effortControl.choices.find((choice) => choice.id === value)?.label ??
                              effortControl.currentLabel
                            }
                          </SelectValue>
                        </SelectTrigger>
                        <SelectPopup
                          align="end"
                          alignItemWithTrigger={false}
                          matchTriggerWidth={false}
                          className="min-w-28 max-w-48"
                        >
                          {effortControl.choices.map((choice) => (
                            <SelectItem
                              key={choice.id}
                              value={choice.id}
                              data-testid={`${testIdPrefix}-effort-option-${tier}-${choice.id}`}
                            >
                              <span className="truncate">{choice.label}</span>
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>
                    ) : null}
                  </div>
                  <span
                    data-testid={`${testIdPrefix}-source-${tier}`}
                    className={cn(
                      "inline-flex shrink-0 items-center rounded-full px-1.5 py-0.5 text-3xs font-medium",
                      compactSourcePillClassName(item.source),
                    )}
                  >
                    {sourceLabel}
                  </span>
                </div>
                {showWarningReason ? (
                  <div
                    data-testid={`${testIdPrefix}-fallback-${tier}`}
                    className="flex items-start gap-1 rounded-md border border-warning/35 bg-warning/10 px-2 py-1 text-3xs text-warning-foreground"
                  >
                    <AlertTriangleIcon className="mt-0.5 size-3 shrink-0" aria-hidden />
                    <span>{item.fallbackReason}</span>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-1.5" data-testid={`${testIdPrefix}-tiers`}>
      {resolved.templateFallbackUsed && resolved.templateFallbackReason ? (
        <div
          data-testid={`${testIdPrefix}-template-fallback`}
          className="flex items-start gap-1.5 rounded-md border border-warning/40 bg-warning/10 px-2 py-1.5 text-2xs text-warning-foreground"
        >
          <AlertTriangleIcon className="mt-0.5 size-3 shrink-0" aria-hidden />
          <span>{resolved.templateFallbackReason}</span>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
        <span className="rounded border border-border/80 bg-muted/50 px-1.5 py-0.5">
          {gt("Scene: {scene}", {
            scene: m(COORDINATOR_SCENE_MODE_LABELS[resolved.template.mode]),
          })}
        </span>
        <span className="rounded border border-border/80 bg-muted/50 px-1.5 py-0.5">
          {resolved.template.preferDelegation ? gt("Prefer delegation") : gt("Flexible execution")}
        </span>
      </div>

      <div className="space-y-1">
        {tiers.map((tier) => {
          const item = resolved.tiers[tier];
          const modelLabel = formatCoordinatorModelSelectionLabel(item.modelSelection, providers);
          const sourceLabel = m(COORDINATOR_TIER_SOURCE_LABELS[item.source]);
          const showWarningReason =
            (item.fallbackUsed || item.source === "unavailable") && item.fallbackReason !== null;
          return (
            <div
              key={tier}
              data-testid={`${testIdPrefix}-tier-${tier}`}
              className={cn(
                "rounded-md border border-border/70 bg-muted/25",
                compact ? "px-2 py-1.5" : "px-2.5 py-2",
              )}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="inline-flex shrink-0 items-center rounded border border-border bg-background px-1 py-0.25 font-mono text-3xs font-semibold text-foreground">
                    {tier}
                  </span>
                  <span className="truncate text-2xs font-medium text-muted-foreground">
                    {m(COORDINATOR_TIER_ROLE_LABELS[tier])}
                  </span>
                </div>
                <span
                  data-testid={`${testIdPrefix}-source-${tier}`}
                  className={cn(
                    "inline-flex shrink-0 items-center rounded-full border px-1.5 py-0.25 text-3xs font-medium",
                    sourceBadgeClassName(item.source),
                  )}
                >
                  {sourceLabel}
                </span>
              </div>
              <div
                data-testid={`${testIdPrefix}-model-${tier}`}
                className={cn(
                  "mt-1 truncate font-mono text-foreground",
                  compact ? "text-2xs" : "text-xs",
                )}
              >
                {item.modelSelection === null ? gt("Unavailable") : modelLabel}
              </div>
              {showWarningReason ? (
                <div
                  data-testid={`${testIdPrefix}-fallback-${tier}`}
                  className="mt-1 flex items-start gap-1 text-3xs text-warning-foreground"
                >
                  <AlertTriangleIcon className="mt-0.5 size-3 shrink-0" aria-hidden />
                  <span>{item.fallbackReason}</span>
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function CoordinatorModeControl({
  coordinatorMode,
  settings,
  providers,
  projectId,
  rootModelSelection,
  runtimeMode,
  callerTier = "L0",
  inheritedRootTemplateId = null,
  size = "sm",
  compact = false,
  isRunning = false,
  disabled = false,
  onChange,
  onChangeRootModelSelection,
}: {
  readonly coordinatorMode: ThreadCoordinatorMode | null | undefined;
  readonly settings: CoordinatorResolutionSettingsSlice;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly projectId: ProjectId | null;
  readonly rootModelSelection: ModelSelection | null | undefined;
  readonly runtimeMode?: RuntimeMode | undefined;
  readonly callerTier?: "L0" | "L1";
  readonly inheritedRootTemplateId?: CoordinatorRoleTemplateId | null | undefined;
  readonly size?: ComposerControlSize;
  readonly compact?: boolean;
  readonly isRunning?: boolean;
  readonly disabled?: boolean;
  readonly onChange: (next: ThreadCoordinatorMode) => void;
  readonly onChangeRootModelSelection?: ((next: ModelSelection) => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const formatTemplateName = useTemplateDisplayName();
  const navigate = useNavigate();
  const composerFloatingLayerProps = useComposerMenuProps();
  const [open, setOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState<boolean | null>(null);

  const state = resolveCoordinatorControlState({
    coordinatorMode,
    settings,
    providers,
    projectId,
    rootModelSelection,
    callerTier,
    inheritedRootTemplateId,
  });

  const isL1 = state.callerTier === "L1";

  const handleToggleEnabled = (enabled: boolean) => {
    if (disabled) return;
    onChange(
      buildCoordinatorToggleMode({
        enabled,
        templateId: state.resolved.template.id,
        tierModelOverrides: state.tierModelOverrides,
        currentMode: coordinatorMode,
        rootModelSelection,
        clientLocale: locale,
      }),
    );
  };

  const handleStrategyChange = (nextStrategy: string | null) => {
    if (disabled || nextStrategy === null || (!state.isLegacy && state.strategy === nextStrategy)) {
      return;
    }
    onChange(
      buildCoordinatorStrategyChangeMode({
        strategy: nextStrategy as CoordinatorStrategy,
        templateId: state.resolved.template.id,
        tierModelOverrides: state.tierModelOverrides,
        currentMode: coordinatorMode,
        rootModelSelection,
        clientLocale: locale,
      }),
    );
  };

  const handleTemplateChange = (nextTemplateId: string | null) => {
    if (disabled || nextTemplateId === null) return;
    const typedTemplateId = nextTemplateId as CoordinatorRoleTemplateId;
    const syncedL0Selection = isL1
      ? null
      : resolveCoordinatorTemplateL0SyncTarget({
          settings,
          providers,
          projectId,
          templateId: typedTemplateId,
          reviewSettings: state.reviewSettings,
        });
    onChange(
      buildCoordinatorTemplateSwitchMode({
        enabled: state.enabled,
        templateId: typedTemplateId,
        currentMode: coordinatorMode,
        syncedResidentMainModelSelection: syncedL0Selection,
        clientLocale: locale,
      }),
    );
    if (syncedL0Selection !== null) {
      onChangeRootModelSelection?.(syncedL0Selection);
    }
  };

  const handleChildRuntimeModeChange = (nextChildMode: string | null) => {
    if (disabled || nextChildMode === null) return;
    const typedChildMode = nextChildMode as CoordinatorChildRuntimeMode;
    if (!isCoordinatorChildRuntimeModeAllowed(typedChildMode, runtimeMode)) return;
    onChange(
      buildCoordinatorChildRuntimeModeChangeMode({
        enabled: state.enabled,
        templateId: state.resolved.template.id,
        childRuntimeMode: typedChildMode,
        currentMode: coordinatorMode,
        clientLocale: locale,
      }),
    );
  };

  const handleTierModelOverrideChange = (
    tier: CoordinatorOverridableTier,
    nextValue: ModelSelection | null | undefined,
  ) => {
    if (disabled) return;
    onChange(
      buildCoordinatorTierOverrideMode({
        enabled: state.enabled,
        templateId: state.resolved.template.id,
        currentOverrides: state.tierModelOverrides,
        tier,
        templateTierModel: state.resolved.template.tierModels[tier],
        nextValue,
        currentMode: coordinatorMode,
        clientLocale: locale,
      }),
    );
  };

  const handleTierEffortChange = (tier: CoordinatorTier, nextEffort: string) => {
    if (disabled) return;
    if (tier === "L0") {
      const currentL0 = resolveEffectiveCoordinatorL0Selection({
        resolvedL0Selection: state.resolved.tiers.L0.modelSelection,
        residentMainModelSelection: state.residentMainModelSelection,
      });
      if (!currentL0) return;
      const nextRootSelection = updateModelSelectionEffort(currentL0, providers, nextEffort);
      onChangeRootModelSelection?.(nextRootSelection);
      if (state.stageModelSelection === null) {
        onChange(
          buildCoordinatorResidentModelUpdateMode({
            enabled: state.enabled,
            templateId: state.resolved.template.id,
            residentMainModelSelection: nextRootSelection,
            currentMode: coordinatorMode,
            clientLocale: locale,
          }),
        );
      }
      return;
    }
    const currentTierSelection = state.resolved.tiers[tier].modelSelection;
    if (!currentTierSelection) return;
    const nextTierSelection = updateModelSelectionEffort(
      currentTierSelection,
      providers,
      nextEffort,
    );
    handleTierModelOverrideChange(tier, nextTierSelection);
  };

  const handleResetOverrides = () => {
    if (disabled) return;
    onChange(
      buildCoordinatorTemplateSwitchMode({
        enabled: state.enabled,
        templateId: state.resolved.template.id,
        currentMode: coordinatorMode,
        clientLocale: locale,
      }),
    );
  };

  const handleReviewModeChange = (
    field: "planReview" | "deliveryReview",
    nextMode: string | null,
  ) => {
    if (disabled || nextMode === null) return;
    onChange(
      buildCoordinatorReviewSettingsMode({
        enabled: state.enabled,
        templateId: state.resolved.template.id,
        currentMode: coordinatorMode,
        reviewSettings: {
          ...state.reviewSettings,
          [field]: nextMode as CoordinatorReviewMode,
        },
        clientLocale: locale,
      }),
    );
  };

  const activeTemplateName = formatTemplateName(state.resolved.template);
  const parentRuntimeModeLabel = runtimeMode ? m(runtimeModeConfig[runtimeMode].label) : null;
  const formatChildRuntimeModeLabel = (mode: CoordinatorChildRuntimeMode): string => {
    if (mode === "inherit") {
      return parentRuntimeModeLabel !== null
        ? gt("Same as parent ({mode})", { mode: parentRuntimeModeLabel })
        : gt("Same as parent");
    }
    return m(runtimeModeConfig[mode].label);
  };
  const surfaceTemplateSelector = !isL1 && state.templates.length > 1;
  const strategyLabel = coordinatorStrategyLabel(state.isLegacy ? "legacy" : state.strategy, m);
  const activeRouteLabel = state.activeRoute ? coordinatorRouteLabel(state.activeRoute, m) : null;
  const showDistinctActiveRoute =
    state.enabled &&
    !isL1 &&
    activeRouteLabel !== null &&
    (state.strategy === "auto" || state.isLegacy);

  const compactTriggerLabel = isL1
    ? gt("Sub-Coordinator")
    : state.enabled
      ? showDistinctActiveRoute
        ? `${strategyLabel} · ${activeRouteLabel}`
        : strategyLabel
      : gt("Collaborate");

  const triggerAriaLabel = state.enabled
    ? isL1
      ? gt("Sub-Coordinator enabled ({template})", { template: activeTemplateName })
      : showDistinctActiveRoute
        ? gt("Collaboration: {strategy} ({route})", {
            strategy: strategyLabel,
            route: activeRouteLabel,
          })
        : gt("Collaboration: {strategy}", { strategy: strategyLabel })
    : isL1
      ? gt("Sub-Coordinator (L1)")
      : gt("Collaboration: Normal chat");

  const sceneModeLabel = m(COORDINATOR_SCENE_MODE_LABELS[state.resolved.template.mode]);
  const showL2FollowHint = state.resolved.tiers.L2.source === "root_thread";
  const isAdvancedExpanded =
    advancedOpen ?? (state.isLegacy || state.hasUnavailableTier || state.hasAnyFallback || isL1);
  const showStageRelayBadge =
    state.enabled &&
    !isL1 &&
    state.stageModelSelection !== null &&
    state.residentMainModelSelection !== null &&
    (state.stageModelSelection.instanceId !== state.residentMainModelSelection.instanceId ||
      state.stageModelSelection.model !== state.residentMainModelSelection.model);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip>
        <PopoverTrigger
          render={
            <TooltipTrigger
              render={
                <ComposerControl
                  size={size}
                  aria-label={triggerAriaLabel}
                  aria-pressed={state.enabled}
                  data-testid="coordinator-mode-trigger"
                  data-coordinator-enabled={state.enabled ? "true" : "false"}
                  data-coordinator-strategy={state.strategy}
                  data-coordinator-route={state.activeRoute ?? ""}
                  data-coordinator-tier={state.callerTier}
                  className={cn(
                    state.enabled
                      ? "border-primary/35 bg-primary/10 text-primary hover:bg-primary/15 hover:text-primary"
                      : "text-muted-foreground",
                  )}
                >
                  <ComposerControlIcon
                    icon={LayersIcon}
                    size={size}
                    className={state.enabled ? "text-primary" : undefined}
                  />
                  {!compact ? (
                    <span
                      data-composer-control-label
                      className="max-w-36 truncate text-xs font-medium"
                    >
                      {compactTriggerLabel}
                    </span>
                  ) : null}
                  {state.enabled && (state.hasAnyFallback || state.hasUnavailableTier) ? (
                    <span
                      aria-hidden="true"
                      className="size-1.5 shrink-0 rounded-full bg-warning"
                    />
                  ) : null}
                </ComposerControl>
              }
            />
          }
        />
        <TooltipPopup side="top">{triggerAriaLabel}</TooltipPopup>
      </Tooltip>

      <PopoverPopup
        align="start"
        side="top"
        sideOffset={8}
        className="w-96 max-w-[calc(100vw-2rem)]"
        data-testid="coordinator-mode-popover"
        {...composerFloatingLayerProps}
      >
        <div className="space-y-2.5">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
                <LayersIcon
                  className={cn(
                    "size-3.5 shrink-0",
                    state.enabled ? "text-primary" : "text-muted-foreground",
                  )}
                  aria-hidden
                />
                <span>{isL1 ? gt("Sub-Coordinator (L1)") : gt("Collaboration")}</span>
                {state.isLegacy ? (
                  <span
                    data-testid="coordinator-legacy-badge"
                    className="rounded border border-border bg-muted/70 px-1.5 py-0.25 text-3xs font-medium text-muted-foreground"
                  >
                    {gt("Legacy")}
                  </span>
                ) : null}
              </div>
              <p className="mt-0.5 text-2xs leading-relaxed text-muted-foreground">
                {isL1
                  ? state.enabled
                    ? gt("This subtask can delegate focused work to L2 workers and verify results.")
                    : gt("Opt in to split this subtask into L2 child sessions.")
                  : m(COORDINATOR_STRATEGY_DESCRIPTIONS[state.strategy])}
              </p>
            </div>
            <Switch
              checked={state.enabled}
              disabled={disabled}
              onCheckedChange={(checked) => handleToggleEnabled(Boolean(checked))}
              aria-label={isL1 ? gt("Enable Sub-Coordinator") : gt("Enable Collaboration")}
              data-testid="coordinator-mode-toggle"
            />
          </div>

          {!isL1 ? (
            <div className="space-y-1.5">
              <div
                role="radiogroup"
                aria-label={gt("Collaboration strategy")}
                data-testid="coordinator-strategy-list"
                className="space-y-0.5 rounded-lg border border-border/70 bg-muted/20 p-1"
              >
                {COORDINATOR_STRATEGIES.map((strategy) => {
                  const selected = !state.isLegacy && state.strategy === strategy;
                  return (
                    <button
                      key={strategy}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      disabled={disabled}
                      data-testid={`coordinator-strategy-option-${strategy}`}
                      onClick={() => handleStrategyChange(strategy)}
                      className={cn(
                        "flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors",
                        selected
                          ? "bg-primary/12 font-medium text-primary"
                          : "text-foreground hover:bg-muted/70",
                        disabled && "cursor-not-allowed opacity-50",
                      )}
                    >
                      <span className="truncate">{coordinatorStrategyLabel(strategy, m)}</span>
                      {selected ? (
                        <CheckIcon className="size-3.5 shrink-0 text-primary" aria-hidden />
                      ) : null}
                    </button>
                  );
                })}
              </div>

              {state.enabled && activeRouteLabel !== null ? (
                <div
                  data-testid="coordinator-active-route"
                  className="flex items-center justify-between gap-2 rounded-md border border-border/70 bg-muted/30 px-2 py-1 text-2xs"
                >
                  <span className="text-muted-foreground">{gt("Current route")}</span>
                  <span className="font-medium text-foreground">{activeRouteLabel}</span>
                </div>
              ) : null}

              {showStageRelayBadge ? (
                <div
                  data-testid="coordinator-stage-relay-status"
                  className="space-y-0.5 rounded-md border border-primary/25 bg-primary/5 px-2 py-1.5 text-3xs"
                >
                  <div className="flex items-center gap-1 font-medium text-primary">
                    <ArrowRightLeftIcon className="size-3 shrink-0" aria-hidden />
                    <span>{gt("Stage relay active")}</span>
                  </div>
                  <div className="flex items-center justify-between gap-2 text-muted-foreground">
                    <span>{gt("Resident main chat")}</span>
                    <span className="truncate font-mono text-foreground">
                      {formatCoordinatorModelShortName(state.residentMainModelSelection, providers)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2 text-muted-foreground">
                    <span>{gt("Active stage executor")}</span>
                    <span className="truncate font-mono text-foreground">
                      {formatCoordinatorModelShortName(state.stageModelSelection, providers)}
                    </span>
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}

          {state.switchReceipt !== null &&
          (isRunning || state.switchReceipt.deliveryKind !== "immediate") ? (
            <div
              data-testid="coordinator-switch-receipt"
              data-switch-status={state.switchReceipt.status}
              className={cn(
                "flex items-start gap-1.5 rounded-md border px-2 py-1.5 text-3xs",
                switchReceiptBadgeClassName(state.switchReceipt.status),
              )}
            >
              {state.switchReceipt.status === "adopted" ? (
                <CheckCircle2Icon className="mt-0.5 size-3 shrink-0" aria-hidden />
              ) : (
                <ClockIcon className="mt-0.5 size-3 shrink-0" aria-hidden />
              )}
              <div className="min-w-0 space-y-0.5">
                <div className="font-medium">
                  {coordinatorSwitchReceiptLabel(state.switchReceipt.status, m)}
                </div>
                <div className="opacity-90">
                  {coordinatorSwitchDeliveryDescription(state.switchReceipt.deliveryKind, m)}
                </div>
              </div>
            </div>
          ) : null}

          {state.enabled ? (
            <>
              <div className="space-y-2 border-t border-border/70 pt-2">
                {surfaceTemplateSelector ? (
                  <div className="flex items-center justify-between gap-2">
                    <label
                      htmlFor="coordinator-template-select"
                      className="shrink-0 text-xs font-medium text-muted-foreground"
                    >
                      {gt("Template")}
                    </label>
                    <Select
                      value={state.resolved.template.id}
                      onValueChange={handleTemplateChange}
                      disabled={disabled}
                    >
                      <SelectTrigger
                        id="coordinator-template-select"
                        size="sm"
                        className="h-7 w-auto min-w-32 max-w-52"
                        aria-label={gt("Coordinator role template")}
                        data-testid="coordinator-template-select"
                      >
                        <SelectValue>
                          {(value: string | null) => {
                            const matched = state.templates.find((item) => item.id === value);
                            return matched ? formatTemplateName(matched) : activeTemplateName;
                          }}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup align="end" alignItemWithTrigger={false}>
                        {state.templates.map((template) => (
                          <SelectItem
                            key={template.id}
                            value={template.id}
                            data-testid={`coordinator-template-option-${template.id}`}
                          >
                            <span className="truncate">{formatTemplateName(template)}</span>
                            {template.builtIn ? (
                              <span className="ms-1.5 text-2xs text-muted-foreground">
                                ({gt("Built-in")})
                              </span>
                            ) : null}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </div>
                ) : null}

                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor="coordinator-child-runtime-mode-select"
                    className="shrink-0 text-xs font-medium text-muted-foreground"
                  >
                    {gt("Subtask permission")}
                  </label>
                  <Select
                    value={state.childRuntimeMode}
                    onValueChange={handleChildRuntimeModeChange}
                    disabled={disabled}
                  >
                    <SelectTrigger
                      id="coordinator-child-runtime-mode-select"
                      size="sm"
                      className="h-7 w-auto min-w-32 max-w-52"
                      aria-label={gt("Subtask permission")}
                      data-testid="coordinator-child-runtime-mode-select"
                    >
                      <SelectValue>
                        {(value: string | null) =>
                          formatChildRuntimeModeLabel(
                            (value as CoordinatorChildRuntimeMode | null) ?? state.childRuntimeMode,
                          )
                        }
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup align="end" alignItemWithTrigger={false}>
                      {COORDINATOR_CHILD_RUNTIME_MODES.map((mode) => {
                        const allowed = isCoordinatorChildRuntimeModeAllowed(mode, runtimeMode);
                        return (
                          <SelectItem
                            key={mode}
                            value={mode}
                            disabled={!allowed}
                            data-testid={`coordinator-child-runtime-mode-option-${mode}`}
                          >
                            <span className="truncate">{formatChildRuntimeModeLabel(mode)}</span>
                          </SelectItem>
                        );
                      })}
                    </SelectPopup>
                  </Select>
                </div>
              </div>

              {!isL1 ? (
                <button
                  type="button"
                  data-testid="coordinator-advanced-toggle"
                  aria-expanded={isAdvancedExpanded}
                  onClick={() => setAdvancedOpen(!isAdvancedExpanded)}
                  className="flex w-full items-center justify-between gap-2 border-t border-border/70 pt-2 text-2xs font-medium text-muted-foreground hover:text-foreground"
                >
                  <span>{gt("Advanced (Template & tier models)")}</span>
                  <ChevronDownIcon
                    className={cn(
                      "size-3.5 shrink-0 transition-transform",
                      isAdvancedExpanded && "rotate-180",
                    )}
                    aria-hidden
                  />
                </button>
              ) : null}

              {isAdvancedExpanded ? (
                <>
                  {!surfaceTemplateSelector ? (
                    <div className="flex items-center justify-between gap-2">
                      <label
                        htmlFor="coordinator-template-select"
                        className="shrink-0 text-xs font-medium text-muted-foreground"
                      >
                        {gt("Template")}
                      </label>
                      <Select
                        value={state.resolved.template.id}
                        onValueChange={handleTemplateChange}
                        disabled={disabled}
                      >
                        <SelectTrigger
                          id="coordinator-template-select"
                          size="sm"
                          className="h-7 w-auto min-w-32 max-w-52"
                          aria-label={gt("Coordinator role template")}
                          data-testid="coordinator-template-select"
                        >
                          <SelectValue>
                            {(value: string | null) => {
                              const matched = state.templates.find((item) => item.id === value);
                              return matched ? formatTemplateName(matched) : activeTemplateName;
                            }}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectPopup align="end" alignItemWithTrigger={false}>
                          {state.templates.map((template) => (
                            <SelectItem
                              key={template.id}
                              value={template.id}
                              data-testid={`coordinator-template-option-${template.id}`}
                            >
                              <span className="truncate">{formatTemplateName(template)}</span>
                              {template.builtIn ? (
                                <span className="ms-1.5 text-2xs text-muted-foreground">
                                  ({gt("Built-in")})
                                </span>
                              ) : null}
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>
                    </div>
                  ) : null}

                  <div className={cn(!surfaceTemplateSelector && "border-t border-border/70 pt-2")}>
                    {state.hasThreadOverrides ? (
                      <div className="mb-1.5 flex items-center justify-between gap-2">
                        <span className="text-3xs font-medium text-muted-foreground">
                          {gt("Tier models")}
                        </span>
                        <Button
                          type="button"
                          size="micro"
                          variant="ghost-muted"
                          disabled={disabled}
                          data-testid="coordinator-reset-overrides"
                          onClick={handleResetOverrides}
                        >
                          <RotateCcwIcon className="size-3" aria-hidden />
                          {gt("Reset to template")}
                        </Button>
                      </div>
                    ) : null}
                    <CoordinatorTierPreviewList
                      resolved={state.resolved}
                      providers={providers}
                      tiers={state.visibleTiers}
                      variant="compact-table"
                      testIdPrefix="coordinator-preview"
                      tierModelOverrides={state.tierModelOverrides}
                      residentMainModelSelection={state.residentMainModelSelection}
                      selectableProviderGroups={state.selectableProviderGroups}
                      disabled={disabled}
                      onTierModelOverrideChange={handleTierModelOverrideChange}
                      onTierEffortChange={handleTierEffortChange}
                    />
                    {showL2FollowHint ? (
                      <p
                        data-testid="coordinator-l2-follow-hint"
                        className="mt-1.5 text-3xs leading-relaxed text-muted-foreground"
                      >
                        {gt("L2 follows this thread's model. Pick another model above if needed.")}
                      </p>
                    ) : null}
                  </div>

                  {!isL1 ? (
                    <div className="grid grid-cols-2 gap-2 border-t border-border/70 pt-2">
                      <div className="space-y-1">
                        <label
                          htmlFor="coordinator-plan-review-select"
                          className="block text-3xs font-medium text-muted-foreground"
                        >
                          {coordinatorReviewStageLabel("design", m)}
                        </label>
                        <Select
                          value={state.reviewSettings.planReview}
                          onValueChange={(value) => handleReviewModeChange("planReview", value)}
                          disabled={disabled}
                        >
                          <SelectTrigger
                            id="coordinator-plan-review-select"
                            size="xs"
                            className="w-full"
                            data-testid="coordinator-plan-review-select"
                          >
                            <SelectValue>
                              {(value: string | null) =>
                                coordinatorReviewModeLabel(
                                  (value as CoordinatorReviewMode | null) ??
                                    state.reviewSettings.planReview,
                                  m,
                                )
                              }
                            </SelectValue>
                          </SelectTrigger>
                          <SelectPopup align="start" alignItemWithTrigger={false}>
                            {COORDINATOR_REVIEW_MODES.map((mode) => (
                              <SelectItem key={mode} value={mode}>
                                {coordinatorReviewModeLabel(mode, m)}
                              </SelectItem>
                            ))}
                          </SelectPopup>
                        </Select>
                      </div>
                      <div className="space-y-1">
                        <label
                          htmlFor="coordinator-delivery-review-select"
                          className="block text-3xs font-medium text-muted-foreground"
                        >
                          {coordinatorReviewStageLabel("delivery", m)}
                        </label>
                        <Select
                          value={state.reviewSettings.deliveryReview}
                          onValueChange={(value) => handleReviewModeChange("deliveryReview", value)}
                          disabled={disabled}
                        >
                          <SelectTrigger
                            id="coordinator-delivery-review-select"
                            size="xs"
                            className="w-full"
                            data-testid="coordinator-delivery-review-select"
                          >
                            <SelectValue>
                              {(value: string | null) =>
                                coordinatorReviewModeLabel(
                                  (value as CoordinatorReviewMode | null) ??
                                    state.reviewSettings.deliveryReview,
                                  m,
                                )
                              }
                            </SelectValue>
                          </SelectTrigger>
                          <SelectPopup align="end" alignItemWithTrigger={false}>
                            {COORDINATOR_REVIEW_MODES.map((mode) => (
                              <SelectItem key={mode} value={mode}>
                                {coordinatorReviewModeLabel(mode, m)}
                              </SelectItem>
                            ))}
                          </SelectPopup>
                        </Select>
                      </div>
                    </div>
                  ) : null}
                </>
              ) : null}

              <div className="flex items-center justify-between gap-2 border-t border-border/70 pt-2 text-2xs text-muted-foreground">
                <span data-testid="coordinator-scene-badge" className="truncate">
                  {gt("Scene: {scene}", { scene: sceneModeLabel })}
                </span>
                <Button
                  type="button"
                  size="micro"
                  variant="ghost-muted"
                  className="shrink-0"
                  data-testid="coordinator-manage-templates"
                  onClick={() => {
                    setOpen(false);
                    void navigate({ to: "/settings/threads" });
                  }}
                >
                  <Settings2Icon className="size-3" aria-hidden />
                  {gt("Manage templates")}
                </Button>
              </div>
            </>
          ) : (
            <>
              <div
                data-testid="coordinator-mode-disabled-summary"
                className="rounded-lg border border-border/70 bg-muted/40 px-2.5 py-2 text-2xs leading-relaxed text-muted-foreground"
              >
                {isL1
                  ? gt(
                      "By default, this subtask runs directly. Enable to delegate focused work to L2.",
                    )
                  : gt(
                      "New threads default to Normal chat. Switch to Auto to let the main session choose direct work, model relay, or background split.",
                    )}
              </div>

              <div className="flex items-center justify-between gap-2 border-t border-border/70 pt-2 text-2xs text-muted-foreground">
                <span className="truncate">{gt("Current: Normal chat")}</span>
                <Button
                  type="button"
                  size="micro"
                  variant="ghost-muted"
                  className="shrink-0"
                  data-testid="coordinator-manage-templates"
                  onClick={() => {
                    setOpen(false);
                    void navigate({ to: "/settings/threads" });
                  }}
                >
                  <Settings2Icon className="size-3" aria-hidden />
                  {gt("Manage templates")}
                </Button>
              </div>
            </>
          )}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
