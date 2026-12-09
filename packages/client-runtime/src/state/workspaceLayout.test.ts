import { describe, expect, it } from "vite-plus/test";
import {
  addPinnedQuickCommand,
  createDefaultPinnedQuickCommandsState,
  PINNED_QUICK_COMMANDS_MAX_COUNT,
  updatePinnedQuickCommand,
} from "./pinnedQuickCommands.ts";
import {
  activateFloatingPanel,
  canCloseDockPanel,
  clampFloatingGroupRect,
  clampSplitSizesToMinPx,
  closeDockPanel,
  closeFloatingPanel,
  closeOrRestoreLastDockPanel,
  computeGroupToneMap,
  createDockPanelDescriptor,
  createDraftSessionPanelId,
  createPresetWorkspaceLayout,
  createSessionDockPanel,
  createSessionPanelId,
  decodePersistedWorkspaceLayout,
  DOCK_PANEL_DRAG_MIME,
  dockFloatingGroupToTree,
  dockPanelDefaultTitle,
  dockPanelToRootPerimeter,
  findGroupContainingPanel,
  focusFloatingGroup,
  insertOrMoveDockPanelAtZone,
  isAllowedAltBodyDragStart,
  isInteractiveAltDragTagOrRole,
  LEGACY_WORKSPACE_DOCK_LAYOUT_STORAGE_KEY,
  listDockGroups,
  moveFloatingGroup,
  openOrFocusDockPanel,
  parseSessionPanelId,
  resizeDockSplit,
  resizeFloatingGroup,
  resolveV2DragDisposition,
  setDirectoryMode,
  tearOffPanelToFloat,
  toggleDirectoryMode,
  V2_OBJECT_DRAG_MIME,
  WORKSPACE_DOCK_LAYOUT_STORAGE_KEY,
  WORKSPACE_DOCK_LAYOUT_VERSION,
  WORKSPACE_MAIN_PANEL_ID,
  WORKSPACE_MIN_COLUMN_WIDTH_PX,
  WORKSPACE_MIN_FLOAT_HEIGHT_PX,
  WORKSPACE_MIN_FLOAT_WIDTH_PX,
  WORKSPACE_SESSION_DIRECTORY_PANEL_ID,
  workspaceLayoutPresetLabel,
  type DockLayoutNode,
  type WorkspaceDockLayoutState,
  type WorkspaceLayoutPresetId,
} from "./workspaceLayout.ts";

function assertNoAdjacentToneCollisions(
  root: DockLayoutNode,
  tones: Readonly<Record<string, 0 | 1 | 2 | 3>>,
): void {
  type Box = { id: string; x0: number; y0: number; x1: number; y1: number };
  const boxes: Box[] = [];
  const walk = (node: DockLayoutNode, x0: number, y0: number, x1: number, y1: number) => {
    if (node.type === "group") {
      boxes.push({ id: node.id, x0, y0, x1, y1 });
      return;
    }
    const total = node.sizes.reduce((sum, v) => sum + v, 0) || 1;
    let cursor = node.direction === "horizontal" ? x0 : y0;
    const span = node.direction === "horizontal" ? x1 - x0 : y1 - y0;
    node.children.forEach((child, index) => {
      const next =
        index === node.children.length - 1
          ? node.direction === "horizontal"
            ? x1
            : y1
          : cursor + (span * (node.sizes[index] ?? 0)) / total;
      if (node.direction === "horizontal") {
        walk(child, cursor, y0, next, y1);
      } else {
        walk(child, x0, cursor, x1, next);
      }
      cursor = next;
    });
  };
  walk(root, 0, 0, 1, 1);

  const eps = 1e-4;
  for (let i = 0; i < boxes.length; i += 1) {
    for (let j = i + 1; j < boxes.length; j += 1) {
      const a = boxes[i]!;
      const b = boxes[j]!;
      const verticalSeam =
        (Math.abs(a.x1 - b.x0) < eps || Math.abs(b.x1 - a.x0) < eps) &&
        Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0) > eps;
      const horizontalSeam =
        (Math.abs(a.y1 - b.y0) < eps || Math.abs(b.y1 - a.y0) < eps) &&
        Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0) > eps;
      if (verticalSeam || horizontalSeam) {
        expect(tones[a.id]).not.toBe(tones[b.id]);
      }
    }
  }
}

