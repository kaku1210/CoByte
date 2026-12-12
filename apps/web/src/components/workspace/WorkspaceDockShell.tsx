import {
  dockPanelDefaultTitle,
  type DockPanelDescriptor,
  type DockPanelKind,
} from "@cobyte/client-runtime/state/workspace-layout";
import { T, useGT, useMessages } from "gt-react";
import { PuzzleIcon } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import { SidebarInset } from "~/components/ui/sidebar";
import { toastManager } from "~/components/ui/toast";
import { observeResize } from "~/lib/observeResize";
import type { ThreadRouteTarget } from "~/threadRoutes";
import {
  clearActivePluginDockPanel,
  openCoByteModal,
  usePluginSlotState,
} from "../plugin/PluginSlotStore";
import { PluginDockPanelHost } from "../plugin/PluginUiSlots";
import { DockMainPaneWidthContext } from "./activeChatActionsBridge";
import {
  DockviewAdapter,
  type DockviewAdapterApi,
  type DockviewPanelRenderContext,
} from "./DockviewAdapter";
import {
  PinnedQuickCommandDialog,
  type PinnedQuickCommandDialogMode,
} from "./PinnedQuickCommandDialog";
import { PinnedQuickCommandsBar } from "./PinnedQuickCommandsBar";
import { QuickCommandsDockPane } from "./QuickCommandsDockPane";
import { useQuickCommandExecutor } from "./useQuickCommandExecutor";
import { WorkspaceInspectorPane } from "./WorkspaceInspectorPane";
import { useWorkspaceLayoutStore } from "./workspaceLayoutStore";
import { WorkspaceScratchpadPane } from "./WorkspaceScratchpadPane";

function PluginDockPaneContent({ visible }: { readonly visible: boolean }) {
  const { activeDockPluginId, activeDockTree } = usePluginSlotState();
  if (activeDockPluginId && activeDockTree) {
    return <PluginDockPanelHost visible={visible} variant="dockview" />;
  }
  return (
    <div
      data-cobyte-slot="dockPanel"
      data-cobyte-dock-host="dockview"
      className="flex h-full min-h-0 flex-col items-center justify-center gap-3 p-6 text-center"
    >
      <div className="flex size-10 items-center justify-center rounded-lg border border-border bg-muted/40 text-muted-foreground">
        <PuzzleIcon className="size-5" />
      </div>
      <div className="flex max-w-xs flex-col gap-1">
        <h3 className="text-sm font-medium text-foreground">
          <T>Plugin Dock Ready</T>
        </h3>
        <p className="text-xs text-muted-foreground">
          <T>
            Plugin panels opened by CoByte plugins or MCP UI controls appear here and can be dragged
            to any split edge.
          </T>
        </p>
      </div>
      <Button size="xs" variant="outline" onClick={() => openCoByteModal("plugins", "chat")}>
        <T>Open CoByte Control Center</T>
      </Button>
    </div>
  );
}

function MeasuredMainPane({ children }: { readonly children: ReactNode }) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [paneWidth, setPaneWidth] = useState<number | null>(null);

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- tracks the docked main chat pane width via ResizeObserver so narrow splits automatically use sheet presentation for right panels
  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    const update = () => {
      const width = Math.round(element.getBoundingClientRect().width);
      if (width > 0) {
        setPaneWidth((prev) => (prev === width ? prev : width));
      }
    };
    update();
    return observeResize(element, update);
  }, []);

  return (
    <div ref={containerRef} className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <DockMainPaneWidthContext value={paneWidth}>{children}</DockMainPaneWidthContext>
    </div>
  );
}

/**
 * Track-3 compiled workspace shell combining the Dockview multi-pane adapter,
 * the reused `dockPanel` plugin container, and the Pinned Quick Commands strip.
 */
