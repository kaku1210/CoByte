import {
  createPresetWorkspaceLayout,
  createSessionDockPanel,
  DOCK_PANEL_DRAG_MIME,
  V2_OBJECT_DRAG_MIME,
  type WorkspaceDockLayoutState,
} from "@cobyte/client-runtime/state/workspace-layout";
import { scopedThreadKey, scopeThreadRef } from "@cobyte/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@cobyte/contracts";
import { projectComposerContextForProvider } from "@cobyte/shared/composerContextReferences";
import { useEffect } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";

import { useComposerDraftStore } from "~/composerDraftStore";
import { buildMessageContext } from "~/lib/composerContextRecords";
import { registerV2ObjectDropInComposerDraft } from "~/lib/v2ComposerDropRegistration";
import { decodeV2ObjectDragPayload } from "~/lib/v2ComposerTwoLayerRefs";

const mockState = vi.hoisted(() => ({
  environmentIdentities: [{ environmentId: "env-local", label: "Local Mac" }] as Array<{
    readonly environmentId: string;
    readonly label: string;
  }>,
  projects: [
    {
      environmentId: "env-local",
      id: "proj-1",
      title: "cobyte",
      workspaceRoot: "/repo/cobyte",
      cwd: "/repo/cobyte",
      archivedAt: null,
      scripts: [],
      trackedFolders: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  ],
  threads: [
    {
      environmentId: "env-local",
      id: "thread-1",
      projectId: "proj-1",
      title: "Fix V2 shell cutover",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T01:00:00.000Z",
      archivedAt: null,
      deletedAt: null,
      pinnedAt: null,
      settledAt: null,
      snoozedUntil: null,
      lastVisitedAt: "2026-01-01T01:00:00.000Z",
      latestUserMessageAt: "2026-01-01T01:00:00.000Z",
      branch: "feat/web-ui-v2",
      worktreePath: null,
      lineage: { parentThreadId: null as string | null, sideChat: false },
      runtime: {
        status: "running",
        activeRunId: "run-1",
        pendingApprovals: 0,
        pendingUserInputs: 0,
        lastError: null,
        rateLimitedUntil: null,
      },
      latestTurn: null,
    },
    {
      environmentId: "env-local",
      id: "thread-2",
      projectId: "proj-1",
      title: "Review optical materials",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:30:00.000Z",
      archivedAt: null,
      deletedAt: null,
      pinnedAt: null,
      settledAt: null,
      snoozedUntil: null,
      lastVisitedAt: "2026-01-01T00:30:00.000Z",
      latestUserMessageAt: "2026-01-01T00:30:00.000Z",
      branch: "develop",
      worktreePath: null,
      lineage: { parentThreadId: null as string | null, sideChat: false },
      runtime: {
        status: "idle",
        activeRunId: null,
        pendingApprovals: 0,
        pendingUserInputs: 0,
        lastError: null,
        rateLimitedUntil: null,
      },
      latestTurn: null,
    },
  ],
  archivedCount: 3,
}));

vi.mock(import("~/state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  return {
    ...(await original()),
    primaryServerKeybindingsAtom: Atom.make([
      {
        command: "sidebar.toggle" as const,
        shortcut: {
          key: "b",
          metaKey: false,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
          modKey: true,
        },
      },
    ]) as never,
  };
});

vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentIdentities: () => mockState.environmentIdentities as never,
  useConnectedEnvironmentIds: () =>
    mockState.environmentIdentities.map((entry) => EnvironmentId.make(entry.environmentId)),
  usePrimaryEnvironmentId: () => EnvironmentId.make("env-local"),
  usePullRequestsSupported: () => false,
  useIssuesSupported: () => false,
}));

vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => mockState.projects as never,
  useQuietThreadShells: () => mockState.threads as never,
  useDelegatedUnderParent: () => new Map() as never,
  readEnvironmentServerConfigLoaded: () => true,
  readEnvironmentSupportsAutoSettleOptOut: () => false,
  readThreadShell: () => null,
}));