describe("workspaceLayout persistence decoding", () => {
  it("rejects duplicate node IDs, extra workspace-main descriptors, and prototype keys", () => {
    const raw = {
      version: WORKSPACE_DOCK_LAYOUT_VERSION,
      activeGroupId: "dup-group",
      maximizedGroupId: null,
      quickCommandsBarVisible: true,
      showSinglePaneHeader: false,
      panels: {
        [WORKSPACE_MAIN_PANEL_ID]: { id: WORKSPACE_MAIN_PANEL_ID, kind: "workspace-main" },
        "extra-main": { id: "extra-main", kind: "workspace-main" },
        "workspace-scratchpad": { id: "workspace-scratchpad", kind: "workspace-scratchpad" },
        constructor: { id: "constructor", kind: "workspace-inspector" },
      },
      root: {
        type: "split",
        id: "root-split",
        direction: "horizontal",
        sizes: [50, 50],
        children: [
          {
            type: "group",
            id: "dup-group",
            panelIds: [WORKSPACE_MAIN_PANEL_ID, "extra-main"],
            activePanelId: WORKSPACE_MAIN_PANEL_ID,
          },
          {
            type: "group",
            id: "dup-group",
            panelIds: ["workspace-scratchpad"],
            activePanelId: "workspace-scratchpad",
          },
        ],
      },
    };

    const decoded = decodePersistedWorkspaceLayout(raw);
    expect(Object.keys(decoded.panels)).not.toContain("extra-main");
    expect(Object.hasOwn(decoded.panels, "constructor")).toBe(false);
    // Duplicate group ID was rejected so only one group survives with the canonical main panel.
    expect(decoded.root.type).toBe("group");
    if (decoded.root.type === "group") {
      expect(decoded.root.panelIds).toEqual([WORKSPACE_MAIN_PANEL_ID]);
    }
  });

  it("migrates legacy V1 persisted payloads into V2 state with default floats and directoryMode", () => {
    expect(LEGACY_WORKSPACE_DOCK_LAYOUT_STORAGE_KEY).toBe("cobyte:workspace-dock-layout:v1");
    expect(WORKSPACE_DOCK_LAYOUT_STORAGE_KEY).toBe("cobyte:workspace-dock-layout:v2");
    expect(WORKSPACE_DOCK_LAYOUT_VERSION).toBe(2);

    const legacyV1 = {
      version: 1,
      activeGroupId: "dock-group-right",
      maximizedGroupId: null,
      quickCommandsBarVisible: false,
      showSinglePaneHeader: true,
      panels: {
        [WORKSPACE_MAIN_PANEL_ID]: { id: WORKSPACE_MAIN_PANEL_ID, kind: "workspace-main" },
        "plugin-dock": { id: "plugin-dock", kind: "plugin-dock" },
      },
      root: {
        type: "split",
        id: "dock-split-root",
        direction: "horizontal",
        sizes: [68, 32],
        children: [
          {
            type: "group",
            id: "dock-group-main",
            panelIds: [WORKSPACE_MAIN_PANEL_ID],
            activePanelId: WORKSPACE_MAIN_PANEL_ID,
          },
          {
            type: "group",
            id: "dock-group-right",
            panelIds: ["plugin-dock"],
            activePanelId: "plugin-dock",
          },
        ],
      },
    };

    const migrated = decodePersistedWorkspaceLayout(legacyV1);
    expect(migrated.version).toBe(2);
    expect(migrated.floats).toEqual([]);
    expect(migrated.directoryMode).toBe("docked");
    expect(migrated.quickCommandsBarVisible).toBe(false);
    expect(migrated.showSinglePaneHeader).toBe(true);
    expect(listDockGroups(migrated.root)).toHaveLength(2);
    expect(findGroupContainingPanel(migrated.root, WORKSPACE_MAIN_PANEL_ID)).not.toBeNull();
  });

  it("round-trips V2 layouts with session descriptors, directoryMode, and floats cleanly", () => {
    const s1 = createSessionDockPanel({
      environmentId: "local",
      threadId: "thread-1",
      title: "Refactor Dock",
    });
    const side = createSessionDockPanel({
      environmentId: "local",
      threadId: "thread-side",
      parentThreadId: "thread-1",
      isSideChat: true,
      title: "Side Question",
    });
    let state = createPresetWorkspaceLayout("standard", { sessions: [s1, side] });
    state = tearOffPanelToFloat(state, "terminal", { x: 120, y: 90, width: 420, height: 280 });
    state = setDirectoryMode(state, "arc-drawer");

    const serialized = JSON.parse(JSON.stringify(state)) as unknown;
    const decoded = decodePersistedWorkspaceLayout(serialized);

    expect(decoded.version).toBe(2);
    expect(decoded.directoryMode).toBe("arc-drawer");
    expect(decoded.panels[WORKSPACE_MAIN_PANEL_ID]).toBeUndefined();
    expect(decoded.panels[s1.id]?.environmentId).toBe("local");
    expect(decoded.panels[s1.id]?.threadId).toBe("thread-1");
    expect(decoded.panels[side.id]?.parentThreadId).toBe("thread-1");
    expect(decoded.panels[side.id]?.isSideChat).toBe(true);
    expect(decoded.floats).toHaveLength(1);
    expect(decoded.floats[0]?.tabs[0]?.id).toBe("terminal");
    expect(decoded.floats[0]?.width).toBe(420);
  });

  it("creates distinct deterministic IDs and round-trips diff panel thread/item/file bindings", () => {
    const genericDiff = createDockPanelDescriptor({ kind: "diff" });
    const fileADiff = createDockPanelDescriptor({
      kind: "diff",
      environmentId: "env-local",
      threadId: "thread-1",
      diffItemId: "item-file-a",
      diffRevision: "rev-1",
      targetId: "src/alpha.ts",
      title: "src/alpha.ts",
    });
    const fileBDiff = createDockPanelDescriptor({
      kind: "diff",
      environmentId: "env-local",
      threadId: "thread-1",
      diffItemId: "item-file-b",
      diffRevision: "rev-2",
      targetId: "src/beta.ts",
      title: "src/beta.ts",
    });
    const otherSessionSameFile = createDockPanelDescriptor({
      kind: "diff",
      environmentId: "env-local",
      threadId: "thread-2",
      diffItemId: "item-file-a",
      targetId: "src/alpha.ts",
      title: "src/alpha.ts",
    });
    const targetOnlyDiff = createDockPanelDescriptor({
      kind: "diff",
      targetId: "src/standalone.ts",
      title: "standalone.ts",
    });

    expect(genericDiff.id).toBe("diff");
    expect(targetOnlyDiff.id).toBe("diff:src/standalone.ts");
    expect(fileADiff.id).toBe("diff:env-local:thread-1:item-file-a:src/alpha.ts");
    expect(fileADiff.id).not.toBe(genericDiff.id);
    expect(fileADiff.id).not.toBe(fileBDiff.id);
    expect(fileADiff.id).not.toBe(otherSessionSameFile.id);
    expect(fileADiff).toMatchObject({
      kind: "diff",
      environmentId: "env-local",
      threadId: "thread-1",
      diffItemId: "item-file-a",
      diffRevision: "rev-1",
      targetId: "src/alpha.ts",
      title: "src/alpha.ts",
    });

    const base = createPresetWorkspaceLayout("standard");
    const withBoundDiff = openOrFocusDockPanel(base, fileADiff, { position: "right" });
    const serialized = JSON.parse(JSON.stringify(withBoundDiff)) as unknown;
    const decoded = decodePersistedWorkspaceLayout(serialized);

    expect(decoded.panels[fileADiff.id]).toMatchObject({
      id: fileADiff.id,
      kind: "diff",
      environmentId: "env-local",
      threadId: "thread-1",
      diffItemId: "item-file-a",
      diffRevision: "rev-1",
      targetId: "src/alpha.ts",
      title: "src/alpha.ts",
    });
  });
});

