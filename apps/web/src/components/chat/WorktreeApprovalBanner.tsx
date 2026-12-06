import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@cobyte/client-runtime/state/runtime";
import type {
  ScopedThreadRef,
  WorktreeApprovalDecision,
  WorktreeApprovalRequest,
  WorktreeApprovalRequestId,
} from "@cobyte/contracts";
import { msg, useMessages } from "gt-react";
import {
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ClockIcon,
  GitBranchIcon,
  ShieldAlertIcon,
  XIcon,
} from "lucide-react";
import { useRef, useState, type KeyboardEvent, type PointerEvent, type WheelEvent } from "react";

import { m } from "../../i18n/messages";
import { useUiLanguage } from "../../i18n/useUiLanguage";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { vcsEnvironment } from "../../state/vcs";
import { Button } from "../ui/button";

const DRAG_LOCK_THRESHOLD_PX = 8;
const SWIPE_SWITCH_THRESHOLD_PX = 40;
const DRAG_MAX_OFFSET_PX = 28;
const WHEEL_SWITCH_THRESHOLD = 16;
const WHEEL_SWITCH_COOLDOWN_MS = 220;

interface DragGestureState {
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  axis: "x" | "y" | null;
}

interface ActiveCardSelection {
  readonly id: WorktreeApprovalRequestId;
  readonly fallbackIndex: number;
}

function shortSha(value: string | null): string | null {
  if (value === null) return null;
  const trimmed = value.trim();
  return trimmed.length > 12 ? trimmed.slice(0, 12) : trimmed;
}

async function runWithFinally<T>(run: () => Promise<T>, cleanup: () => void): Promise<T> {
  try {
    return await run();
  } finally {
    cleanup();
  }
}

function statusBadge(status: WorktreeApprovalRequest["status"]) {
  switch (status) {
    case "pending":
      return {
        label: msg("Pending approval"),
        className: "bg-warning/15 text-warning-foreground border-warning/30",
      };
    case "approved":
      return {
        label: msg("Approved"),
        className: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/30",
      };
    case "denied":
      return {
        label: msg("Denied"),
        className: "bg-destructive/15 text-destructive border-destructive/30",
      };
    case "expired":
      return {
        label: msg("Expired"),
        className: "bg-muted text-muted-foreground border-border",
      };
    case "cancelled":
      return {
        label: msg("Cancelled"),
        className: "bg-muted text-muted-foreground border-border",
      };
  }
}

function formatFailureMessage(cause: unknown): string {
  if (cause instanceof Error && cause.message.trim().length > 0) {
    return cause.message;
  }
  return m(msg("Failed to update worktree approval request."));
}

function isAlreadyResolvedFailure(cause: unknown): boolean {
  if (
    typeof cause === "object" &&
    cause !== null &&
    "reason" in cause &&
    (cause as { readonly reason?: unknown }).reason === "already_resolved"
  ) {
    return true;
  }
  if (cause instanceof Error) {
    return /already\s+(?:approved|denied|resolved)/i.test(cause.message);
  }
  return false;
}

function isSwipeIgnoredTarget(target: EventTarget | null, pointerType: string): boolean {
  if (!(target instanceof Element)) return false;
  const selector =
    pointerType === "mouse"
      ? "button, a, input, textarea, select, code"
      : "button, a, input, textarea, select";
  return target.closest(selector) !== null;
}

function clampDragOffset(delta: number): number {
  const damped = delta * 0.45;
  return Math.max(-DRAG_MAX_OFFSET_PX, Math.min(DRAG_MAX_OFFSET_PX, damped));
}

export function selectVisibleWorktreeApprovals(
  requests: ReadonlyArray<WorktreeApprovalRequest>,
  retainedIds: ReadonlySet<WorktreeApprovalRequestId>,
  locallyResolvedIds?: ReadonlySet<WorktreeApprovalRequestId>,
): ReadonlyArray<WorktreeApprovalRequest> {
  return requests.filter((request) => {
    if (locallyResolvedIds?.has(request.requestId)) return false;
    if (request.status === "approved" || request.status === "denied") return false;
    return request.status === "pending" || retainedIds.has(request.requestId);
  });
}

