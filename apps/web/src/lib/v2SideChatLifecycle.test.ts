import {
  WORKSPACE_DOCK_LAYOUT_VERSION,
  WORKSPACE_MAIN_GROUP_ID,
  WORKSPACE_SESSION_DIRECTORY_PANEL_ID,
  createSessionDockPanel,
  createSessionPanelId,
  type DockPanelDescriptor,
  type WorkspaceDockLayoutState,
} from "@cobyte/client-runtime/state/workspace-layout";
import { describe, expect, it, vi } from "vite-plus/test";

import { executeV2SideChatClose, resolveV2SideChatClosePlan } from "./v2SideChatLifecycle";

function createSinglePaneSideChatLayout(
  sideChatPanel: DockPanelDescriptor,
): WorkspaceDockLayoutState {
  return {
    version: WORKSPACE_DOCK_LAYOUT_VERSION,
    root: {
      type: "group",
      id: WORKSPACE_MAIN_GROUP_ID,
      panelIds: [sideChatPanel.id],
      activePanelId: sideChatPanel.id,
    },
    panels: {
      [sideChatPanel.id]: sideChatPanel,
    },
    floats: [],
    directoryMode: "arc-drawer",
    activeGroupId: WORKSPACE_MAIN_GROUP_ID,
    maximizedGroupId: null,
    quickCommandsBarVisible: false,
    showSinglePaneHeader: true,
  };
}

function createTwoPaneLayout(
  parentPanel: DockPanelDescriptor,
  sideChatPanel: DockPanelDescriptor,
): WorkspaceDockLayoutState {
  return {
    version: WORKSPACE_DOCK_LAYOUT_VERSION,
    root: {
      type: "split",
      id: "split-root",
      direction: "horizontal",
      sizes: [50, 50],
      children: [
        {
          type: "group",
          id: WORKSPACE_MAIN_GROUP_ID,
          panelIds: [parentPanel.id],
          activePanelId: parentPanel.id,
        },
        {
          type: "group",
          id: "dock-group-side",
          panelIds: [sideChatPanel.id],
          activePanelId: sideChatPanel.id,
        },
      ],
    },
    panels: {
      [parentPanel.id]: parentPanel,
      [sideChatPanel.id]: sideChatPanel,
    },
    floats: [],
    directoryMode: "arc-drawer",
    activeGroupId: "dock-group-side",
    maximizedGroupId: null,
    quickCommandsBarVisible: false,
    showSinglePaneHeader: true,
  };
}

