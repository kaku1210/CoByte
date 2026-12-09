import {
  COORDINATOR_CONDITIONAL_ROUTE_CONDITION_MAX_LENGTH,
  COORDINATOR_CONDITIONAL_ROUTE_MAX_COUNT,
  DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
  type CoordinatorChildRuntimeMode,
  type CoordinatorConditionalRoute,
  type CoordinatorReviewMode,
  type CoordinatorReviewRecord,
  type CoordinatorReviewStatus,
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
  type ServerSettingsPatch,
  type ThreadCoordinatorMode,
} from "@cobyte/contracts";
import {
  extractCoordinatorTemplateConfigFromSession,
  type CoordinatorResolutionSettingsSlice,
  type CoordinatorSelectableProviderGroup,
} from "@cobyte/shared/coordinator";
import {
  COORDINATOR_SCENE_MODE_LABELS,
  COORDINATOR_STRATEGY_DESCRIPTIONS,
  COORDINATOR_TIER_ROLE_LABELS,
  COORDINATOR_TIER_SHORT_ROLE_LABELS,
  COORDINATOR_TIER_SOURCE_LABELS,
  coordinatorReviewModeLabel,
  coordinatorReviewStageLabel,
  coordinatorReviewStatusLabel,
  coordinatorRouteLabel,
  coordinatorStrategyLabel,
  coordinatorSwitchDeliveryDescription,
  coordinatorSwitchReceiptLabel,
} from "@cobyte/shared/coordinatorCopy";
import { createModelSelection } from "@cobyte/shared/model";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useLocale, useMessages } from "gt-react";
import {
  AlertTriangleIcon,
  ArrowRightLeftIcon,
  CheckCircle2Icon,
  CheckIcon,
  ClockIcon,
  HelpCircleIcon,
  LayersIcon,
  PlusIcon,
  RotateCcwIcon,
  SaveIcon,
  Settings2Icon,
  ShieldCheckIcon,
  StarIcon,
  Trash2Icon,
  XCircleIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { cn, randomUUID } from "~/lib/utils";
import {
  canCreateCoordinatorRoleTemplate,
  slugifyCoordinatorTemplateId,
} from "../settings/coordinatorRoleTemplatesSettings.logic";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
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
  buildCoordinatorConditionalRoutesMode,
  buildCoordinatorFallbackModelMode,
  buildCoordinatorResetSessionMode,
  buildCoordinatorReviewSettingsMode,
  buildCoordinatorStrategyChangeMode,
  buildCoordinatorTemplateSwitchMode,
  buildCoordinatorTierModelSelection,
  buildCoordinatorTierOverrideMode,
  buildCoordinatorToggleMode,
  buildCoordinatorUnifiedReviewerModelMode,
  COORDINATOR_CHILD_RUNTIME_MODES,
  COORDINATOR_OPTION_AUTO,
  COORDINATOR_OPTION_NONE,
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
  resolveCollaborationPinnedL0SyncTarget,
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

function reviewStatusToneClassName(status: CoordinatorReviewStatus): string {
  switch (status) {
    case "passed":
      return "border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400";
    case "changes_requested":
      return "border-warning/40 bg-warning/15 text-warning-foreground";
    case "needs_evidence":
      return "border-info/40 bg-info/10 text-info";
    case "blocked":
    case "failed":
      return "border-destructive/35 bg-destructive/10 text-destructive";
    case "pending":
      return "border-primary/35 bg-primary/10 text-primary";
    case "cancelled":
    case "stale":
      return "border-border bg-muted/70 text-muted-foreground";
  }
}

function ReviewStatusIcon({ status }: { readonly status: CoordinatorReviewStatus }) {
  switch (status) {
    case "passed":
      return <CheckCircle2Icon className="size-3 shrink-0" aria-hidden />;
    case "needs_evidence":
      return <HelpCircleIcon className="size-3 shrink-0" aria-hidden />;
    case "blocked":
    case "failed":
      return <XCircleIcon className="size-3 shrink-0" aria-hidden />;
    case "pending":
      return <ClockIcon className="size-3 shrink-0" aria-hidden />;
    case "changes_requested":
    case "cancelled":
    case "stale":
      return <AlertTriangleIcon className="size-3 shrink-0" aria-hidden />;
  }
}

/**
 * Renders a host-verified or recorded AI Review receipt inside the Collaboration panel,
 * keeping model IDs, fingerprints, paths, findings, and failover notices verbatim.
 */
export function AiReviewReceiptCard({ record }: { readonly record: CoordinatorReviewRecord }) {
  const gt = useGT();
  const m = useMessages();
  const stage = record.kind === "delivery" ? "delivery" : "design";
  const stageLabel = coordinatorReviewStageLabel(stage, m);
  const methodLabel = coordinatorReviewModeLabel(record.mode, m);
  const statusLabel = coordinatorReviewStatusLabel(record.status, m);
  const bindingLabel = record.resolvedBinding
    ? `${record.resolvedBinding.instanceId}/${record.resolvedBinding.model}`
    : record.providerInstanceId && record.model
      ? `${record.providerInstanceId}/${record.model}`
      : null;

  return (
    <div
      data-testid="ai-review-receipt-card"
      data-review-status={record.status}
      data-review-stale={record.stale === true ? "true" : "false"}
      className="space-y-1.5 rounded-lg border border-border/80 bg-muted/25 p-2 text-2xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
          <span className="truncate">{stageLabel}</span>
          <span className="text-muted-foreground">·</span>
          <span className="truncate text-muted-foreground">{methodLabel}</span>
        </div>
        <span
          data-testid="ai-review-receipt-status"
          className={cn(
            "inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-0.5 text-3xs font-medium",
            reviewStatusToneClassName(record.status),
          )}
        >
          <ReviewStatusIcon status={record.status} />
          <span>{statusLabel}</span>
        </span>
      </div>

      {record.fallbackUsed === true && record.fallbackReason ? (
        <div
          data-testid="ai-review-receipt-fallback"
          className="flex items-start gap-1 rounded border border-warning/40 bg-warning/10 px-1.5 py-1 text-3xs text-warning-foreground"
        >
          <AlertTriangleIcon className="mt-0.5 size-3 shrink-0" aria-hidden />
          <span className="break-words">{record.fallbackReason}</span>
        </div>
      ) : null}

      {record.stale === true ? (
        <div
          data-testid="ai-review-receipt-stale"
          className="rounded border border-warning/40 bg-warning/10 px-1.5 py-1 text-3xs text-warning-foreground"
        >
          {record.staleReason ?? gt("Artifact changed since this review was dispatched.")}
        </div>
      ) : null}

      {record.verdictSummary ? (
        <p data-testid="ai-review-receipt-summary" className="leading-relaxed text-foreground">
          {record.verdictSummary}
        </p>
      ) : null}

      <dl className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5 text-3xs">
        <dt className="text-muted-foreground">{gt("Version")}</dt>
        <dd data-testid="ai-review-receipt-version" className="truncate font-mono text-foreground">
          {record.artifactVersion}
        </dd>
        {bindingLabel ? (
          <>
            <dt className="text-muted-foreground">{gt("Reviewer")}</dt>
            <dd className="truncate font-mono text-foreground">{bindingLabel}</dd>
          </>
        ) : null}
        <dt className="text-muted-foreground">{gt("Observed model")}</dt>
        <dd
          data-testid="ai-review-receipt-observed-model"
          className="truncate font-mono text-foreground"
        >
          {record.observedModel ?? gt("Unknown")}
        </dd>
        {record.reusedFromReviewId ? (
          <>
            <dt className="text-muted-foreground">{gt("Reused receipt")}</dt>
            <dd className="truncate font-mono text-foreground">{record.reusedFromReviewId}</dd>
          </>
        ) : null}
        {record.nextOwner ? (
          <>
            <dt className="text-muted-foreground">{gt("Next owner")}</dt>
            <dd className="truncate text-foreground">{record.nextOwner}</dd>
          </>
        ) : null}
      </dl>

      {record.blockingFindings && record.blockingFindings.length > 0 ? (
        <div
          data-testid="ai-review-receipt-findings"
          className="space-y-0.5 border-t border-border/60 pt-1"
        >
          <div className="text-3xs font-medium text-warning-foreground">{gt("Findings")}</div>
          <ul className="list-disc space-y-0.5 ps-3.5 text-3xs text-foreground">
            {[...new Set(record.blockingFindings)].slice(0, 4).map((finding) => (
              <li key={finding} className="break-words">
                {finding}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {record.missingEvidence && record.missingEvidence.length > 0 ? (
        <div
          data-testid="ai-review-receipt-missing-evidence"
          className="space-y-0.5 border-t border-border/60 pt-1"
        >
          <div className="text-3xs font-medium text-info">{gt("Missing evidence")}</div>
          <ul className="list-disc space-y-0.5 ps-3.5 text-3xs text-foreground">
            {[...new Set(record.missingEvidence)].slice(0, 4).map((item) => (
              <li key={item} className="break-words">
                {item}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {record.blockedReason ? (
        <div
          data-testid="ai-review-receipt-blocked-reason"
          className="rounded border border-destructive/35 bg-destructive/10 px-1.5 py-1 text-3xs text-destructive"
        >
          {record.blockedReason}
        </div>
      ) : null}
    </div>
  );
}

function useTemplateDisplayName() {
  const gt = useGT();
  return (template: Pick<CoordinatorRoleTemplate, "id" | "name" | "builtIn">): string => {
    if (!template.builtIn) {
      return template.name;
    }
    if (template.id === DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID) {
      return gt("Default Coordinator");
    }
    return template.name;
  };
}

function ModelAndEffortCompactSelect({
  selection,
  providers,
  selectableProviderGroups,
  emptyOptionValue,
  emptyOptionLabel,
  emptyOptionTestId,
  selectAriaLabel,
  effortAriaLabel,
  selectTestId,
  effortTestId,
  optionTestIdPrefix,
  effortOptionTestIdPrefix,
  disabled = false,
  onSelectModel,
  onSelectEmpty,
  onSelectEffort,
}: {
  readonly selection: ModelSelection | null;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly selectableProviderGroups: ReadonlyArray<CoordinatorSelectableProviderGroup>;
  readonly emptyOptionValue?: string | undefined;
  readonly emptyOptionLabel?: string | undefined;
  readonly emptyOptionTestId?: string | undefined;
  readonly selectAriaLabel: string;
  readonly effortAriaLabel: string;
  readonly selectTestId: string;
  readonly effortTestId: string;
  readonly optionTestIdPrefix: string;
  readonly effortOptionTestIdPrefix: string;
  readonly disabled?: boolean;
  readonly onSelectModel: (next: ModelSelection) => void;
  readonly onSelectEmpty?: (() => void) | undefined;
  readonly onSelectEffort: (next: ModelSelection) => void;
}) {
  const gt = useGT();
  const effortControl = resolveCoordinatorModelEffortControl(selection, providers);
  const selectValue =
    selection !== null
      ? encodeCoordinatorTierModelOption(selection.instanceId, selection.model)
      : (emptyOptionValue ?? "");
  const shortModelLabel =
    selection !== null
      ? formatCoordinatorModelShortName(selection, providers)
      : (emptyOptionLabel ?? gt("None"));
  const fullModelLabel =
    selection !== null
      ? formatCoordinatorModelSelectionLabel(selection, providers)
      : (emptyOptionLabel ?? gt("None"));

  return (
    <div className="flex min-w-0 flex-1 items-center gap-1">
      <div className="min-w-0 flex-1">
        <Select
          value={selectValue}
          disabled={disabled}
          onValueChange={(nextValue) => {
            if (nextValue === null) return;
            if (emptyOptionValue !== undefined && nextValue === emptyOptionValue) {
              onSelectEmpty?.();
              return;
            }
            const decoded = decodeCoordinatorTierOption(nextValue);
            if (decoded?.kind !== "model") return;
            onSelectModel(
              buildCoordinatorTierModelSelection({
                instanceId: decoded.selection.instanceId,
                model: decoded.selection.model,
                previousSelection: selection,
                providers,
              }),
            );
          }}
        >
          <Tooltip>
            <SelectTrigger
              size="xs"
              disabled={disabled}
              aria-label={selectAriaLabel}
              data-testid={selectTestId}
              className="min-w-0 w-full"
            >
              <TooltipTrigger
                render={
                  <span className="min-w-0 flex-1 truncate text-left font-mono font-medium">
                    {shortModelLabel}
                  </span>
                }
              />
            </SelectTrigger>
            <TooltipPopup side="top">{fullModelLabel}</TooltipPopup>
          </Tooltip>
          <SelectPopup
            align="end"
            alignItemWithTrigger={false}
            matchTriggerWidth={false}
            className="min-w-48 max-w-64"
          >
            {emptyOptionValue !== undefined && emptyOptionLabel !== undefined ? (
              <SelectGroup>
                <SelectItem value={emptyOptionValue} data-testid={emptyOptionTestId}>
                  <span className="truncate">{emptyOptionLabel}</span>
                </SelectItem>
              </SelectGroup>
            ) : null}
            {selectableProviderGroups.map((group) => (
              <SelectGroup key={group.provider.instanceId}>
                <SelectGroupLabel>{group.provider.displayName}</SelectGroupLabel>
                {group.models.map((model) => (
                  <SelectItem
                    key={`${group.provider.instanceId}:${model.slug}`}
                    value={encodeCoordinatorTierModelOption(group.provider.instanceId, model.slug)}
                    data-testid={`${optionTestIdPrefix}-${group.provider.instanceId}-${model.slug}`}
                  >
                    <span className="truncate">{model.name}</span>
                  </SelectItem>
                ))}
              </SelectGroup>
            ))}
          </SelectPopup>
        </Select>
      </div>

      {effortControl !== null && selection !== null ? (
        <Select
          value={effortControl.currentValue}
          disabled={disabled}
          onValueChange={(nextEffort) => {
            if (nextEffort === null || nextEffort === effortControl.currentValue) return;
            onSelectEffort(updateModelSelectionEffort(selection, providers, nextEffort));
          }}
        >
          <SelectTrigger
            size="xs"
            disabled={disabled}
            aria-label={effortAriaLabel}
            data-testid={effortTestId}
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
                data-testid={`${effortOptionTestIdPrefix}-${choice.id}`}
              >
                <span className="truncate">{choice.label}</span>
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      ) : null}
    </div>
  );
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
                          tier: editableTier,
                          templateTierModel,
                          overrideValue,
                          resolved: item,
                          effectiveSelection,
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
                                      previousSelection: effectiveSelection,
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
                                {editableTier === "L0" ? (
                                  templateTierModel !== null ? (
                                    <SelectGroup>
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
                                    </SelectGroup>
                                  ) : null
                                ) : (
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
                                          <span className="truncate">{gt("Follow L0")}</span>
                                        </SelectItem>
                                      </>
                                    ) : (
                                      <SelectItem
                                        value={COORDINATOR_TIER_OPTION_TEMPLATE}
                                        data-testid={`${testIdPrefix}-option-${editableTier}-follow`}
                                      >
                                        <span className="truncate">{gt("Follow L0")}</span>
                                      </SelectItem>
                                    )}
                                  </SelectGroup>
                                )}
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

interface PendingConditionalRouteRow {
  readonly id: string;
  readonly enabled: boolean;
  readonly condition: string;
  readonly target: ModelSelection;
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
  onUpdateSettings,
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
  readonly onUpdateSettings?: ((patch: ServerSettingsPatch) => void | Promise<unknown>) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const formatTemplateName = useTemplateDisplayName();
  const navigate = useNavigate();
  const composerFloatingLayerProps = useComposerMenuProps();
  const [open, setOpen] = useState(false);
  const [saveAsOpen, setSaveAsOpen] = useState(false);
  const [saveAsName, setSaveAsName] = useState("");
  const [saveAsSetDefault, setSaveAsSetDefault] = useState(false);
  const [pendingEmptyRoutes, setPendingEmptyRoutes] = useState<
    ReadonlyArray<PendingConditionalRouteRow>
  >([]);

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
  const existingTemplateIds = new Set<string>(state.templates.map((template) => template.id));
  const canCreateTemplate =
    onUpdateSettings !== undefined && canCreateCoordinatorRoleTemplate(settings);

  const firstSelectableModelSelection = ((): ModelSelection | null => {
    const firstGroup = state.selectableProviderGroups[0];
    const firstModel = firstGroup?.models[0];
    if (!firstGroup || !firstModel) return null;
    return createModelSelection(firstGroup.provider.instanceId, firstModel.slug);
  })();

  const displayedConditionalRoutes: ReadonlyArray<PendingConditionalRouteRow> = [
    ...state.conditionalRoutes.map((route) => ({
      id: route.id,
      enabled: route.enabled,
      condition: route.condition,
      target: route.target,
    })),
    ...pendingEmptyRoutes.filter(
      (draft) => !state.conditionalRoutes.some((persisted) => persisted.id === draft.id),
    ),
  ];

  const handleToggleEnabled = (enabled: boolean) => {
    if (disabled) return;
    const syncedL0Selection =
      enabled && !isL1 && coordinatorMode?.stageModelSelection == null
        ? resolveCollaborationPinnedL0SyncTarget({
            settings,
            providers,
            projectId,
            coordinatorMode,
            templateId: state.resolved.template.id,
            tierModelOverrides: state.tierModelOverrides,
            reviewSettings: state.reviewSettings,
          })
        : null;
    onChange(
      buildCoordinatorToggleMode({
        enabled,
        templateId: state.resolved.template.id,
        tierModelOverrides: state.tierModelOverrides,
        currentMode: coordinatorMode,
        rootModelSelection,
        syncedResidentMainModelSelection: syncedL0Selection,
        clientLocale: locale,
      }),
    );
    if (syncedL0Selection !== null) {
      onChangeRootModelSelection?.(syncedL0Selection);
    }
  };

  const handleStrategyChange = (nextStrategy: string | null) => {
    if (disabled || nextStrategy === null || (!state.isLegacy && state.strategy === nextStrategy)) {
      return;
    }
    const typedStrategy = nextStrategy as CoordinatorStrategy;
    const syncedL0Selection =
      typedStrategy !== "off" && !isL1 && coordinatorMode?.stageModelSelection == null
        ? resolveCollaborationPinnedL0SyncTarget({
            settings,
            providers,
            projectId,
            coordinatorMode,
            templateId: state.resolved.template.id,
            tierModelOverrides: state.tierModelOverrides,
            reviewSettings: state.reviewSettings,
          })
        : null;
    onChange(
      buildCoordinatorStrategyChangeMode({
        strategy: typedStrategy,
        templateId: state.resolved.template.id,
        tierModelOverrides: state.tierModelOverrides,
        currentMode: coordinatorMode,
        rootModelSelection,
        syncedResidentMainModelSelection: syncedL0Selection,
        clientLocale: locale,
      }),
    );
    if (syncedL0Selection !== null) {
      onChangeRootModelSelection?.(syncedL0Selection);
    }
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
    setPendingEmptyRoutes([]);
    setSaveAsOpen(false);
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
    if (tier === "L0") {
      const targetRootSelection =
        nextValue === undefined
          ? resolveCoordinatorTemplateL0SyncTarget({
              settings,
              providers,
              projectId,
              templateId: state.resolved.template.id,
              reviewSettings: state.reviewSettings,
            })
          : nextValue;
      onChange(
        buildCoordinatorTierOverrideMode({
          enabled: state.enabled,
          templateId: state.resolved.template.id,
          currentOverrides: state.tierModelOverrides,
          tier: "L0",
          templateTierModel: state.resolved.template.tierModels.L0,
          nextValue,
          currentMode: coordinatorMode,
          clientLocale: locale,
        }),
      );
      if (targetRootSelection !== null) {
        onChangeRootModelSelection?.(targetRootSelection);
      }
      return;
    }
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
      onChange(
        buildCoordinatorTierOverrideMode({
          enabled: state.enabled,
          templateId: state.resolved.template.id,
          currentOverrides: state.tierModelOverrides,
          tier: "L0",
          templateTierModel: state.resolved.template.tierModels.L0,
          nextValue: nextRootSelection,
          currentMode: coordinatorMode,
          clientLocale: locale,
        }),
      );
      onChangeRootModelSelection?.(nextRootSelection);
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

  const handleResetSessionOverrides = () => {
    if (disabled) return;
    const syncedL0Selection = isL1
      ? null
      : resolveCoordinatorTemplateL0SyncTarget({
          settings,
          providers,
          projectId,
          templateId: state.resolved.template.id,
          reviewSettings: state.reviewSettings,
        });
    setPendingEmptyRoutes([]);
    onChange(
      buildCoordinatorResetSessionMode({
        enabled: state.enabled,
        templateId: state.resolved.template.id,
        currentMode: coordinatorMode,
        syncedResidentMainModelSelection: syncedL0Selection,
        clientLocale: locale,
      }),
    );
    if (syncedL0Selection !== null) {
      onChangeRootModelSelection?.(syncedL0Selection);
    }
  };

  const handleSaveToCurrentTemplate = async () => {
    if (disabled || !onUpdateSettings) return;
    if (state.resolved.template.builtIn) {
      setSaveAsName("");
      setSaveAsSetDefault(false);
      setSaveAsOpen(true);
      return;
    }
    const extracted = extractCoordinatorTemplateConfigFromSession({
      coordinatorMode,
      baseTemplate: state.resolved.template,
      settings,
    });
    try {
      await onUpdateSettings({
        coordinatorRoleTemplates: {
          [state.resolved.template.id]: extracted,
        },
      });
    } catch {
      return;
    }
    setPendingEmptyRoutes([]);
    onChange(
      buildCoordinatorResetSessionMode({
        enabled: state.enabled,
        templateId: state.resolved.template.id,
        currentMode: coordinatorMode,
        clientLocale: locale,
      }),
    );
  };

  const handleConfirmSaveAsNewTemplate = async () => {
    if (disabled || !onUpdateSettings) return;
    const trimmedName = saveAsName.trim();
    if (trimmedName.length === 0) return;
    const newId = slugifyCoordinatorTemplateId(
      trimmedName,
      existingTemplateIds,
    ) as CoordinatorRoleTemplateId;
    const extracted = extractCoordinatorTemplateConfigFromSession({
      coordinatorMode,
      baseTemplate: state.resolved.template,
      settings,
      name: trimmedName,
    });
    try {
      await onUpdateSettings({
        coordinatorRoleTemplates: {
          [newId]: extracted,
        },
        ...(saveAsSetDefault ? { defaultCoordinatorRoleTemplateId: newId } : {}),
      });
    } catch {
      return;
    }
    setSaveAsOpen(false);
    setSaveAsName("");
    setSaveAsSetDefault(false);
    setPendingEmptyRoutes([]);
    onChange(
      buildCoordinatorTemplateSwitchMode({
        enabled: state.enabled,
        templateId: newId,
        currentMode: coordinatorMode,
        clientLocale: locale,
      }),
    );
  };

  const handleSetDefaultTemplate = () => {
    if (disabled || !onUpdateSettings) return;
    void Promise.resolve(
      onUpdateSettings({
        defaultCoordinatorRoleTemplateId: state.resolved.template.id,
      }),
    ).catch(() => undefined);
  };

  const handleDeleteCurrentTemplate = async () => {
    if (disabled || !onUpdateSettings || state.resolved.template.builtIn) return;
    const deletedId = state.resolved.template.id;
    const isDefault = settings.defaultCoordinatorRoleTemplateId === deletedId;
    try {
      await onUpdateSettings({
        coordinatorRoleTemplates: {
          [deletedId]: null,
        },
        ...(isDefault
          ? { defaultCoordinatorRoleTemplateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID }
          : {}),
      });
    } catch {
      return;
    }
    const syncedL0Selection =
      state.enabled && !isL1 && coordinatorMode?.stageModelSelection == null
        ? resolveCoordinatorTemplateL0SyncTarget({
            settings,
            providers,
            projectId,
            templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
            reviewSettings: state.reviewSettings,
          })
        : null;
    setPendingEmptyRoutes([]);
    setSaveAsOpen(false);
    onChange(
      buildCoordinatorTemplateSwitchMode({
        enabled: state.enabled,
        templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
        currentMode: coordinatorMode,
        syncedResidentMainModelSelection: syncedL0Selection,
        clientLocale: locale,
      }),
    );
    if (syncedL0Selection !== null) {
      onChangeRootModelSelection?.(syncedL0Selection);
    }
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
          ...(field === "planReview"
            ? { planReviewSource: "user_menu" as const }
            : { deliveryReviewSource: "user_menu" as const }),
        },
        clientLocale: locale,
      }),
    );
  };

  const handleUnifiedReviewerModelChange = (nextSelection: ModelSelection | null) => {
    if (disabled) return;
    onChange(
      buildCoordinatorUnifiedReviewerModelMode({
        enabled: state.enabled,
        templateId: state.resolved.template.id,
        currentMode: coordinatorMode,
        reviewSettings: state.reviewSettings,
        reviewModelSelection: nextSelection,
        clientLocale: locale,
      }),
    );
  };

  const commitConditionalRoutes = (rows: ReadonlyArray<PendingConditionalRouteRow>) => {
    const validRoutes: Array<CoordinatorConditionalRoute> = [];
    const stillEmpty: Array<PendingConditionalRouteRow> = [];
    for (const row of rows) {
      const trimmed = row.condition.trim();
      if (trimmed.length === 0) {
        stillEmpty.push(row);
      } else {
        validRoutes.push({
          id: row.id,
          enabled: row.enabled,
          condition: trimmed.slice(0, COORDINATOR_CONDITIONAL_ROUTE_CONDITION_MAX_LENGTH),
          target: row.target,
        });
      }
    }
    setPendingEmptyRoutes(stillEmpty);
    onChange(
      buildCoordinatorConditionalRoutesMode({
        enabled: state.enabled,
        templateId: state.resolved.template.id,
        conditionalRoutes: validRoutes,
        currentMode: coordinatorMode,
        clientLocale: locale,
      }),
    );
  };

  const handleAddConditionalRoute = () => {
    if (
      disabled ||
      displayedConditionalRoutes.length >= COORDINATOR_CONDITIONAL_ROUTE_MAX_COUNT ||
      firstSelectableModelSelection === null
    ) {
      return;
    }
    const defaultTarget =
      state.resolved.tiers.L1.modelSelection ??
      state.resolved.tiers.L0.modelSelection ??
      firstSelectableModelSelection;
    setPendingEmptyRoutes((current) => [
      ...current,
      {
        id: `route-${randomUUID().slice(0, 8)}`,
        enabled: true,
        condition: "",
        target: defaultTarget,
      },
    ]);
  };

  const handleUpdateConditionalRoute = (
    routeId: string,
    patch: Partial<Pick<PendingConditionalRouteRow, "enabled" | "condition" | "target">>,
  ) => {
    if (disabled) return;
    const nextRows = displayedConditionalRoutes.map((row) =>
      row.id === routeId ? { ...row, ...patch } : row,
    );
    commitConditionalRoutes(nextRows);
  };

  const handleDeleteConditionalRoute = (routeId: string) => {
    if (disabled) return;
    const nextRows = displayedConditionalRoutes.filter((row) => row.id !== routeId);
    commitConditionalRoutes(nextRows);
  };

  const handleFallbackModelChange = (nextSelection: ModelSelection | null) => {
    if (disabled) return;
    onChange(
      buildCoordinatorFallbackModelMode({
        enabled: state.enabled,
        templateId: state.resolved.template.id,
        fallbackModelSelection: nextSelection,
        currentMode: coordinatorMode,
        clientLocale: locale,
      }),
    );
  };

  const activeTemplateName = formatTemplateName(state.resolved.template);
  const isDefaultTemplate =
    settings.defaultCoordinatorRoleTemplateId === state.resolved.template.id;
  const parentRuntimeModeLabel = runtimeMode ? m(runtimeModeConfig[runtimeMode].label) : null;
  const formatChildRuntimeModeLabel = (mode: CoordinatorChildRuntimeMode): string => {
    if (mode === "inherit") {
      return parentRuntimeModeLabel !== null
        ? gt("Same as parent ({mode})", { mode: parentRuntimeModeLabel })
        : gt("Same as parent");
    }
    return m(runtimeModeConfig[mode].label);
  };
  const strategyLabel = coordinatorStrategyLabel(state.isLegacy ? "legacy" : state.strategy, m);
  const activeRouteLabel = state.activeRoute ? coordinatorRouteLabel(state.activeRoute, m) : null;
  const showDistinctActiveRoute =
    state.enabled &&
    !isL1 &&
    activeRouteLabel !== null &&
    (state.strategy === "auto" || state.isLegacy);

  const compactTemplateName =
    state.resolved.template.builtIn &&
    state.resolved.template.id === DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID
      ? gt("Default")
      : activeTemplateName;

  let compactModePrefix = strategyLabel;
  if (!state.isLegacy) {
    if (state.strategy === "auto") {
      if (state.activeRoute === "direct") {
        compactModePrefix = gt("Auto/Main");
      } else if (
        state.activeRoute === "background_split" ||
        state.activeRoute === "split_and_relay"
      ) {
        compactModePrefix = gt("Auto/Split");
      } else if (state.activeRoute === "model_relay") {
        compactModePrefix = gt("Auto/Relay");
      }
    } else if (state.strategy === "background_split") {
      compactModePrefix = gt("Split");
    }
  }

  const compactTriggerLabel = isL1
    ? gt("Sub-Coordinator")
    : state.enabled
      ? `${compactModePrefix} · ${compactTemplateName}`
      : gt("Normal");

  const baseEnabledAriaLabel = gt("Collaboration: {strategy}", { strategy: strategyLabel });
  const triggerAriaLabel = state.enabled
    ? isL1
      ? gt("Sub-Coordinator enabled ({template})", { template: activeTemplateName })
      : showDistinctActiveRoute
        ? `${baseEnabledAriaLabel} · ${activeRouteLabel} · ${activeTemplateName}`
        : `${baseEnabledAriaLabel} · ${activeTemplateName}`
    : isL1
      ? gt("Sub-Coordinator (L1)")
      : gt("Collaboration: Normal chat");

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
                  data-coordinator-template={state.resolved.template.id}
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
                      className="max-w-44 truncate text-xs font-medium sm:max-w-52"
                    >
                      {state.enabled && !isL1 ? (
                        <>
                          <span>{compactModePrefix}</span>
                          <span className="font-normal opacity-80">
                            {" · "}
                            {compactTemplateName}
                          </span>
                        </>
                      ) : (
                        compactTriggerLabel
                      )}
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
        className="w-[26rem] max-w-[calc(100vw-2rem)]"
        data-testid="coordinator-mode-popover"
        {...composerFloatingLayerProps}
      >
        <div className="max-h-[min(38rem,calc(100vh-7rem))] space-y-2.5 overflow-y-auto pe-0.5">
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
              {/* Template selector bar (always rendered when enabled) + inline template actions */}
              <div className="space-y-1.5 border-t border-border/70 pt-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <label
                      htmlFor="coordinator-template-select"
                      className="shrink-0 text-xs font-medium text-muted-foreground"
                    >
                      {gt("Template")}
                    </label>
                    {isDefaultTemplate ? (
                      <span
                        data-testid="coordinator-template-default-badge"
                        className="rounded border border-info/30 bg-info/10 px-1 py-0.25 text-3xs font-medium text-info"
                      >
                        {gt("Default")}
                      </span>
                    ) : null}
                  </div>
                  <div className="flex min-w-0 items-center gap-1">
                    <Select
                      value={state.resolved.template.id}
                      onValueChange={handleTemplateChange}
                      disabled={disabled}
                    >
                      <SelectTrigger
                        id="coordinator-template-select"
                        size="xs"
                        className="w-auto min-w-28 max-w-44"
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

                    {!isL1 && onUpdateSettings !== undefined ? (
                      <>
                        {!isDefaultTemplate ? (
                          <Tooltip>
                            <TooltipTrigger
                              render={
                                <Button
                                  type="button"
                                  size="icon-micro"
                                  variant="ghost-muted"
                                  disabled={disabled}
                                  aria-label={gt("Set as default template")}
                                  data-testid="coordinator-template-set-default"
                                  onClick={handleSetDefaultTemplate}
                                >
                                  <StarIcon aria-hidden />
                                </Button>
                              }
                            />
                            <TooltipPopup side="top">{gt("Set as default template")}</TooltipPopup>
                          </Tooltip>
                        ) : null}
                        {canCreateTemplate ? (
                          <Tooltip>
                            <TooltipTrigger
                              render={
                                <Button
                                  type="button"
                                  size="icon-micro"
                                  variant="ghost-muted"
                                  disabled={disabled}
                                  aria-label={gt("Save as new template")}
                                  data-testid="coordinator-template-new"
                                  onClick={() => {
                                    setSaveAsName("");
                                    setSaveAsSetDefault(false);
                                    setSaveAsOpen(true);
                                  }}
                                >
                                  <PlusIcon aria-hidden />
                                </Button>
                              }
                            />
                            <TooltipPopup side="top">{gt("New template")}</TooltipPopup>
                          </Tooltip>
                        ) : null}
                        {!state.resolved.template.builtIn ? (
                          <Tooltip>
                            <TooltipTrigger
                              render={
                                <Button
                                  type="button"
                                  size="icon-micro"
                                  variant="ghost-destructive"
                                  disabled={disabled}
                                  aria-label={gt("Delete template")}
                                  data-testid="coordinator-template-delete"
                                  onClick={() => {
                                    void handleDeleteCurrentTemplate();
                                  }}
                                >
                                  <Trash2Icon aria-hidden />
                                </Button>
                              }
                            />
                            <TooltipPopup side="top">{gt("Delete template")}</TooltipPopup>
                          </Tooltip>
                        ) : null}
                      </>
                    ) : null}
                  </div>
                </div>

                {state.hasSessionModifications ? (
                  <div
                    data-testid="coordinator-session-modifications-bar"
                    className="flex flex-wrap items-center justify-between gap-1.5 rounded-md border border-primary/25 bg-primary/8 px-2 py-1"
                  >
                    <span
                      data-testid="coordinator-session-only-badge"
                      className="text-3xs font-medium text-primary"
                    >
                      {gt("Session only")}
                    </span>
                    <div className="flex flex-wrap items-center gap-1">
                      {!isL1 && onUpdateSettings !== undefined ? (
                        <>
                          <Button
                            type="button"
                            size="micro"
                            variant="outline"
                            disabled={disabled}
                            data-testid="coordinator-template-save"
                            onClick={() => {
                              void handleSaveToCurrentTemplate();
                            }}
                          >
                            <SaveIcon aria-hidden />
                            {gt("Save")}
                          </Button>
                          {!state.resolved.template.builtIn && canCreateTemplate ? (
                            <Button
                              type="button"
                              size="micro"
                              variant="ghost-muted"
                              disabled={disabled}
                              data-testid="coordinator-template-save-as"
                              onClick={() => {
                                setSaveAsName("");
                                setSaveAsSetDefault(false);
                                setSaveAsOpen(true);
                              }}
                            >
                              {gt("Save as...")}
                            </Button>
                          ) : null}
                        </>
                      ) : null}
                      <Button
                        type="button"
                        size="micro"
                        variant="ghost-muted"
                        disabled={disabled}
                        data-testid="coordinator-reset-overrides"
                        onClick={handleResetSessionOverrides}
                      >
                        <RotateCcwIcon aria-hidden />
                        {gt("Reset")}
                      </Button>
                    </div>
                  </div>
                ) : null}

                {saveAsOpen && !isL1 && onUpdateSettings !== undefined ? (
                  <div
                    data-testid="coordinator-template-save-as-form"
                    className="space-y-1.5 rounded-md border border-border bg-muted/35 p-2"
                  >
                    <div className="flex items-center gap-1.5">
                      <Input
                        size="compact"
                        maxLength={80}
                        value={saveAsName}
                        placeholder={gt("New template name")}
                        aria-label={gt("New template name")}
                        data-testid="coordinator-template-save-as-input"
                        className="min-w-0 flex-1"
                        onChange={(event) => setSaveAsName(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") {
                            event.preventDefault();
                            void handleConfirmSaveAsNewTemplate();
                          } else if (event.key === "Escape") {
                            event.preventDefault();
                            setSaveAsOpen(false);
                          }
                        }}
                      />
                      <Button
                        type="button"
                        size="micro"
                        variant="default"
                        disabled={disabled || saveAsName.trim().length === 0}
                        data-testid="coordinator-template-save-as-confirm"
                        onClick={() => {
                          void handleConfirmSaveAsNewTemplate();
                        }}
                      >
                        {gt("Save")}
                      </Button>
                      <Button
                        type="button"
                        size="icon-micro"
                        variant="ghost-muted"
                        aria-label={gt("Cancel")}
                        data-testid="coordinator-template-save-as-cancel"
                        onClick={() => setSaveAsOpen(false)}
                      >
                        <XIcon aria-hidden />
                      </Button>
                    </div>
                    <label className="flex items-center gap-1.5 text-3xs text-muted-foreground">
                      <input
                        type="checkbox"
                        checked={saveAsSetDefault}
                        onChange={(event) => setSaveAsSetDefault(event.target.checked)}
                        data-testid="coordinator-template-save-as-default-checkbox"
                      />
                      <span>{gt("Set as default template")}</span>
                    </label>
                  </div>
                ) : null}
              </div>

              {/* Tier models (L0 / L1 / L2) + Subtask permission */}
              <div className="space-y-2 border-t border-border/70 pt-2">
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
                      size="xs"
                      className="w-auto min-w-32 max-w-52"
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

              {/* Conditional specialist routing rules (L0 only) */}
              {!isL1 ? (
                <div
                  data-testid="coordinator-conditional-routes-section"
                  className="space-y-1.5 border-t border-border/70 pt-2"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-2xs font-medium text-muted-foreground">
                      {gt("Conditional specialist routes")}
                    </span>
                    <Button
                      type="button"
                      size="micro"
                      variant="ghost-muted"
                      disabled={
                        disabled ||
                        displayedConditionalRoutes.length >=
                          COORDINATOR_CONDITIONAL_ROUTE_MAX_COUNT ||
                        firstSelectableModelSelection === null
                      }
                      data-testid="coordinator-add-conditional-route"
                      onClick={handleAddConditionalRoute}
                    >
                      <PlusIcon aria-hidden />
                      {gt("Add rule")}
                    </Button>
                  </div>

                  {displayedConditionalRoutes.length > 0 ? (
                    <div className="space-y-1.5">
                      {displayedConditionalRoutes.map((route, index) => (
                        <div
                          key={route.id}
                          data-testid={`coordinator-conditional-route-${index}`}
                          className="space-y-1 rounded-md border border-border/70 bg-muted/20 p-1.5"
                        >
                          <div className="flex items-center gap-1.5">
                            <Switch
                              checked={route.enabled}
                              disabled={disabled}
                              aria-label={gt("Enable conditional route {index}", {
                                index: index + 1,
                              })}
                              data-testid={`coordinator-conditional-route-toggle-${index}`}
                              onCheckedChange={(checked) =>
                                handleUpdateConditionalRoute(route.id, {
                                  enabled: Boolean(checked),
                                })
                              }
                            />
                            <Input
                              size="compact"
                              maxLength={COORDINATOR_CONDITIONAL_ROUTE_CONDITION_MAX_LENGTH}
                              value={route.condition}
                              disabled={disabled}
                              placeholder={gt(
                                "e.g. UI aesthetics / 0-to-1 gameplay ideation / art style",
                              )}
                              aria-label={gt("Route condition {index}", { index: index + 1 })}
                              data-testid={`coordinator-conditional-route-condition-${index}`}
                              className="min-w-0 flex-1"
                              onChange={(event) =>
                                handleUpdateConditionalRoute(route.id, {
                                  condition: event.target.value,
                                })
                              }
                            />
                            <Button
                              type="button"
                              size="icon-micro"
                              variant="ghost-destructive"
                              disabled={disabled}
                              aria-label={gt("Remove conditional route")}
                              data-testid={`coordinator-conditional-route-delete-${index}`}
                              onClick={() => handleDeleteConditionalRoute(route.id)}
                            >
                              <Trash2Icon aria-hidden />
                            </Button>
                          </div>
                          <ModelAndEffortCompactSelect
                            selection={route.target}
                            providers={providers}
                            selectableProviderGroups={state.selectableProviderGroups}
                            selectAriaLabel={gt("Specialist model for route {index}", {
                              index: index + 1,
                            })}
                            effortAriaLabel={gt("Reasoning intensity for route {index}", {
                              index: index + 1,
                            })}
                            selectTestId={`coordinator-conditional-route-model-${index}`}
                            effortTestId={`coordinator-conditional-route-effort-${index}`}
                            optionTestIdPrefix={`coordinator-conditional-route-option-${index}`}
                            effortOptionTestIdPrefix={`coordinator-conditional-route-effort-option-${index}`}
                            disabled={disabled}
                            onSelectModel={(nextTarget) =>
                              handleUpdateConditionalRoute(route.id, { target: nextTarget })
                            }
                            onSelectEffort={(nextTarget) =>
                              handleUpdateConditionalRoute(route.id, { target: nextTarget })
                            }
                          />
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}

              {/* Merged AI Review section (L0 only) */}
              {!isL1 ? (
                <div
                  data-testid="coordinator-review-section"
                  className="space-y-2 border-t border-border/70 pt-2"
                >
                  <div className="flex items-center gap-1.5 text-2xs font-medium text-muted-foreground">
                    <ShieldCheckIcon className="size-3 shrink-0" aria-hidden />
                    <span>{gt("AI Review")}</span>
                  </div>

                  <div className="grid grid-cols-2 gap-2">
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
                            <SelectItem
                              key={mode}
                              value={mode}
                              data-testid={`coordinator-plan-review-option-${mode}`}
                            >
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
                            <SelectItem
                              key={mode}
                              value={mode}
                              data-testid={`coordinator-delivery-review-option-${mode}`}
                            >
                              {coordinatorReviewModeLabel(mode, m)}
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>
                    </div>
                  </div>

                  <div className="grid grid-cols-[minmax(4.25rem,auto)_minmax(0,1fr)] items-center gap-2">
                    <span className="text-2xs font-medium text-muted-foreground">
                      {gt("Reviewer model")}
                    </span>
                    <ModelAndEffortCompactSelect
                      selection={state.unifiedReviewerModelSelection}
                      providers={providers}
                      selectableProviderGroups={state.reviewSelectableProviderGroups}
                      emptyOptionValue={COORDINATOR_OPTION_AUTO}
                      emptyOptionLabel={gt("Auto")}
                      emptyOptionTestId="coordinator-reviewer-model-option-auto"
                      selectAriaLabel={gt("Reviewer model")}
                      effortAriaLabel={gt("Reasoning intensity for {role}", {
                        role: gt("Reviewer model"),
                      })}
                      selectTestId="coordinator-reviewer-model-select"
                      effortTestId="coordinator-reviewer-effort-select"
                      optionTestIdPrefix="coordinator-reviewer-model-option"
                      effortOptionTestIdPrefix="coordinator-reviewer-effort-option"
                      disabled={disabled}
                      onSelectModel={(nextSelection) =>
                        handleUnifiedReviewerModelChange(nextSelection)
                      }
                      onSelectEmpty={() => handleUnifiedReviewerModelChange(null)}
                      onSelectEffort={(nextSelection) =>
                        handleUnifiedReviewerModelChange(nextSelection)
                      }
                    />
                  </div>

                  {state.latestReview !== null ? (
                    <AiReviewReceiptCard record={state.latestReview} />
                  ) : null}
                </div>
              ) : null}

              {/* Unified Quota / Outage Fallback Row (L0 only) */}
              {!isL1 ? (
                <div
                  data-testid="coordinator-fallback-section"
                  className="space-y-1 border-t border-border/70 pt-2"
                >
                  <div className="grid grid-cols-[minmax(4.25rem,auto)_minmax(0,1fr)] items-center gap-2">
                    <span className="text-2xs font-medium text-muted-foreground">
                      {gt("Quota / outage fallback")}
                    </span>
                    <ModelAndEffortCompactSelect
                      selection={state.effectiveFallbackModelSelection}
                      providers={providers}
                      selectableProviderGroups={state.selectableProviderGroups}
                      emptyOptionValue={COORDINATOR_OPTION_NONE}
                      emptyOptionLabel={gt("None")}
                      emptyOptionTestId="coordinator-fallback-model-option-none"
                      selectAriaLabel={gt("Quota / outage fallback")}
                      effortAriaLabel={gt("Reasoning intensity for {role}", {
                        role: gt("Quota / outage fallback"),
                      })}
                      selectTestId="coordinator-fallback-model-select"
                      effortTestId="coordinator-fallback-effort-select"
                      optionTestIdPrefix="coordinator-fallback-model-option"
                      effortOptionTestIdPrefix="coordinator-fallback-effort-option"
                      disabled={disabled}
                      onSelectModel={(nextSelection) => handleFallbackModelChange(nextSelection)}
                      onSelectEmpty={() => handleFallbackModelChange(null)}
                      onSelectEffort={(nextSelection) => handleFallbackModelChange(nextSelection)}
                    />
                  </div>
                  <p className="text-3xs leading-relaxed text-muted-foreground">
                    {gt(
                      "Auto-switches subtasks and reviews on quota or outage; L0 pauses and asks you.",
                    )}
                  </p>
                </div>
              ) : null}

              <div className="flex items-center justify-end gap-2 border-t border-border/70 pt-2 text-2xs text-muted-foreground">
                <Button
                  type="button"
                  size="micro"
                  variant="ghost-muted"
                  className="shrink-0"
                  data-testid="coordinator-manage-templates"
                  onClick={() => {
                    setOpen(false);
                    void navigate({ to: "/settings/$", params: { _splat: "threads" } });
                  }}
                >
                  <Settings2Icon aria-hidden />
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
                      "New threads default to Normal chat. Switch to Auto to handle quick steps directly or delegate multi-file and specialist work via background split.",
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
                    void navigate({ to: "/settings/$", params: { _splat: "threads" } });
                  }}
                >
                  <Settings2Icon aria-hidden />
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
