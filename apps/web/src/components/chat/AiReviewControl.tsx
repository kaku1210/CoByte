import {
  DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
  type CoordinatorReviewMode,
  type CoordinatorReviewRecord,
  type CoordinatorReviewStatus,
  type ThreadCoordinatorMode,
} from "@cobyte/contracts";
import type { CoordinatorResolutionSettingsSlice } from "@cobyte/shared/coordinator";
import {
  coordinatorReviewModeLabel,
  coordinatorReviewStageLabel,
  coordinatorReviewStatusLabel,
} from "@cobyte/shared/coordinatorCopy";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useLocale, useMessages } from "gt-react";
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  ClockIcon,
  HelpCircleIcon,
  Settings2Icon,
  ShieldCheckIcon,
  XCircleIcon,
} from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ComposerControl, ComposerControlIcon, type ComposerControlSize } from "./ComposerControl";
import { useComposerMenuProps } from "./composerEventScope";
import {
  buildCoordinatorReviewSettingsMode,
  COORDINATOR_REVIEW_MODES,
  resolveEffectiveThreadReviewSettings,
} from "./coordinatorModeControl.logic";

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
 * Renders a host-verified or recorded AI Review receipt inside the chat review surface,
 * keeping model IDs, fingerprints, paths, and findings verbatim while localizing headings/statuses.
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

/**
 * Independent circular Composer AI Review button placed outside `coordinatorControlVisible`
 * so it stays accessible in ordinary chat, compact layout, and while a task is running.
 * Shares `ThreadCoordinatorMode.reviewSettings` directly with `CoordinatorModeControl` and
 * intentionally omits any immediate "Review now" action.
 */