describe("workspaceLayout V2 session descriptors and labels", () => {
  it("creates and parses thread and draft session panel IDs", () => {
    const threadPanelId = createSessionPanelId("env-1", "thread:abc");
    expect(threadPanelId).toBe("session:env-1:thread:abc");
    expect(parseSessionPanelId(threadPanelId)).toEqual({
      kind: "thread",
      environmentId: "env-1",
      threadId: "thread:abc",
    });

    const draftPanelId = createDraftSessionPanelId("new-1");
    expect(draftPanelId).toBe("session:draft:new-1");
    expect(parseSessionPanelId(draftPanelId)).toEqual({
      kind: "draft",
      draftId: "new-1",
    });

    expect(parseSessionPanelId("session:draft:")).toBeNull();
    expect(parseSessionPanelId("session::t1")).toBeNull();
    expect(parseSessionPanelId("terminal")).toBeNull();

    const panel = createSessionDockPanel({
      environmentId: "local",
      threadId: "t-42",
      parentThreadId: "t-1",
      isSideChat: true,
      title: "Quick Check",
    });
    expect(panel).toMatchObject({
      id: "session:local:t-42",
      kind: "session",
      environmentId: "local",
      threadId: "t-42",
      parentThreadId: "t-1",
      isSideChat: true,
      title: "Quick Check",
      closable: true,
    });
  });

  it("returns default titles for all V2 panel kinds and labels for all V2 presets", () => {
    expect(dockPanelDefaultTitle("session")).toBe("Session");
    expect(dockPanelDefaultTitle("session-directory")).toBe("Session Directory");
    expect(dockPanelDefaultTitle("terminal")).toBe("Terminal");
    expect(dockPanelDefaultTitle("diff")).toBe("Diff");
    expect(dockPanelDefaultTitle("preview")).toBe("Preview");
    expect(dockPanelDefaultTitle("files")).toBe("Files");
    expect(dockPanelDefaultTitle("settings")).toBe("Settings");

    const v2Presets: readonly WorkspaceLayoutPresetId[] = [
      "underdir",
      "standard",
      "drawer",
      "focus",
      "pair",
      "wall",
    ];
    for (const preset of v2Presets) {
      expect(workspaceLayoutPresetLabel(preset).length).toBeGreaterThan(0);
    }
  });
});

