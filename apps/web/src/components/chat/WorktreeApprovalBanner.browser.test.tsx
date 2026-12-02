import {
  CommandId,
  IsoDateTime,
  NodeId,
  ProjectId,
  RunId,
  ThreadId,
  WorktreeApprovalRequestId,
  type WorktreeApprovalRequest,
} from "@cobyte/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "../../index.css";

import {
  selectVisibleWorktreeApprovals,
  WorktreeApprovalBannerView,
} from "./WorktreeApprovalBanner";

function makeRequest(overrides: Partial<WorktreeApprovalRequest> = {}): WorktreeApprovalRequest {
  return {
    requestId: WorktreeApprovalRequestId.make("worktree-approval:cmd-browser-1"),
    commandId: CommandId.make("cmd-browser-1"),
    projectId: ProjectId.make("project:browser"),
    parentThreadId: ThreadId.make("thread:parent"),
    parentRunId: RunId.make("run:parent"),
    parentTaskId: NodeId.make("task:browser-1"),
    childThreadId: ThreadId.make("thread:child"),
    childRunId: RunId.make("run:child"),
    baseRef: "main",
    baseCommitSha: "abcdef1234567890abcdef1234567890abcdef12",
    branch: "feature/isolated-task",
    startFromOrigin: false,
    requestedBy: "agent",
    creationSource: "mcp",
    status: "pending",
    approvedWorktreePath: null,
    approvedBranch: null,
    createdAt: IsoDateTime.make("2026-06-20T00:00:00.000Z"),
    expiresAt: IsoDateTime.make("2026-06-20T00:15:00.000Z"),
    resolvedAt: null,
    resolvedBy: null,
    resolutionReason: null,
    ...overrides,
  };
}

function dispatchPointerSwipe(
  target: Element,
  from: { x: number; y: number },
  to: { x: number; y: number },
) {
  target.dispatchEvent(
    new PointerEvent("pointerdown", {
      bubbles: true,
      button: 0,
      clientX: from.x,
      clientY: from.y,
      pointerId: 1,
      pointerType: "touch",
    }),
  );
  target.dispatchEvent(
    new PointerEvent("pointermove", {
      bubbles: true,
      clientX: to.x,
      clientY: to.y,
      pointerId: 1,
      pointerType: "touch",
    }),
  );
  target.dispatchEvent(
    new PointerEvent("pointerup", {
      bubbles: true,
      clientX: to.x,
      clientY: to.y,
      pointerId: 1,
      pointerType: "touch",
    }),
  );
}

describe("selectVisibleWorktreeApprovals", () => {
  it("keeps pending requests and hides resolved requests unless explicitly retained", () => {
    const pending = makeRequest({
      requestId: WorktreeApprovalRequestId.make("worktree-approval:pending"),
      status: "pending",
    });
    const approved = makeRequest({
      requestId: WorktreeApprovalRequestId.make("worktree-approval:approved"),
      status: "approved",
    });
    const failedExpired = makeRequest({
      requestId: WorktreeApprovalRequestId.make("worktree-approval:expired"),
      status: "expired",
    });

    const visible = selectVisibleWorktreeApprovals(
      [pending, approved, failedExpired],
      new Set([approved.requestId, failedExpired.requestId]),
    );
    expect(visible.map((item) => item.requestId)).toEqual([
      pending.requestId,
      failedExpired.requestId,
    ]);

    // Locally resolved requests vanish immediately before the next subscription push arrives.
    const afterLocalResolve = selectVisibleWorktreeApprovals(
      [pending, approved, failedExpired],
      new Set([failedExpired.requestId]),
      new Set([pending.requestId]),
    );
    expect(afterLocalResolve.map((item) => item.requestId)).toEqual([failedExpired.requestId]);
  });
});

