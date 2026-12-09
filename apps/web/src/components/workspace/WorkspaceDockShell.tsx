// cobyte-idea-sync:cobyte-web-ui-v2 -- Phase 1 V2 UnifiedDockTree + portal host cutover with atomic ui-slots-v01 dockPanel seam anchor
import {
  scopedProjectKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@cobyte/client-runtime/environment";
import {
  createSessionDockPanel,
  dockPanelDefaultTitle,
  type DockPanelDescriptor,
  type DockPanelKind,
} from "@cobyte/client-runtime/state/workspace-layout";
import {
  AuthOrchestrationOperateScope,
  EnvironmentId,
  PRIMARY_LOCAL_ENVIRONMENT_ID,
  ProjectId,
  ThreadId,
} from "@cobyte/contracts";
import { useRouter } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { PuzzleIcon } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { readLastUsedProjectKey, resolveDefaultProjectRef } from "~/hooks/useHandleNewThread";
import { observeResize } from "~/lib/observeResize";
import { newDraftId, newThreadId } from "~/lib/utils";
import { executeV2SideChatClose } from "~/lib/v2SideChatLifecycle";
import { readProjects, readThreadShell } from "~/state/entities";
import { readEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams, type ThreadRouteTarget } from "~/threadRoutes";
import { DEFAULT_RUNTIME_MODE } from "~/types";
import { useUiStateStore } from "~/uiStateStore";
import {
  clearActivePluginDockPanel,
  openCoByteModal,
  usePluginSlotState,
} from "../plugin/PluginSlotStore";
// end-cobyte-idea-sync:cobyte-web-ui-v2
import { PluginDockPanelHost } from "../plugin/PluginUiSlots"; // cobyte-seam-import:ui-slots-v01
// cobyte-idea-sync:cobyte-web-ui-v2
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
import { V2EqualCitizenPaneHost, V2SessionDirectoryPane } from "./V2DockPanelHosts";
import { WorkspaceInspectorPane } from "./WorkspaceInspectorPane";
import { useWorkspaceLayoutStore } from "./workspaceLayoutStore";
import { WorkspaceScratchpadPane } from "./WorkspaceScratchpadPane";

function PluginDockPaneContent({ visible }: { readonly visible: boolean }) {
  const { activeDockPluginId, activeDockTree } = usePluginSlotState();
  // end-cobyte-idea-sync:cobyte-web-ui-v2
  // cobyte-seam:ui-slots-v01
  if (activeDockPluginId && activeDockTree) {
    return <PluginDockPanelHost visible={visible} variant="dockview" />;
  }
  // end-cobyte-seam:ui-slots-v01
  // cobyte-idea-sync:cobyte-web-ui-v2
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
 * CoByte V2 workspace dock shell combining the optical equal-citizen portal host,
 * the migrated `ui-slots-v01` `dockPanel` plugin host, and quick commands controls.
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
  const router = useRouter();
  const layout = useWorkspaceLayoutStore((store) => store.layout);
  const openPanel = useWorkspaceLayoutStore((store) => store.openPanel);
  const closePanel = useWorkspaceLayoutStore((store) => store.closePanel);
  const activatePanel = useWorkspaceLayoutStore((store) => store.activatePanel);
  const focusGroup = useWorkspaceLayoutStore((store) => store.focusGroup);
  const splitGroup = useWorkspaceLayoutStore((store) => store.splitGroup);
  const movePanel = useWorkspaceLayoutStore((store) => store.movePanel);
  const resizeSplit = useWorkspaceLayoutStore((store) => store.resizeSplit);
  const tearOffPanelToFloat = useWorkspaceLayoutStore((store) => store.tearOffPanelToFloat);
  const dockFloatingGroupToTree = useWorkspaceLayoutStore((store) => store.dockFloatingGroupToTree);
  const dockPanelToRootPerimeter = useWorkspaceLayoutStore(
    (store) => store.dockPanelToRootPerimeter,
  );
  const insertOrMovePanelAtZone = useWorkspaceLayoutStore((store) => store.insertOrMovePanelAtZone);
  const moveFloatingGroup = useWorkspaceLayoutStore((store) => store.moveFloatingGroup);
  const resizeFloatingGroup = useWorkspaceLayoutStore((store) => store.resizeFloatingGroup);
  const focusFloatingGroup = useWorkspaceLayoutStore((store) => store.focusFloatingGroup);
  const activateFloatingPanel = useWorkspaceLayoutStore((store) => store.activateFloatingPanel);
  const closeFloatingPanel = useWorkspaceLayoutStore((store) => store.closeFloatingPanel);
  const setDirectoryMode = useWorkspaceLayoutStore((store) => store.setDirectoryMode);
  const toggleDirectoryMode = useWorkspaceLayoutStore((store) => store.toggleDirectoryMode);
  const toggleMaximizeGroup = useWorkspaceLayoutStore((store) => store.toggleMaximizeGroup);
  const applyPreset = useWorkspaceLayoutStore((store) => store.applyPreset);
  const setQuickCommandsBarVisible = useWorkspaceLayoutStore(
    (store) => store.setQuickCommandsBarVisible,
  );
  const setShowSinglePaneHeader = useWorkspaceLayoutStore((store) => store.setShowSinglePaneHeader);
  const resetLayout = useWorkspaceLayoutStore((store) => store.resetLayout);
  const deleteThreadCommand = useAtomCommand(threadEnvironment.delete, { reportFailure: false });

  const { activeDockPluginId, activeDockTree } = usePluginSlotState();
  const lastAutoOpenedDockRef = useRef<{
    readonly pluginId: string | null;
    readonly tree: unknown;
  }>({ pluginId: null, tree: null });

  const [dialogOpen, setDialogOpen] = useState(false);
  const [dialogMode, setDialogMode] = useState<PinnedQuickCommandDialogMode>({ kind: "manage" });
  const executeQuickCommand = useQuickCommandExecutor(target);

  const hasDockedDirectory = Object.values(layout.panels).some(
    (panel) => panel.kind === "session-directory",
  );
  const hasFloatingDirectory = layout.floats.some((floatGroup) =>
    floatGroup.tabs.some((tab) => tab.kind === "session-directory"),
  );

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- ensures the docked V2 Session Directory (tone-1) is mounted on initial workspace load when directoryMode is docked
  useEffect(() => {
    if (layout.directoryMode === "docked" && !hasDockedDirectory && !hasFloatingDirectory) {
      useWorkspaceLayoutStore.getState().setDirectoryMode("docked");
    }
  }, [hasDockedDirectory, hasFloatingDirectory, layout.directoryMode]);

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- automatically reveals the plugin-dock pane when a plugin or MCP UI control pushes a new dockPanel payload into PluginSlotStore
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

  const createAddressableFallbackDraftPanel = (
    preferredEnvironmentId: EnvironmentId | null,
    preferredProjectId: ProjectId | null,
  ): DockPanelDescriptor => {
    const projects = readProjects();
    const targetShell = target.kind === "server" ? readThreadShell(target.threadRef) : null;
    const targetDraftSession =
      target.kind === "draft"
        ? useComposerDraftStore.getState().getDraftSession(target.draftId)
        : null;
    const fallbackProjectRef =
      (preferredEnvironmentId && preferredProjectId
        ? scopeProjectRef(preferredEnvironmentId, preferredProjectId)
        : null) ??
      (targetShell ? scopeProjectRef(targetShell.environmentId, targetShell.projectId) : null) ??
      (targetDraftSession
        ? scopeProjectRef(targetDraftSession.environmentId, targetDraftSession.projectId)
        : null) ??
      resolveDefaultProjectRef(
        projects,
        useUiStateStore.getState().projectOrder,
        readLastUsedProjectKey(),
      ) ??
      (projects[0] ? scopeProjectRef(projects[0].environmentId, projects[0].id) : null) ??
      scopeProjectRef(
        preferredEnvironmentId ?? EnvironmentId.make(PRIMARY_LOCAL_ENVIRONMENT_ID),
        ProjectId.make("default"),
      );

    const draftId = newDraftId();
    const draftThreadId = newThreadId();
    const draftStore = useComposerDraftStore.getState();
    draftStore.setLogicalProjectDraftThreadId(
      scopedProjectKey(fallbackProjectRef),
      fallbackProjectRef,
      draftId,
      {
        threadId: draftThreadId,
        createdAt: new Date().toISOString(),
        branch: null,
        worktreePath: null,
        envMode: "local",
        startFromOrigin: false,
        runtimeMode: DEFAULT_RUNTIME_MODE,
      },
    );
    draftStore.applyStickyState(draftId);
    return createSessionDockPanel({
      draftId,
      environmentId: fallbackProjectRef.environmentId,
      title: gt("New Session"),
    });
  };

  const closeSideChatPanel = (panelId: string, panel: DockPanelDescriptor) => {
    const envId = panel.environmentId ? EnvironmentId.make(panel.environmentId) : null;
    const threadId = panel.threadId ? ThreadId.make(panel.threadId) : null;
    const parentThreadId = panel.parentThreadId ? ThreadId.make(panel.parentThreadId) : null;
    const shell = envId && threadId ? readThreadShell(scopeThreadRef(envId, threadId)) : null;
    const parentThreadExists =
      envId && parentThreadId
        ? readThreadShell(scopeThreadRef(envId, parentThreadId)) !== null
        : undefined;
    const canOperateOrchestration =
      envId !== null && readEnvironmentScope(envId, AuthOrchestrationOperateScope);
    const hasMessagesOrRuns =
      shell !== null &&
      (shell.latestUserMessageAt !== null ||
        (shell.runtime !== null && shell.runtime.status !== "idle"));

    void executeV2SideChatClose(
      {
        panelId,
        layout: useWorkspaceLayoutStore.getState().layout,
        environmentId: panel.environmentId,
        threadId: panel.threadId,
        parentThreadId: panel.parentThreadId,
        isSideChat: Boolean(panel.isSideChat),
        canOperateOrchestration,
        hasMessagesOrRuns,
        parentThreadExists,
        createFallbackDraftPanel: () =>
          createAddressableFallbackDraftPanel(envId, shell?.projectId ?? null),
      },
      {
        applyLayout: (nextLayout) => useWorkspaceLayoutStore.setState({ layout: nextLayout }),
        onNavigateToRestoredTarget: (restored) => {
          if (restored.kind === "parent") {
            void router.navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(
                scopeThreadRef(
                  EnvironmentId.make(restored.environmentId),
                  ThreadId.make(restored.threadId),
                ),
              ),
              replace: true,
            });
            return;
          }
          void router.navigate({
            to: "/draft/$draftId",
            params: { draftId: restored.draftId },
            replace: true,
          });
        },
        discardLocalDraft: () => {
          if (panel.draftId) {
            useComposerDraftStore.getState().clearDraftThread(DraftId.make(panel.draftId));
          }
        },
        deleteThread: async (request) => {
          await deleteThreadCommand({
            environmentId: EnvironmentId.make(request.environmentId),
            input: {
              threadId: ThreadId.make(request.input.threadId),
              onlyIfUnused: request.input.onlyIfUnused,
            },
          });
        },
      },
    );
  };

  const handleClosePanel = (panelId: string) => {
    const panel =
      layout.panels[panelId] ??
      layout.floats.flatMap((entry) => entry.tabs).find((tab) => tab.id === panelId);
    if (panel?.kind === "session-directory") {
      setDirectoryMode("arc-drawer");
      return;
    }
    if (panel?.kind === "plugin-dock" && activeDockPluginId !== null) {
      clearActivePluginDockPanel();
    }
    if (panel?.kind === "session" && (panel.isSideChat || panel.parentThreadId)) {
      closeSideChatPanel(panelId, panel);
      return;
    }
    closePanel(panelId);
  };

  const handleCloseFloatingPanel = (floatId: string, panelId: string) => {
    const floatGroup = layout.floats.find((entry) => entry.id === floatId);
    const panel = floatGroup?.tabs.find((tab) => tab.id === panelId);
    if (panel?.kind === "plugin-dock" && activeDockPluginId !== null) {
      clearActivePluginDockPanel();
    }
    if (panel?.kind === "session" && (panel.isSideChat || panel.parentThreadId)) {
      closeSideChatPanel(panelId, panel);
      return;
    }
    closeFloatingPanel(floatId, panelId);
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
    tearOffPanelToFloat,
    dockFloatingGroupToTree,
    dockPanelToRootPerimeter,
    insertOrMovePanelAtZone,
    moveFloatingGroup,
    resizeFloatingGroup,
    focusFloatingGroup,
    activateFloatingPanel,
    closeFloatingPanel: handleCloseFloatingPanel,
    setDirectoryMode,
    toggleDirectoryMode,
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
    const floatingGroup = layout.floats.find((entry) =>
      entry.tabs.some((tab) => tab.id === context.panel.id),
    );
    const isFloating = floatingGroup !== undefined;
    const handleToggleFloat = () => {
      if (floatingGroup) {
        dockFloatingGroupToTree(floatingGroup.id, layout.activeGroupId, "right");
      } else {
        tearOffPanelToFloat(context.panel.id);
      }
    };

    switch (context.panel.kind) {
      case "workspace-main":
        return (
          <MeasuredMainPane>
            {renderMain ? renderMain({ isActive: context.isActive }) : children}
          </MeasuredMainPane>
        );
      case "session":
        return (
          <MeasuredMainPane>
            <V2EqualCitizenPaneHost
              panel={context.panel}
              target={target}
              isActive={context.isActive && !background}
              isFloating={isFloating}
              onOpenPanel={(kind) => openPanel({ kind }, { position: "right" })}
              onClosePanel={handleClosePanel}
              onToggleFloat={handleToggleFloat}
            />
          </MeasuredMainPane>
        );
      case "session-directory":
        return (
          <V2SessionDirectoryPane
            directoryMode={layout.directoryMode}
            onToggleDirectoryMode={toggleDirectoryMode}
            onOpenPanel={(kind) => openPanel({ kind }, { position: "right" })}
            onApplyPreset={applyPreset}
          />
        );
      case "terminal":
      case "diff":
      case "preview":
      case "files":
      case "settings":
        return (
          <V2EqualCitizenPaneHost
            panel={context.panel}
            target={target}
            isActive={context.isActive && !background}
            isFloating={isFloating}
            onOpenPanel={(kind) => openPanel({ kind }, { position: "right" })}
            onClosePanel={handleClosePanel}
            onToggleFloat={handleToggleFloat}
          />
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

  const isDesktop = typeof window !== "undefined" && Boolean(window.desktopBridge);
  const shellFullBleed = !isDesktop || layout.maximizedGroupId !== null;

  return (
    <div
      className="flex h-dvh min-h-0 min-w-0 flex-1 flex-col overflow-hidden overscroll-y-none"
      inert={background}
    >
      <div
        className={
          isDesktop
            ? "v2-dock-shell flex min-h-0 flex-1 flex-col"
            : "v2-dock-shell v2-dock-shell-web flex min-h-0 flex-1 flex-col"
        }
        data-maximized={shellFullBleed ? "true" : undefined}
      >
        <DockviewAdapter
          layout={layout}
          api={dockApi}
          renderPanel={renderPanel}
          renderArcDrawer={() => (
            <V2SessionDirectoryPane
              directoryMode={layout.directoryMode}
              onToggleDirectoryMode={toggleDirectoryMode}
              onOpenPanel={(kind) => openPanel({ kind }, { position: "right" })}
              onApplyPreset={applyPreset}
            />
          )}
          resolvePanelTitle={resolvePanelTitle}
          reserveTrafficLightInset={!hasDockedDirectory}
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
      </div>

      <PinnedQuickCommandDialog
        open={dialogOpen}
        mode={dialogMode}
        onOpenChange={setDialogOpen}
        onModeChange={setDialogMode}
        onRunCommand={executeQuickCommand}
      />
    </div>
  );
}
// end-cobyte-idea-sync:cobyte-web-ui-v2