describe("workspaceLayout V2 presets and directoryMode toggle", () => {
  it("constructs all 6 V2 presets with expected topology and directoryMode", () => {
    const underdir = createPresetWorkspaceLayout("underdir");
    expect(underdir.directoryMode).toBe("docked");
    expect(underdir.root.type).toBe("split");
    if (underdir.root.type === "split") {
      expect(underdir.root.direction).toBe("horizontal");
      expect(underdir.root.sizes).toEqual([24, 76]);
      const leftRail = underdir.root.children[0];
      expect(leftRail?.type).toBe("split");
      if (leftRail?.type === "split") {
        expect(leftRail.direction).toBe("vertical");
        expect(leftRail.sizes).toEqual([62, 38]);
      }
    }
    expect(
      findGroupContainingPanel(underdir.root, WORKSPACE_SESSION_DIRECTORY_PANEL_ID),
    ).not.toBeNull();
    expect(findGroupContainingPanel(underdir.root, "terminal")?.panelIds).toEqual([
      "terminal",
      "preview",
    ]);

    const standard = createPresetWorkspaceLayout("standard");
    expect(standard.directoryMode).toBe("docked");
    expect(
      findGroupContainingPanel(standard.root, WORKSPACE_SESSION_DIRECTORY_PANEL_ID),
    ).not.toBeNull();
    expect(findGroupContainingPanel(standard.root, "diff")?.panelIds).toEqual([
      "terminal",
      "diff",
      "preview",
    ]);

    const drawer = createPresetWorkspaceLayout("drawer");
    expect(drawer.directoryMode).toBe("arc-drawer");
    expect(findGroupContainingPanel(drawer.root, WORKSPACE_SESSION_DIRECTORY_PANEL_ID)).toBeNull();
    expect(drawer.root.type).toBe("split");
    if (drawer.root.type === "split") {
      expect(drawer.root.direction).toBe("vertical");
      expect(drawer.root.sizes).toEqual([78, 22]);
    }

    const focus = createPresetWorkspaceLayout("focus");
    expect(focus.directoryMode).toBe("arc-drawer");
    expect(focus.root.type).toBe("group");
    expect(listDockGroups(focus.root)).toHaveLength(1);

    const pair = createPresetWorkspaceLayout("pair");
    expect(pair.directoryMode).toBe("docked");
    expect(listDockGroups(pair.root)).toHaveLength(3);
    const pairArc = createPresetWorkspaceLayout("pair", { directoryMode: "arc-drawer" });
    expect(pairArc.directoryMode).toBe("arc-drawer");
    expect(pairArc.root.type).toBe("split");
    if (pairArc.root.type === "split") {
      expect(pairArc.root.sizes).toEqual([50, 50]);
    }

    const wall = createPresetWorkspaceLayout("wall");
    expect(wall.directoryMode).toBe("arc-drawer");
    expect(wall.root.type).toBe("split");
    expect(listDockGroups(wall.root)).toHaveLength(4);
    if (wall.root.type === "split") {
      expect(wall.root.direction).toBe("vertical");
      expect(wall.root.sizes).toEqual([50, 50]);
    }
  });

  it("toggles directoryMode between docked and arc-drawer without touching session or aux nodes", () => {
    const initial = createPresetWorkspaceLayout("standard");
    const nonDirIdsBefore = Object.keys(initial.panels)
      .filter((id) => id !== WORKSPACE_SESSION_DIRECTORY_PANEL_ID)
      .sort();

    const arcState = toggleDirectoryMode(initial);
    expect(arcState.directoryMode).toBe("arc-drawer");
    expect(
      findGroupContainingPanel(arcState.root, WORKSPACE_SESSION_DIRECTORY_PANEL_ID),
    ).toBeNull();
    expect(Object.keys(arcState.panels).sort()).toEqual(nonDirIdsBefore);

    const redocked = toggleDirectoryMode(arcState);
    expect(redocked.directoryMode).toBe("docked");
    const dirGroup = findGroupContainingPanel(redocked.root, WORKSPACE_SESSION_DIRECTORY_PANEL_ID);
    expect(dirGroup).not.toBeNull();
    expect(redocked.root.type).toBe("split");
    if (redocked.root.type === "split") {
      expect(redocked.root.direction).toBe("horizontal");
      expect(redocked.root.sizes[0]).toBeCloseTo(22, 1);
    }
    for (const id of nonDirIdsBefore) {
      expect(findGroupContainingPanel(redocked.root, id)).not.toBeNull();
    }
  });
});

