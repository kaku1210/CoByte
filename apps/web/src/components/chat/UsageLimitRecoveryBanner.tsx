import { T, msg, useGT } from "gt-react";
import { thrownErrorMessage } from "@cobyte/client-runtime/errors";
import { m, type MessageResolver } from "~/i18n/messages";
import {
  type EnvironmentId,
  type ModelSelection,
  type OrchestrationV2LimitRecovery,
  type OrchestrationV2LimitRecoveryUpdate,
  type OrchestrationV2ThreadShell,
  type ProjectId,
  type RunId,
  type ScopedThreadRef,
  type ServerProvider,
  type ThreadCoordinatorMode,
  type ThreadId,
} from "@cobyte/contracts";
import { type TimestampFormat } from "@cobyte/contracts/settings";
import { deadlineStore } from "@cobyte/client-runtime/clock";
import { limitRecoveryOwnsSnooze } from "@cobyte/client-runtime/state/thread-execution";
import {
  resolveCoordinatorModels,
  type CoordinatorResolutionSettingsSlice,
} from "@cobyte/shared/coordinator";
import {
  CHATGPT_USAGE_LIMIT_CODE,
  CHATGPT_WORKSPACE_USAGE_LIMIT_CODE,
} from "@cobyte/shared/usageLimits";
import { GaugeIcon } from "lucide-react";
import { useState } from "react";
import { type DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { useDeadlinePassed } from "../../hooks/useDeadline";
import { OpenAI } from "../Icons";
import { ChatGptUsageButton } from "../settings/ChatGptUsageButton";
import { Button, InlineButton } from "../ui/button";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { toastManager } from "../ui/toast";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import {
  buildCoordinatorApplyFallbackToL0Mode,
  formatCoordinatorModelShortName,
  isCollaborationModelPickerFrozen,
  resolveCoordinatorControlTier,
} from "./coordinatorModeControl.logic";
import { copyAdminRequest } from "./ThreadErrorBanner";
import { useApplyThreadModelPick } from "./useApplyThreadModelPick";

type RecoveryProps = {
  runId: RunId;
  errorCode: string | null;
  errorMessage?: string | null;
  resetAt: string | null;
  stoppedAt: string;
  settled: boolean;
  requestPending: boolean;
  snoozedUntil: string | null;
  recovery: OrchestrationV2LimitRecovery | null;
  timestampFormat: TimestampFormat;
  resetPassed?: boolean;
  displayPassed?: boolean;
  onChange: (recovery: OrchestrationV2LimitRecoveryUpdate) => Promise<void>;
  coordinatorFallbackAction?:
    | {
        readonly modelLabel: string;
        readonly onSwitchToFallback: () => void;
      }
    | null
    | undefined;
};

const BILLING_DEPLETION_CODES = new Set([
  "api_error_402",
  "billing_error",
  "insufficient_balance",
  "payment_required",
  "billing_hard_limit_reached",
]);

const BILLING_DEPLETION_PATTERN =
  /\b(?:api\s+error:\s*402|(?:http\s*|status(?:\s+code)?\s*[:=]?\s*)402|402\s+payment\s+required|insufficient[_\s-]?(?:balance|credits?|funds)|credit\s+balance\s+is\s+too\s+low|out\s+of\s+credits|payment\s+required|billing[_\s-]?error|billing\s+hard\s+limit)\b/i;

function isBillingDepletionLimit(
  errorCode: string | null,
  errorMessage: string | null | undefined,
): boolean {
  if (errorCode !== null && BILLING_DEPLETION_CODES.has(errorCode.toLowerCase())) {
    return true;
  }
  return errorMessage != null && BILLING_DEPLETION_PATTERN.test(errorMessage);
}

function parseEpochMs(isoDate: string | null): number | null {
  if (isoDate === null) return null;
  const parsed = Date.parse(isoDate);
  return Number.isFinite(parsed) ? parsed : null;
}

function limitRecoveryScheduleState(
  props: Pick<
    RecoveryProps,
    "runId" | "resetAt" | "stoppedAt" | "settled" | "requestPending" | "recovery" | "snoozedUntil"
  >,
) {
  // The server refuses recovery changes while a request is pending.
  const canSchedule =
    !props.settled &&
    !props.requestPending &&
    props.resetAt !== null &&
    Date.parse(props.resetAt) > Date.parse(props.stoppedAt);
  const resumes =
    canSchedule &&
    props.recovery?.runId === props.runId &&
    props.recovery.resetAt === props.resetAt &&
    props.recovery.autoResume;
  const displayAt =
    resumes &&
    props.resetAt &&
    props.snoozedUntil &&
    Date.parse(props.snoozedUntil) > Date.parse(props.resetAt)
      ? props.snoozedUntil
      : props.resetAt;
  return { canSchedule, resumes, displayAt };
}

export function useUsageLimitCoordinatorFallbackAction(input: {
  readonly enabled: boolean;
  readonly routeKind: "server" | "draft";
  readonly activeThreadShell:
    | (Pick<OrchestrationV2ThreadShell, "id" | "lineage" | "modelSelection"> & {
        readonly delegatedFrom?: OrchestrationV2ThreadShell["delegatedFrom"] | null | undefined;
        readonly coordinatorMode?: ThreadCoordinatorMode | null | undefined;
      })
    | null;
  readonly settings: CoordinatorResolutionSettingsSlice;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly activeProjectId: ProjectId | null;
  readonly rootModelSelection: ModelSelection | null | undefined;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
  readonly environmentId: EnvironmentId;
  readonly setThreadCoordinatorMode: (args: {
    readonly environmentId: EnvironmentId;
    readonly input: {
      readonly threadId: ThreadId;
      readonly coordinatorMode: ThreadCoordinatorMode;
      readonly createdAt: string;
    };
  }) => Promise<unknown>;
}): RecoveryProps["coordinatorFallbackAction"] {
  const applyThreadModelPick = useApplyThreadModelPick();
  if (
    !input.enabled ||
    input.activeThreadShell === null ||
    resolveCoordinatorControlTier({
      routeKind: input.routeKind,
      thread: input.activeThreadShell,
    }) !== "L0"
  ) {
    return null;
  }
  const mode = input.activeThreadShell.coordinatorMode ?? null;
  if (!mode || !isCollaborationModelPickerFrozen(mode)) {
    return null;
  }
  const resolved = resolveCoordinatorModels({
    settings: input.settings,
    providers: input.providers,
    projectId: input.activeProjectId,
    coordinatorMode: mode,
    rootModelSelection: input.rootModelSelection ?? input.activeThreadShell.modelSelection,
  });
  const fallbackSelection = resolved.effectiveFallbackModelSelection;
  if (fallbackSelection === null) {
    return null;
  }
  const threadId = input.activeThreadShell.id;
  return {
    modelLabel: formatCoordinatorModelShortName(fallbackSelection, input.providers),
    onSwitchToFallback: () => {
      const nextMode = buildCoordinatorApplyFallbackToL0Mode({
        currentMode: mode,
        fallbackSelection,
      });
      const draftStore = useComposerDraftStore.getState();
      draftStore.setModelSelection(input.composerDraftTarget, fallbackSelection, {
        explicit: true,
        replaceOptions: true,
      });
      draftStore.setStickyModelSelection(fallbackSelection);
      void applyThreadModelPick(input.composerDraftTarget);
      void input.setThreadCoordinatorMode({
        environmentId: input.environmentId,
        input: {
          threadId,
          coordinatorMode: nextMode,
          createdAt: new Date().toISOString(),
        },
      });
    },
  };
}

export function useUsageLimitRecoveryBannerItem(
  props: RecoveryProps | null,
  resolve: MessageResolver = m,
): ComposerBannerStackItem | null {
  const displayAt = props === null ? null : limitRecoveryScheduleState(props).displayAt;
  const resetPassed = useDeadlinePassed(props === null ? null : parseEpochMs(props.resetAt));
  const displayPassed = useDeadlinePassed(parseEpochMs(displayAt));
  if (props === null) return null;
  return usageLimitRecoveryBannerItem({ ...props, resetPassed, displayPassed }, resolve);
}

export function usageLimitRecoveryBannerItem(
  props: RecoveryProps,
  resolve: MessageResolver = m,
): ComposerBannerStackItem {
  const { runId, errorCode, resetAt, timestampFormat } = props;
  const { canSchedule, resumes, displayAt } = limitRecoveryScheduleState(props);
  const resetAtMs = parseEpochMs(resetAt);
  const displayAtMs = parseEpochMs(displayAt);
  const resetPassed = props.resetPassed ?? (resetAtMs !== null && resetAtMs <= Date.now());
  const displayPassed = props.displayPassed ?? (displayAtMs !== null && displayAtMs <= Date.now());
  const workspaceLimit = errorCode === CHATGPT_WORKSPACE_USAGE_LIMIT_CODE;
  const chatGptLimit = workspaceLimit || errorCode === CHATGPT_USAGE_LIMIT_CODE;
  const recoveryActions = canSchedule ? (
    <RecoveryActions key={`${runId}:${resetAt}`} {...props} />
  ) : null;
  const coordinatorFallbackButton = props.coordinatorFallbackAction ? (
    <Button
      size="xs"
      variant="outline"
      data-testid="usage-limit-switch-l0-fallback"
      onClick={props.coordinatorFallbackAction.onSwitchToFallback}
    >
      {resolve(msg("Switch L0 to {model}", { model: props.coordinatorFallbackAction.modelLabel }))}
    </Button>
  ) : null;
  const resumesUpcoming = resumes && !displayPassed;
  const shownAt = resumesUpcoming ? displayAt : resetAt;
  const formattedTime = shownAt
    ? formatUpcomingTimestamp(shownAt, timestampFormat, undefined, undefined, resolve)
    : null;
  const billingDepletion = isBillingDepletionLimit(errorCode, props.errorMessage);
  const trimmedErrorMessage = props.errorMessage?.trim() ? props.errorMessage.trim() : null;
  const resetDescription =
    formattedTime !== null
      ? resumesUpcoming
        ? resolve(msg("Resumes {time}", { time: formattedTime }))
        : resetPassed
          ? resolve(msg("Reset {time}", { time: formattedTime }))
          : resolve(msg("Resets {time}", { time: formattedTime }))
      : billingDepletion
        ? (trimmedErrorMessage ?? resolve(msg("No extra credits available")))
        : resolve(msg("Reset time unavailable; retry manually"));
  if (!chatGptLimit) {
    return {
      id: `usage-limit-recovery:${runId}`,
      variant: "warning",
      group: "environment",
      icon: <GaugeIcon />,
      title: resolve(msg("Usage limit reached")),
      description: resetDescription,
      actions:
        recoveryActions !== null || coordinatorFallbackButton !== null ? (
          <>
            {coordinatorFallbackButton}
            {recoveryActions}
          </>
        ) : null,
    };
  }
  // OpenAI's partner guidelines specify this ChatGPT notice and its actions.
  return {
    id: `usage-limit-recovery:${runId}`,
    variant: "warning",
    group: "environment",
    icon: <OpenAI aria-hidden="true" />,
    title: resolve(msg("ChatGPT usage limit reached")),
    description: workspaceLimit
      ? resolve(
          msg("You've reached your workspace's limit for using your ChatGPT plan in other apps."),
        )
      : resetDescription,
    actions: (
      <>
        {coordinatorFallbackButton}
        {recoveryActions}
        {workspaceLimit ? (
          <Button size="xs" variant="ghost" onClick={copyAdminRequest}>
            <T>Copy request for admin</T>
          </Button>
        ) : (
          <ChatGptUsageButton size="xs" variant="ghost" />
        )}
      </>
    ),
  };
}

function RecoveryActions({ runId, resetAt, recovery, snoozedUntil, onChange }: RecoveryProps) {
  const gt = useGT();
  const [pending, setPending] = useState(false);

  const scheduled =
    recovery?.runId === runId && recovery.resetAt === resetAt && recovery.autoResume;
  // The server leaves snoozedUntil in place after the timer wakes the thread,
  // so a snooze whose reset has passed is no longer active.
  const resetPassed = useDeadlinePassed(resetAt === null ? null : Date.parse(resetAt));
  const snoozed =
    limitRecoveryOwnsSnooze({ runId, resetAt, recovery, snoozedUntil }) && !resetPassed;
  async function toggle(action: "resume" | "snooze") {
    if (resetAt === null) return;
    if (action === "snooze" && !snoozed && Date.parse(resetAt) <= Date.now()) {
      toastManager.add({
        type: "error",
        title: m(msg("Could not snooze thread")),
        description: m(msg("The reset time has passed. Retry the thread manually.")),
      });
      // The deadline timer can lag after a throttled tab or sleep; disable now.
      deadlineStore(Date.parse(resetAt)).refresh();
      return;
    }
    setPending(true);
    try {
      await onChange({
        runId,
        resetAt,
        ...(action === "resume" ? { autoResume: !scheduled } : { snooze: !snoozed }),
      });
    } catch (cause) {
      toastManager.add({
        type: "error",
        title:
          action === "resume"
            ? m(msg("Could not change auto-resume"))
            : m(msg("Could not snooze thread")),
        description: thrownErrorMessage(cause, m) ?? m(msg("An error occurred.")),
      });
    }
    setPending(false);
  }
  // Inline errors would widen the actions column and crush the title.
  return (
    <span className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1">
      <InlineButton touchTarget="padded" disabled={pending} onClick={() => void toggle("resume")}>
        {pending
          ? gt("Saving...")
          : scheduled
            ? gt("Cancel auto-resume")
            : resetPassed
              ? gt("Resume now")
              : gt("Resume at reset")}
      </InlineButton>
      <InlineButton
        touchTarget="padded"
        disabled={pending || (!snoozed && resetPassed)}
        onClick={() => void toggle("snooze")}
      >
        {pending ? gt("Saving...") : snoozed ? gt("Wake now") : gt("Snooze until reset")}
      </InlineButton>
    </span>
  );
}