vi.mock(import("~/hooks/useSidebarProjectGroups"), () => ({
  useSidebarProjectGroups: (() => [
    {
      ...mockState.projects[0],
      projectKey: "env-local:proj-1",
      displayName: "cobyte",
      groupedProjectCount: 1,
      environmentPresence: "local-only",
      allRemoteMembersAreDesktopLocal: true,
      allRemoteMembersAreWsl: false,
      remoteEnvironmentLabels: [],
      pinned: false,
      archived: false,
      isScratch: false,
      parentProjectId: null,
      memberProjects: [
        {
          ...mockState.projects[0],
          physicalProjectKey: "env-local:/repo/cobyte",
          environmentLabel: "Local Mac",
        },
      ],
      memberProjectRefs: [
        {
          environmentId: EnvironmentId.make("env-local"),
          projectId: ProjectId.make("proj-1"),
        },
      ],
    },
  ]) as never,
}));

vi.mock(import("~/lib/archivedThreadsState"), () => ({
  useArchivedThreadSnapshots: (() => ({
    snapshots: [
      {
        environmentId: EnvironmentId.make("env-local"),
        snapshot: {
          threads: Array.from({ length: mockState.archivedCount }, (_, index) => ({
            id: ThreadId.make(`archived-${index + 1}`),
            title: `Archived session ${index + 1}`,
          })),
        },
      },
    ],
    error: null,
    isLoading: false,
    refresh: () => {},
  })) as never,
}));

vi.mock(import("~/state/queries"), async (original) => ({
  ...(await original()),
  useThreadSearch: (() => ({ matches: [], query: "", isPending: false, failed: false })) as never,
}));

vi.mock(import("~/state/terminalSessions"), async (original) => ({
  ...(await original()),
  useThreadRunningTerminalIds: () => [],
}));

vi.mock(import("~/components/sidebar/SidebarFolderDrop"), () => ({
  SidebarFolderDrop: ({ children }: { readonly children: React.ReactNode }) => <>{children}</>,
}));

vi.mock(import("~/components/BackgroundThreadAnnouncer"), () => ({
  BackgroundThreadAnnouncer: () => <></>,
}));

import { isMacPlatform } from "~/lib/utils";
import { useUiStateStore } from "~/uiStateStore";
import { DockviewAdapter, type DockviewAdapterApi } from "./DockviewAdapter";
import { V2AppShellFrame } from "./V2AppShellFrame";
import { V2SessionDirectory } from "./V2SessionDirectory";
import { useWorkspaceLayoutStore } from "./workspaceLayoutStore";

function SessionPortalProbe({
  panelId,
  onMount,
}: {
  readonly panelId: string;
  readonly onMount: (panelId: string) => void;
}) {
  useEffect(() => {
    onMount(panelId);
  }, [onMount, panelId]);

  return (
    <div data-testid={`session-portal-${panelId}`} className="flex h-full flex-col p-2">
      <input data-testid={`session-input-${panelId}`} defaultValue="" />
    </div>
  );
}

function ShellAndDockHarness({
  onMountSession,
}: {
  readonly onMountSession: (panelId: string) => void;
}) {
  const layout = useWorkspaceLayoutStore((store) => store.layout);
  const openPanel = useWorkspaceLayoutStore((store) => store.openPanel);
  const closePanel = useWorkspaceLayoutStore((store) => store.closePanel);
  const activatePanel = useWorkspaceLayoutStore((store) => store.activatePanel);
  const focusGroup = useWorkspaceLayoutStore((store) => store.focusGroup);
  const splitGroup = useWorkspaceLayoutStore((store) => store.splitGroup);
  const movePanel = useWorkspaceLayoutStore((store) => store.movePanel);
  const resizeSplit = useWorkspaceLayoutStore((store) => store.resizeSplit);
  const setDirectoryMode = useWorkspaceLayoutStore((store) => store.setDirectoryMode);
  const toggleDirectoryMode = useWorkspaceLayoutStore((store) => store.toggleDirectoryMode);
  const toggleMaximizeGroup = useWorkspaceLayoutStore((store) => store.toggleMaximizeGroup);
  const applyPreset = useWorkspaceLayoutStore((store) => store.applyPreset);
  const resetLayout = useWorkspaceLayoutStore((store) => store.resetLayout);

  const api: DockviewAdapterApi = {
    openPanel: (kind, target) => openPanel({ kind }, target),
    closePanel,
    activatePanel,
    focusGroup,
    splitGroup: (groupId, direction, kind) => splitGroup(groupId, direction, { kind }),
    movePanel,
    resizeSplit,
    setDirectoryMode,
    toggleDirectoryMode,
    toggleMaximizeGroup,
    applyPreset,
    resetLayout,
  };

  return (
    <div style={{ width: 1100, height: 640 }}>
      <V2AppShellFrame showSidebar>
        <DockviewAdapter
          layout={layout}
          api={api}
          renderPanel={({ panel }) =>
            panel.kind === "session-directory" ? (
              <V2SessionDirectory />
            ) : (
              <SessionPortalProbe panelId={panel.id} onMount={onMountSession} />
            )
          }
          renderArcDrawer={() => <V2SessionDirectory />}
        />
      </V2AppShellFrame>
    </div>
  );
}

