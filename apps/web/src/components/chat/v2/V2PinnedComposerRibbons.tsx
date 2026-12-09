/**
 * CoByte V2 Blocks 3/4 — draft isolation strip, 25px task micro-bar, cooldown ribbon,
 * and strictly separated control-plane vs provider approval ribbons.
 */
import { useGT } from "gt-react";
import React, { memo, useState } from "react";

export interface V2TaskProgress {
  readonly done: number;
  readonly total: number;
  readonly currentStepLabel: string;
  readonly allDone: boolean;
  readonly onExpand?: (() => void) | undefined;
}

export interface V2QuotaCooldown {
  readonly reason: string;
  readonly onSwitchFallback?: (() => void) | undefined;
  readonly onSnooze?: (() => void) | undefined;
}

/**
 * Control-plane high-risk approval (`PluginApprovalStore`).
 * One-shot semantics only (Approve / Reject, never "Always allow").
 */
export interface V2ControlPlaneApproval {
  readonly requestId?: string | undefined;
  readonly summary: string;
  readonly ttlSeconds: number;
  readonly onApprove: () => void;
  readonly onReject: () => void;
}

/** Provider runtime tool/command approval (`ProviderApprovalDecision`). */
export interface V2ProviderApproval {
  readonly requestId?: string | undefined;
  readonly summary: string;
  readonly onApprove: () => void;
  readonly onDecline: () => void;
  /** Renders "Always allow ▾" only when true; never available for control-plane approvals. */
  readonly supportsAcceptForSession: boolean;
  readonly alwaysAllowScopeLabel?: string | undefined;
  readonly onAlwaysAllow?: ((scope: string) => void) | undefined;
}

export interface V2PinnedComposerRibbonsProps {
  /** 25px task micro-bar; `null` (or `allDone`) collapses to 0px. */
  readonly taskProgress: V2TaskProgress | null;
  /** Quota cooldown ribbon; `null` hides. */
  readonly cooldown: V2QuotaCooldown | null;
  /** Strictly separated approval contracts. */
  readonly controlPlaneApproval: V2ControlPlaneApproval | null;
  readonly providerApproval: V2ProviderApproval | null;
  /** Background merged-tab variant: 28px ribbon. */
  readonly backgroundVariant?: boolean;
}

export interface V2DraftIsolationStripProps {
  readonly machineLabel?: string | undefined;
  readonly onSwitchMachine?: (() => void) | undefined;
  readonly isolation:
    | { readonly kind: "local"; readonly branch: string; readonly onSwitchBranch: () => void }
    | {
        readonly kind: "worktree";
        readonly base: string;
        readonly prNumber?: number | undefined;
        readonly onSwitchBase: () => void;
      };
  /** First sent message: strip collapses smoothly to 0px in 160ms. */
  readonly collapsed: boolean;
}

export const V2DraftIsolationStrip = memo(function V2DraftIsolationStrip({
  machineLabel,
  onSwitchMachine,
  isolation,
  collapsed,
}: V2DraftIsolationStripProps) {
  const gt = useGT();
  return (
    <div
      className="v2-draft-isolation-strip"
      data-v2-draft-isolation-strip="true"
      data-collapsed={collapsed || undefined}
    >
      {machineLabel ? (
        <button
          type="button"
          className="v2-strip-pill"
          onClick={() => onSwitchMachine?.()}
          aria-label={gt("Switch machine")}
        >
          <span aria-hidden>🖥</span> {machineLabel} ▾
        </button>
      ) : null}
      {isolation.kind === "local" ? (
        <button
          type="button"
          className="v2-strip-pill v2-strip-pill--mono"
          onClick={() => isolation.onSwitchBranch()}
          aria-label={gt("Switch local branch")}
        >
          {gt("Local")} · {isolation.branch} ▾
        </button>
      ) : (
        <button
          type="button"
          className="v2-strip-pill v2-strip-pill--mono"
          onClick={() => isolation.onSwitchBase()}
          aria-label={gt("Switch worktree base")}
        >
          ⑂ {gt("Worktree")}
          {isolation.prNumber ? (
            <span className="v2-strip-pr">· #{isolation.prNumber}</span>
          ) : null}{" "}
          <span>
            {gt("base:")} {isolation.base} ▾
          </span>
        </button>
      )}
    </div>
  );
});

const V2TaskProgressMicroBar = memo(function V2TaskProgressMicroBar({
  taskProgress,
}: {
  readonly taskProgress: V2TaskProgress | null;
}) {
  const gt = useGT();
  if (!taskProgress || taskProgress.allDone) return null;
  return (
    <div
      className="v2-task-microbar"
      data-v2-task-microbar="true"
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={taskProgress.total}
      aria-valuenow={taskProgress.done}
    >
      <span aria-hidden>
        ✓ {taskProgress.done}/{taskProgress.total}
      </span>
      <span className="v2-task-microbar__step">{taskProgress.currentStepLabel}</span>
      <button
        type="button"
        className="v2-task-microbar__toggle"
        onClick={() => taskProgress.onExpand?.()}
        aria-label={gt("Expand task list")}
      >
        {gt("Expand")}
        <span aria-hidden> ▴</span>
      </button>
    </div>
  );
});