export function AiReviewControl({
  coordinatorMode,
  settings,
  size = "sm",
  isRunning = false,
  disabled = false,
  onChange,
}: {
  readonly coordinatorMode: ThreadCoordinatorMode | null | undefined;
  readonly settings?: Pick<
    CoordinatorResolutionSettingsSlice,
    "coordinatorReviewDefaults" | "defaultCoordinatorRoleTemplateId"
  >;
  readonly size?: ComposerControlSize;
  readonly isRunning?: boolean;
  readonly disabled?: boolean;
  readonly onChange: (next: ThreadCoordinatorMode) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const navigate = useNavigate();
  const composerFloatingLayerProps = useComposerMenuProps();
  const [open, setOpen] = useState(false);

  const reviewSettings = resolveEffectiveThreadReviewSettings(coordinatorMode, settings);
  const planLabel = coordinatorReviewModeLabel(reviewSettings.planReview, m);
  const deliveryLabel = coordinatorReviewModeLabel(reviewSettings.deliveryReview, m);
  const activeOverride =
    reviewSettings.oneTimeOverride && !reviewSettings.oneTimeOverride.consumedAt
      ? reviewSettings.oneTimeOverride
      : null;
  const hasNonDefaultPolicy =
    reviewSettings.planReview !== "auto" ||
    reviewSettings.deliveryReview !== "auto" ||
    activeOverride !== null;
  const latestReview = coordinatorMode?.latestReview ?? null;

  const triggerAriaLabel = gt("AI Review ({design} / {delivery})", {
    design: planLabel,
    delivery: deliveryLabel,
  });

  const handleMilestoneChange = (
    field: "planReview" | "deliveryReview",
    nextMode: string | null,
  ) => {
    if (disabled || nextMode === null) return;
    const mode = nextMode as CoordinatorReviewMode;
    onChange(
      buildCoordinatorReviewSettingsMode({
        enabled: coordinatorMode?.enabled === true,
        templateId:
          coordinatorMode?.templateId ??
          settings?.defaultCoordinatorRoleTemplateId ??
          DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
        currentMode: coordinatorMode,
        reviewSettings: {
          ...reviewSettings,
          [field]: mode,
          ...(field === "planReview"
            ? { planReviewScope: "thread", planReviewSource: "user_menu" }
            : { deliveryReviewScope: "thread", deliveryReviewSource: "user_menu" }),
        },
        clientLocale: locale,
      }),
    );
  };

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
                  aria-pressed={hasNonDefaultPolicy}
                  disabled={disabled}
                  data-testid="ai-review-trigger"
                  data-ai-review-plan={reviewSettings.planReview}
                  data-ai-review-delivery={reviewSettings.deliveryReview}
                  className={cn(
                    "relative rounded-full p-0",
                    size === "xs" ? "size-6" : "size-7",
                    hasNonDefaultPolicy
                      ? "border-primary/35 bg-primary/10 text-primary hover:bg-primary/15 hover:text-primary"
                      : "border-border/60 text-muted-foreground",
                  )}
                >
                  <ComposerControlIcon
                    icon={ShieldCheckIcon}
                    size={size}
                    className={hasNonDefaultPolicy ? "text-primary" : undefined}
                  />
                  {latestReview?.status === "blocked" ||
                  latestReview?.status === "failed" ||
                  latestReview?.status === "changes_requested" ? (
                    <span
                      aria-hidden="true"
                      className="absolute right-0.5 top-0.5 size-1.5 rounded-full bg-warning"
                    />
                  ) : activeOverride !== null ? (
                    <span
                      aria-hidden="true"
                      className="absolute right-0.5 top-0.5 size-1.5 rounded-full bg-primary"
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
        className="w-80 max-w-[calc(100vw-2rem)]"
        data-testid="ai-review-popover"
        {...composerFloatingLayerProps}
      >
        <div className="space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
              <ShieldCheckIcon
                className={cn(
                  "size-3.5 shrink-0",
                  hasNonDefaultPolicy ? "text-primary" : "text-muted-foreground",
                )}
                aria-hidden
              />
              <span>{gt("AI Review")}</span>
            </div>
            {activeOverride !== null ? (
              <span
                data-testid="ai-review-onetime-badge"
                className="rounded-full border border-primary/35 bg-primary/10 px-1.5 py-0.5 text-3xs font-medium text-primary"
              >
                {gt("One-time review pending")}
              </span>
            ) : null}
          </div>

          <div className="space-y-2" data-testid="ai-review-policy-rows">
            <div
              data-testid="ai-review-row-design"
              className="flex items-center justify-between gap-2"
            >
              <label
                htmlFor="ai-review-plan-select"
                className="text-xs font-medium text-foreground"
              >
                {coordinatorReviewStageLabel("design", m)}
              </label>
              <Select
                value={reviewSettings.planReview}
                onValueChange={(value) => handleMilestoneChange("planReview", value)}
                disabled={disabled}
              >
                <SelectTrigger
                  id="ai-review-plan-select"
                  size="xs"
                  className="w-40 shrink-0"
                  aria-label={coordinatorReviewStageLabel("design", m)}
                  data-testid="ai-review-plan-select"
                >
                  <SelectValue>
                    {(value: string | null) =>
                      coordinatorReviewModeLabel(
                        (value as CoordinatorReviewMode | null) ?? reviewSettings.planReview,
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
                      data-testid={`ai-review-plan-option-${mode}`}
                    >
                      {coordinatorReviewModeLabel(mode, m)}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>

            <div
              data-testid="ai-review-row-delivery"
              className="flex items-center justify-between gap-2"
            >
              <label
                htmlFor="ai-review-delivery-select"
                className="text-xs font-medium text-foreground"
              >
                {coordinatorReviewStageLabel("delivery", m)}
              </label>
              <Select
                value={reviewSettings.deliveryReview}
                onValueChange={(value) => handleMilestoneChange("deliveryReview", value)}
                disabled={disabled}
              >
                <SelectTrigger
                  id="ai-review-delivery-select"
                  size="xs"
                  className="w-40 shrink-0"
                  aria-label={coordinatorReviewStageLabel("delivery", m)}
                  data-testid="ai-review-delivery-select"
                >
                  <SelectValue>
                    {(value: string | null) =>
                      coordinatorReviewModeLabel(
                        (value as CoordinatorReviewMode | null) ?? reviewSettings.deliveryReview,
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
                      data-testid={`ai-review-delivery-option-${mode}`}
                    >
                      {coordinatorReviewModeLabel(mode, m)}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          </div>

          {isRunning ? (
            <p
              data-testid="ai-review-running-notice"
              className="rounded-md border border-border/70 bg-muted/40 px-2 py-1.5 text-3xs leading-relaxed text-muted-foreground"
            >
              {gt(
                "Changes apply to the next pending review decision. In-flight attempts keep their original binding.",
              )}
            </p>
          ) : null}

          {latestReview !== null ? <AiReviewReceiptCard record={latestReview} /> : null}

          <div className="flex items-center justify-end border-t border-border/70 pt-2">
            <Button
              type="button"
              size="micro"
              variant="ghost-muted"
              data-testid="ai-review-open-settings"
              onClick={() => {
                setOpen(false);
                void navigate({ to: "/settings/threads" });
              }}
            >
              <Settings2Icon className="size-3" aria-hidden />
              {gt("Reviewer models")}
            </Button>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
