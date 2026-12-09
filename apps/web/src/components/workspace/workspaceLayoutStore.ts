import {
  activateDockPanel,
  activateFloatingPanel,
  closeDockPanel,
  closeFloatingPanel,
  closeOrRestoreLastDockPanel,
  createDefaultWorkspaceLayout,
  createDockPanelDescriptor,
  createPresetWorkspaceLayout,
  decodePersistedWorkspaceLayout,
  dockFloatingGroupToTree,
  dockPanelToRootPerimeter,
  focusDockGroup,
  focusFloatingGroup,
  insertOrMoveDockPanelAtZone,
  LEGACY_WORKSPACE_DOCK_LAYOUT_STORAGE_KEY,
  moveDockPanel,
  moveFloatingGroup,
  openOrFocusDockPanel,
  resetWorkspaceLayout,
  resizeDockSplit,
  resizeFloatingGroup,
  setDirectoryMode,
  setQuickCommandsBarVisible,
  setShowSinglePaneHeader,
  splitDockGroup,
  tearOffPanelToFloat,
  toggleDirectoryMode,
  toggleMaximizeDockGroup,
  WORKSPACE_DOCK_LAYOUT_STORAGE_KEY,
  WORKSPACE_DOCK_LAYOUT_VERSION,
  type DockArenaBounds,
  type DockDirectoryMode,
  type DockDropPosition,
  type DockPanelDescriptor,
  type DockPanelKind,
  type DockPerimeterSide,
  type DockRect,
  type DockSpatialDropTarget,
  type DockSplitDirection,
  type WorkspaceDockLayoutState,
  type WorkspaceLayoutPresetId,
} from "@cobyte/client-runtime/state/workspace-layout";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage, type StateStorage } from "~/lib/storage";

export type OpenDockPanelInput =
  | DockPanelDescriptor
  | {
      readonly id?: string | undefined;
      readonly kind: DockPanelKind;
      readonly pluginId?: string | undefined;
      readonly targetId?: string | undefined;
      readonly diffItemId?: string | undefined;
      readonly diffRevision?: string | undefined;
      readonly title?: string | undefined;
      readonly environmentId?: string | undefined;
      readonly threadId?: string | undefined;
      readonly parentThreadId?: string | undefined;
      readonly isSideChat?: boolean | undefined;
      readonly draftId?: string | undefined;
      readonly closable?: boolean | undefined;
    };

interface WorkspaceLayoutStoreState {
  layout: WorkspaceDockLayoutState;
  openPanel: (
    panel: OpenDockPanelInput,
    target?: {
      readonly groupId?: string | undefined;
      readonly position?: DockDropPosition | undefined;
    },
  ) => void;
  closePanel: (panelId: string) => void;
  closeOrRestoreLastPanel: (
    panelId: string,
    createFallbackDraftPanel?: (() => DockPanelDescriptor) | undefined,
  ) => void;
  activatePanel: (groupId: string, panelId: string) => void;
  focusGroup: (groupId: string) => void;
  splitGroup: (groupId: string, direction: DockSplitDirection, panel: OpenDockPanelInput) => void;
  movePanel: (
    sourcePanelId: string,
    targetGroupId: string,
    position: DockDropPosition,
    targetTabIndex?: number,
  ) => void;
  resizeSplit: (
    splitId: string,
    sizes: readonly number[],
    containerSpanPx?: number | undefined,
    minSpanPx?: number | undefined,
  ) => void;
  tearOffPanelToFloat: (
    panelId: string,
    rect?: Partial<DockRect> | undefined,
    arena?: DockArenaBounds | undefined,
  ) => void;
  dockFloatingGroupToTree: (
    floatId: string,
    targetGroupId: string,
    position: DockDropPosition,
    targetTabIndex?: number,
  ) => void;
  dockPanelToRootPerimeter: (
    panelId: string,
    side: DockPerimeterSide,
    ratioPct?: number | undefined,
    descriptor?: DockPanelDescriptor | undefined,
  ) => void;
  insertOrMovePanelAtZone: (panel: OpenDockPanelInput, target: DockSpatialDropTarget) => void;
  moveFloatingGroup: (
    floatId: string,
    x: number,
    y: number,
    arena?: DockArenaBounds | undefined,
  ) => void;
  resizeFloatingGroup: (
    floatId: string,
    rect: Partial<DockRect>,
    arena?: DockArenaBounds | undefined,
  ) => void;
  focusFloatingGroup: (floatId: string) => void;
  activateFloatingPanel: (floatId: string, panelId: string) => void;
  closeFloatingPanel: (floatId: string, panelId: string) => void;
  setDirectoryMode: (mode: DockDirectoryMode) => void;
  toggleDirectoryMode: () => void;
  toggleMaximizeGroup: (groupId: string) => void;
  applyPreset: (
    preset: WorkspaceLayoutPresetId,
    options?: {
      readonly directoryMode?: DockDirectoryMode | undefined;
      readonly sessions?: readonly DockPanelDescriptor[] | undefined;
    },
  ) => void;
  setQuickCommandsBarVisible: (visible: boolean) => void;
  setShowSinglePaneHeader: (show: boolean) => void;
  resetLayout: () => void;
}