export interface WorktreeApprovalBannerViewProps {
  readonly requests: ReadonlyArray<WorktreeApprovalRequest>;
  readonly onResolve: (
    requestId: WorktreeApprovalRequestId,
    decision: WorktreeApprovalDecision,
  ) => Promise<string | null>;
  readonly onDismiss?: (requestId: WorktreeApprovalRequestId) => void;
}

export function WorktreeApprovalBannerView({
  requests,
  onResolve,
  onDismiss,
}: WorktreeApprovalBannerViewProps) {
  const resolveMessage = useMessages();
  const { text: uiText } = useUiLanguage();
  const [submittingId, setSubmittingId] = useState<WorktreeApprovalRequestId | null>(null);
  const [errorsById, setErrorsById] = useState<Readonly<Record<string, string>>>({});
  const [selection, setSelection] = useState<ActiveCardSelection | null>(null);
  const [dragOffset, setDragOffset] = useState<{ readonly x: number; readonly y: number }>({
    x: 0,
    y: 0,
  });
  const inFlight = useRef(new Set<WorktreeApprovalRequestId>());
  const dragRef = useRef<DragGestureState | null>(null);
  const lastWheelSwitchAtRef = useRef(0);

  if (requests.length === 0) return null;

  const total = requests.length;
  const isDeck = total > 1;
  const activeIndex = (() => {
    if (selection !== null) {
      const idx = requests.findIndex((item) => item.requestId === selection.id);
      if (idx !== -1) return idx;
      return Math.min(Math.max(selection.fallbackIndex, 0), total - 1);
    }
    return 0;
  })();
  const activeRequest = requests[activeIndex]!;

  // Show distinct adjacent cards on both sides when 3+ cards exist; for 2 cards, show only the side with the other card.
  const prevIndex =
    total >= 3 ? (activeIndex - 1 + total) % total : activeIndex > 0 ? activeIndex - 1 : null;
  const nextIndex =
    total >= 3 ? (activeIndex + 1) % total : activeIndex < total - 1 ? activeIndex + 1 : null;
  const prevRequest = prevIndex !== null ? (requests[prevIndex] ?? null) : null;
  const nextRequest = nextIndex !== null ? (requests[nextIndex] ?? null) : null;

  const selectIndex = (index: number) => {
    const target = requests[index];
    if (!target) return;
    setSelection({ id: target.requestId, fallbackIndex: index });
  };

  const stepBy = (delta: 1 | -1) => {
    if (!isDeck) return;
    const next = (activeIndex + delta + total) % total;
    selectIndex(next);
  };

  const handleDecision = async (
    requestId: WorktreeApprovalRequestId,
    decision: WorktreeApprovalDecision,
  ) => {
    if (inFlight.current.has(requestId)) return;
    setSelection({ id: requestId, fallbackIndex: activeIndex });
    inFlight.current.add(requestId);
    setSubmittingId(requestId);
    setErrorsById((current) => {
      if (!(requestId in current)) return current;
      const next = { ...current };
      delete next[requestId];
      return next;
    });
    await runWithFinally(
      async () => {
        const error = await onResolve(requestId, decision);
        if (error !== null) {
          setErrorsById((current) => ({ ...current, [requestId]: error }));
        }
      },
      () => {
        inFlight.current.delete(requestId);
        setSubmittingId((current) => (current === requestId ? null : current));
      },
    );
  };

  const handleDismiss = (requestId: WorktreeApprovalRequestId) => {
    setSelection({ id: requestId, fallbackIndex: activeIndex });
    onDismiss?.(requestId);
  };

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!isDeck) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    if (isSwipeIgnoredTarget(event.target, event.pointerType)) return;
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      axis: null,
    };
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const gesture = dragRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    const dx = event.clientX - gesture.startX;
    const dy = event.clientY - gesture.startY;
    if (gesture.axis === null) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < DRAG_LOCK_THRESHOLD_PX) return;
      gesture.axis = Math.abs(dx) >= Math.abs(dy) ? "x" : "y";
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Synthetic pointer events in tests may not register an active pointer id.
      }
    }
    setDragOffset(
      gesture.axis === "x" ? { x: clampDragOffset(dx), y: 0 } : { x: 0, y: clampDragOffset(dy) },
    );
  };

  const finishDrag = (event: PointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const gesture = dragRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    dragRef.current = null;
    if (!cancelled) {
      const dx = event.clientX - gesture.startX;
      const dy = event.clientY - gesture.startY;
      const axis = gesture.axis ?? (Math.abs(dx) >= Math.abs(dy) ? "x" : "y");
      const delta = axis === "x" ? dx : dy;
      if (Math.abs(delta) >= SWIPE_SWITCH_THRESHOLD_PX) {
        stepBy(delta < 0 ? 1 : -1);
      }
    }
    setDragOffset({ x: 0, y: 0 });
  };

  const handleWheel = (event: WheelEvent<HTMLDivElement>) => {
    if (!isDeck) return;
    const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
    if (Math.abs(delta) < WHEEL_SWITCH_THRESHOLD) return;
    const now = Date.now();
    if (now - lastWheelSwitchAtRef.current < WHEEL_SWITCH_COOLDOWN_MS) return;
    lastWheelSwitchAtRef.current = now;
    event.stopPropagation();
    stepBy(delta > 0 ? 1 : -1);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!isDeck) return;
    if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      event.preventDefault();
      stepBy(-1);
    } else if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      event.preventDefault();
      stepBy(1);
    }
  };

  const badge = statusBadge(activeRequest.status);
  const isPending = activeRequest.status === "pending";
  const isBusy = submittingId === activeRequest.requestId;
  const sha = shortSha(activeRequest.baseCommitSha);
  const error = errorsById[activeRequest.requestId] ?? null;
  const isDragging = isDeck && (dragOffset.x !== 0 || dragOffset.y !== 0);

  const prevPeekLabel = prevRequest?.branch
    ? `${uiText("Previous approval request")}: ${prevRequest.branch}`
    : uiText("Previous approval request");
  const nextPeekLabel = nextRequest?.branch
    ? `${uiText("Next approval request")}: ${nextRequest.branch}`
    : uiText("Next approval request");

  return (
    <div
      data-testid="worktree-approval-banner"
      data-active-index={activeIndex}
      data-request-count={total}
      className={isDeck ? (total >= 3 ? "relative mb-2 pt-3" : "relative mb-2 pt-1.5") : "mb-2"}
      aria-live="polite"
      onKeyDown={isDeck ? handleKeyDown : undefined}
      onWheel={isDeck ? handleWheel : undefined}
    >
      <div className={isDeck ? "relative px-4" : "relative"}>
        {total >= 3 ? (
          <div
            aria-hidden
            data-testid="worktree-approval-stack-deep"
            className="pointer-events-none absolute inset-x-9 -top-3 z-0 h-4 rounded-t-xl border border-b-0 border-border/40 bg-card/45"
          />
        ) : null}
        {isDeck ? (
          <div
            aria-hidden
            data-testid="worktree-approval-stack-near"
            className="pointer-events-none absolute inset-x-6 -top-1.5 z-10 h-4 rounded-t-xl border border-b-0 border-border/65 bg-card/75"
          />
        ) : null}
        {prevRequest !== null ? (
          <button
            type="button"
            data-testid="worktree-approval-peek-prev"
            aria-label={prevPeekLabel}
            onClick={() => stepBy(-1)}
            className="group absolute bottom-2 left-0 top-2 z-10 w-4 cursor-pointer rounded-l-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <span
              aria-hidden
              className="pointer-events-none absolute inset-y-0 left-0 w-9 rounded-xl border border-border/65 bg-card/75 shadow-xs transition-colors group-hover:border-border group-hover:bg-card/90"
            />
          </button>
        ) : null}
        {nextRequest !== null ? (
          <button
            type="button"
            data-testid="worktree-approval-peek-next"
            aria-label={nextPeekLabel}
            onClick={() => stepBy(1)}
            className="group absolute bottom-2 right-0 top-2 z-10 w-4 cursor-pointer rounded-r-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <span
              aria-hidden
              className="pointer-events-none absolute inset-y-0 right-0 w-9 rounded-xl border border-border/65 bg-card/75 shadow-xs transition-colors group-hover:border-border group-hover:bg-card/90"
            />
          </button>
        ) : null}

        <div
          key={activeRequest.requestId}
          data-testid="worktree-approval-card"
          data-worktree-approval-id={activeRequest.requestId}
          data-worktree-approval-status={activeRequest.status}
          onPointerDown={isDeck ? handlePointerDown : undefined}
          onPointerMove={isDeck ? handlePointerMove : undefined}
          onPointerUp={isDeck ? (event) => finishDrag(event, false) : undefined}
          onPointerCancel={isDeck ? (event) => finishDrag(event, true) : undefined}
          style={
            isDragging
              ? { transform: `translate3d(${dragOffset.x}px, ${dragOffset.y}px, 0)` }
              : undefined
          }
          className={`relative z-20 flex min-w-0 flex-col gap-2 rounded-xl border border-border/80 bg-card p-3 shadow-sm ${
            isDeck
              ? isDragging
                ? "select-none touch-none"
                : "touch-none transition-transform duration-150 ease-out motion-reduce:transition-none"
              : ""
          }`}
        >
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <GitBranchIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
              <span className="truncate text-sm font-medium text-foreground">
                {uiText("AI requested an isolated worktree")}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {isDeck ? (
                <div className="inline-flex items-center gap-0.5 rounded-full border border-border/70 bg-muted/40 px-1 py-0.5">
                  <Button
                    type="button"
                    size="icon-micro"
                    variant="ghost-muted"
                    data-testid="worktree-approval-prev"
                    aria-label={uiText("Previous approval request")}
                    onClick={() => stepBy(-1)}
                  >
                    <ChevronLeftIcon aria-hidden />
                  </Button>
                  <span
                    data-testid="worktree-approval-counter"
                    className="px-1 text-2xs font-medium tabular-nums text-muted-foreground"
                  >
                    {activeIndex + 1} / {total}
                  </span>
                  <Button
                    type="button"
                    size="icon-micro"
                    variant="ghost-muted"
                    data-testid="worktree-approval-next"
                    aria-label={uiText("Next approval request")}
                    onClick={() => stepBy(1)}
                  >
                    <ChevronRightIcon aria-hidden />
                  </Button>
                </div>
              ) : null}
              <span
                data-testid="worktree-approval-status-badge"
                className={`inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-xs font-medium ${badge.className}`}
              >
                {resolveMessage(badge.label)}
              </span>
              {!isPending && onDismiss !== undefined ? (
                <Button
                  type="button"
                  size="icon-micro"
                  variant="ghost-muted"
                  data-testid="worktree-approval-dismiss"
                  aria-label={uiText("Dismiss")}
                  onClick={() => handleDismiss(activeRequest.requestId)}
                >
                  <XIcon aria-hidden />
                </Button>
              ) : null}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            <span>
              {uiText("Base:")}{" "}
              <code className="font-mono text-foreground">{activeRequest.baseRef}</code>
              {sha !== null && sha !== activeRequest.baseRef ? (
                <>
                  {" "}
                  (<code className="font-mono text-foreground">{sha}</code>)
                </>
              ) : null}
            </span>
            {activeRequest.branch !== null ? (
              <span>
                {uiText("Branch:")}{" "}
                <code className="font-mono text-foreground">{activeRequest.branch}</code>
              </span>
            ) : null}
            <span>
              {uiText("Request:")}{" "}
              <code className="font-mono text-foreground">{activeRequest.requestId}</code>
            </span>
            {isPending ? (
              <span className="inline-flex items-center gap-1">
                <ClockIcon className="size-3" aria-hidden />
                {uiText("Expires")} {new Date(activeRequest.expiresAt).toLocaleTimeString()}
              </span>
            ) : null}
          </div>

          {activeRequest.approvedWorktreePath !== null ? (
            <p className="truncate text-xs text-muted-foreground">
              {uiText("Worktree path:")}{" "}
              <code className="font-mono text-foreground">
                {activeRequest.approvedWorktreePath}
              </code>
            </p>
          ) : null}

          {activeRequest.resolutionReason !== null && !isPending ? (
            <p className="text-xs text-muted-foreground">{activeRequest.resolutionReason}</p>
          ) : null}

          {error !== null ? (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
            <p className="flex min-w-0 items-center gap-1.5 text-2xs text-muted-foreground">
              <ShieldAlertIcon className="size-3.5 shrink-0" aria-hidden />
              <span>
                {uiText(
                  "Covers CoByte-managed worktree creation (delegate_task, thread launch, retries). Direct shell git worktree add relies on provider runtime tool approval.",
                )}
              </span>
            </p>
            {isPending ? (
              <div className="flex shrink-0 items-center gap-2">
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  data-testid="worktree-approval-deny"
                  disabled={isBusy}
                  onClick={() => void handleDecision(activeRequest.requestId, "deny")}
                >
                  <XIcon className="size-3.5" aria-hidden />
                  {uiText("Deny")}
                </Button>
                <Button
                  type="button"
                  size="xs"
                  data-testid="worktree-approval-approve"
                  disabled={isBusy}
                  onClick={() => void handleDecision(activeRequest.requestId, "approve")}
                >
                  <CheckIcon className="size-3.5" aria-hidden />
                  {uiText("Approve worktree")}
                </Button>
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}

function ThreadWorktreeApprovalBanner({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  // Retain failed non-terminal/expired submissions so users can read the alert and dismiss it.
  const [retainedIds, setRetainedIds] = useState<ReadonlySet<WorktreeApprovalRequestId>>(
    () => new Set(),
  );
  // Hide requests immediately once this client resolves them (or learns they are already resolved)
  // so WebSocket stream lag cannot leave a stale card visible or invite duplicate clicks.
  const [locallyResolvedIds, setLocallyResolvedIds] = useState<
    ReadonlySet<WorktreeApprovalRequestId>
  >(() => new Set());
  const query = useEnvironmentQuery(
    vcsEnvironment.worktreeApprovals({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    }),
  );
  const resolveApproval = useAtomCommand(vcsEnvironment.resolveWorktreeApproval, {
    label: "resolve worktree approval",
    reportFailure: false,
    reportDefect: false,
  });

  const allRequests = query.data?.requests ?? [];
  const visibleRequests = selectVisibleWorktreeApprovals(
    allRequests,
    retainedIds,
    locallyResolvedIds,
  );
  if (visibleRequests.length === 0) return null;

  const dropRetainedId = (requestId: WorktreeApprovalRequestId) => {
    setRetainedIds((current) => {
      if (!current.has(requestId)) return current;
      const next = new Set(current);
      next.delete(requestId);
      return next;
    });
  };

  const markLocallyResolved = (requestId: WorktreeApprovalRequestId) => {
    dropRetainedId(requestId);
    setLocallyResolvedIds((current) => {
      if (current.has(requestId)) return current;
      const next = new Set(current);
      next.add(requestId);
      return next;
    });
  };

  return (
    <WorktreeApprovalBannerView
      requests={visibleRequests}
      onDismiss={dropRetainedId}
      onResolve={async (requestId, decision) => {
        const result = await resolveApproval({
          environmentId: threadRef.environmentId,
          input: { requestId, decision },
        });
        if (result._tag === "Success") {
          markLocallyResolved(requestId);
          return null;
        }
        if (isAtomCommandInterrupted(result)) return null;
        const failure = squashAtomCommandFailure(result);
        if (isAlreadyResolvedFailure(failure)) {
          markLocallyResolved(requestId);
          return null;
        }
        setRetainedIds((current) => {
          if (current.has(requestId)) return current;
          const next = new Set(current);
          next.add(requestId);
          return next;
        });
        return formatFailureMessage(failure);
      }}
    />
  );
}

export function WorktreeApprovalBanner({
  threadRef,
}: {
  readonly threadRef: ScopedThreadRef | null;
}) {
  if (threadRef === null) return null;
  // Key by thread so retained errors, deck selection, and locally resolved ids never leak across
  // thread switches inside the unkeyed ChatView.
  return (
    <ThreadWorktreeApprovalBanner
      key={`${threadRef.environmentId}:${threadRef.threadId}`}
      threadRef={threadRef}
    />
  );
}