describe("v2SideChatLifecycle", () => {
  it("State 1 (unsent-local-draft): discards local draft only and never calls deleteThread RPC", async () => {
    const parentPanel = createSessionDockPanel({
      environmentId: "env-1",
      threadId: "parent-1",
      title: "Parent",
    });
    const draftSideChat = createSessionDockPanel({
      draftId: "side-draft-1",
      environmentId: "env-1",
      parentThreadId: "parent-1",
      isSideChat: true,
      title: "New Side Chat",
    });
    const layout = createTwoPaneLayout(parentPanel, draftSideChat);

    const applyLayout = vi.fn();
    const discardLocalDraft = vi.fn();
    const deleteThread = vi.fn();

    const plan = await executeV2SideChatClose(
      {
        panelId: draftSideChat.id,
        layout,
        environmentId: "env-1",
        threadId: null,
        parentThreadId: "parent-1",
        isSideChat: true,
        canOperateOrchestration: true,
      },
      { applyLayout, discardLocalDraft, deleteThread },
    );

    expect(plan.state).toBe("unsent-local-draft");
    expect(plan.paneExitMode).toBe("park-pane");
    expect(plan.shouldDiscardLocalDraft).toBe(true);
    expect(plan.shouldParkOffCanvas).toBe(false);
    expect(plan.shouldCallDeleteThreadRpc).toBe(false);
    expect(plan.deleteThreadRequest).toBeNull();

    expect(applyLayout).toHaveBeenCalledTimes(1);
    expect(plan.nextLayout.panels[draftSideChat.id]).toBeUndefined();
    expect(plan.nextLayout.panels[parentPanel.id]).toBeDefined();
    expect(discardLocalDraft).toHaveBeenCalledWith(draftSideChat.id);
    expect(deleteThread).not.toHaveBeenCalled();
  });

  it("State 2 (server-created-side-chat): delegates concurrency-safe onlyIfUnused delete RPC when unused or unknown", async () => {
    const parentPanel = createSessionDockPanel({
      environmentId: "env-1",
      threadId: "parent-1",
      title: "Parent",
    });
    const sideChatPanel = createSessionDockPanel({
      environmentId: "env-1",
      threadId: "side-1",
      parentThreadId: "parent-1",
      isSideChat: true,
      title: "Side Chat",
    });
    const layout = createTwoPaneLayout(parentPanel, sideChatPanel);

    for (const hasMessagesOrRuns of [false, undefined] as const) {
      const applyLayout = vi.fn();
      const discardLocalDraft = vi.fn();
      const deleteThread = vi.fn().mockResolvedValue({ deleted: false });

      const plan = await executeV2SideChatClose(
        {
          panelId: sideChatPanel.id,
          layout,
          environmentId: "env-1",
          threadId: "side-1",
          parentThreadId: "parent-1",
          isSideChat: true,
          canOperateOrchestration: true,
          hasMessagesOrRuns,
        },
        { applyLayout, discardLocalDraft, deleteThread },
      );

      expect(plan.state).toBe("server-created-side-chat");
      expect(plan.paneExitMode).toBe("park-pane");
      expect(plan.shouldCallDeleteThreadRpc).toBe(true);
      expect(plan.deleteThreadRequest).toEqual({
        environmentId: "env-1",
        input: { threadId: "side-1", onlyIfUnused: true },
      });
      expect(applyLayout).toHaveBeenCalledTimes(1);
      expect(discardLocalDraft).not.toHaveBeenCalled();
      expect(deleteThread).toHaveBeenCalledWith({
        environmentId: "env-1",
        input: { threadId: "side-1", onlyIfUnused: true },
      });
    }
  });

  it("State 2 without orchestration permission closes pane locally without invoking deleteThread", async () => {
    const parentPanel = createSessionDockPanel({
      environmentId: "env-1",
      threadId: "parent-1",
    });
    const sideChatPanel = createSessionDockPanel({
      environmentId: "env-1",
      threadId: "side-2",
      parentThreadId: "parent-1",
      isSideChat: true,
    });
    const layout = createTwoPaneLayout(parentPanel, sideChatPanel);
    const applyLayout = vi.fn();
    const deleteThread = vi.fn();

    const plan = await executeV2SideChatClose(
      {
        panelId: sideChatPanel.id,
        layout,
        environmentId: "env-1",
        threadId: "side-2",
        parentThreadId: "parent-1",
        isSideChat: true,
        canOperateOrchestration: false,
        hasMessagesOrRuns: false,
      },
      { applyLayout, deleteThread },
    );

    expect(plan.state).toBe("server-created-side-chat");
    expect(plan.shouldCallDeleteThreadRpc).toBe(false);
    expect(plan.deleteThreadRequest).toBeNull();
    expect(applyLayout).toHaveBeenCalledTimes(1);
    expect(deleteThread).not.toHaveBeenCalled();
  });

  it("State 3 (used-parked): parks off-canvas without deleting when messages or runs exist", async () => {
    const parentPanel = createSessionDockPanel({
      environmentId: "env-1",
      threadId: "parent-1",
    });
    const sideChatPanel = createSessionDockPanel({
      environmentId: "env-1",
      threadId: "side-used",
      parentThreadId: "parent-1",
      isSideChat: true,
    });
    const layout = createTwoPaneLayout(parentPanel, sideChatPanel);

    const applyLayout = vi.fn();
    const deleteThread = vi.fn();

    const plan = await executeV2SideChatClose(
      {
        panelId: sideChatPanel.id,
        layout,
        environmentId: "env-1",
        threadId: "side-used",
        parentThreadId: "parent-1",
        isSideChat: true,
        canOperateOrchestration: true,
        hasMessagesOrRuns: true,
      },
      { applyLayout, deleteThread },
    );

    expect(plan.state).toBe("used-parked");
    expect(plan.paneExitMode).toBe("park-pane");
    expect(plan.shouldParkOffCanvas).toBe(true);
    expect(plan.shouldCallDeleteThreadRpc).toBe(false);
    expect(plan.deleteThreadRequest).toBeNull();
    expect(applyLayout).toHaveBeenCalledTimes(1);
    expect(deleteThread).not.toHaveBeenCalled();
  });

  it("restores parentThreadId when closing the sole remaining Side Chat pane and parent exists", () => {
    const sideChatPanel = createSessionDockPanel({
      environmentId: "env-1",
      threadId: "side-sole",
      parentThreadId: "parent-live",
      isSideChat: true,
    });
    const layout = createSinglePaneSideChatLayout(sideChatPanel);

    const plan = resolveV2SideChatClosePlan({
      panelId: sideChatPanel.id,
      layout,
      environmentId: "env-1",
      threadId: "side-sole",
      parentThreadId: "parent-live",
      isSideChat: true,
      canOperateOrchestration: true,
      hasMessagesOrRuns: false,
      parentThreadExists: true,
    });

    const expectedParentPanelId = createSessionPanelId("env-1", "parent-live");
    expect(plan.state).toBe("server-created-side-chat");
    expect(plan.paneExitMode).toBe("restore-parent");
    expect(plan.restoredParentThreadId).toBe("parent-live");
    expect(plan.restoredPanelId).toBe(expectedParentPanelId);
    expect(plan.nextLayout.panels[sideChatPanel.id]).toBeUndefined();
    expect(plan.nextLayout.panels[expectedParentPanelId]).toMatchObject({
      id: expectedParentPanelId,
      kind: "session",
      environmentId: "env-1",
      threadId: "parent-live",
    });
    expect(plan.deleteThreadRequest).toEqual({
      environmentId: "env-1",
      input: { threadId: "side-sole", onlyIfUnused: true },
    });
  });

  it("falls back to a clean New Session draft when closing the sole remaining Side Chat pane whose parent was deleted", () => {
    const sideChatPanel = createSessionDockPanel({
      environmentId: "env-1",
      threadId: "side-orphan",
      parentThreadId: "parent-deleted",
      isSideChat: true,
    });
    // Include a docked directory panel to confirm the Side Chat is still recognized as the sole content pane.
    const layout: WorkspaceDockLayoutState = {
      version: WORKSPACE_DOCK_LAYOUT_VERSION,
      root: {
        type: "split",
        id: "split-dir-side",
        direction: "horizontal",
        sizes: [22, 78],
        children: [
          {
            type: "group",
            id: "dock-group-dir",
            panelIds: [WORKSPACE_SESSION_DIRECTORY_PANEL_ID],
            activePanelId: WORKSPACE_SESSION_DIRECTORY_PANEL_ID,
          },
          {
            type: "group",
            id: WORKSPACE_MAIN_GROUP_ID,
            panelIds: [sideChatPanel.id],
            activePanelId: sideChatPanel.id,
          },
        ],
      },
      panels: {
        [WORKSPACE_SESSION_DIRECTORY_PANEL_ID]: {
          id: WORKSPACE_SESSION_DIRECTORY_PANEL_ID,
          kind: "session-directory",
        },
        [sideChatPanel.id]: sideChatPanel,
      },
      floats: [],
      directoryMode: "docked",
      activeGroupId: WORKSPACE_MAIN_GROUP_ID,
      maximizedGroupId: null,
      quickCommandsBarVisible: false,
      showSinglePaneHeader: true,
    };

    const customDraft = createSessionDockPanel({
      draftId: "fresh-session-1",
      environmentId: "env-1",
      title: "New Session",
    });

    const plan = resolveV2SideChatClosePlan({
      panelId: sideChatPanel.id,
      layout,
      environmentId: "env-1",
      threadId: "side-orphan",
      parentThreadId: "parent-deleted",
      isSideChat: true,
      canOperateOrchestration: true,
      hasMessagesOrRuns: true,
      parentThreadExists: false,
      createFallbackDraftPanel: () => customDraft,
    });

    expect(plan.state).toBe("used-parked");
    expect(plan.paneExitMode).toBe("restore-clean-draft");
    expect(plan.restoredParentThreadId).toBeNull();
    expect(plan.restoredPanelId).toBe(customDraft.id);
    expect(plan.shouldCallDeleteThreadRpc).toBe(false);
    expect(plan.nextLayout.panels[sideChatPanel.id]).toBeUndefined();
    expect(plan.nextLayout.panels[createSessionPanelId("env-1", "parent-deleted")]).toBeUndefined();
    expect(plan.nextLayout.panels[customDraft.id]).toEqual(customDraft);
    expect(plan.restoredDraftId).toBe("fresh-session-1");
  });

  it("invokes onNavigateToRestoredTarget for both restore-parent and restore-clean-draft exits", async () => {
    const liveSideChat = createSessionDockPanel({
      environmentId: "env-1",
      threadId: "side-sole-nav",
      parentThreadId: "parent-live",
      isSideChat: true,
    });
    const navParent = vi.fn();
    await executeV2SideChatClose(
      {
        panelId: liveSideChat.id,
        layout: createSinglePaneSideChatLayout(liveSideChat),
        environmentId: "env-1",
        threadId: "side-sole-nav",
        parentThreadId: "parent-live",
        isSideChat: true,
        canOperateOrchestration: true,
        hasMessagesOrRuns: true,
        parentThreadExists: true,
      },
      {
        applyLayout: vi.fn(),
        deleteThread: vi.fn(),
        onNavigateToRestoredTarget: navParent,
      },
    );
    expect(navParent).toHaveBeenCalledWith({
      kind: "parent",
      environmentId: "env-1",
      threadId: "parent-live",
    });

    const navDraft = vi.fn();
    const realDraft = createSessionDockPanel({
      draftId: "real-draft-99",
      environmentId: "env-1",
      title: "New Session",
    });
    await executeV2SideChatClose(
      {
        panelId: liveSideChat.id,
        layout: createSinglePaneSideChatLayout(liveSideChat),
        environmentId: "env-1",
        threadId: "side-sole-nav",
        parentThreadId: "parent-deleted",
        isSideChat: true,
        canOperateOrchestration: true,
        hasMessagesOrRuns: true,
        parentThreadExists: false,
        createFallbackDraftPanel: () => realDraft,
      },
      {
        applyLayout: vi.fn(),
        deleteThread: vi.fn(),
        onNavigateToRestoredTarget: navDraft,
      },
    );
    expect(navDraft).toHaveBeenCalledWith({
      kind: "draft",
      draftId: "real-draft-99",
    });
  });
});
