import { scopeThreadRef } from "@cobyte/client-runtime/environment";
import {
  WORKSPACE_DOCK_LAYOUT_VERSION,
  WORKSPACE_MAIN_GROUP_ID,
  createPresetWorkspaceLayout,
  createSessionDockPanel,
  createSessionPanelId,
  type WorkspaceDockLayoutState,
} from "@cobyte/client-runtime/state/workspace-layout";
import { EnvironmentId, ProjectId, ThreadId } from "@cobyte/contracts";
import { useEffect } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";

import type { ThreadRouteTarget } from "~/threadRoutes";

const mockShellState = vi.hoisted(() => ({
  mountsByTargetKey: new Map<string, number>(),
  threadsByKey: new Map<
    string,
    {
      readonly environmentId: EnvironmentId;
      readonly id: ThreadId;
      readonly projectId: ProjectId;
      readonly title: string;
      readonly latestUserMessageAt: string | null;
      readonly runtime: { readonly status: string } | null;
    }
  >(),
  projects: [
    {
      environmentId: "env-local" as EnvironmentId,
      id: "proj-1" as ProjectId,
      title: "cobyte",
      workspaceRoot: "/repo/cobyte",
      archivedAt: null,
    },
  ],
}));

vi.mock(import("~/components/ThreadRouteView"), () => ({
  ThreadRouteView: function MockThreadRouteView({
    target,
  }: {
    readonly target: ThreadRouteTarget;
  }) {
    const targetKey =
      target.kind === "server"
        ? `server:${target.threadRef.environmentId}:${target.threadRef.threadId}`
        : `draft:${target.draftId}`;
    useEffect(() => {
      mockShellState.mountsByTargetKey.set(
        targetKey,
        (mockShellState.mountsByTargetKey.get(targetKey) ?? 0) + 1,
      );
    }, [targetKey]);
    return (
      <div data-testid={`thread-route-${targetKey}`} data-target-key={targetKey}>
        <input data-testid={`thread-input-${targetKey}`} defaultValue="" />
      </div>
    );
  },
}));

vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  readProjects: () => mockShellState.projects as never,
  readThreadShell: (ref: { readonly environmentId: string; readonly threadId: string }) =>
    (mockShellState.threadsByKey.get(`${ref.environmentId}:${ref.threadId}`) ?? null) as never,
}));

vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
}));

vi.mock(import("~/state/use-atom-command"), () => ({
  useAtomCommand: () => vi.fn().mockResolvedValue({ deleted: true }),
}));

import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { WorkspaceDockShell } from "./WorkspaceDockShell";
import { useWorkspaceLayoutStore } from "./workspaceLayoutStore";