function resolveBrowserStorage(): StateStorage {
  return resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined);
}

/**
 * Migrates V1 persisted dock layouts (`cobyte:workspace-dock-layout:v1`) into V2
 * on first read when the V2 key is absent, without deleting or mutating V1 storage.
 */
function resolveWorkspaceLayoutStorage(): StateStorage {
  const base = resolveBrowserStorage();
  return {
    getItem: (name) => {
      const current = base.getItem(name);
      if (current !== null || name !== WORKSPACE_DOCK_LAYOUT_STORAGE_KEY) {
        return current;
      }
      const legacy = base.getItem(LEGACY_WORKSPACE_DOCK_LAYOUT_STORAGE_KEY);
      if (typeof legacy !== "string" || legacy.length === 0) {
        return null;
      }
      try {
        const parsed = JSON.parse(legacy) as {
          readonly state?: { readonly layout?: unknown } | undefined;
          readonly layout?: unknown;
        };
        const rawLayout = parsed?.state?.layout ?? parsed?.layout ?? parsed;
        const migrated = decodePersistedWorkspaceLayout(rawLayout);
        const serialized = JSON.stringify({
          state: { layout: migrated },
          version: WORKSPACE_DOCK_LAYOUT_VERSION,
        });
        base.setItem(WORKSPACE_DOCK_LAYOUT_STORAGE_KEY, serialized);
        return serialized;
      } catch {
        return null;
      }
    },
    setItem: (name, value) => base.setItem(name, value),
    removeItem: (name) => base.removeItem(name),
  };
}