describe("workspaceLayout floating windows, perimeter wrap, and 180px split clamping", () => {
  it("clamps floating window rects to 180x120 min size and 4px arena margin", () => {
    const tooSmall = clampFloatingGroupRect({ x: -20, y: -10, width: 90, height: 60 }, 1000, 700);
    expect(tooSmall).toEqual({
      x: 4,
      y: 4,
      width: WORKSPACE_MIN_FLOAT_WIDTH_PX,
      height: WORKSPACE_MIN_FLOAT_HEIGHT_PX,
    });

    const offRightBottom = clampFloatingGroupRect(
      { x: 950, y: 650, width: 320, height: 220 },
      1000,
      700,
    );
    expect(offRightBottom).toEqual({
      x: 1000 - 320 - 4,
      y: 700 - 220 - 4,
      width: 320,
      height: 220,
    });

    const oversized = clampFloatingGroupRect(
      { x: 50, y: 50, width: 1500, height: 1200 },
      1000,
      700,
    );
    expect(oversized).toEqual({
      x: 4,
      y: 4,
      width: 992,
      height: 692,
    });
  });

  it("supports tear-off, z-index focus, move/resize, re-docking, and blocks tearing off sole primary pane", () => {
    const focus = createPresetWorkspaceLayout("focus");
    const solePanelId = Object.keys(focus.panels)[0]!;
    const blockedTearOff = tearOffPanelToFloat(focus, solePanelId, { x: 40, y: 40 });
    expect(blockedTearOff).toBe(focus);
    expect(blockedTearOff.floats).toHaveLength(0);

    let state = createPresetWorkspaceLayout("standard");
    state = tearOffPanelToFloat(
      state,
      "terminal",
      { x: 0, y: 0, width: 100, height: 80 },
      { width: 1200, height: 800 },
    );
    expect(state.floats).toHaveLength(1);
    const float1 = state.floats[0]!;
    expect(float1.width).toBe(180);
    expect(float1.height).toBe(120);
    expect(float1.x).toBe(4);
    expect(float1.y).toBe(4);
    expect(findGroupContainingPanel(state.root, "terminal")).toBeNull();

    state = tearOffPanelToFloat(
      state,
      "preview",
      { x: 200, y: 120, width: 400, height: 300 },
      { width: 1200, height: 800 },
    );
    expect(state.floats).toHaveLength(2);
    const float2 = state.floats[1]!;
    expect(float2.zIndex).toBeGreaterThan(float1.zIndex);

    state = focusFloatingGroup(state, float1.id);
    expect(state.floats.find((f) => f.id === float1.id)!.zIndex).toBeGreaterThan(
      state.floats.find((f) => f.id === float2.id)!.zIndex,
    );

    state = moveFloatingGroup(state, float1.id, 1180, 790, { width: 1200, height: 800 });
    expect(state.floats.find((f) => f.id === float1.id)).toMatchObject({
      x: 1200 - 180 - 4,
      y: 800 - 120 - 4,
    });

    state = resizeFloatingGroup(
      state,
      float1.id,
      { width: 500, height: 320 },
      { width: 1200, height: 800 },
    );
    expect(state.floats.find((f) => f.id === float1.id)).toMatchObject({
      width: 500,
      height: 320,
      x: 1200 - 500 - 4,
      y: 800 - 320 - 4,
    });

    state = activateFloatingPanel(state, float2.id, "preview");
    expect(state.floats.find((f) => f.id === float2.id)!.zIndex).toBeGreaterThan(
      state.floats.find((f) => f.id === float1.id)!.zIndex,
    );

    // Re-dock float1 into tree and close float2.
    state = dockFloatingGroupToTree(state, float1.id, "dock-group-session-1", "right");
    expect(state.floats).toHaveLength(1);
    expect(findGroupContainingPanel(state.root, "terminal")).not.toBeNull();

    state = closeFloatingPanel(state, float2.id, "preview");
    expect(state.floats).toHaveLength(0);
  });

  it("wraps entire root on 14px root-perimeter dock (25/75) and clamps splits to 180px minimum width", () => {
    const standard = createPresetWorkspaceLayout("standard");
    const wrapped = dockPanelToRootPerimeter(standard, "terminal", "bottom");
    expect(wrapped.root.type).toBe("split");
    if (wrapped.root.type === "split") {
      expect(wrapped.root.direction).toBe("vertical");
      expect(wrapped.root.sizes).toEqual([75, 25]);
      const bottomChild = wrapped.root.children[1];
      expect(bottomChild?.type).toBe("group");
      if (bottomChild?.type === "group") {
        expect(bottomChild.panelIds).toEqual(["terminal"]);
      }
    }

    // Floating panel can also dock directly to root perimeter.
    const floated = tearOffPanelToFloat(standard, "diff", { x: 100, y: 100 });
    const wrappedFromFloat = dockPanelToRootPerimeter(floated, "diff", "top", 25);
    expect(wrappedFromFloat.floats).toHaveLength(0);
    expect(wrappedFromFloat.root.type).toBe("split");
    if (wrappedFromFloat.root.type === "split") {
      expect(wrappedFromFloat.root.direction).toBe("vertical");
      expect(wrappedFromFloat.root.sizes).toEqual([25, 75]);
    }

    // 180px floor on 1000px container = 18%.
    const clamped = clampSplitSizesToMinPx([5, 95], 1000, WORKSPACE_MIN_COLUMN_WIDTH_PX);
    expect(clamped).toEqual([18, 82]);
    expect((clamped[0]! / 100) * 1000).toBeGreaterThanOrEqual(WORKSPACE_MIN_COLUMN_WIDTH_PX);

    // Fractional px-to-pct rounds up so pixel width never dips below 180px.
    const clamped1100 = clampSplitSizesToMinPx([5, 95], 1100, WORKSPACE_MIN_COLUMN_WIDTH_PX);
    expect((clamped1100[0]! / 100) * 1100).toBeGreaterThanOrEqual(WORKSPACE_MIN_COLUMN_WIDTH_PX);
    expect(clamped1100[0]! + clamped1100[1]!).toBeCloseTo(100, 2);

    // resizeDockSplit respects containerSpanPx when supplied.
    const pairArc = createPresetWorkspaceLayout("pair", { directoryMode: "arc-drawer" });
    const resized = resizeDockSplit(pairArc, "dock-split-root", [5, 95], 1000);
    if (resized.root.type === "split") {
      expect(resized.root.sizes).toEqual([18, 82]);
    }
  });
});

describe("workspaceLayout computeGroupToneMap", () => {
  it("assigns tone-1 to session-directory, tone-0 to primary session, and avoids adjacent collisions across all V2 presets", () => {
    const presets: readonly WorkspaceLayoutPresetId[] = [
      "underdir",
      "standard",
      "drawer",
      "focus",
      "pair",
      "wall",
    ];
    for (const preset of presets) {
      const state = createPresetWorkspaceLayout(preset);
      const tones = computeGroupToneMap(state.root, state.panels, state.activeGroupId);

      const dirGroup = findGroupContainingPanel(state.root, WORKSPACE_SESSION_DIRECTORY_PANEL_ID);
      if (dirGroup) {
        expect(tones[dirGroup.id]).toBe(1);
      }
      expect(tones[state.activeGroupId]).toBe(0);
      assertNoAdjacentToneCollisions(state.root, tones);

      // Also works deterministically when invoked with root alone.
      const tonesFromRootOnly = computeGroupToneMap(state.root);
      if (dirGroup) {
        expect(tonesFromRootOnly[dirGroup.id]).toBe(1);
      }
      assertNoAdjacentToneCollisions(state.root, tonesFromRootOnly);
    }
  });
});

