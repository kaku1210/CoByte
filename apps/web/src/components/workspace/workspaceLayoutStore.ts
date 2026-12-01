import {
  activateDockPanel,
  closeDockPanel,
  createDefaultWorkspaceLayout,
  createDockPanelDescriptor,
  createPresetWorkspaceLayout,
  decodePersistedWorkspaceLayout,
  focusDockGroup,
  moveDockPanel,
  openOrFocusDockPanel,
  resetWorkspaceLayout,
  resizeDockSplit,
  setQuickCommandsBarVisible,
  setShowSinglePaneHeader,
  splitDockGroup,
  toggleMaximizeDockGroup,
  WORKSPACE_DOCK_LAYOUT_STORAGE_KEY,
  WORKSPACE_DOCK_LAYOUT_VERSION,
  type DockDropPosition,
  type DockPanelDescriptor,
  type DockPanelKind,
  type DockSplitDirection,
  type WorkspaceDockLayoutState,
  type WorkspaceLayoutPresetId,
} from "@cobyte/client-runtime/state/workspace-layout";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage } from "~/lib/storage";

interface WorkspaceLayoutStoreState {
  layout: WorkspaceDockLayoutState;
  openPanel: (
    panel:
      | DockPanelDescriptor
      | {
          readonly id?: string | undefined;
          readonly kind: DockPanelKind;
          readonly pluginId?: string | undefined;
          readonly title?: string | undefined;
          readonly closable?: boolean | undefined;
        },
    target?: {
      readonly groupId?: string | undefined;
      readonly position?: DockDropPosition | undefined;
    },
  ) => void;
  closePanel: (panelId: string) => void;
  activatePanel: (groupId: string, panelId: string) => void;
  focusGroup: (groupId: string) => void;
  splitGroup: (
    groupId: string,
    direction: DockSplitDirection,
    panel: {
      readonly id?: string | undefined;
      readonly kind: DockPanelKind;
      readonly pluginId?: string | undefined;
      readonly title?: string | undefined;
    },
  ) => void;
  movePanel: (
    sourcePanelId: string,
    targetGroupId: string,
    position: DockDropPosition,
    targetTabIndex?: number,
  ) => void;
  resizeSplit: (splitId: string, sizes: readonly number[]) => void;
  toggleMaximizeGroup: (groupId: string) => void;
  applyPreset: (preset: WorkspaceLayoutPresetId) => void;
  setQuickCommandsBarVisible: (visible: boolean) => void;
  setShowSinglePaneHeader: (show: boolean) => void;
  resetLayout: () => void;
}

function resolveBrowserStorage() {
  return resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined);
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
      resizeSplit: (splitId, sizes) =>
        set((state) => {
          const next = resizeDockSplit(state.layout, splitId, sizes);
          return next === state.layout ? state : { layout: next };
        }),
      toggleMaximizeGroup: (groupId) =>
        set((state) => {
          const next = toggleMaximizeDockGroup(state.layout, groupId);
          return next === state.layout ? state : { layout: next };
        }),
      applyPreset: (preset) =>
        set((state) => ({
          layout: createPresetWorkspaceLayout(preset, {
            quickCommandsBarVisible: state.layout.quickCommandsBarVisible,
            showSinglePaneHeader: state.layout.showSinglePaneHeader,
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
      storage: createJSONStorage(resolveBrowserStorage),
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