export const useWorkspaceLayoutStore = create<WorkspaceLayoutStoreState>()(
  persist(
    (set) => ({
      layout: createDefaultWorkspaceLayout(),
      openPanel: (panel, target) =>
        set((state) => {
          const descriptor = createDockPanelDescriptor(panel);
          const next = openOrFocusDockPanel(state.layout, descriptor, target);
          return next === state.layout ? state : { layout: next };
        }),
      closePanel: (panelId) =>
        set((state) => {
          const next = closeDockPanel(state.layout, panelId);
          return next === state.layout ? state : { layout: next };
        }),
      closeOrRestoreLastPanel: (panelId, createFallbackDraftPanel) =>
        set((state) => {
          const next = closeOrRestoreLastDockPanel(state.layout, panelId, createFallbackDraftPanel);
          return next === state.layout ? state : { layout: next };
        }),
      activatePanel: (groupId, panelId) =>
        set((state) => {
          const next = activateDockPanel(state.layout, groupId, panelId);
          return next === state.layout ? state : { layout: next };
        }),
      focusGroup: (groupId) =>
        set((state) => {
          const next = focusDockGroup(state.layout, groupId);
          return next === state.layout ? state : { layout: next };
        }),
      splitGroup: (groupId, direction, panel) =>
        set((state) => {
          const descriptor = createDockPanelDescriptor(panel);
          const next = splitDockGroup(state.layout, groupId, direction, descriptor);
          return next === state.layout ? state : { layout: next };
        }),
      movePanel: (sourcePanelId, targetGroupId, position, targetTabIndex) =>
        set((state) => {
          const next = moveDockPanel(
            state.layout,
            sourcePanelId,
            targetGroupId,
            position,
            targetTabIndex,
          );
          return next === state.layout ? state : { layout: next };
        }),
      resizeSplit: (splitId, sizes, containerSpanPx, minSpanPx) =>
        set((state) => {
          const next = resizeDockSplit(state.layout, splitId, sizes, containerSpanPx, minSpanPx);
          return next === state.layout ? state : { layout: next };
        }),
      tearOffPanelToFloat: (panelId, rect, arena) =>
        set((state) => {
          const next = tearOffPanelToFloat(state.layout, panelId, rect, arena);
          return next === state.layout ? state : { layout: next };
        }),
      dockFloatingGroupToTree: (floatId, targetGroupId, position, targetTabIndex) =>
        set((state) => {
          const next = dockFloatingGroupToTree(
            state.layout,
            floatId,
            targetGroupId,
            position,
            targetTabIndex,
          );
          return next === state.layout ? state : { layout: next };
        }),
      dockPanelToRootPerimeter: (panelId, side, ratioPct, descriptor) =>
        set((state) => {
          const next = dockPanelToRootPerimeter(state.layout, panelId, side, ratioPct, descriptor);
          return next === state.layout ? state : { layout: next };
        }),
      insertOrMovePanelAtZone: (panel, target) =>
        set((state) => {
          const descriptor = createDockPanelDescriptor(panel);
          const next = insertOrMoveDockPanelAtZone(state.layout, descriptor, target);
          return next === state.layout ? state : { layout: next };
        }),
      moveFloatingGroup: (floatId, x, y, arena) =>
        set((state) => {
          const next = moveFloatingGroup(state.layout, floatId, x, y, arena);
          return next === state.layout ? state : { layout: next };
        }),
      resizeFloatingGroup: (floatId, rect, arena) =>
        set((state) => {
          const next = resizeFloatingGroup(state.layout, floatId, rect, arena);
          return next === state.layout ? state : { layout: next };
        }),
      focusFloatingGroup: (floatId) =>
        set((state) => {
          const next = focusFloatingGroup(state.layout, floatId);
          return next === state.layout ? state : { layout: next };
        }),
      activateFloatingPanel: (floatId, panelId) =>
        set((state) => {
          const next = activateFloatingPanel(state.layout, floatId, panelId);
          return next === state.layout ? state : { layout: next };
        }),
      closeFloatingPanel: (floatId, panelId) =>
        set((state) => {
          const next = closeFloatingPanel(state.layout, floatId, panelId);
          return next === state.layout ? state : { layout: next };
        }),
      setDirectoryMode: (mode) =>
        set((state) => {
          const next = setDirectoryMode(state.layout, mode);
          return next === state.layout ? state : { layout: next };
        }),
      toggleDirectoryMode: () =>
        set((state) => {
          const next = toggleDirectoryMode(state.layout);
          return next === state.layout ? state : { layout: next };
        }),
      toggleMaximizeGroup: (groupId) =>
        set((state) => {
          const next = toggleMaximizeDockGroup(state.layout, groupId);
          return next === state.layout ? state : { layout: next };
        }),
      applyPreset: (preset, options) =>
        set((state) => ({
          layout: createPresetWorkspaceLayout(preset, {
            quickCommandsBarVisible: state.layout.quickCommandsBarVisible,
            showSinglePaneHeader: state.layout.showSinglePaneHeader,
            directoryMode: options?.directoryMode,
            sessions: options?.sessions,
          }),
        })),
      setQuickCommandsBarVisible: (visible) =>
        set((state) => {
          const next = setQuickCommandsBarVisible(state.layout, visible);
          return next === state.layout ? state : { layout: next };
        }),
      setShowSinglePaneHeader: (show) =>
        set((state) => {
          const next = setShowSinglePaneHeader(state.layout, show);
          return next === state.layout ? state : { layout: next };
        }),
      resetLayout: () =>
        set((state) => ({
          layout: resetWorkspaceLayout(state.layout),
        })),
    }),
    {
      name: WORKSPACE_DOCK_LAYOUT_STORAGE_KEY,
      version: WORKSPACE_DOCK_LAYOUT_VERSION,
      storage: createJSONStorage(resolveWorkspaceLayoutStorage),
      partialize: (state) => ({ layout: state.layout }),
      merge: (persisted, current) => ({
        ...current,
        layout: decodePersistedWorkspaceLayout(
          (persisted as { readonly layout?: unknown } | undefined)?.layout,
        ),
      }),
    },
  ),
);

const WORKSPACE_SCRATCHPAD_STORAGE_KEY = "cobyte:workspace-scratchpad:v1";

interface WorkspaceScratchpadStoreState {
  content: string;
  setContent: (content: string) => void;
  clear: () => void;
}

export const useWorkspaceScratchpadStore = create<WorkspaceScratchpadStoreState>()(
  persist(
    (set) => ({
      content: "",
      setContent: (content) => set({ content }),
      clear: () => set({ content: "" }),
    }),
    {
      name: WORKSPACE_SCRATCHPAD_STORAGE_KEY,
      version: 1,
      storage: createJSONStorage(resolveBrowserStorage),
      partialize: (state) => ({ content: state.content }),
      merge: (persisted, current) => {
        const rawContent = (persisted as { readonly content?: unknown } | undefined)?.content;
        return {
          ...current,
          content: typeof rawContent === "string" ? rawContent : current.content,
        };
      },
    },
  ),
);
