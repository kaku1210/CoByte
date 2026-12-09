import { scopeProjectRef, scopeThreadRef } from "@cobyte/client-runtime/environment";
import {
  dockPanelDefaultTitle,
  type DockDirectoryMode,
  type DockPanelDescriptor,
  type DockPanelKind,
  type WorkspaceLayoutPresetId,
} from "@cobyte/client-runtime/state/workspace-layout";
import {
  AuthTerminalOperateScope,
  EnvironmentId,
  ThreadId,
  TurnItemId,
  type ScopedThreadRef,
} from "@cobyte/contracts";
import { projectScriptCwd, projectScriptRuntimeEnv } from "@cobyte/shared/projectScripts";
import { resolveTerminalSessionLabel } from "@cobyte/shared/terminalLabelsCopy";
import { useAtomValue } from "@effect/atom-react";
import * as Schema from "effect/Schema";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { TYPOGRAPHY_ADVANCED_STORAGE_KEY } from "~/appearanceFonts";
import { V2AuxPanelHeader } from "~/components/chat/v2/V2AuxPanelHeader";
import DiffPanel from "~/components/DiffPanel";
import FileBrowserPanel from "~/components/files/FileBrowserPanel";
import FilePreviewPanel from "~/components/files/FilePreviewPanel";
import { PreviewPanel } from "~/components/preview/PreviewPanel";
import { V2SettingsSurface } from "~/components/settings/v2/V2SettingsSurface";
import { useThreadTerminalActions } from "~/components/terminal/useThreadTerminalActions";
import { ThreadRouteView } from "~/components/ThreadRouteView";
import { Button } from "~/components/ui/button";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { updateClientSettings, useClientSettings } from "~/hooks/useSettings";
import { focusTerminal } from "~/lib/terminalFocus";
import { ensureLocalApi } from "~/localApi";
import { useThreadPreviewState } from "~/previewStateStore";
import { useProject, useQuietThreadShell } from "~/state/entities";
import { primaryServerKeybindingsAtom, serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { terminalEnvironment } from "~/state/terminal";
import { useKnownTerminalSessions } from "~/state/terminalSessions";
import { useAtomCommand } from "~/state/use-atom-command";
import { TerminalViewport } from "~/terminal/TerminalViewport";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "~/terminalUiStateStore";
import type { ThreadRouteTarget } from "~/threadRoutes";
import { DockPanelKindIcon } from "./quickCommandIcons";
import { V2SessionDirectory } from "./V2SessionDirectory";
import { useWorkspaceLayoutStore } from "./workspaceLayoutStore";

export function V2SessionDirectoryPane({
  directoryMode,
  onToggleDirectoryMode,
  onOpenPanel,
  onApplyPreset,
}: {
  readonly directoryMode: DockDirectoryMode;
  readonly onToggleDirectoryMode: () => void;
  readonly onOpenPanel: (kind: Exclude<DockPanelKind, "workspace-main">) => void;
  readonly onApplyPreset: (preset: WorkspaceLayoutPresetId) => void;
}) {
  return (
    <div
      data-v2-panel-kind="session-directory"
      className="flex h-full min-h-0 flex-col overflow-hidden"
    >
      <V2SessionDirectory
        directoryMode={directoryMode}
        onToggleDirectoryMode={onToggleDirectoryMode}
        onOpenPanel={onOpenPanel}
        onApplyPreset={onApplyPreset}
      />
    </div>
  );
}

function useResolvedThreadContext(target: ThreadRouteTarget) {
  const draftSession = useComposerDraftStore((store) =>
    target.kind === "draft" ? store.getDraftSession(target.draftId) : null,
  );
  const threadRef: ScopedThreadRef | null =
    target.kind === "server"
      ? target.threadRef
      : draftSession
        ? scopeThreadRef(draftSession.environmentId, draftSession.threadId)
        : null;
  const serverThread = useQuietThreadShell(threadRef);
  const draftThread = useComposerDraftStore((store) =>
    threadRef ? store.getDraftThreadByRef(threadRef) : null,
  );
  const projectRef = serverThread
    ? scopeProjectRef(serverThread.environmentId, serverThread.projectId)
    : draftThread
      ? scopeProjectRef(draftThread.environmentId, draftThread.projectId)
      : draftSession
        ? scopeProjectRef(draftSession.environmentId, draftSession.projectId)
        : null;
  const project = useProject(projectRef);
  const worktreePath =
    serverThread?.worktreePath ?? draftThread?.worktreePath ?? draftSession?.worktreePath ?? null;
  const cwd = project
    ? projectScriptCwd({ project: { cwd: project.workspaceRoot }, worktreePath })
    : null;
  const runtimeEnv = project
    ? projectScriptRuntimeEnv({ project: { cwd: project.workspaceRoot }, worktreePath })
    : undefined;
  const composerDraftTarget: ScopedThreadRef | DraftId | null =
    target.kind === "server" ? target.threadRef : target.draftId;

  return {
    threadRef,
    project,
    worktreePath,
    cwd,
    runtimeEnv,
    composerDraftTarget,
  };
}

function V2TerminalAuxPane({
  panel,
  target,
  isActive,
  isDocked,
  onToggleFloat,
  onPark,
}: {
  readonly panel: DockPanelDescriptor;
  readonly target: ThreadRouteTarget;
  readonly isActive: boolean;
  readonly isDocked: boolean;
  readonly onToggleFloat?: (() => void) | undefined;
  readonly onPark: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { threadRef, project, worktreePath, cwd, runtimeEnv } = useResolvedThreadContext(target);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const canOperateTerminal = useEnvironmentScope(
    threadRef?.environmentId ?? null,
    AuthTerminalOperateScope,
  );
  const [advancedTypography] = useLocalStorage(
    TYPOGRAPHY_ADVANCED_STORAGE_KEY,
    false,
    Schema.Boolean,
  );
  const terminalUiState = useTerminalUiStateStore((state) =>
    selectThreadTerminalUiState(state.terminalUiStateByThreadKey, threadRef),
  );
  const storeNewTerminal = useTerminalUiStateStore((state) => state.newTerminal);
  const storeSetActiveTerminal = useTerminalUiStateStore((state) => state.setActiveTerminal);
  const storeCloseTerminal = useTerminalUiStateStore((state) => state.closeTerminal);
  const terminalActions = useThreadTerminalActions(threadRef);
  const clearTerminalCommand = useAtomCommand(terminalEnvironment.clear, { reportFailure: false });
  const knownSessions = useKnownTerminalSessions({
    environmentId: threadRef?.environmentId ?? null,
    threadId: threadRef?.threadId ?? null,
  });

  const knownIds = (knownSessions ?? []).map((entry) => entry.target.terminalId);
  const terminalIds =
    terminalUiState.terminalIds.length > 0 ? terminalUiState.terminalIds : knownIds;
  const activeTerminalId = terminalIds.includes(terminalUiState.activeTerminalId)
    ? terminalUiState.activeTerminalId
    : (terminalIds[0] ?? "");

  const labelById = new Map<string, string>();
  for (const session of knownSessions ?? []) {
    labelById.set(
      session.target.terminalId,
      resolveTerminalSessionLabel(session.target.terminalId, session.state.summary, messages),
    );
  }
  const shellTabs = terminalIds.map((id, index) => ({
    id,
    label: labelById.get(id) ?? gt("Shell {index}", { index: index + 1 }),
  }));

  const handleNewShell = () => {
    if (!threadRef || !cwd) return;
    const launched = terminalActions.launchTerminal({
      place: (terminalId) => storeNewTerminal(threadRef, terminalId),
      location: { cwd, worktreePath },
    });
    if (!launched) return;
    if (isActive) focusTerminal(threadRef, launched.terminalId);
    void launched.result;
  };

  const handleSwitchShell = (terminalId: string) => {
    if (!threadRef) return;
    storeSetActiveTerminal(threadRef, terminalId);
    if (isActive) focusTerminal(threadRef, terminalId);
  };

  const handleClearTerminal = () => {
    if (!threadRef || !activeTerminalId || !canOperateTerminal) return;
    void clearTerminalCommand({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, terminalId: activeTerminalId },
    });
  };

  return (
    <div
      data-v2-panel-kind="terminal"
      data-v2-panel-id={panel.id}
      className="flex h-full min-h-0 w-full flex-col overflow-hidden"
    >
      <V2AuxPanelHeader
        kind="terminal"
        shellTabs={shellTabs}
        activeShellId={activeTerminalId}
        onSwitchShell={handleSwitchShell}
        onNewShell={threadRef && cwd && canOperateTerminal ? handleNewShell : undefined}
        onClearTerminal={activeTerminalId ? handleClearTerminal : undefined}
        diffViewMode="split"
        onToggleDiffViewMode={() => undefined}
        isDocked={isDocked}
        onToggleFloat={onToggleFloat}
        onPark={onPark}
      />
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {threadRef && project && cwd && activeTerminalId ? (
          <TerminalViewport
            advancedTypography={advancedTypography}
            threadRef={threadRef}
            threadId={threadRef.threadId}
            terminalId={activeTerminalId}
            terminalLabel={labelById.get(activeTerminalId) ?? gt("Terminal")}
            cwd={cwd}
            worktreePath={worktreePath}
            {...(runtimeEnv ? { runtimeEnv } : {})}
            onSessionExited={() => {
              terminalActions.closeTerminalSession(activeTerminalId);
              storeCloseTerminal(threadRef, activeTerminalId);
            }}
            visible={isActive}
            keybindings={keybindings}
          />
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-xs text-muted-foreground">
            <p>
              <T>No active terminal shell in this thread yet.</T>
            </p>
            {threadRef && cwd && canOperateTerminal ? (
              <Button size="xs" variant="outline" onClick={handleNewShell}>
                <T>New shell</T>
              </Button>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}

function V2DiffAuxPane({
  panel,
  target,
  isActive,
  isDocked,
  onToggleFloat,
  onPark,
}: {
  readonly panel: DockPanelDescriptor;
  readonly target: ThreadRouteTarget;
  readonly isActive: boolean;
  readonly isDocked: boolean;
  readonly onToggleFloat?: (() => void) | undefined;
  readonly onPark: () => void;
}) {
  const { composerDraftTarget, threadRef } = useResolvedThreadContext(target);
  const diffLayout = useClientSettings((settings) => settings.diffLayout);
  const diffViewMode: "split" | "unified" = diffLayout === "stacked" ? "unified" : "split";

  const boundThreadRef =
    panel.environmentId && panel.threadId
      ? scopeThreadRef(EnvironmentId.make(panel.environmentId), ThreadId.make(panel.threadId))
      : null;
  const effectiveThreadId =
    boundThreadRef?.threadId ??
    (panel.threadId ? ThreadId.make(panel.threadId) : (threadRef?.threadId ?? null));
  const boundFilePath = panel.targetId?.trim() || null;
  const boundToolDiff =
    panel.diffItemId && effectiveThreadId
      ? {
          threadId: effectiveThreadId,
          itemId: TurnItemId.make(panel.diffItemId),
          revision: panel.diffRevision ?? null,
          filePath: boundFilePath,
        }
      : null;
  const effectiveComposerDraftTarget = boundThreadRef ?? composerDraftTarget;

  return (
    <div
      data-v2-panel-kind="diff"
      data-v2-panel-id={panel.id}
      data-v2-diff-thread-id={boundThreadRef?.threadId}
      data-v2-diff-file={boundFilePath ?? undefined}
      className="flex h-full min-h-0 w-full flex-col overflow-hidden"
    >
      <V2AuxPanelHeader
        kind="diff"
        diffViewMode={diffViewMode}
        onToggleDiffViewMode={() =>
          updateClientSettings({
            diffLayout: diffViewMode === "split" ? "stacked" : "split",
          })
        }
        isDocked={isDocked}
        onToggleFloat={onToggleFloat}
        onPark={onPark}
      />
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {effectiveComposerDraftTarget ? (
          <DiffPanel
            mode="embedded"
            composerDraftTarget={effectiveComposerDraftTarget}
            boundThreadRef={boundThreadRef}
            boundToolDiff={boundToolDiff}
            boundFilePath={boundFilePath}
            workspaceMutationId={null}
            visible={isActive}
          />
        ) : (
          <div className="flex flex-1 items-center justify-center p-6 text-center text-xs text-muted-foreground">
            <T>Open a thread to inspect workspace changes.</T>
          </div>
        )}
      </div>
    </div>
  );
}

function V2PreviewAuxPane({
  panel,
  target,
  isActive,
  isDocked,
  onToggleFloat,
  onPark,
}: {
  readonly panel: DockPanelDescriptor;
  readonly target: ThreadRouteTarget;
  readonly isActive: boolean;
  readonly isDocked: boolean;
  readonly onToggleFloat?: (() => void) | undefined;
  readonly onPark: () => void;
}) {
  const { threadRef } = useResolvedThreadContext(target);
  const previewState = useThreadPreviewState(threadRef);
  const activeTabId = previewState.activeTabId;
  const activeSession = activeTabId ? previewState.sessions[activeTabId] : previewState.snapshot;
  const activeOverlay = activeTabId
    ? previewState.desktopByTabId[activeTabId]
    : previewState.desktopOverlay;
  const activeNavStatus = activeSession?.navStatus;
  const previewUrl = activeNavStatus && "url" in activeNavStatus ? activeNavStatus.url : undefined;

  return (
    <div
      data-v2-panel-kind="preview"
      data-v2-panel-id={panel.id}
      className="flex h-full min-h-0 w-full flex-col overflow-hidden"
    >
      <V2AuxPanelHeader
        kind="preview"
        {...(previewUrl ? { previewUrl } : {})}
        canBack={activeOverlay?.canGoBack ?? false}
        canForward={activeOverlay?.canGoForward ?? false}
        onOpenExternal={(url) => {
          void ensureLocalApi()
            .shell.openExternal(url)
            .catch(() => undefined);
        }}
        diffViewMode="split"
        onToggleDiffViewMode={() => undefined}
        isDocked={isDocked}
        onToggleFloat={onToggleFloat}
        onPark={onPark}
      />
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {threadRef ? (
          <PreviewPanel mode="inline" threadRef={threadRef} visible={isActive} />
        ) : (
          <div className="flex flex-1 items-center justify-center p-6 text-center text-xs text-muted-foreground">
            <T>Open a thread to launch an embedded preview.</T>
          </div>
        )}
      </div>
    </div>
  );
}

function V2FilesAuxPane({
  panel,
  target,
  isActive,
}: {
  readonly panel: DockPanelDescriptor;
  readonly target: ThreadRouteTarget;
  readonly isActive: boolean;
}) {
  const { threadRef, project, cwd, composerDraftTarget } = useResolvedThreadContext(target);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const serverConfig = useAtomValue(
    serverEnvironment.configValueAtom(threadRef?.environmentId ?? null),
  );
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [folderTrail, setFolderTrail] = useState<string | undefined>(undefined);
  const [revealRequestId, setRevealRequestId] = useState(0);
  const [selectedFilePending, setSelectedFilePending] = useState(false);

  if (!threadRef || !project || !cwd || !composerDraftTarget) {
    return (
      <div
        data-v2-panel-kind="files"
        data-v2-panel-id={panel.id}
        className="flex h-full min-h-0 flex-col items-center justify-center p-6 text-center text-xs text-muted-foreground"
      >
        <T>Open a thread to browse project files.</T>
      </div>
    );
  }

  return (
    <div
      data-v2-panel-kind="files"
      data-v2-panel-id={panel.id}
      className="flex h-full min-h-0 w-full flex-col overflow-hidden"
    >
      {selectedPath !== null ? (
        <FilePreviewPanel
          environmentId={threadRef.environmentId}
          cwd={cwd}
          projectName={project.title}
          projectId={project.id}
          relativePath={selectedPath}
          threadRef={threadRef}
          composerDraftTarget={composerDraftTarget}
          keybindings={keybindings}
          availableEditors={serverConfig?.availableEditors ?? []}
          openInShortcutEnabled={isActive}
          revealLine={null}
          revealRequestId={revealRequestId}
          onOpenFile={(nextPath) => {
            setSelectedPath(nextPath);
            setRevealRequestId((count) => count + 1);
          }}
          onNavigateFolder={(nextPath, nextTrail) => {
            setSelectedPath(nextPath.length > 0 ? nextPath : null);
            setFolderTrail(nextTrail);
          }}
          folderTrail={folderTrail}
          onPendingChange={(_path, pending) => setSelectedFilePending(pending)}
          selectedFilePending={selectedFilePending}
          workspaceMutationId={null}
        />
      ) : (
        <FileBrowserPanel
          environmentId={threadRef.environmentId}
          cwd={cwd}
          projectName={project.title}
          selectedPath={selectedPath}
          selectedPathRevealId={revealRequestId}
          onOpenFile={(nextPath) => {
            setSelectedPath(nextPath);
            setRevealRequestId((count) => count + 1);
          }}
          workspaceMutationId={null}
        />
      )}
    </div>
  );
}

function resolveSessionPanelTarget(
  panel: DockPanelDescriptor,
  fallbackTarget: ThreadRouteTarget,
): ThreadRouteTarget {
  if (panel.environmentId && panel.threadId) {
    return {
      kind: "server",
      threadRef: scopeThreadRef(
        EnvironmentId.make(panel.environmentId),
        ThreadId.make(panel.threadId),
      ),
    };
  }
  if (panel.draftId) {
    return {
      kind: "draft",
      draftId: DraftId.make(panel.draftId),
    };
  }
  return fallbackTarget;
}

function V2SessionPaneHost({
  panel,
  fallbackTarget,
  isActive,
}: {
  readonly panel: DockPanelDescriptor;
  readonly fallbackTarget: ThreadRouteTarget;
  readonly isActive: boolean;
}) {
  const sessionTarget = resolveSessionPanelTarget(panel, fallbackTarget);
  return (
    <div
      data-v2-panel-kind="session"
      data-v2-panel-id={panel.id}
      className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
    >
      <ThreadRouteView
        key={panel.id}
        target={sessionTarget}
        background={!isActive}
        embeddedInDockShell
      />
    </div>
  );
}

export function V2EqualCitizenPaneHost({
  panel,
  target,
  isActive = true,
  isFloating = false,
  onOpenPanel,
  onClosePanel,
  onToggleFloat,
}: {
  readonly panel: DockPanelDescriptor;
  readonly target: ThreadRouteTarget;
  readonly isActive?: boolean;
  readonly isFloating?: boolean;
  readonly onOpenPanel: (kind: Exclude<DockPanelKind, "workspace-main">) => void;
  readonly onClosePanel?: ((panelId: string) => void) | undefined;
  readonly onToggleFloat?: (() => void) | undefined;
}) {
  const messages = useMessages();
  const storeClosePanel = useWorkspaceLayoutStore((state) => state.closePanel);
  const parkPanel = () => {
    if (onClosePanel) onClosePanel(panel.id);
    else storeClosePanel(panel.id);
  };

  if (panel.kind === "settings") {
    return (
      <div
        data-v2-panel-kind="settings"
        data-v2-panel-id={panel.id}
        className="flex h-full min-h-0 w-full flex-col overflow-hidden"
      >
        <V2SettingsSurface mode="split" onClose={parkPanel} className="h-full min-h-0" />
      </div>
    );
  }

  if (panel.kind === "session") {
    return <V2SessionPaneHost panel={panel} fallbackTarget={target} isActive={isActive} />;
  }

  if (panel.kind === "terminal") {
    return (
      <V2TerminalAuxPane
        panel={panel}
        target={target}
        isActive={isActive}
        isDocked={!isFloating}
        onToggleFloat={onToggleFloat}
        onPark={parkPanel}
      />
    );
  }

  if (panel.kind === "diff") {
    return (
      <V2DiffAuxPane
        panel={panel}
        target={target}
        isActive={isActive}
        isDocked={!isFloating}
        onToggleFloat={onToggleFloat}
        onPark={parkPanel}
      />
    );
  }

  if (panel.kind === "preview") {
    return (
      <V2PreviewAuxPane
        panel={panel}
        target={target}
        isActive={isActive}
        isDocked={!isFloating}
        onToggleFloat={onToggleFloat}
        onPark={parkPanel}
      />
    );
  }

  if (panel.kind === "files") {
    return <V2FilesAuxPane panel={panel} target={target} isActive={isActive} />;
  }

  const title = panel.title ?? dockPanelDefaultTitle(panel.kind, messages);
  return (
    <div
      data-v2-panel-kind={panel.kind}
      data-v2-panel-id={panel.id}
      className="flex h-full min-h-0 flex-col items-center justify-center gap-3 p-6 text-center"
    >
      <div className="flex size-10 items-center justify-center rounded-lg bg-muted/40 text-muted-foreground">
        <DockPanelKindIcon kind={panel.kind} className="size-5" />
      </div>
      <div className="flex max-w-xs flex-col gap-1">
        <h3 className="text-sm font-medium text-foreground">{title}</h3>
      </div>
      <Button size="xs" variant="outline" onClick={() => onOpenPanel("session-directory")}>
        <T>Open session directory</T>
      </Button>
    </div>
  );
}