describe("workspaceLayout V2 drag priority and Alt+pointerdown exclusions", () => {
  const arenaRect = { left: 0, top: 40, width: 1200, height: 800 };
  const wideGroupRect = { left: 260, top: 40, width: 600, height: 800 };
  const narrowGroupRect = { left: 260, top: 40, width: 300, height: 800 };

  it("enforces Priority 1 plain-text pass-through over all dock and composer zones", () => {
    expect(
      resolveV2DragDisposition({
        mimeTypes: ["text/plain"],
        clientX: 4,
        clientY: 10,
        arenaRect,
        insideComposerDropZone: true,
        targetGroupId: "g1",
        targetGroupRect: wideGroupRect,
      }),
    ).toEqual({ kind: "passthrough-plain-text" });
  });

  it("enforces Priority 2 V2 object composer drop precedence inside composer zone", () => {
    expect(
      resolveV2DragDisposition({
        mimeTypes: [V2_OBJECT_DRAG_MIME, "text/plain"],
        clientX: 4,
        clientY: 10,
        arenaRect,
        insideComposerDropZone: true,
        targetGroupId: "g1",
        targetGroupRect: wideGroupRect,
      }),
    ).toEqual({ kind: "composer-object-drop" });
  });

  it("resolves all 5 spatial dock zones outside composer drop zone with narrow horizontal fallback", () => {
    // 1. Float tear-off above arena top - 12px.
    expect(
      resolveV2DragDisposition({
        mimeTypes: [DOCK_PANEL_DRAG_MIME],
        clientX: 400,
        clientY: 20,
        arenaRect,
        targetGroupId: "g1",
        targetGroupRect: wideGroupRect,
      }),
    ).toEqual({ kind: "spatial-dock", zone: "float" });

    // 2. 14px root perimeter band.
    expect(
      resolveV2DragDisposition({
        mimeTypes: [V2_OBJECT_DRAG_MIME],
        clientX: 500,
        clientY: 830,
        arenaRect,
        insideComposerDropZone: false,
        targetGroupId: "g1",
        targetGroupRect: wideGroupRect,
      }),
    ).toEqual({ kind: "spatial-dock", zone: "root-perimeter", side: "bottom" });

    // 3. Local 4-way split (<= 25% edge) on wide pane.
    expect(
      resolveV2DragDisposition({
        mimeTypes: [DOCK_PANEL_DRAG_MIME],
        clientX: 260 + 60, // rx = 0.10 <= 0.25
        clientY: 440,
        arenaRect,
        targetGroupId: "g1",
        targetGroupRect: wideGroupRect,
      }),
    ).toEqual({ kind: "spatial-dock", zone: "local-split", groupId: "g1", position: "left" });

    // 3b. Horizontal split on pane narrower than 2 * 180px falls back to center-hinge.
    expect(
      resolveV2DragDisposition({
        mimeTypes: [DOCK_PANEL_DRAG_MIME],
        clientX: 260 + 30, // rx = 0.10, width 300 < 360
        clientY: 440,
        arenaRect,
        targetGroupId: "g-narrow",
        targetGroupRect: narrowGroupRect,
      }),
    ).toEqual({
      kind: "spatial-dock",
      zone: "center-hinge",
      groupId: "g-narrow",
      position: "center",
    });

    // 3c. Vertical split on narrow pane is still allowed.
    expect(
      resolveV2DragDisposition({
        mimeTypes: [DOCK_PANEL_DRAG_MIME],
        clientX: 260 + 150,
        clientY: 40 + 80, // ry = 0.10
        arenaRect,
        targetGroupId: "g-narrow",
        targetGroupRect: narrowGroupRect,
      }),
    ).toEqual({
      kind: "spatial-dock",
      zone: "local-split",
      groupId: "g-narrow",
      position: "top",
    });

    // 4. Center hinge (> 25% interior).
    expect(
      resolveV2DragDisposition({
        mimeTypes: [DOCK_PANEL_DRAG_MIME],
        clientX: 260 + 300,
        clientY: 440,
        arenaRect,
        targetGroupId: "g1",
        targetGroupRect: wideGroupRect,
      }),
    ).toEqual({
      kind: "spatial-dock",
      zone: "center-hinge",
      groupId: "g1",
      position: "center",
    });
  });

  it("restricts Alt+pointerdown body drags to non-interactive areas with no text selection or scrollbar", () => {
    expect(
      isAllowedAltBodyDragStart({
        altKey: true,
        button: 0,
        hasNonEmptyTextSelection: false,
        insideInteractiveControl: false,
        onScrollbar: false,
      }),
    ).toBe(true);

    expect(
      isAllowedAltBodyDragStart({
        altKey: false,
        button: 0,
        hasNonEmptyTextSelection: false,
        insideInteractiveControl: false,
      }),
    ).toBe(false);

    expect(
      isAllowedAltBodyDragStart({
        altKey: true,
        button: 2,
        hasNonEmptyTextSelection: false,
        insideInteractiveControl: false,
      }),
    ).toBe(false);

    expect(
      isAllowedAltBodyDragStart({
        altKey: true,
        button: 0,
        hasNonEmptyTextSelection: true,
        insideInteractiveControl: false,
      }),
    ).toBe(false);

    expect(
      isAllowedAltBodyDragStart({
        altKey: true,
        button: 0,
        hasNonEmptyTextSelection: false,
        insideInteractiveControl: true,
      }),
    ).toBe(false);

    expect(
      isAllowedAltBodyDragStart({
        altKey: true,
        button: 0,
        hasNonEmptyTextSelection: false,
        insideInteractiveControl: false,
        onScrollbar: true,
      }),
    ).toBe(false);

    expect(isInteractiveAltDragTagOrRole("INPUT")).toBe(true);
    expect(isInteractiveAltDragTagOrRole("textarea")).toBe(true);
    expect(isInteractiveAltDragTagOrRole("select")).toBe(true);
    expect(isInteractiveAltDragTagOrRole("button")).toBe(true);
    expect(isInteractiveAltDragTagOrRole("a")).toBe(true);
    expect(isInteractiveAltDragTagOrRole("div", "textbox")).toBe(true);
    expect(isInteractiveAltDragTagOrRole("div", "menuitem")).toBe(true);
    expect(isInteractiveAltDragTagOrRole("div", "tab")).toBe(true);
    expect(isInteractiveAltDragTagOrRole("div", "slider")).toBe(true);
    expect(isInteractiveAltDragTagOrRole("div", "option")).toBe(true);
    expect(isInteractiveAltDragTagOrRole("div", null, true)).toBe(true);
    expect(isInteractiveAltDragTagOrRole("div", null, false)).toBe(false);
    expect(isInteractiveAltDragTagOrRole("section")).toBe(false);
  });
});