const V2QuotaCooldownRibbon = memo(function V2QuotaCooldownRibbon({
  cooldown,
}: {
  readonly cooldown: V2QuotaCooldown | null;
}) {
  const gt = useGT();
  if (!cooldown) return null;
  return (
    <div className="v2-cooldown-ribbon" data-v2-cooldown-ribbon="true">
      <span className="v2-cooldown-ribbon__reason">{cooldown.reason}</span>
      {cooldown.onSwitchFallback ? (
        <button
          type="button"
          className="v2-cooldown-ribbon__cta"
          onClick={() => cooldown.onSwitchFallback?.()}
        >
          {gt("Switch to fallback")}
        </button>
      ) : null}
      {cooldown.onSnooze ? (
        <button
          type="button"
          className="v2-cooldown-ribbon__cta"
          onClick={() => cooldown.onSnooze?.()}
        >
          {gt("Snooze")}
        </button>
      ) : null}
    </div>
  );
});

export const V2SeparatedApprovalRibbons = memo(function V2SeparatedApprovalRibbons({
  controlPlaneApproval,
  providerApproval,
  backgroundVariant = false,
}: {
  readonly controlPlaneApproval: V2ControlPlaneApproval | null;
  readonly providerApproval: V2ProviderApproval | null;
  readonly backgroundVariant?: boolean;
}) {
  const gt = useGT();
  const [alwaysOpen, setAlwaysOpen] = useState(false);

  if (!controlPlaneApproval && !providerApproval) return null;

  return (
    <>
      {controlPlaneApproval ? (
        <div
          className="v2-approval-ribbon"
          data-contract="control-plane"
          data-approval-request-id={controlPlaneApproval.requestId}
          {...(backgroundVariant ? { "data-variant": "background-28px" } : {})}
          role="alert"
        >
          <span className="v2-approval-ribbon__summary">{controlPlaneApproval.summary}</span>
          <span className="v2-approval-ribbon__ttl">
            {gt("expires")} {Math.max(0, Math.ceil(controlPlaneApproval.ttlSeconds / 60))}m
          </span>
          <button
            type="button"
            className="v2-ribbon-cta"
            onClick={() => controlPlaneApproval.onApprove()}
          >
            {gt("Approve")}
          </button>
          <button
            type="button"
            className="v2-ribbon-cta v2-ribbon-cta--decline"
            onClick={() => controlPlaneApproval.onReject()}
          >
            {gt("Reject")}
          </button>
        </div>
      ) : null}

      {providerApproval ? (
        <div
          className="v2-approval-ribbon"
          data-contract="provider"
          data-approval-request-id={providerApproval.requestId}
          {...(backgroundVariant ? { "data-variant": "background-28px" } : {})}
          role="alert"
        >
          <span className="v2-approval-ribbon__summary">{providerApproval.summary}</span>
          <button
            type="button"
            className="v2-ribbon-cta"
            onClick={() => providerApproval.onApprove()}
          >
            {gt("Approve")}
          </button>
          {providerApproval.supportsAcceptForSession && providerApproval.onAlwaysAllow ? (
            <span className="v2-always-wrap">
              <button
                type="button"
                className="v2-ribbon-cta v2-ribbon-cta--decline"
                onClick={() => setAlwaysOpen((open) => !open)}
                aria-expanded={alwaysOpen}
              >
                {gt("Always allow")} ▾
              </button>
              {alwaysOpen ? (
                <div className="v2-always-menu" role="menu">
                  <button
                    type="button"
                    onClick={() => {
                      providerApproval.onAlwaysAllow?.(
                        providerApproval.alwaysAllowScopeLabel ?? "session",
                      );
                      setAlwaysOpen(false);
                    }}
                  >
                    {providerApproval.alwaysAllowScopeLabel ?? gt("Allow for this session")}
                  </button>
                </div>
              ) : null}
            </span>
          ) : null}
          <button
            type="button"
            className="v2-ribbon-cta v2-ribbon-cta--decline"
            onClick={() => providerApproval.onDecline()}
          >
            {gt("Decline")}
          </button>
        </div>
      ) : null}
    </>
  );
});

export const V2PinnedComposerRibbons = memo(function V2PinnedComposerRibbons({
  taskProgress,
  cooldown,
  controlPlaneApproval,
  providerApproval,
  backgroundVariant = false,
}: V2PinnedComposerRibbonsProps) {
  const showTask = taskProgress !== null && !taskProgress.allDone;
  if (!showTask && !cooldown && !controlPlaneApproval && !providerApproval) {
    return null;
  }
  return (
    <div data-v2-pinned-ribbons="true" className="flex flex-col">
      <V2TaskProgressMicroBar taskProgress={taskProgress} />
      <V2QuotaCooldownRibbon cooldown={cooldown} />
      <V2SeparatedApprovalRibbons
        controlPlaneApproval={controlPlaneApproval}
        providerApproval={providerApproval}
        backgroundVariant={backgroundVariant}
      />
    </div>
  );
});