describe("WorktreeApprovalBannerView", () => {
  it("renders bound metadata, scope disclosure, and prevents duplicate submission on rapid approve clicks", async () => {
    const deferred: { resolve: ((value: string | null) => void) | null } = { resolve: null };
    const onResolve = vi.fn(
      () =>
        new Promise<string | null>((resolve) => {
          deferred.resolve = resolve;
        }),
    );

    const request = makeRequest();
    await using _screen = await render(
      <WorktreeApprovalBannerView requests={[request]} onResolve={onResolve} />,
    );
    const banner = page.getByTestId("worktree-approval-banner");
    await expect.element(banner).toBeVisible();
    const text = banner.element().textContent ?? "";
    expect(text).toContain("AI requested an isolated worktree");
    expect(text).toContain("main");
    expect(text).toContain("abcdef123456");
    expect(text).toContain("feature/isolated-task");
    expect(text).toContain(request.requestId);
    expect(text).toContain("git worktree add");
    expect(document.querySelector('[data-testid="worktree-approval-counter"]')).toBeNull();
    expect(document.querySelector('[data-testid="worktree-approval-peek-next"]')).toBeNull();
    expect(document.querySelector('[data-testid="worktree-approval-dismiss"]')).toBeNull();

    const approveButton = page.getByTestId("worktree-approval-approve");
    const denyButton = page.getByTestId("worktree-approval-deny");
    await expect.element(approveButton).toBeEnabled();
    await expect.element(denyButton).toBeEnabled();

    await userEvent.click(approveButton);
    await expect.element(approveButton).toBeDisabled();
    await expect.element(denyButton).toBeDisabled();
    expect(onResolve).toHaveBeenCalledTimes(1);
    expect(onResolve).toHaveBeenCalledWith(request.requestId, "approve");

    deferred.resolve?.(null);
    await expect.element(approveButton).toBeEnabled();
  });

  it("submits deny and renders server error alerts cleanly", async () => {
    const onResolve = vi.fn(async () => "Worktree approval request has already expired.");
    const request = makeRequest({
      requestId: WorktreeApprovalRequestId.make("worktree-approval:cmd-browser-deny"),
    });

    await using _screen = await render(
      <WorktreeApprovalBannerView requests={[request]} onResolve={onResolve} />,
    );
    await userEvent.click(page.getByTestId("worktree-approval-deny"));
    expect(onResolve).toHaveBeenCalledTimes(1);
    expect(onResolve).toHaveBeenCalledWith(request.requestId, "deny");

    const alert = page.getByRole("alert");
    await expect.element(alert).toBeVisible();
    await expect.element(alert).toHaveTextContent("Worktree approval request has already expired.");
  });

  it("renders multiple cards as an overlapping deck with peek shadows, navigation, and dismiss for resolved cards", async () => {
    const onResolve = vi.fn(async () => null);
    const onDismiss = vi.fn();
    const approved = makeRequest({
      requestId: WorktreeApprovalRequestId.make("worktree-approval:approved"),
      branch: "feat/approved-branch",
      status: "approved",
      approvedWorktreePath: "/repo-worktrees/wt-1",
      approvedBranch: "feat/approved-branch",
      resolvedAt: IsoDateTime.make("2026-06-20T00:01:00.000Z"),
      resolvedBy: "user",
      resolutionReason: "Approved by user.",
    });
    const denied = makeRequest({
      requestId: WorktreeApprovalRequestId.make("worktree-approval:denied"),
      branch: "feat/denied-branch",
      status: "denied",
      resolvedAt: IsoDateTime.make("2026-06-20T00:02:00.000Z"),
      resolvedBy: "user",
      resolutionReason: "Denied by user.",
    });
    const expired = makeRequest({
      requestId: WorktreeApprovalRequestId.make("worktree-approval:expired"),
      branch: "feat/expired-branch",
      status: "expired",
      resolvedAt: IsoDateTime.make("2026-06-20T00:15:00.000Z"),
      resolutionReason: "Worktree approval request expired.",
    });

    await using _screen = await render(
      <WorktreeApprovalBannerView
        requests={[approved, denied, expired]}
        onResolve={onResolve}
        onDismiss={onDismiss}
      />,
    );
    const banner = page.getByTestId("worktree-approval-banner");
    await expect.element(banner).toBeVisible();
    expect(document.querySelectorAll('[data-testid="worktree-approval-card"]')).toHaveLength(1);
    await expect.element(page.getByTestId("worktree-approval-counter")).toHaveTextContent("1 / 3");
    await expect.element(page.getByTestId("worktree-approval-peek-prev")).toBeVisible();
    await expect.element(page.getByTestId("worktree-approval-peek-next")).toBeVisible();
    await expect.element(page.getByTestId("worktree-approval-stack-deep")).toBeVisible();
    expect(banner.element().textContent ?? "").toContain("Approved");
    expect(banner.element().textContent ?? "").toContain("/repo-worktrees/wt-1");
    expect(document.querySelector('[data-testid="worktree-approval-approve"]')).toBeNull();
    expect(document.querySelector('[data-testid="worktree-approval-deny"]')).toBeNull();

    await userEvent.click(page.getByTestId("worktree-approval-next"));
    await expect.element(page.getByTestId("worktree-approval-counter")).toHaveTextContent("2 / 3");
    expect(banner.element().textContent ?? "").toContain("Denied");

    await userEvent.click(page.getByTestId("worktree-approval-peek-next"));
    await expect.element(page.getByTestId("worktree-approval-counter")).toHaveTextContent("3 / 3");
    expect(banner.element().textContent ?? "").toContain("Expired");

    await userEvent.click(page.getByTestId("worktree-approval-peek-prev"));
    await expect.element(page.getByTestId("worktree-approval-counter")).toHaveTextContent("2 / 3");

    await userEvent.click(page.getByTestId("worktree-approval-dismiss"));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(onDismiss).toHaveBeenCalledWith(denied.requestId);
  });

  it("shows only the single adjacent peek layer for 2-card decks and supports horizontal and vertical swipes", async () => {
    const onResolve = vi.fn(async () => null);
    const first = makeRequest({
      requestId: WorktreeApprovalRequestId.make("worktree-approval:first"),
      branch: "feat/track-1",
    });
    const second = makeRequest({
      requestId: WorktreeApprovalRequestId.make("worktree-approval:second"),
      branch: "feat/track-2",
    });

    await using _screen = await render(
      <WorktreeApprovalBannerView requests={[first, second]} onResolve={onResolve} />,
    );
    await expect.element(page.getByTestId("worktree-approval-counter")).toHaveTextContent("1 / 2");
    expect(document.querySelector('[data-testid="worktree-approval-peek-prev"]')).toBeNull();
    await expect.element(page.getByTestId("worktree-approval-peek-next")).toBeVisible();

    // Horizontal swipe left switches to card 2.
    dispatchPointerSwipe(
      page.getByTestId("worktree-approval-card").element(),
      { x: 240, y: 120 },
      { x: 160, y: 122 },
    );
    await expect.element(page.getByTestId("worktree-approval-counter")).toHaveTextContent("2 / 2");
    expect(page.getByTestId("worktree-approval-banner").element().textContent ?? "").toContain(
      "feat/track-2",
    );
    await expect.element(page.getByTestId("worktree-approval-peek-prev")).toBeVisible();
    expect(document.querySelector('[data-testid="worktree-approval-peek-next"]')).toBeNull();

    // Vertical swipe down switches back to card 1.
    dispatchPointerSwipe(
      page.getByTestId("worktree-approval-card").element(),
      { x: 200, y: 100 },
      { x: 202, y: 170 },
    );
    await expect.element(page.getByTestId("worktree-approval-counter")).toHaveTextContent("1 / 2");
    expect(page.getByTestId("worktree-approval-banner").element().textContent ?? "").toContain(
      "feat/track-1",
    );
  });
});