describe("workspaceLayout last-remaining-pane and Side Chat exit guard", () => {
  it("blocks closing the sole remaining primary panel even when session-directory is docked", () => {
    const primary = createSessionDockPanel({ environmentId: "local", threadId: "t-primary" });
    let state = createPresetWorkspaceLayout("focus", { sessions: [primary] });
    state = setDirectoryMode(state, "docked");

    expect(canCloseDockPanel(state, primary.id)).toEqual({
      allowed: false,
      mode: "blocked-last-primary",
    });
    expect(closeOrRestoreLastDockPanel(state, primary.id)).toBe(state);
    expect(closeDockPanel(state, primary.id)).toBe(state);

    // Once a second primary/content panel is opened, parking is allowed.
    const second = createSessionDockPanel({ environmentId: "local", threadId: "t-second" });
    const withSecond = openOrFocusDockPanel(state, second, { position: "right" });
    expect(canCloseDockPanel(withSecond, second.id)).toEqual({
      allowed: true,
      mode: "park",
    });
    const parked = closeOrRestoreLastDockPanel(withSecond, second.id);
    expect(findGroupContainingPanel(parked.root, second.id)).toBeNull();
    expect(findGroupContainingPanel(parked.root, primary.id)).not.toBeNull();
  });

  it("allows closing a sole remaining Side Chat and restores parentThreadId in-place", () => {
    const sideChat = createSessionDockPanel({
      environmentId: "local",
      threadId: "t-side",
      parentThreadId: "t-parent",
      isSideChat: true,
      title: "Side Chat",
    });
    const state: WorkspaceDockLayoutState = createPresetWorkspaceLayout("focus", {
      sessions: [sideChat],
    });

    expect(canCloseDockPanel(state, sideChat.id)).toEqual({
      allowed: true,
      mode: "restore-parent",
      fallbackParentThreadId: "t-parent",
      fallbackEnvironmentId: "local",
    });

    const restored = closeOrRestoreLastDockPanel(state, sideChat.id);
    const parentPanelId = createSessionPanelId("local", "t-parent");
    expect(findGroupContainingPanel(restored.root, sideChat.id)).toBeNull();
    expect(findGroupContainingPanel(restored.root, parentPanelId)).not.toBeNull();
    expect(restored.panels[parentPanelId]).toMatchObject({
      kind: "session",
      environmentId: "local",
      threadId: "t-parent",
    });
  });

  it("restores a clean draft panel when the sole remaining Side Chat has no parentThreadId", () => {
    const orphanSideChat = createDockPanelDescriptor({
      id: "session:draft:side-1",
      kind: "session",
      draftId: "side-1",
      isSideChat: true,
      closable: true,
    });
    const state = createPresetWorkspaceLayout("focus", { sessions: [orphanSideChat] });

    expect(canCloseDockPanel(state, orphanSideChat.id)).toEqual({
      allowed: true,
      mode: "restore-parent",
    });

    const customDraft = createSessionDockPanel({ draftId: "clean-recovery" });
    const restored = closeOrRestoreLastDockPanel(state, orphanSideChat.id, () => customDraft);
    expect(findGroupContainingPanel(restored.root, orphanSideChat.id)).toBeNull();
    expect(findGroupContainingPanel(restored.root, customDraft.id)).not.toBeNull();
  });

  it("insertOrMoveDockPanelAtZone opens unopened panels in local-split, center-hinge, root-perimeter, and float zones", () => {
    const base = createPresetWorkspaceLayout("focus", {
      directoryMode: "arc-drawer",
      sessions: [
        createSessionDockPanel({
          environmentId: "env-1",
          threadId: "thread-1",
          title: "Primary",
        }),
      ],
    });
    const baseGroupId = listDockGroups(base.root)[0]!.id;

    // 1. Unopened session thread dropped on local-split right opens & splits it.
    const unopenedThread = createSessionDockPanel({
      environmentId: "env-1",
      threadId: "thread-2",
      title: "Unopened Thread",
    });
    const afterSplit = insertOrMoveDockPanelAtZone(base, unopenedThread, {
      zone: "local-split",
      groupId: baseGroupId,
      position: "right",
    });
    expect(afterSplit.panels[unopenedThread.id]).toEqual(unopenedThread);
    expect(listDockGroups(afterSplit.root)).toHaveLength(2);
    expect(findGroupContainingPanel(afterSplit.root, unopenedThread.id)).not.toBeNull();

    // 2. Unopened edit-file diff dropped on center-hinge merges into target group as active tab.
    const diffPanel = createDockPanelDescriptor({
      kind: "diff",
      targetId: "apps/web/src/index.ts",
      title: "index.ts",
    });
    const afterCenter = insertOrMoveDockPanelAtZone(afterSplit, diffPanel, {
      zone: "center-hinge",
      groupId: baseGroupId,
      position: "center",
    });
    expect(afterCenter.panels[diffPanel.id]).toEqual(diffPanel);
    const mergedGroup = findGroupContainingPanel(afterCenter.root, diffPanel.id);
    expect(mergedGroup?.id).toBe(baseGroupId);
    expect(mergedGroup?.activePanelId).toBe(diffPanel.id);

    // 3. Unopened session thread dropped on root-perimeter left wraps root tree.
    const perimeterThread = createSessionDockPanel({
      environmentId: "env-1",
      threadId: "thread-3",
      title: "Perimeter Thread",
    });
    const afterPerimeter = insertOrMoveDockPanelAtZone(base, perimeterThread, {
      zone: "root-perimeter",
      side: "left",
    });
    expect(afterPerimeter.root.type).toBe("split");
    expect(afterPerimeter.panels[perimeterThread.id]).toEqual(perimeterThread);

    // 4. Unopened session thread dropped directly on float zone creates a floating window.
    const floatingThread = createSessionDockPanel({
      environmentId: "env-1",
      threadId: "thread-4",
      title: "Floating Thread",
    });
    const afterFloat = insertOrMoveDockPanelAtZone(base, floatingThread, {
      zone: "float",
      rect: { x: 120, y: 90 },
      arena: { width: 1000, height: 600 },
    });
    expect(afterFloat.floats).toHaveLength(1);
    expect(afterFloat.floats[0]?.tabs[0]).toEqual(floatingThread);
  });
});