function buildPairLayout(): WorkspaceDockLayoutState {
  return createPresetWorkspaceLayout("pair", {
    directoryMode: "docked",
    sessions: [
      createSessionDockPanel({
        environmentId: "env-local",
        threadId: "thread-1",
        title: "Fix V2 shell cutover",
      }),
      createSessionDockPanel({
        environmentId: "env-local",
        threadId: "thread-2",
        title: "Review optical materials",
      }),
    ],
  });
}

function setupDirectoryTestState(): Disposable {
  mockState.environmentIdentities = [{ environmentId: "env-local", label: "Local Mac" }];
  mockState.archivedCount = 3;
  useUiStateStore.getState().setProjectExpanded("env-local:proj-1", true);
  useWorkspaceLayoutStore.setState({ layout: buildPairLayout() });
  return {
    [Symbol.dispose]() {
      vi.clearAllMocks();
    },
  };
}

describe("V2SessionDirectory & V2AppShellFrame", () => {
  it("renders Block 1 30px search pill, hidden-when-single machine chip, 6px status dots, and 32px footer with Archive · N and 4 ghost icons", async () => {
    using _state = setupDirectoryTestState();
    await using screen = await render(
      <div style={{ width: 220, height: 600 }}>
        <V2SessionDirectory />
      </div>,
    );

    // 30px top search pill bar.
    const searchInput = screen.getByRole("searchbox", { name: "Search sessions" }).element();
    expect(searchInput).not.toBeNull();
    const topBar = searchInput.closest("div.h-\\[30px\\]");
    expect(topBar).not.toBeNull();

    // Multi-machine filter chip is hidden (0px / not rendered) when only 1 machine is connected.
    expect(
      screen.container.querySelector('button[aria-label="Filter sessions by machine"]'),
    ).toBeNull();

    // 6px (size-1.5) status dots appear on visible session rows.
    const sessionRows = Array.from(screen.container.querySelectorAll("[data-v2-session-row]"));
    expect(sessionRows.length).toBeGreaterThanOrEqual(2);
    for (const row of sessionRows) {
      const dot = row.querySelector("span.size-1\\.5.rounded-full");
      expect(dot).not.toBeNull();
    }

    // 32px footer with Archive · N on the left and 4 ghost icons (terminal, diff, presets, settings) on the right.
    const footer = screen.container.querySelector("footer");
    expect(footer).not.toBeNull();
    expect(footer?.className).toContain("h-8");
    expect(footer?.textContent).toContain("Archive · 3");
    expect(footer?.querySelector('button[aria-label="Open terminal pane"]')).not.toBeNull();
    expect(footer?.querySelector('button[aria-label="Open diff pane"]')).not.toBeNull();
    expect(footer?.querySelector('button[aria-label="Spatial layout presets"]')).not.toBeNull();
    expect(footer?.querySelector('button[aria-label="Settings"]')).not.toBeNull();

    // Connecting a second machine reveals the multi-machine filter chip showing count "2".
    mockState.environmentIdentities = [
      { environmentId: "env-local", label: "Local Mac" },
      { environmentId: "env-remote", label: "Linux Build Box" },
    ];
    await screen.rerender(
      <div style={{ width: 220, height: 600 }}>
        <V2SessionDirectory />
      </div>,
    );

    const machineChip = screen.container.querySelector(
      'button[aria-label="Filter sessions by machine"]',
    );
    expect(machineChip).not.toBeNull();
    expect(machineChip?.textContent).toContain("2");
  });

  it("toggles directoryMode between docked and arc-drawer via Cmd/Ctrl+B with zero unmount of multi-session portals", async () => {
    using _state = setupDirectoryTestState();
    const onMountSession = vi.fn<(panelId: string) => void>();

    await using screen = await render(<ShellAndDockHarness onMountSession={onMountSession} />);

    const panelA = "session:env-local:thread-1";
    const panelB = "session:env-local:thread-2";

    const inputA = screen.getByTestId(`session-input-${panelA}`).element() as HTMLInputElement;
    const inputB = screen.getByTestId(`session-input-${panelB}`).element() as HTMLInputElement;
    inputA.value = "draft alpha";
    inputB.value = "draft beta";

    const initialMountsA = onMountSession.mock.calls.filter(([id]) => id === panelA).length;
    const initialMountsB = onMountSession.mock.calls.filter(([id]) => id === panelB).length;
    expect(initialMountsA).toBe(1);
    expect(initialMountsB).toBe(1);
    expect(useWorkspaceLayoutStore.getState().layout.directoryMode).toBe("docked");

    const isMac = isMacPlatform(navigator.platform);
    const dispatchToggle = () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "b",
          code: "KeyB",
          metaKey: isMac,
          ctrlKey: !isMac,
          bubbles: true,
          cancelable: true,
        }),
      );
    };

    // Toggle docked -> arc-drawer via Cmd/Ctrl+B.
    dispatchToggle();
    await expect
      .poll(() => useWorkspaceLayoutStore.getState().layout.directoryMode)
      .toBe("arc-drawer");
    expect(screen.container.querySelector('[data-v2-arc-drawer-trigger="true"]')).not.toBeNull();
    expect(onMountSession.mock.calls.filter(([id]) => id === panelA).length).toBe(initialMountsA);
    expect(onMountSession.mock.calls.filter(([id]) => id === panelB).length).toBe(initialMountsB);
    expect(
      (screen.getByTestId(`session-input-${panelA}`).element() as HTMLInputElement).value,
    ).toBe("draft alpha");
    expect(
      (screen.getByTestId(`session-input-${panelB}`).element() as HTMLInputElement).value,
    ).toBe("draft beta");

    // Toggle arc-drawer -> docked via Cmd/Ctrl+B.
    dispatchToggle();
    await expect.poll(() => useWorkspaceLayoutStore.getState().layout.directoryMode).toBe("docked");
    expect(screen.container.querySelector('[data-v2-arc-drawer-trigger="true"]')).toBeNull();
    expect(onMountSession.mock.calls.filter(([id]) => id === panelA).length).toBe(initialMountsA);
    expect(onMountSession.mock.calls.filter(([id]) => id === panelB).length).toBe(initialMountsB);
    expect(
      (screen.getByTestId(`session-input-${panelA}`).element() as HTMLInputElement).value,
    ).toBe("draft alpha");
    expect(
      (screen.getByTestId(`session-input-${panelB}`).element() as HTMLInputElement).value,
    ).toBe("draft beta");
  });

  it("emits valid encodeV2ObjectDragPayload from both top-level and Side Chat rows and drops into composer without dock splits", async () => {
    using _state = setupDirectoryTestState();
    const originalThreads = [...mockState.threads];
    const sideChatThread = {
      ...originalThreads[1]!,
      id: "side-chat-1",
      title: "Side question on seams",
      lineage: { parentThreadId: "thread-1", sideChat: true },
    };
    mockState.threads = [...originalThreads, sideChatThread];

    const envId = EnvironmentId.make("env-local");
    const targetRef = scopeThreadRef(envId, ThreadId.make("thread-2"));
    const targetKey = scopedThreadKey(targetRef);
    const draftStore = useComposerDraftStore.getState();
    draftStore.clearComposerContent(targetRef);

    let droppedMarkdowns: string[] = [];
    const onMountSession = vi.fn<(panelId: string) => void>();

    try {
      await using screen = await render(
        <div style={{ width: 1100, height: 640 }}>
          <V2SessionDirectory />
          <div
            data-testid="mock-composer-drop"
            className="composer-drop-zone h-24 w-full"
            onDrop={(event) => {
              const raw = event.dataTransfer.getData(V2_OBJECT_DRAG_MIME);
              const payload = decodeV2ObjectDragPayload(raw);
              if (!payload) return;
              event.preventDefault();
              event.stopPropagation();
              const res = registerV2ObjectDropInComposerDraft({
                payload,
                targetEnvironmentId: envId,
                targetThreadId: targetRef.threadId,
                composerDraftTarget: targetRef,
                attachmentDraftTarget: targetRef,
                targetDraftKey: targetKey,
              });
              if (res.ok) droppedMarkdowns.push(res.markdown);
            }}
          />
        </div>,
      );

      // 1. Top-level session row dragstart emits valid V2_OBJECT_DRAG_MIME + DOCK_PANEL_DRAG_MIME.
      const topRow = screen.container.querySelector('[data-v2-session-row="env-local:thread-1"]');
      expect(topRow).not.toBeNull();
      const topTransfer = new DataTransfer();
      topRow!.dispatchEvent(
        new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: topTransfer }),
      );
      expect(topTransfer.getData(DOCK_PANEL_DRAG_MIME)).toBe("session:env-local:thread-1");
      expect(decodeV2ObjectDragPayload(topTransfer.getData(V2_OBJECT_DRAG_MIME))).toEqual({
        objectKind: "thread",
        label: "Fix V2 shell cutover",
        environmentId: "env-local",
        threadId: "thread-1",
      });

      const composerZone = screen.getByTestId("mock-composer-drop").element();
      composerZone.dispatchEvent(
        new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: topTransfer }),
      );

      // 2. Expand live child badges and drag the Side Chat child row!
      const toggleChildrenBtn = topRow!.querySelector(
        'button[aria-label="Toggle live session activity"]',
      ) as HTMLButtonElement | null;
      expect(toggleChildrenBtn).not.toBeNull();
      toggleChildrenBtn!.click();

      await expect
        .poll(() =>
          screen.container.querySelector('[data-v2-session-child-row="side-chat:side-chat-1"]'),
        )
        .not.toBeNull();
      const sideRow = screen.container.querySelector(
        '[data-v2-session-child-row="side-chat:side-chat-1"]',
      )!;
      const sideTransfer = new DataTransfer();
      sideRow.dispatchEvent(
        new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: sideTransfer }),
      );
      expect(decodeV2ObjectDragPayload(sideTransfer.getData(V2_OBJECT_DRAG_MIME))).toEqual({
        objectKind: "thread",
        label: "Side question on seams",
        environmentId: "env-local",
        threadId: "side-chat-1",
      });
      composerZone.dispatchEvent(
        new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: sideTransfer }),
      );

      // Both drops produced real Layer-1 ThreadContextRecords with ZERO unavailable="true" projection.
      expect(droppedMarkdowns).toHaveLength(2);
      const targetDraft = useComposerDraftStore.getState().getComposerDraft(targetRef)!;
      expect(targetDraft.threadContexts).toHaveLength(2);
      const outgoing = buildMessageContext({
        terminalContexts: [],
        reviewComments: [],
        previewAnnotations: [],
        threadContexts: targetDraft.threadContexts,
      });
      const projected = projectComposerContextForProvider({
        text: droppedMarkdowns.join(" "),
        records: outgoing!.records,
      });
      expect(projected).not.toContain('unavailable="true"');
      expect(projected).toContain("thread-1");
      expect(projected).toContain("side-chat-1");
      expect(onMountSession).not.toHaveBeenCalled();
    } finally {
      mockState.threads = originalThreads;
      draftStore.clearComposerContent(targetRef);
    }
  });
});