export function WorkspaceDockShell({
  target,
  background = false,
  renderMain,
  children,
}: {
  readonly target: ThreadRouteTarget;
  readonly background?: boolean;
  readonly renderMain?: (context: { readonly isActive: boolean }) => ReactNode;
  readonly children?: ReactNode;
}) {
  const gt = useGT();
  const messages = useMessages();
  const layout = useWorkspaceLayoutStore((store) => store.layout);
  const openPanel = useWorkspaceLayoutStore((store) => store.openPanel);
  const closePanel = useWorkspaceLayoutStore((store) => store.closePanel);
  const activatePanel = useWorkspaceLayoutStore((store) => store.activatePanel);
  const focusGroup = useWorkspaceLayoutStore((store) => store.focusGroup);
  const splitGroup = useWorkspaceLayoutStore((store) => store.splitGroup);
  const movePanel = useWorkspaceLayoutStore((store) => store.movePanel);
  const resizeSplit = useWorkspaceLayoutStore((store) => store.resizeSplit);
  const toggleMaximizeGroup = useWorkspaceLayoutStore((store) => store.toggleMaximizeGroup);
  const applyPreset = useWorkspaceLayoutStore((store) => store.applyPreset);
  const setQuickCommandsBarVisible = useWorkspaceLayoutStore(
    (store) => store.setQuickCommandsBarVisible,
  );
  const setShowSinglePaneHeader = useWorkspaceLayoutStore((store) => store.setShowSinglePaneHeader);
  const resetLayout = useWorkspaceLayoutStore((store) => store.resetLayout);

  const { activeDockPluginId, activeDockTree } = usePluginSlotState();
  const lastAutoOpenedDockRef = useRef<{
    readonly pluginId: string | null;
    readonly tree: unknown;
  }>({ pluginId: null, tree: null });

  const [dialogOpen, setDialogOpen] = useState(false);
  const [dialogMode, setDialogMode] = useState<PinnedQuickCommandDialogMode>({ kind: "manage" });
  const executeQuickCommand = useQuickCommandExecutor(target);

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- automatically reveals the Dockview plugin-dock pane when a plugin or MCP UI control pushes a new dockPanel payload into PluginSlotStore
  useEffect(() => {
    if (!activeDockPluginId || !activeDockTree) {
      lastAutoOpenedDockRef.current = { pluginId: null, tree: null };
      return;
    }
    if (
      lastAutoOpenedDockRef.current.pluginId === activeDockPluginId &&
      lastAutoOpenedDockRef.current.tree === activeDockTree
    ) {
      return;
    }
    lastAutoOpenedDockRef.current = { pluginId: activeDockPluginId, tree: activeDockTree };
    useWorkspaceLayoutStore
      .getState()
      .openPanel(
        { id: "plugin-dock", kind: "plugin-dock", pluginId: activeDockPluginId },
        { position: "right" },
      );
  }, [activeDockPluginId, activeDockTree]);

  const handleClosePanel = (panelId: string) => {
    const panel = layout.panels[panelId];
    if (panel?.kind === "plugin-dock" && activeDockPluginId !== null) {
      clearActivePluginDockPanel();
    }
    closePanel(panelId);
  };

  const handleResetLayout = () => {
    resetLayout();
    toastManager.add({
      type: "success",
      title: gt("Workspace layout reset to default"),
    });
  };

  const pickNextSplitKind = (): Exclude<DockPanelKind, "workspace-main"> => {
    const ids = new Set(Object.keys(layout.panels));
    if (!ids.has("plugin-dock")) return "plugin-dock";
    if (!ids.has("workspace-scratchpad")) return "workspace-scratchpad";
    if (!ids.has("quick-commands")) return "quick-commands";
    return "workspace-inspector";
  };

  const dockApi: DockviewAdapterApi = {
    openPanel: (kind, openTarget) => openPanel({ kind }, openTarget),
    closePanel: handleClosePanel,
    activatePanel,
    focusGroup,
    splitGroup: (groupId, direction, kind) => splitGroup(groupId, direction, { kind }),
    movePanel,
    resizeSplit,
    toggleMaximizeGroup,
    applyPreset,
    resetLayout: handleResetLayout,
  };

  const resolvePanelTitle = (panel: DockPanelDescriptor) => {
    if (panel.kind === "plugin-dock" && activeDockPluginId) {
      return activeDockPluginId;
    }
    return panel.title ?? dockPanelDefaultTitle(panel.kind, messages);
  };

  const renderPanel = (context: DockviewPanelRenderContext): ReactNode => {
    switch (context.panel.kind) {
      case "workspace-main":
        return (
          <MeasuredMainPane>
            {renderMain ? renderMain({ isActive: context.isActive }) : children}
          </MeasuredMainPane>
        );
      case "plugin-dock":
        return <PluginDockPaneContent visible={context.isActive && !background} />;
      case "workspace-scratchpad":
        return <WorkspaceScratchpadPane target={target} />;
      case "quick-commands":
        return (
          <QuickCommandsDockPane
            onRunCommand={executeQuickCommand}
            onCreateCommand={() => {
              setDialogMode({ kind: "create" });
              setDialogOpen(true);
            }}
            onEditCommand={(command) => {
              setDialogMode({ kind: "edit", commandId: command.id });
              setDialogOpen(true);
            }}
          />
        );
      case "workspace-inspector":
        return (
          <WorkspaceInspectorPane
            layout={layout}
            onOpenPanel={(kind) => openPanel({ kind }, { position: "right" })}
            onApplyPreset={applyPreset}
            onResetLayout={resetLayout}
            onSetShowSinglePaneHeader={setShowSinglePaneHeader}
            onSetQuickCommandsBarVisible={setQuickCommandsBarVisible}
          />
        );
    }
  };

  return (
    <SidebarInset
      className="h-svh min-h-0 overflow-hidden overscroll-y-none md:h-dvh [&:has([data-chat-composer-minimized])>[data-cobyte-quick-commands-bar]]:hidden"
      inert={background}
    >
      <DockviewAdapter
        layout={layout}
        api={dockApi}
        renderPanel={renderPanel}
        resolvePanelTitle={resolvePanelTitle}
      />

      <PinnedQuickCommandsBar
        layout={layout}
        onRunCommand={executeQuickCommand}
        onOpenManageDialog={() => {
          setDialogMode({ kind: "manage" });
          setDialogOpen(true);
        }}
        onOpenCreateDialog={() => {
          setDialogMode({ kind: "create" });
          setDialogOpen(true);
        }}
        onOpenDockPanel={(kind) => openPanel({ kind }, { position: "right" })}
        onSplitRight={() =>
          splitGroup(layout.activeGroupId, "horizontal", { kind: pickNextSplitKind() })
        }
        onSplitDown={() =>
          splitGroup(layout.activeGroupId, "vertical", { kind: pickNextSplitKind() })
        }
        onApplyPreset={applyPreset}
        onToggleSinglePaneHeader={() => setShowSinglePaneHeader(!layout.showSinglePaneHeader)}
        onResetLayout={handleResetLayout}
        onSetBarVisible={setQuickCommandsBarVisible}
      />

      <PinnedQuickCommandDialog
        open={dialogOpen}
        mode={dialogMode}
        onOpenChange={setDialogOpen}
        onModeChange={setDialogMode}
        onRunCommand={executeQuickCommand}
      />
    </SidebarInset>
  );
}