describe("pinnedQuickCommands builtin preservation and capacity", () => {
  it("preserves builtinKey and empty stored label on icon-only edits, and clears it on label edits", () => {
    const state = createDefaultPinnedQuickCommandsState();
    const newThread = state.commands.find((entry) => entry.builtinKey === "builtin.new-thread")!;
    expect(newThread).toBeDefined();

    const iconEdited = updatePinnedQuickCommand(state, newThread.id, {
      label: "New thread",
      preserveBuiltinKey: true,
      kind: newThread.kind,
      actionId: newThread.actionId,
      icon: "zap",
      pinned: newThread.pinned,
      description: newThread.description,
    });
    const afterIcon = iconEdited.commands.find((entry) => entry.id === newThread.id)!;
    expect(afterIcon.builtinKey).toBe("builtin.new-thread");
    expect(afterIcon.label).toBe("");
    expect(afterIcon.icon).toBe("zap");

    const labelEdited = updatePinnedQuickCommand(iconEdited, newThread.id, {
      label: "Start fresh",
      kind: afterIcon.kind,
      actionId: afterIcon.actionId,
      icon: afterIcon.icon,
      pinned: afterIcon.pinned,
      description: afterIcon.description,
    });
    const afterLabel = labelEdited.commands.find((entry) => entry.id === newThread.id)!;
    expect(afterLabel.builtinKey).toBeUndefined();
    expect(afterLabel.label).toBe("Start fresh");
  });

  it("refuses additions beyond the maximum command limit", () => {
    let state = createDefaultPinnedQuickCommandsState();
    while (state.commands.length < PINNED_QUICK_COMMANDS_MAX_COUNT) {
      state = addPinnedQuickCommand(state, {
        label: `Cmd ${state.commands.length}`,
        kind: "prompt",
        payload: "hello",
        icon: "zap",
        pinned: false,
      });
    }
    const rejected = addPinnedQuickCommand(state, {
      label: "Overflow",
      kind: "prompt",
      payload: "world",
      icon: "zap",
      pinned: false,
    });
    expect(rejected).toBe(state);
    expect(rejected.commands).toHaveLength(PINNED_QUICK_COMMANDS_MAX_COUNT);
  });
});