describe("WorkspaceDockShell V2 session host stability and Side Chat exit sync", () => {
  it("keeps mount count === 1 and session identity intact across split -> float tear-off -> re-dock for BOTH 1st and 2nd sessions in pair preset", async () => {
    mockShellState.mountsByTargetKey.clear();
    const envId = EnvironmentId.make("env-local");
    const threadA = ThreadId.make("thread-first");
    const threadB = ThreadId.make("thread-second");
    const panelA = createSessionDockPanel({
      environmentId: envId,
      threadId: threadA,
      title: "Session First",
    });
    const panelB = createSessionDockPanel({
      environmentId: envId,
      threadId: threadB,
      title: "Session Second",
    });

    const pairLayout = createPresetWorkspaceLayout("pair", {
      directoryMode: "arc-drawer",
      sessions: [panelA, panelB],
    });
    useWorkspaceLayoutStore.setState({ layout: pairLayout });

    const renderMain = vi.fn(() => <div data-testid="unexpected-render-main" />);

    await using screen = await render(
      <div style={{ width: 1100, height: 640 }}>
        <WorkspaceDockShell
          target={{ kind: "server", threadRef: scopeThreadRef(envId, threadA) }}
          renderMain={renderMain}
        />
      </div>,
    );

    const keyA = `server:${envId}:${threadA}`;
    const keyB = `server:${envId}:${threadB}`;

    // Neither session panel may use renderMain (reserved strictly for workspace-main).
    expect(renderMain).not.toHaveBeenCalled();
    expect(screen.container.querySelector('[data-testid="unexpected-render-main"]')).toBeNull();
    expect(mockShellState.mountsByTargetKey.get(keyA)).toBe(1);
    expect(mockShellState.mountsByTargetKey.get(keyB)).toBe(1);

    const inputA = screen.getByTestId(`thread-input-${keyA}`).element() as HTMLInputElement;
    const inputB = screen.getByTestId(`thread-input-${keyB}`).element() as HTMLInputElement;
    inputA.value = "unsent draft A";
    inputB.value = "unsent draft B";

    // 1. Tear off the FIRST session panel to float -> zero remount on A or B, identities unchanged!
    const tearOffA = screen.container.querySelector(
      `[data-dock-tear-off="${panelA.id}"]`,
    ) as HTMLButtonElement | null;
    expect(tearOffA).not.toBeNull();
    tearOffA!.click();

    await expect.poll(() => screen.container.querySelector("[data-dock-float]")).not.toBeNull();
    expect(mockShellState.mountsByTargetKey.get(keyA)).toBe(1);
    expect(mockShellState.mountsByTargetKey.get(keyB)).toBe(1);
    expect((screen.getByTestId(`thread-input-${keyA}`).element() as HTMLInputElement).value).toBe(
      "unsent draft A",
    );
    expect((screen.getByTestId(`thread-input-${keyB}`).element() as HTMLInputElement).value).toBe(
      "unsent draft B",
    );

    // Re-dock the FIRST session panel -> still zero remount on A or B!
    const redockA = screen.container.querySelector(
      "[data-dock-float-redock]",
    ) as HTMLButtonElement | null;
    expect(redockA).not.toBeNull();
    redockA!.click();

    await expect.poll(() => screen.container.querySelector("[data-dock-float]")).toBeNull();
    expect(mockShellState.mountsByTargetKey.get(keyA)).toBe(1);
    expect(mockShellState.mountsByTargetKey.get(keyB)).toBe(1);
    expect((screen.getByTestId(`thread-input-${keyA}`).element() as HTMLInputElement).value).toBe(
      "unsent draft A",
    );

    // 2. Tear off the SECOND session panel to float -> re-dock -> zero remount on A or B!
    const tearOffB = screen.container.querySelector(
      `[data-dock-tear-off="${panelB.id}"]`,
    ) as HTMLButtonElement | null;
    expect(tearOffB).not.toBeNull();
    tearOffB!.click();

    await expect.poll(() => screen.container.querySelector("[data-dock-float]")).not.toBeNull();
    expect(mockShellState.mountsByTargetKey.get(keyA)).toBe(1);
    expect(mockShellState.mountsByTargetKey.get(keyB)).toBe(1);
    expect((screen.getByTestId(`thread-input-${keyB}`).element() as HTMLInputElement).value).toBe(
      "unsent draft B",
    );

    const redockB = screen.container.querySelector(
      "[data-dock-float-redock]",
    ) as HTMLButtonElement | null;
    expect(redockB).not.toBeNull();
    redockB!.click();

    await expect.poll(() => screen.container.querySelector("[data-dock-float]")).toBeNull();
    expect(mockShellState.mountsByTargetKey.get(keyA)).toBe(1);
    expect(mockShellState.mountsByTargetKey.get(keyB)).toBe(1);
    expect((screen.getByTestId(`thread-input-${keyA}`).element() as HTMLInputElement).value).toBe(
      "unsent draft A",
    );
    expect((screen.getByTestId(`thread-input-${keyB}`).element() as HTMLInputElement).value).toBe(
      "unsent draft B",
    );
  });

  it("closing the sole remaining Side Chat navigates to and renders the real parent thread when parent exists", async () => {
    mockShellState.mountsByTargetKey.clear();
    mockShellState.threadsByKey.clear();
    const envId = EnvironmentId.make("env-local");
    const parentId = ThreadId.make("parent-live");
    const sideId = ThreadId.make("side-sole");

    mockShellState.threadsByKey.set(`${envId}:${parentId}`, {
      environmentId: envId,
      id: parentId,
      projectId: ProjectId.make("proj-1"),
      title: "Parent Session",
      latestUserMessageAt: "2026-01-01T00:00:00.000Z",
      runtime: { status: "idle" },
    });
    mockShellState.threadsByKey.set(`${envId}:${sideId}`, {
      environmentId: envId,
      id: sideId,
      projectId: ProjectId.make("proj-1"),
      title: "Sole Side Chat",
      latestUserMessageAt: "2026-01-01T00:01:00.000Z",
      runtime: { status: "idle" },
    });

    const sideChatPanel = createSessionDockPanel({
      environmentId: envId,
      threadId: sideId,
      parentThreadId: parentId,
      isSideChat: true,
      title: "Sole Side Chat",
    });
    const soleLayout: WorkspaceDockLayoutState = {
      version: WORKSPACE_DOCK_LAYOUT_VERSION,
      root: {
        type: "group",
        id: WORKSPACE_MAIN_GROUP_ID,
        panelIds: [sideChatPanel.id],
        activePanelId: sideChatPanel.id,
      },
      panels: { [sideChatPanel.id]: sideChatPanel },
      floats: [],
      directoryMode: "arc-drawer",
      activeGroupId: WORKSPACE_MAIN_GROUP_ID,
      maximizedGroupId: null,
      quickCommandsBarVisible: false,
      showSinglePaneHeader: true,
    };
    useWorkspaceLayoutStore.setState({ layout: soleLayout });

    await using screen = await render(
      <div style={{ width: 1000, height: 600 }}>
        <WorkspaceDockShell target={{ kind: "server", threadRef: scopeThreadRef(envId, sideId) }} />
      </div>,
      { router: `/${envId}/${sideId}` },
    );

    await screen.getByRole("button", { name: "Close Sole Side Chat" }).click();

    const expectedParentPanelId = createSessionPanelId(envId, parentId);
    await expect
      .poll(() => useWorkspaceLayoutStore.getState().layout.panels[expectedParentPanelId])
      .toMatchObject({
        id: expectedParentPanelId,
        kind: "session",
        environmentId: envId,
        threadId: parentId,
      });

    // Both rendered ThreadRouteView target AND active router location synced to parent thread!
    await expect
      .poll(() =>
        screen.container.querySelector(`[data-testid="thread-route-server:${envId}:${parentId}"]`),
      )
      .not.toBeNull();
    await expect.poll(() => screen.router?.history.location.pathname).toBe(`/${envId}/${parentId}`);
  });

  it("closing the sole remaining Side Chat whose parent was deleted creates a real addressable draft and navigates to it", async () => {
    mockShellState.mountsByTargetKey.clear();
    mockShellState.threadsByKey.clear();
    const envId = EnvironmentId.make("env-local");
    const sideId = ThreadId.make("side-orphan");

    mockShellState.threadsByKey.set(`${envId}:${sideId}`, {
      environmentId: envId,
      id: sideId,
      projectId: ProjectId.make("proj-1"),
      title: "Orphan Side Chat",
      latestUserMessageAt: "2026-01-01T00:01:00.000Z",
      runtime: { status: "idle" },
    });

    const sideChatPanel = createSessionDockPanel({
      environmentId: envId,
      threadId: sideId,
      parentThreadId: "parent-deleted",
      isSideChat: true,
      title: "Orphan Side Chat",
    });
    const soleLayout: WorkspaceDockLayoutState = {
      version: WORKSPACE_DOCK_LAYOUT_VERSION,
      root: {
        type: "group",
        id: WORKSPACE_MAIN_GROUP_ID,
        panelIds: [sideChatPanel.id],
        activePanelId: sideChatPanel.id,
      },
      panels: { [sideChatPanel.id]: sideChatPanel },
      floats: [],
      directoryMode: "arc-drawer",
      activeGroupId: WORKSPACE_MAIN_GROUP_ID,
      maximizedGroupId: null,
      quickCommandsBarVisible: false,
      showSinglePaneHeader: true,
    };
    useWorkspaceLayoutStore.setState({ layout: soleLayout });

    await using screen = await render(
      <div style={{ width: 1000, height: 600 }}>
        <WorkspaceDockShell target={{ kind: "server", threadRef: scopeThreadRef(envId, sideId) }} />
      </div>,
      { router: `/${envId}/${sideId}` },
    );

    await screen.getByRole("button", { name: "Close Orphan Side Chat" }).click();

    await expect
      .poll(() => {
        const panels = Object.values(useWorkspaceLayoutStore.getState().layout.panels);
        return panels.find((entry) => entry.kind === "session" && entry.draftId)?.draftId ?? null;
      })
      .not.toBeNull();

    const replacement = Object.values(useWorkspaceLayoutStore.getState().layout.panels).find(
      (entry) => entry.kind === "session" && entry.draftId,
    )!;
    const draftId = DraftId.make(replacement.draftId!);

    // Real, addressable draft session exists in composerDraftStore and can accept prompt input!
    const draftSession = useComposerDraftStore.getState().getDraftSession(draftId);
    expect(draftSession).not.toBeNull();
    expect(draftSession?.environmentId).toBe(envId);
    expect(draftSession?.projectId).toBe(ProjectId.make("proj-1"));

    useComposerDraftStore.getState().setPrompt(draftId, "Ready to send");
    expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.prompt).toBe(
      "Ready to send",
    );

    // Rendered view and router location both target the new real draft!
    await expect
      .poll(() => screen.container.querySelector(`[data-testid="thread-route-draft:${draftId}"]`))
      .not.toBeNull();
    await expect.poll(() => screen.router?.history.location.pathname).toBe(`/draft/${draftId}`);

    useComposerDraftStore.getState().clearDraftThread(draftId);
  });
});
