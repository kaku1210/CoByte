import { thrownErrorMessage } from "@cobyte/client-runtime/errors";
import {
  parseScopedThreadKey,
  scopeProjectRef,
  scopedThreadKey,
  scopeThreadRef,
} from "@cobyte/client-runtime/environment";
import {
  deriveLogicalProjectKeyFromSettings,
  derivePhysicalProjectKey,
  selectProjectGroupingSettings,
} from "@cobyte/client-runtime/state/project-grouping";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@cobyte/client-runtime/state/runtime";
import {
  threadRuntimeCanArchive,
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
} from "@cobyte/client-runtime/state/models";
import { threadChipCopyTarget } from "@cobyte/client-runtime/thread-reference";
import { canSnooze, effectiveSnoozed } from "@cobyte/client-runtime/state/thread-settled";
import { sortSettledThreads } from "@cobyte/client-runtime/state/thread-sort";
import {
  createDraftSessionPanelId,
  createSessionDockPanel,
  createSessionPanelId,
  DOCK_PANEL_DRAG_MIME,
  findDockGroupById,
  findGroupContainingPanel,
  V2_OBJECT_DRAG_MIME,
  workspaceLayoutPresetLabel,
  type DockDirectoryMode,
  type DockPanelKind,
  type WorkspaceDockLayoutState,
  type WorkspaceLayoutPresetId,
} from "@cobyte/client-runtime/state/workspace-layout";
import {
  AuthOrchestrationOperateScope,
  isListedThreadLineage,
  ProjectId,
  type ContextMenuItem,
  type ContextMenuSource,
  type ScopedThreadRef,
  type ThreadId,
} from "@cobyte/contracts";
import { useRouter } from "@tanstack/react-router";
import { msg, T, useGT, useMessages } from "gt-react";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  BotIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleDotIcon,
  Columns2Icon,
  DiffIcon,
  FolderPlusIcon,
  MessageSquareIcon,
  MonitorIcon,
  PanelLeftCloseIcon,
  PanelLeftOpenIcon,
  PinIcon,
  PlusIcon,
  SearchIcon,
  SettingsIcon,
  TerminalIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import {
  memo,
  useEffect,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";

import { openCommandPalette } from "~/commandPaletteBus";
import { resolveDesktopUpdateButtonAction } from "~/components/desktopUpdate.logic";
import { readIssueListPreferences } from "~/components/issue/issueListPreferences";
import { PullRequestGlyph } from "~/components/pullRequest/pullRequestIcons";
import { readPullRequestListPreferences } from "~/components/pullRequest/pullRequestListPreferences";
import {
  filterSidebarV2VisibleThreads,
  groupSidebarThreadsByProject,
  hasUnseenCompletion,
  resolveSidebarRowStatus,
  resolveThreadLastVisitedAt,
  searchSidebarThreads,
  sidebarFolderExpansionKeys,
  sortPinnedThreadsForSidebar,
  sortThreadsForSidebar,
} from "~/components/Sidebar.logic";
import { pickSnoozePreset, resolveSnoozePresets } from "~/components/Sidebar.snooze";
import { sidebarDeviceProjectScope } from "~/components/sidebar/sidebarDeviceScope";
import { SidebarFolderDrop } from "~/components/sidebar/SidebarFolderDrop";
import { SidebarThreadUndoNotice } from "~/components/sidebar/SidebarThreadUndoNotice";
import { SidebarUpdatePill } from "~/components/sidebar/SidebarUpdatePill";
import { useUpdateEverythingRun } from "~/components/sidebar/updateEverythingRun";
import {
  buildThreadActionMenuItems,
  isThreadTriageAction,
  threadActionRequiresOperate,
  type ThreadActionMenuId,
} from "~/components/threadActionMenu.logic";
import { titleRegenerationToast } from "~/components/threadTitleRegenerationToast";
import {
  Menu,
  MenuCheckboxItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "~/components/ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { contextMenuSourceOf } from "~/contextMenuSource";
import { isElectron } from "~/env";
import { useThreadUndoNotice } from "~/hooks/showThreadUndoNotice";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useHandleNewThread } from "~/hooks/useHandleNewThread";
import { useProjectPin } from "~/hooks/useProjectGroupUpdate";
import { useClientSettings } from "~/hooks/useSettings";
import { useSidebarProjectGroups } from "~/hooks/useSidebarProjectGroups";
import { useStableCallback } from "~/hooks/useStableCallback";
import {
  canMoveThreadToNoProject,
  canTurnThreadIntoProject,
  listMoveThreadInFamilyTargets,
  listMoveThreadToProjectTargets,
  useThreadActions,
} from "~/hooks/useThreadActions";
import { configuredHostedAppUrl } from "~/hostedPairing";
import { m } from "~/i18n/messages";
import { useArchivedThreadSnapshots } from "~/lib/archivedThreadsState";
import { copyThreadReference } from "~/lib/copyThreadReference";
import { isEditableFocused } from "~/lib/editableFocus";
import { cn } from "~/lib/utils";
import {
  clearActiveV2ObjectDragPayload,
  encodeV2ObjectDragPayload,
  setActiveV2ObjectDragPayload,
  type V2ObjectDragPayload,
} from "~/lib/v2ComposerTwoLayerRefs";
import { readLocalApi } from "~/localApi";
import {
  buildPhysicalToLogicalProjectKeyMap,
  buildSidebarProjectPickerEntries,
  getSidebarProjectSettingsKey,
  orderProjectGroupsHierarchically,
  type SidebarProjectSnapshot,
} from "~/sidebarProjectGrouping";
import { useDesktopUpdateState } from "~/state/desktopUpdate";
import {
  readEnvironmentServerConfigLoaded,
  readEnvironmentSupportsAutoSettleOptOut,
  readThreadShell,
  useDelegatedUnderParent,
  useProjects,
  useQuietThreadShells,
} from "~/state/entities";
import {
  useConnectedEnvironmentIds,
  useEnvironmentIdentities,
  useIssuesSupported,
  usePrimaryEnvironmentId,
  usePullRequestsSupported,
} from "~/state/environments";
import { useThreadSearch } from "~/state/queries";
import { readEnvironmentScope } from "~/state/session";
import { useThreadRunningTerminalIds } from "~/state/terminalSessions";
import { threadEnvironment } from "~/state/threads";
import { threadTriagePermitted, useOrchestrationCommand } from "~/state/use-orchestration-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { useThreadSelectionStore } from "~/threadSelectionStore";
import { resolveProjectExpanded, useUiStateStore } from "~/uiStateStore";
import { useWorkspaceLayoutStore } from "./workspaceLayoutStore";

const V2_PRESET_IDS: readonly WorkspaceLayoutPresetId[] = [
  "underdir",
  "standard",
  "drawer",
  "focus",
  "pair",
  "wall",
];

type V2DotTone = "running" | "thinking" | "attention" | "error" | "unread" | "idle";
type V2DirectoryMenuId = "split-right" | ThreadActionMenuId;

interface V2SessionChildItem {
  readonly kind: "subagent" | "side-chat" | "terminal";
  readonly id: string;
  readonly label: string;
  readonly threadRef?: ScopedThreadRef | undefined;
  readonly active?: boolean | undefined;
}

export interface V2SessionDirectoryProps {
  readonly directoryMode?: DockDirectoryMode | undefined;
  readonly onToggleDirectoryMode?: (() => void) | undefined;
  readonly onOpenPanel?: ((kind: Exclude<DockPanelKind, "workspace-main">) => void) | undefined;
  readonly onApplyPreset?: ((preset: WorkspaceLayoutPresetId) => void) | undefined;
  readonly className?: string | undefined;
}

function resolveV2DotTone(
  thread: EnvironmentThreadShell,
  localLastVisitedAt: string | undefined,
): V2DotTone {
  const effectiveThread = {
    ...thread,
    lastVisitedAt: resolveThreadLastVisitedAt(thread.lastVisitedAt, localLastVisitedAt),
  };
  const status = resolveSidebarRowStatus(effectiveThread);
  if (status === "approval" || status === "input") return "attention";
  if (status === "failed" || status === "limited") return "error";
  if (status === "preparing" || status === "waiting") return "thinking";
  if (status === "working") return "running";
  if (hasUnseenCompletion(effectiveThread)) return "unread";
  return "idle";
}

function dotStyleForTone(tone: V2DotTone, offCanvas: boolean): React.CSSProperties {
  switch (tone) {
    case "running":
      return { backgroundColor: "var(--ok)" };
    case "thinking":
      return { backgroundColor: "var(--think)" };
    case "attention":
      return { backgroundColor: "var(--warn)" };
    case "error":
      return { backgroundColor: "var(--danger)" };
    case "unread":
      return {
        backgroundColor: "var(--ink)",
        boxShadow: "0 0 6px 0 var(--ink)",
      };
    case "idle":
      return {
        backgroundColor: "var(--dot-idle)",
        opacity: offCanvas ? 0.45 : 0.85,
      };
  }
}

function collectCanvasSessionKeys(
  layout: WorkspaceDockLayoutState,
  routeThreadKey: string | null,
): {
  readonly openKeys: ReadonlySet<string>;
  readonly focusedKey: string | null;
} {
  const openKeys = new Set<string>();
  const addDescriptor = (descriptor: {
    readonly kind: DockPanelKind;
    readonly environmentId?: string | undefined;
    readonly threadId?: string | undefined;
  }) => {
    if (descriptor.kind === "session" && descriptor.environmentId && descriptor.threadId) {
      openKeys.add(`${descriptor.environmentId}:${descriptor.threadId}`);
    }
  };
  for (const panel of Object.values(layout.panels)) {
    addDescriptor(panel);
  }
  for (const floatGroup of layout.floats) {
    for (const tab of floatGroup.tabs) {
      addDescriptor(tab);
    }
  }
  if (routeThreadKey) openKeys.add(routeThreadKey);

  let focusedKey: string | null = null;
  const activeGroup = findDockGroupById(layout.root, layout.activeGroupId);
  const activePanel = activeGroup ? layout.panels[activeGroup.activePanelId] : undefined;
  if (activePanel?.kind === "session" && activePanel.environmentId && activePanel.threadId) {
    focusedKey = `${activePanel.environmentId}:${activePanel.threadId}`;
  } else if (routeThreadKey) {
    focusedKey = routeThreadKey;
  }
  return { openKeys, focusedKey };
}

function failureToast(title: string, error: unknown) {
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
    }),
  );
}

const V2SessionRow = memo(function V2SessionRow({
  thread,
  isOpenOnCanvas,
  isFocused,
  isSelected,
  isRenaming,
  subagents,
  sideChats,
  onSelect,
  onOpenChildThread,
  onOpenTerminal,
  onContextMenu,
  onStartRename,
  onCommitRename,
  onCancelRename,
}: {
  readonly thread: EnvironmentThreadShell;
  readonly isOpenOnCanvas: boolean;
  readonly isFocused: boolean;
  readonly isSelected: boolean;
  readonly isRenaming: boolean;
  readonly subagents: readonly EnvironmentThreadShell[];
  readonly sideChats: readonly EnvironmentThreadShell[];
  readonly onSelect: (
    event: ReactMouseEvent<HTMLButtonElement>,
    thread: EnvironmentThreadShell,
  ) => void;
  readonly onOpenChildThread: (thread: EnvironmentThreadShell) => void;
  readonly onOpenTerminal: (thread: EnvironmentThreadShell) => void;
  readonly onContextMenu: (
    event: ReactMouseEvent<HTMLElement>,
    thread: EnvironmentThreadShell,
  ) => void;
  readonly onStartRename: (thread: EnvironmentThreadShell) => void;
  readonly onCommitRename: (threadRef: ScopedThreadRef, title: string) => void;
  readonly onCancelRename: () => void;
}) {
  const gt = useGT();
  const [childrenExpanded, setChildrenExpanded] = useState(false);
  const [draftTitle, setDraftTitle] = useState(thread.title);
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  const threadKey = scopedThreadKey(threadRef);
  const localLastVisitedAt = useUiStateStore((s) => s.threadLastVisitedAtById[threadKey]);
  const runningTerminalIds = useThreadRunningTerminalIds({
    environmentId: thread.environmentId,
    threadId: thread.id,
  });

  const liveSubagents = subagents.filter((entry) => threadRuntimeIsActive(entry.runtime));
  const subagentCount = liveSubagents.length;
  const terminalCount = runningTerminalIds.length;
  const sideChatCount = sideChats.length;
  const hasLiveBadges = subagentCount > 0 || terminalCount > 0 || sideChatCount > 0;

  const dotTone = resolveV2DotTone(thread, localLastVisitedAt);
  const panelId = createSessionPanelId(thread.environmentId, thread.id);

  const handleDragStart = (event: ReactDragEvent<HTMLDivElement>) => {
    const dragPayload: V2ObjectDragPayload = {
      objectKind: "thread",
      label: thread.title.trim() || thread.id,
      environmentId: thread.environmentId,
      threadId: thread.id,
    };
    const encoded = encodeV2ObjectDragPayload(dragPayload);
    setActiveV2ObjectDragPayload(dragPayload);
    event.dataTransfer.effectAllowed = "copyMove";
    event.dataTransfer.setData(DOCK_PANEL_DRAG_MIME, panelId);
    event.dataTransfer.setData(V2_OBJECT_DRAG_MIME, encoded);
  };

  const handleDragEnd = () => {
    clearActiveV2ObjectDragPayload();
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "F2") {
      event.preventDefault();
      event.stopPropagation();
      setDraftTitle(thread.title);
      onStartRename(thread);
    }
  };

  const childItems: V2SessionChildItem[] = childrenExpanded
    ? [
        ...liveSubagents.map((child) => ({
          kind: "subagent" as const,
          id: `subagent:${child.id}`,
          label: child.title,
          threadRef: scopeThreadRef(child.environmentId, child.id),
          active: true,
        })),
        ...runningTerminalIds.map((terminalId) => ({
          kind: "terminal" as const,
          id: `terminal:${terminalId}`,
          label: terminalId,
          active: true,
        })),
        ...sideChats.map((child) => ({
          kind: "side-chat" as const,
          id: `side-chat:${child.id}`,
          label: child.title,
          threadRef: scopeThreadRef(child.environmentId, child.id),
          active: threadRuntimeIsActive(child.runtime),
        })),
      ]
    : [];

  return (
    <li className="list-none">
      <div
        draggable={!isRenaming}
        onDragStart={handleDragStart}
        onDragEnd={handleDragEnd}
        onContextMenu={(event) => onContextMenu(event, thread)}
        data-v2-session-row={threadKey}
        data-focused={isFocused ? "true" : undefined}
        data-open-on-canvas={isOpenOnCanvas ? "true" : undefined}
        data-selected={isSelected ? "true" : undefined}
        className={cn(
          "group/sess-row flex h-7 min-w-0 items-center gap-1.5 rounded-md px-2 text-xs transition-colors select-none",
          isFocused
            ? "bg-(--accent-soft) text-(--accent)"
            : isSelected
              ? "bg-(--accent-soft)/60 text-(--ink)"
              : isOpenOnCanvas
                ? "text-(--ink) hover:bg-(--row-hover)"
                : "text-(--ink-3) hover:bg-(--row-hover) hover:text-(--ink-2)",
        )}
        style={{
          fontWeight: isFocused ? 680 : isOpenOnCanvas ? 650 : 440,
        }}
      >
        <span
          aria-hidden
          className="size-1.5 shrink-0 rounded-full"
          style={dotStyleForTone(dotTone, !isOpenOnCanvas && !isFocused)}
        />

        {isRenaming ? (
          <input
            autoFocus
            type="text"
            value={draftTitle}
            aria-label={gt("Rename session")}
            onChange={(event) => setDraftTitle(event.currentTarget.value)}
            onBlur={() => onCommitRename(threadRef, draftTitle)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                onCommitRename(threadRef, draftTitle);
              } else if (event.key === "Escape") {
                event.preventDefault();
                onCancelRename();
              }
            }}
            className="min-w-0 flex-1 rounded bg-(--pill-glass) px-1 py-0.5 text-xs text-(--ink) outline-none ring-1 ring-(--accent)"
          />
        ) : (
          <button
            type="button"
            onClick={(event) => onSelect(event, thread)}
            onKeyDown={handleKeyDown}
            className="min-w-0 flex-1 truncate bg-transparent text-left outline-none cursor-pointer"
          >
            {thread.title}
          </button>
        )}

        {hasLiveBadges && !isRenaming ? (
          <button
            type="button"
            aria-expanded={childrenExpanded}
            aria-label={gt("Toggle live session activity")}
            onClick={(event) => {
              event.stopPropagation();
              setChildrenExpanded((prev) => !prev);
            }}
            className="inline-flex shrink-0 items-center gap-1 rounded px-1 py-0.5 text-3xs tabular-nums text-(--ink-2) transition-colors hover:bg-(--row-hover) hover:text-(--ink) cursor-pointer"
          >
            {subagentCount > 0 ? (
              <span className="inline-flex items-center gap-0.5">
                <span aria-hidden>{"↳"}</span>
                <span>{subagentCount}</span>
              </span>
            ) : null}
            {terminalCount > 0 ? (
              <span className="inline-flex items-center gap-0.5">
                <span aria-hidden>{">_"}</span>
                <span>{terminalCount}</span>
              </span>
            ) : null}
            {sideChatCount > 0 ? (
              <span className="inline-flex items-center gap-0.5">
                <MessageSquareIcon className="size-2.5" aria-hidden />
                <span>{sideChatCount}</span>
              </span>
            ) : null}
          </button>
        ) : null}
      </div>

      {childrenExpanded && childItems.length > 0 ? (
        <ul className="mt-0.5 ml-3 flex flex-col gap-0.5 pl-2 border-l border-(--ink-3)/15">
          {childItems.map((child) => (
            <li key={child.id} className="list-none">
              <button
                type="button"
                data-v2-session-child-row={child.id}
                draggable={child.threadRef !== undefined}
                onDragStart={(event) => {
                  if (!child.threadRef) return;
                  event.stopPropagation();
                  const childPayload: V2ObjectDragPayload = {
                    objectKind: child.kind === "subagent" ? "subagent" : "thread",
                    label: child.label.trim() || child.threadRef.threadId,
                    environmentId: child.threadRef.environmentId,
                    threadId: child.threadRef.threadId,
                  };
                  setActiveV2ObjectDragPayload(childPayload);
                  event.dataTransfer.effectAllowed = "copyMove";
                  if (child.kind === "side-chat") {
                    event.dataTransfer.setData(
                      DOCK_PANEL_DRAG_MIME,
                      createSessionPanelId(child.threadRef.environmentId, child.threadRef.threadId),
                    );
                  }
                  event.dataTransfer.setData(
                    V2_OBJECT_DRAG_MIME,
                    encodeV2ObjectDragPayload(childPayload),
                  );
                }}
                onDragEnd={handleDragEnd}
                onClick={() => {
                  if (child.kind === "terminal") {
                    onOpenTerminal(thread);
                    return;
                  }
                  const match = [...liveSubagents, ...sideChats].find(
                    (candidate) =>
                      candidate.environmentId === child.threadRef?.environmentId &&
                      candidate.id === child.threadRef?.threadId,
                  );
                  if (match) onOpenChildThread(match);
                }}
                className="flex h-6 w-full min-w-0 items-center gap-1.5 rounded px-1.5 text-left text-2xs text-(--ink-2) transition-colors hover:bg-(--row-hover) hover:text-(--ink) cursor-pointer"
              >
                {child.kind === "subagent" ? (
                  <BotIcon className="size-3 shrink-0 text-(--think)" aria-hidden />
                ) : child.kind === "terminal" ? (
                  <TerminalIcon className="size-3 shrink-0 text-(--ok)" aria-hidden />
                ) : (
                  <MessageSquareIcon
                    className="size-3 shrink-0 text-(--sidechat-violet)"
                    aria-hidden
                  />
                )}
                <span className="min-w-0 flex-1 truncate">{child.label}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
});

/**
 * CoByte V2 Block 1 Session Directory (`220px` default, `tone-1`), rendered
 * identically inside both the docked `session-directory` pane and the floating
 * `⌘B` / `8px` `.v2-arc-drawer`.
 */
export function V2SessionDirectory({
  directoryMode: directoryModeProp,
  onToggleDirectoryMode: onToggleDirectoryModeProp,
  onOpenPanel: onOpenPanelProp,
  onApplyPreset: onApplyPresetProp,
  className,
}: V2SessionDirectoryProps) {
  const gt = useGT();
  const messages = useMessages();
  const router = useRouter();

  const layout = useWorkspaceLayoutStore((s) => s.layout);
  const storeToggleDirectoryMode = useWorkspaceLayoutStore((s) => s.toggleDirectoryMode);
  const storeOpenPanel = useWorkspaceLayoutStore((s) => s.openPanel);
  const storeApplyPreset = useWorkspaceLayoutStore((s) => s.applyPreset);
  const storeSplitGroup = useWorkspaceLayoutStore((s) => s.splitGroup);
  const storeActivatePanel = useWorkspaceLayoutStore((s) => s.activatePanel);
  const storeFocusGroup = useWorkspaceLayoutStore((s) => s.focusGroup);

  const directoryMode = directoryModeProp ?? layout.directoryMode;
  const toggleDirectoryMode = onToggleDirectoryModeProp ?? storeToggleDirectoryMode;
  const openPanel =
    onOpenPanelProp ??
    ((kind: Exclude<DockPanelKind, "workspace-main">) =>
      storeOpenPanel({ kind }, { position: "right" }));
  const applyPreset =
    onApplyPresetProp ?? ((preset: WorkspaceLayoutPresetId) => storeApplyPreset(preset));

  const projects = useProjects();
  const projectGroups = useSidebarProjectGroups();
  const orderedProjectGroups = orderProjectGroupsHierarchically(projectGroups);
  const allThreads = useQuietThreadShells();
  const delegatedUnderParent = useDelegatedUnderParent();
  const environmentIdentities = useEnvironmentIdentities();
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const pullRequestsSupported = usePullRequestsSupported();
  const issuesSupported = useIssuesSupported();

  const projectExpandedById = useUiStateStore((s) => s.projectExpandedById);
  const setProjectExpanded = useUiStateStore((s) => s.setProjectExpanded);
  const hiddenEnvironmentIds = useUiStateStore((s) => s.sidebarHiddenEnvironmentIds);
  const setHiddenEnvironmentIds = useUiStateStore((s) => s.setSidebarHiddenEnvironmentIds);

  const selectedThreadKeys = useThreadSelectionStore((s) => s.selectedThreadKeys);
  const toggleSelectedThread = useThreadSelectionStore((s) => s.toggleThread);
  const rangeSelectTo = useThreadSelectionStore((s) => s.rangeSelectTo);
  const clearSelection = useThreadSelectionStore((s) => s.clearSelection);
  const setSelectionAnchor = useThreadSelectionStore((s) => s.setAnchor);

  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);
  const timestampFormat = useClientSettings((s) => s.timestampFormat);
  const confirmThreadDelete = useClientSettings((s) => s.confirmThreadDelete);
  const confirmThreadArchive = useClientSettings((s) => s.confirmThreadArchive);
  const logicalProjectKeyByPhysicalKey = buildPhysicalToLogicalProjectKeyMap({
    projects,
    settings: projectGroupingSettings,
    primaryEnvironmentId,
  });

  const { activeThread, defaultProjectRef, handleNewThread, routeThreadRef } = useHandleNewThread();
  const {
    archiveThread,
    unarchiveThread,
    deleteThread,
    settleThread,
    unsettleThread,
    snoozeThread,
    unsnoozeThread,
    pinThread,
    confirmAndUnpinThread,
    setThreadAutoSettle,
    markThreadUnread,
    turnThreadIntoProject,
    moveThreadWithinFamily,
    moveThreadToProject,
    moveThreadToNoProject,
  } = useThreadActions();
  const { canPinProjectGroup, toggleProjectGroupPin } = useProjectPin();
  const updateThreadMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const regenerateThreadTitle = useOrchestrationCommand(threadEnvironment.regenerateTitle, {
    reportFailure: false,
  });
  const { copyToClipboard: copyPathToClipboard } = useCopyToClipboard<{ path: string }>({
    onError: (error) => failureToast(m(msg("Failed to copy path")), error),
  });
  const { copyToClipboard: copyBranchToClipboard } = useCopyToClipboard<{ branch: string }>({
    onError: (error) => failureToast(m(msg("Failed to copy branch")), error),
  });
  const { copyToClipboard: copyThreadIdToClipboard } = useCopyToClipboard<{ threadId: ThreadId }>({
    onError: (error) => failureToast(m(msg("Failed to copy thread ID")), error),
  });

  const [searchQuery, setSearchQuery] = useState("");
  const [renamingKey, setRenamingKey] = useState<string | null>(null);
  const [expandedSettledProjects, setExpandedSettledProjects] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [presetsOpen, setPresetsOpen] = useState(false);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- global '/' and Cmd/Ctrl+P listener focusing the directory inline search pill
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (
        event.target instanceof HTMLElement &&
        event.target.closest("[data-keybinding-capture]")
      ) {
        return;
      }
      const isCmdP =
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "p";
      const isSlash =
        event.key === "/" &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !isEditableFocused(event.target);
      if (!isCmdP && !isSlash) return;
      if (!searchInputRef.current) return;
      event.preventDefault();
      event.stopPropagation();
      searchInputRef.current.focus();
      searchInputRef.current.select();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  const environmentLabelById = new Map<string, string>(
    environmentIdentities.map((env) => [env.environmentId, env.label] as const),
  );
  const hasMultipleMachines = environmentLabelById.size >= 2;
  const visibleMachineCount = [...environmentLabelById.keys()].filter(
    (id) => !hiddenEnvironmentIds.includes(id),
  ).length;

  const scopedProjectKeys = sidebarDeviceProjectScope(projects, null, hiddenEnvironmentIds);

  const projectByKey = new Map(
    projects.map((project) => [`${project.environmentId}:${project.id}`, project] as const),
  );
  const visibleThreads = filterSidebarV2VisibleThreads(
    allThreads,
    scopedProjectKeys,
    delegatedUnderParent,
    projectByKey,
  );

  // Index child subagents & side chats per parent thread for live-only tail badges.
  const subagentsByParentKey = new Map<string, EnvironmentThreadShell[]>();
  const sideChatsByParentKey = new Map<string, EnvironmentThreadShell[]>();
  for (const thread of allThreads) {
    if (thread.archivedAt !== null || thread.deletedAt !== null) continue;
    const parentId = thread.lineage.parentThreadId;
    if (!parentId) continue;
    const parentKey = `${thread.environmentId}:${parentId}`;
    if (thread.lineage.sideChat === true) {
      const list = sideChatsByParentKey.get(parentKey);
      if (list) list.push(thread);
      else sideChatsByParentKey.set(parentKey, [thread]);
    } else if (!isListedThreadLineage(thread.lineage)) {
      const list = subagentsByParentKey.get(parentKey);
      if (list) list.push(thread);
      else subagentsByParentKey.set(parentKey, [thread]);
    }
  }

  const routeThreadKey = routeThreadRef ? scopedThreadKey(routeThreadRef) : null;
  const { openKeys: openCanvasKeys, focusedKey: focusedCanvasKey } = collectCanvasSessionKeys(
    layout,
    routeThreadKey,
  );

  const trimmedQuery = searchQuery.trim();
  const isSearching = trimmedQuery.length > 0;
  const threadSearch = useThreadSearch(connectedEnvironmentIds, searchQuery, {});
  const messageMatchedThreadKeys = new Set(
    threadSearch.matches.map((match) => `${match.environmentId}:${match.threadId}`),
  );

  const searchResultThreads = isSearching
    ? (() => {
        const localMatches = searchSidebarThreads(visibleThreads, trimmedQuery);
        const byKey = new Map<string, EnvironmentThreadShell>(
          [...localMatches.titleMatches, ...localMatches.contentMatches].map(
            (thread) => [`${thread.environmentId}:${thread.id}`, thread] as const,
          ),
        );
        for (const thread of visibleThreads) {
          const key = `${thread.environmentId}:${thread.id}`;
          if (messageMatchedThreadKeys.has(key) && !byKey.has(key)) {
            byKey.set(key, thread);
          }
        }
        return [...byKey.values()];
      })()
    : [];

  const pinnedThreads = sortPinnedThreadsForSidebar(
    visibleThreads.filter((thread) => thread.pinnedAt != null),
  );
  const nonPinnedThreads = visibleThreads.filter((thread) => thread.pinnedAt == null);
  const visibleProjectGroups = orderedProjectGroups.filter((group) => {
    if (scopedProjectKeys === null) return true;
    return group.memberProjectRefs.some((ref) =>
      scopedProjectKeys.has(`${ref.environmentId}:${ref.projectId}`),
    );
  });
  const groupedFolders = groupSidebarThreadsByProject(
    visibleProjectGroups,
    nonPinnedThreads,
    (group) => !group.isScratch,
    projectByKey,
  );
  const threadsByGroupKey = new Map<string, EnvironmentThreadShell[]>(
    groupedFolders.map((entry) => [entry.group.projectKey, entry.threads] as const),
  );
  const regularProjectGroups = visibleProjectGroups.filter((group) => !group.isScratch);
  const scratchProjectGroups = visibleProjectGroups.filter(
    (group) => group.isScratch && (threadsByGroupKey.get(group.projectKey)?.length ?? 0) > 0,
  );

  // Ordered keys across visible list for Shift+Click range selection.
  const orderedVisibleThreadKeys: string[] = [
    ...pinnedThreads.map((t) => `${t.environmentId}:${t.id}`),
    ...visibleProjectGroups.flatMap((group) =>
      sortThreadsForSidebar(threadsByGroupKey.get(group.projectKey) ?? []).map(
        (t) => `${t.environmentId}:${t.id}`,
      ),
    ),
  ];

  const archivedState = useArchivedThreadSnapshots(connectedEnvironmentIds);
  const archivedThreads = archivedState.snapshots.flatMap((entry) =>
    entry.snapshot.threads.map((thread) => ({
      environmentId: entry.environmentId,
      thread,
    })),
  );

  // Conditional 26px strip above footer (0px at rest).
  const undoNotice = useThreadUndoNotice((s) => s.notice);
  const desktopUpdateState = useDesktopUpdateState();
  const updateEverythingRun = useUpdateEverythingRun();
  const desktopUpdateAction = desktopUpdateState
    ? resolveDesktopUpdateButtonAction(desktopUpdateState)
    : "none";
  const showUpdateBanner =
    desktopUpdateAction !== "none" ||
    desktopUpdateState?.status === "downloading" ||
    updateEverythingRun !== null;
  const showConditionalStrip = undoNotice !== null || showUpdateBanner;

  const activateOrOpenSession = useStableCallback((thread: EnvironmentThreadShell) => {
    const panelId = createSessionPanelId(thread.environmentId, thread.id);
    const existingGroup = findGroupContainingPanel(layout.root, panelId);
    if (existingGroup) {
      storeActivatePanel(existingGroup.id, panelId);
      storeFocusGroup(existingGroup.id);
    } else {
      storeOpenPanel(
        createSessionDockPanel({
          environmentId: thread.environmentId,
          threadId: thread.id,
          title: thread.title,
          parentThreadId: thread.lineage.parentThreadId ?? undefined,
          isSideChat: thread.lineage.sideChat === true,
        }),
        { groupId: layout.activeGroupId, position: "center" },
      );
    }
    void router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(thread.environmentId, thread.id)),
    });
  });

  const handleRowSelect = useStableCallback(
    (event: ReactMouseEvent<HTMLButtonElement>, thread: EnvironmentThreadShell) => {
      const key = `${thread.environmentId}:${thread.id}`;
      if (event.shiftKey) {
        event.preventDefault();
        rangeSelectTo(key, orderedVisibleThreadKeys);
        return;
      }
      if (event.metaKey || event.ctrlKey) {
        event.preventDefault();
        toggleSelectedThread(key);
        return;
      }
      if (selectedThreadKeys.size > 0) {
        clearSelection();
      }
      setSelectionAnchor(key);
      activateOrOpenSession(thread);
    },
  );

  const handleNewSessionClick = useStableCallback((event: ReactMouseEvent<HTMLButtonElement>) => {
    const targetRef = activeThread
      ? scopeProjectRef(activeThread.environmentId, activeThread.projectId)
      : defaultProjectRef;
    if (!targetRef) {
      openCommandPalette({ open: "add-project" });
      return;
    }
    const splitRight = event.shiftKey;
    void handleNewThread(targetRef).then((created) => {
      if (!splitRight || !created) return;
      storeSplitGroup(layout.activeGroupId, "horizontal", {
        id: createDraftSessionPanelId(created.draftId),
        kind: "session",
        draftId: created.draftId,
        environmentId: targetRef.environmentId,
        title: m(msg("New session")),
      });
    });
  });

  const startThreadInProject = useStableCallback((group: SidebarProjectSnapshot) => {
    const [entry] = buildSidebarProjectPickerEntries({
      groups: [group],
      preferredProjectRef: defaultProjectRef,
    });
    const target = entry?.targetProject ?? group;
    void handleNewThread(scopeProjectRef(target.environmentId, target.id));
  });

  const commitRename = useStableCallback((threadRef: ScopedThreadRef, nextTitle: string) => {
    const trimmed = nextTitle.trim();
    setRenamingKey(null);
    if (trimmed.length === 0) return;
    const current = readThreadShell(threadRef);
    if (current && current.title === trimmed) return;
    void updateThreadMetadata({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, title: trimmed },
    }).then((result) => {
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        failureToast(m(msg("Failed to rename thread")), squashAtomCommandFailure(result));
      }
    });
  });

  const handleThreadContextMenu = useStableCallback(
    (event: ReactMouseEvent<HTMLElement>, thread: EnvironmentThreadShell) => {
      const api = readLocalApi();
      if (!api) return;
      event.preventDefault();
      const threadRef = scopeThreadRef(thread.environmentId, thread.id);
      const threadKey = scopedThreadKey(threadRef);
      const now = new Date();
      const configLoaded = readEnvironmentServerConfigLoaded(threadRef.environmentId);
      const supports = {
        settlement: configLoaded,
        autoSettleOptOut: readEnvironmentSupportsAutoSettleOptOut(threadRef.environmentId),
        snooze: configLoaded,
        pinning: configLoaded,
        titleRegeneration: configLoaded,
      };
      const snoozePresets = resolveSnoozePresets(now, timestampFormat, threadRef.environmentId);
      const moveWithinFamilyTargets = listMoveThreadInFamilyTargets(threadRef);
      const moveToProjectTargets = listMoveThreadToProjectTargets(threadRef);
      const baseItems = buildThreadActionMenuItems({
        canOperate: readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope),
        canTriage: threadTriagePermitted(threadRef.environmentId),
        canFind: false,
        canRename: true,
        branch: thread.branch ?? null,
        projectFilter: null,
        isPinned: thread.pinnedAt != null,
        isSettled: supports.settlement && thread.settledOverride === "settled",
        autoSettleEnabled: thread.autoSettleDisabledAt == null,
        isSnoozed: supports.snooze && effectiveSnoozed(thread, { now: now.toISOString() }),
        canSnoozeNow: canSnooze(thread, { now: now.toISOString() }),
        isRegeneratingTitle: thread.titleRegeneration != null,
        isRunning: !threadRuntimeCanArchive(thread.runtime),
        hasCompletedRun: thread.latestRun?.completedAt != null,
        supports,
        snoozePresets,
        canTurnIntoProject: canTurnThreadIntoProject(threadRef),
        moveWithinFamilyTargets,
        moveToProjectTargets,
        canMoveToNoProject: canMoveThreadToNoProject(threadRef),
      });
      const menuItems: ReadonlyArray<ContextMenuItem<V2DirectoryMenuId>> = [
        {
          id: "split-right",
          label: m(msg("Split right")),
          icon: "columns-2",
        },
        ...baseItems.map((item, idx) => (idx === 0 ? { ...item, separatorBefore: true } : item)),
      ];
      const position = { x: event.clientX, y: event.clientY };
      const source: ContextMenuSource = contextMenuSourceOf(event);

      void (async () => {
        const clicked = await api.contextMenu.show(menuItems, position, source);
        if (!clicked) return;

        if (clicked === "split-right") {
          storeSplitGroup(
            layout.activeGroupId,
            "horizontal",
            createSessionDockPanel({
              environmentId: thread.environmentId,
              threadId: thread.id,
              title: thread.title,
              parentThreadId: thread.lineage.parentThreadId ?? undefined,
              isSideChat: thread.lineage.sideChat === true,
            }),
          );
          return;
        }

        if (
          threadActionRequiresOperate(clicked) &&
          !(isThreadTriageAction(clicked)
            ? threadTriagePermitted(threadRef.environmentId)
            : readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope))
        ) {
          failureToast(
            m(msg("Thread action unavailable")),
            new Error(m(msg("This connection cannot change threads."))),
          );
          return;
        }

        if (clicked.startsWith("snooze:")) {
          const preset = pickSnoozePreset(
            snoozePresets,
            clicked.slice("snooze:".length),
            timestampFormat,
            threadRef.environmentId,
          );
          if (!preset) return;
          const result = await snoozeThread(threadRef, preset.snoozedUntil);
          if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
            failureToast(m(msg("Failed to snooze thread")), squashAtomCommandFailure(result));
          }
          return;
        }
        if (clicked.startsWith("move-within-family:")) {
          const targetProjectId = ProjectId.make(clicked.slice("move-within-family:".length));
          const result = await moveThreadWithinFamily(threadRef, targetProjectId);
          if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
            failureToast(m(msg("Could not move thread")), squashAtomCommandFailure(result));
          }
          return;
        }
        if (clicked.startsWith("move-to-project:")) {
          const targetProjectId = ProjectId.make(clicked.slice("move-to-project:".length));
          const result = await moveThreadToProject(threadRef, targetProjectId);
          if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
            failureToast(
              m(msg("Could not move thread to project")),
              squashAtomCommandFailure(result),
            );
          }
          return;
        }

        const project = projectByKey.get(`${thread.environmentId}:${thread.projectId}`);
        switch (clicked) {
          case "new-thread-on-branch": {
            const result = await settlePromise(() =>
              handleNewThread(scopeProjectRef(threadRef.environmentId, thread.projectId), {
                branch: thread.branch,
                worktreePath: thread.worktreePath,
                envMode: thread.worktreePath ? "worktree" : "local",
                startFromOrigin: false,
              }),
            );
            if (result._tag === "Failure") {
              failureToast(m(msg("Could not create thread")), squashAtomCommandFailure(result));
            }
            return;
          }
          case "pin":
            await pinThread(threadRef);
            return;
          case "unpin":
            await confirmAndUnpinThread(threadRef);
            return;
          case "settle":
            await settleThread(threadRef);
            return;
          case "unsettle":
            await unsettleThread(threadRef);
            return;
          case "unsnooze":
            await unsnoozeThread(threadRef);
            return;
          case "auto-settle:enabled":
          case "auto-settle:disabled":
            await setThreadAutoSettle(threadRef, clicked === "auto-settle:enabled");
            return;
          case "mark-unread":
            markThreadUnread(threadRef);
            return;
          case "rename":
            setRenamingKey(threadKey);
            return;
          case "regenerate-title": {
            const toast = titleRegenerationToast([
              await regenerateThreadTitle({
                environmentId: threadRef.environmentId,
                input: { threadId: threadRef.threadId },
              }),
            ]);
            if (toast) toastManager.add(toast);
            return;
          }
          case "turn-into-project":
            await turnThreadIntoProject(threadRef);
            return;
          case "move-to-no-project":
            await moveThreadToNoProject(threadRef);
            return;
          case "project-settings": {
            if (!project) return;
            const projectKey =
              logicalProjectKeyByPhysicalKey.get(derivePhysicalProjectKey(project)) ??
              deriveLogicalProjectKeyFromSettings(project, projectGroupingSettings);
            void router.navigate({
              to: "/projects/$projectKey",
              params: { projectKey },
            });
            return;
          }
          case "copy-path": {
            const path = thread.worktreePath ?? project?.workspaceRoot;
            if (path) copyPathToClipboard(path, { path });
            return;
          }
          case "copy-branch":
            if (thread.branch) copyBranchToClipboard(thread.branch, { branch: thread.branch });
            return;
          case "copy-thread": {
            const latest = readThreadShell(threadRef) ?? thread;
            void copyThreadReference(
              threadChipCopyTarget(threadRef, latest.title, configuredHostedAppUrl(), m),
            );
            return;
          }
          case "copy-thread-id":
            copyThreadIdToClipboard(threadRef.threadId, { threadId: threadRef.threadId });
            return;
          case "archive": {
            if (confirmThreadArchive) {
              const confirmed = await api.dialogs.confirm(
                m(msg('Archive thread "{title}"?', { title: thread.title })),
              );
              if (!confirmed) return;
            }
            const result = await archiveThread(threadRef);
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              failureToast(m(msg("Failed to archive thread")), squashAtomCommandFailure(result));
            }
            return;
          }
          case "delete": {
            if (confirmThreadDelete) {
              const confirmed = await api.dialogs.confirm(
                m(msg('Delete thread "{title}"?', { title: thread.title })),
              );
              if (!confirmed) return;
            }
            const result = await deleteThread(threadRef);
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              failureToast(m(msg("Failed to delete thread")), squashAtomCommandFailure(result));
            }
            return;
          }
          default:
            return;
        }
      })();
    },
  );

  const handleProjectContextMenu = useStableCallback(
    (event: ReactMouseEvent<HTMLElement>, group: SidebarProjectSnapshot) => {
      const api = readLocalApi();
      if (!api) return;
      event.preventDefault();
      const position = { x: event.clientX, y: event.clientY };
      const source = contextMenuSourceOf(event);
      type ProjectMenuId = "new-thread" | "copy-path" | "toggle-pin" | "add-project" | "settings";
      const items: ContextMenuItem<ProjectMenuId>[] = [
        { id: "new-thread", label: m(msg("New session")) },
        { id: "copy-path", label: m(msg("Copy path")) },
        ...(canPinProjectGroup(group)
          ? [
              {
                id: "toggle-pin" as const,
                label: group.pinned ? m(msg("Unpin project")) : m(msg("Pin project")),
                separatorBefore: true,
              },
            ]
          : []),
        { id: "add-project", label: m(msg("Add project…")), separatorBefore: true },
        { id: "settings", label: m(msg("Project settings")) },
      ];
      void (async () => {
        const clicked = await api.contextMenu.show(items, position, source);
        if (!clicked) return;
        if (clicked === "new-thread") {
          startThreadInProject(group);
        } else if (clicked === "copy-path") {
          copyPathToClipboard(group.workspaceRoot, { path: group.workspaceRoot });
        } else if (clicked === "toggle-pin") {
          void toggleProjectGroupPin(group);
        } else if (clicked === "add-project") {
          openCommandPalette({ open: "add-project" });
        } else if (clicked === "settings") {
          void router.navigate({
            to: "/projects/$projectKey",
            params: {
              projectKey: getSidebarProjectSettingsKey(group, projectGroupingSettings, projects),
            },
          });
        }
      })();
    },
  );

  const handleBulkAction = (action: "settle" | "archive" | "delete") => {
    const refs: ScopedThreadRef[] = [];
    for (const key of selectedThreadKeys) {
      const parsed = parseScopedThreadKey(key);
      if (parsed) refs.push(parsed);
    }
    if (refs.length === 0) return;
    void (async () => {
      if (action === "delete") {
        const api = readLocalApi();
        if (api && confirmThreadDelete) {
          const ok = await api.dialogs.confirm(
            m(msg("Delete {count} selected sessions?", { count: refs.length })),
          );
          if (!ok) return;
        }
      }
      for (const ref of refs) {
        if (action === "settle") await settleThread(ref);
        else if (action === "archive") await archiveThread(ref);
        else await deleteThread(ref);
      }
      clearSelection();
    })();
  };

  const renderProjectGroup = (group: SidebarProjectSnapshot) => {
    const expansionKeys = sidebarFolderExpansionKeys(group);
    const expanded = resolveProjectExpanded(projectExpandedById, expansionKeys);
    const groupThreads = threadsByGroupKey.get(group.projectKey) ?? [];
    const activeThreads = sortThreadsForSidebar(
      groupThreads.filter((thread) => thread.settledOverride !== "settled"),
    );
    const settledThreads = sortSettledThreads(
      groupThreads.filter((thread) => thread.settledOverride === "settled"),
    );
    const settledOpen = expandedSettledProjects.has(group.projectKey);

    return (
      <section key={group.projectKey} className="mt-1.5 first:mt-0">
        <div
          onContextMenu={(event) => handleProjectContextMenu(event, group)}
          className="group/v2-proj flex h-6 items-center gap-1 rounded px-1.5 text-2xs font-medium text-(--ink-2) transition-colors hover:bg-(--row-hover) hover:text-(--ink) select-none"
        >
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setProjectExpanded(expansionKeys, !expanded)}
            className="flex min-w-0 flex-1 items-center gap-1 bg-transparent text-left outline-none cursor-pointer"
          >
            {expanded ? (
              <ChevronDownIcon className="size-3 shrink-0 opacity-60" aria-hidden />
            ) : (
              <ChevronRightIcon className="size-3 shrink-0 opacity-60" aria-hidden />
            )}
            <span className="min-w-0 truncate">{group.displayName}</span>
          </button>
          <button
            type="button"
            aria-label={gt("New session in {project}", { project: group.displayName })}
            onClick={(event) => {
              event.stopPropagation();
              startThreadInProject(group);
            }}
            className="inline-flex size-5 shrink-0 items-center justify-center rounded text-(--ink-2) opacity-0 transition-opacity hover:bg-(--row-hover) hover:text-(--ink) group-hover/v2-proj:opacity-100 focus-visible:opacity-100 cursor-pointer"
          >
            <PlusIcon className="size-3" aria-hidden />
          </button>
        </div>

        {expanded ? (
          <ul className="mt-0.5 flex flex-col gap-0.5 pl-1">
            {activeThreads.map((thread) => {
              const key = `${thread.environmentId}:${thread.id}`;
              return (
                <V2SessionRow
                  key={key}
                  thread={thread}
                  isOpenOnCanvas={openCanvasKeys.has(key)}
                  isFocused={focusedCanvasKey === key}
                  isSelected={selectedThreadKeys.has(key)}
                  isRenaming={renamingKey === key}
                  subagents={subagentsByParentKey.get(key) ?? []}
                  sideChats={sideChatsByParentKey.get(key) ?? []}
                  onSelect={handleRowSelect}
                  onOpenChildThread={activateOrOpenSession}
                  onOpenTerminal={(parentThread) => {
                    activateOrOpenSession(parentThread);
                    openPanel("terminal");
                  }}
                  onContextMenu={handleThreadContextMenu}
                  onStartRename={(target) => setRenamingKey(`${target.environmentId}:${target.id}`)}
                  onCommitRename={commitRename}
                  onCancelRename={() => setRenamingKey(null)}
                />
              );
            })}

            {settledThreads.length > 0 ? (
              <li className="mt-0.5 list-none">
                <button
                  type="button"
                  aria-expanded={settledOpen}
                  onClick={() =>
                    setExpandedSettledProjects((prev) => {
                      const next = new Set(prev);
                      if (next.has(group.projectKey)) next.delete(group.projectKey);
                      else next.add(group.projectKey);
                      return next;
                    })
                  }
                  className="flex h-6 w-full items-center gap-1 rounded px-2 text-left text-2xs text-(--ink-3) transition-colors hover:bg-(--row-hover) hover:text-(--ink-2) cursor-pointer"
                >
                  {settledOpen ? (
                    <ChevronDownIcon className="size-3 shrink-0" aria-hidden />
                  ) : (
                    <ChevronRightIcon className="size-3 shrink-0" aria-hidden />
                  )}
                  <span className="truncate">
                    {gt("Settled · {count}", { count: settledThreads.length })}
                  </span>
                </button>
                {settledOpen ? (
                  <ul className="mt-0.5 flex flex-col gap-0.5 pl-1">
                    {settledThreads.map((thread) => {
                      const key = `${thread.environmentId}:${thread.id}`;
                      return (
                        <V2SessionRow
                          key={key}
                          thread={thread}
                          isOpenOnCanvas={openCanvasKeys.has(key)}
                          isFocused={focusedCanvasKey === key}
                          isSelected={selectedThreadKeys.has(key)}
                          isRenaming={renamingKey === key}
                          subagents={subagentsByParentKey.get(key) ?? []}
                          sideChats={sideChatsByParentKey.get(key) ?? []}
                          onSelect={handleRowSelect}
                          onOpenChildThread={activateOrOpenSession}
                          onOpenTerminal={(parentThread) => {
                            activateOrOpenSession(parentThread);
                            openPanel("terminal");
                          }}
                          onContextMenu={handleThreadContextMenu}
                          onStartRename={(target) =>
                            setRenamingKey(`${target.environmentId}:${target.id}`)
                          }
                          onCommitRename={commitRename}
                          onCancelRename={() => setRenamingKey(null)}
                        />
                      );
                    })}
                  </ul>
                ) : null}
              </li>
            ) : null}
          </ul>
        ) : null}
      </section>
    );
  };

  return (
    <aside
      data-v2-panel-kind="session-directory"
      data-v2-directory-mode={directoryMode}
      aria-label={gt("Session Directory")}
      className={cn(
        "relative flex h-full min-h-0 w-full flex-col overflow-hidden bg-(--v2-pg-bg-1,var(--sidebar)) text-(--ink)",
        className,
      )}
    >
      {/* Top 30px bar: inline search pill + conditional multi-machine filter + '+' + hover-only collapse */}
      <div
        className={cn(
          "group/v2-dir-top flex h-[30px] shrink-0 items-center gap-1 px-2",
          isElectron && "drag-region",
        )}
      >
        <div className="[-webkit-app-region:no-drag] flex h-6 min-w-0 flex-1 items-center gap-1 rounded-full bg-(--row-hover) px-2 focus-within:ring-1 focus-within:ring-inset focus-within:ring-(--accent)/60">
          <SearchIcon className="size-3 shrink-0 text-(--ink-3)" aria-hidden />
          <input
            ref={searchInputRef}
            type="search"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && searchQuery.length > 0) {
                event.preventDefault();
                setSearchQuery("");
              }
            }}
            placeholder={gt("Search")}
            aria-label={gt("Search sessions")}
            className="min-w-0 flex-1 bg-transparent text-2xs text-(--ink) placeholder:text-(--ink-3) outline-none"
          />
          {isSearching ? (
            <button
              type="button"
              aria-label={gt("Clear search")}
              onClick={() => setSearchQuery("")}
              className="inline-flex size-4 shrink-0 items-center justify-center rounded-full text-(--ink-3) hover:text-(--ink) cursor-pointer"
            >
              <XIcon className="size-2.5" aria-hidden />
            </button>
          ) : null}

          {/* Multi-machine filter: 0px when <= 1 machine connected */}
          {hasMultipleMachines ? (
            <Menu>
              <MenuTrigger
                render={
                  <button
                    type="button"
                    aria-label={gt("Filter sessions by machine")}
                    className={cn(
                      "inline-flex h-4 shrink-0 items-center gap-0.5 rounded-full px-1 text-3xs tabular-nums transition-colors cursor-pointer",
                      hiddenEnvironmentIds.length > 0
                        ? "bg-(--accent-soft) text-(--accent)"
                        : "text-(--ink-3) hover:text-(--ink)",
                    )}
                  />
                }
              >
                <MonitorIcon className="size-2.5" aria-hidden />
                <span>{visibleMachineCount}</span>
              </MenuTrigger>
              <MenuPopup align="start">
                <MenuCheckboxItem
                  checked={hiddenEnvironmentIds.length === 0}
                  closeOnClick={false}
                  onCheckedChange={(checked) => {
                    clearSelection();
                    setHiddenEnvironmentIds(checked ? [] : [...environmentLabelById.keys()]);
                  }}
                >
                  <T>All machines</T>
                </MenuCheckboxItem>
                <MenuSeparator />
                {[...environmentLabelById].map(([envId, label]) => (
                  <MenuCheckboxItem
                    key={envId}
                    checked={!hiddenEnvironmentIds.includes(envId)}
                    closeOnClick={false}
                    onCheckedChange={(checked) => {
                      clearSelection();
                      setHiddenEnvironmentIds(
                        checked
                          ? hiddenEnvironmentIds.filter((hidden) => hidden !== envId)
                          : [...hiddenEnvironmentIds, envId],
                      );
                    }}
                  >
                    {label}
                  </MenuCheckboxItem>
                ))}
                <MenuSeparator />
                <button
                  type="button"
                  onClick={() => openCommandPalette({ open: "add-project" })}
                  className="flex w-full items-center gap-1.5 rounded px-2 py-1 text-left text-xs text-(--ink-2) hover:bg-(--row-hover) hover:text-(--ink) cursor-pointer"
                >
                  <FolderPlusIcon className="size-3.5" aria-hidden />
                  <span>
                    <T>Add project…</T>
                  </span>
                </button>
              </MenuPopup>
            </Menu>
          ) : null}
        </div>

        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                aria-label={gt("New session")}
                onClick={handleNewSessionClick}
                className="[-webkit-app-region:no-drag] inline-flex size-6 shrink-0 items-center justify-center rounded-md text-(--ink-2) transition-colors hover:bg-(--row-hover) hover:text-(--ink) cursor-pointer"
              />
            }
          >
            <PlusIcon className="size-3.5" aria-hidden />
          </TooltipTrigger>
          <TooltipPopup side="bottom">
            <T>New session (Shift+Click to split right)</T>
          </TooltipPopup>
        </Tooltip>

        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                aria-label={
                  directoryMode === "arc-drawer" ? gt("Dock directory") : gt("Collapse to drawer")
                }
                onClick={toggleDirectoryMode}
                className="[-webkit-app-region:no-drag] inline-flex size-6 shrink-0 items-center justify-center rounded-md text-(--ink-2) opacity-0 transition-opacity hover:bg-(--row-hover) hover:text-(--ink) group-hover/v2-dir-top:opacity-100 focus-visible:opacity-100 cursor-pointer"
              />
            }
          >
            {directoryMode === "arc-drawer" ? (
              <PanelLeftOpenIcon className="size-3.5" aria-hidden />
            ) : (
              <PanelLeftCloseIcon className="size-3.5" aria-hidden />
            )}
          </TooltipTrigger>
          <TooltipPopup side="bottom">
            {directoryMode === "arc-drawer" ? <T>Dock directory</T> : <T>Collapse to drawer</T>}
          </TooltipPopup>
        </Tooltip>
      </div>

      {/* Middle Tree: folder drag-drop + Pinned + Projects + Settled + Scratch */}
      <SidebarFolderDrop>
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-1.5 py-1">
          {isSearching ? (
            <section aria-label={gt("Search results")} className="flex flex-col gap-0.5">
              {searchResultThreads.length === 0 ? (
                <p className="px-2 py-4 text-center text-xs text-(--ink-3)">
                  {threadSearch.isPending ? <T>Searching…</T> : <T>No matching sessions</T>}
                </p>
              ) : (
                <ul className="flex flex-col gap-0.5">
                  {searchResultThreads.map((thread) => {
                    const key = `${thread.environmentId}:${thread.id}`;
                    return (
                      <V2SessionRow
                        key={key}
                        thread={thread}
                        isOpenOnCanvas={openCanvasKeys.has(key)}
                        isFocused={focusedCanvasKey === key}
                        isSelected={selectedThreadKeys.has(key)}
                        isRenaming={renamingKey === key}
                        subagents={subagentsByParentKey.get(key) ?? []}
                        sideChats={sideChatsByParentKey.get(key) ?? []}
                        onSelect={handleRowSelect}
                        onOpenChildThread={activateOrOpenSession}
                        onOpenTerminal={(parentThread) => {
                          activateOrOpenSession(parentThread);
                          openPanel("terminal");
                        }}
                        onContextMenu={handleThreadContextMenu}
                        onStartRename={(target) =>
                          setRenamingKey(`${target.environmentId}:${target.id}`)
                        }
                        onCommitRename={commitRename}
                        onCancelRename={() => setRenamingKey(null)}
                      />
                    );
                  })}
                </ul>
              )}
            </section>
          ) : (
            <>
              {/* Conditional Pinned group (0px when empty) */}
              {pinnedThreads.length > 0 ? (
                <section aria-label={gt("Pinned sessions")} className="mb-1.5">
                  <div className="flex h-5 items-center gap-1 px-1.5 text-3xs font-medium uppercase tracking-wider text-(--ink-3) select-none">
                    <PinIcon className="size-2.5" aria-hidden />
                    <span>
                      <T>Pinned</T>
                    </span>
                  </div>
                  <ul className="mt-0.5 flex flex-col gap-0.5">
                    {pinnedThreads.map((thread) => {
                      const key = `${thread.environmentId}:${thread.id}`;
                      return (
                        <V2SessionRow
                          key={key}
                          thread={thread}
                          isOpenOnCanvas={openCanvasKeys.has(key)}
                          isFocused={focusedCanvasKey === key}
                          isSelected={selectedThreadKeys.has(key)}
                          isRenaming={renamingKey === key}
                          subagents={subagentsByParentKey.get(key) ?? []}
                          sideChats={sideChatsByParentKey.get(key) ?? []}
                          onSelect={handleRowSelect}
                          onOpenChildThread={activateOrOpenSession}
                          onOpenTerminal={(parentThread) => {
                            activateOrOpenSession(parentThread);
                            openPanel("terminal");
                          }}
                          onContextMenu={handleThreadContextMenu}
                          onStartRename={(target) =>
                            setRenamingKey(`${target.environmentId}:${target.id}`)
                          }
                          onCommitRename={commitRename}
                          onCancelRename={() => setRenamingKey(null)}
                        />
                      );
                    })}
                  </ul>
                </section>
              ) : null}

              {/* Regular projects */}
              {regularProjectGroups.map(renderProjectGroup)}

              {/* Conditional Scratch / No Project group */}
              {scratchProjectGroups.length > 0 ? (
                <div className="mt-2">{scratchProjectGroups.map(renderProjectGroup)}</div>
              ) : null}

              {visibleProjectGroups.length === 0 ? (
                <div className="flex flex-1 flex-col items-center justify-center gap-2 px-3 py-6 text-center">
                  <p className="text-xs text-(--ink-3)">
                    <T>Drop a folder here or add a project to begin.</T>
                  </p>
                  <button
                    type="button"
                    onClick={() => openCommandPalette({ open: "add-project" })}
                    className="inline-flex h-7 items-center gap-1.5 rounded-full bg-(--pill-glass) px-3 text-xs font-medium text-(--ink) shadow-(--aux-line) hover:bg-(--row-hover) cursor-pointer"
                  >
                    <FolderPlusIcon className="size-3.5" aria-hidden />
                    <span>
                      <T>Add project</T>
                    </span>
                  </button>
                </div>
              ) : null}
            </>
          )}
        </div>
      </SidebarFolderDrop>

      {/* Multi-select bulk bar */}
      {selectedThreadKeys.size > 0 ? (
        <div
          data-v2-bulk-bar=""
          className="flex shrink-0 items-center justify-between gap-1 px-2 py-1.5 bg-(--pill-glass) shadow-(--aux-line)"
        >
          <span className="text-2xs font-medium tabular-nums text-(--ink-2)">
            {gt("{count} selected", { count: selectedThreadKeys.size })}
          </span>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => handleBulkAction("settle")}
              className="rounded px-1.5 py-0.5 text-2xs text-(--ink-2) hover:bg-(--row-hover) hover:text-(--ink) cursor-pointer"
            >
              <T>Settle</T>
            </button>
            <button
              type="button"
              onClick={() => handleBulkAction("archive")}
              className="rounded px-1.5 py-0.5 text-2xs text-(--ink-2) hover:bg-(--row-hover) hover:text-(--ink) cursor-pointer"
            >
              <T>Archive</T>
            </button>
            <button
              type="button"
              onClick={() => handleBulkAction("delete")}
              className="rounded px-1.5 py-0.5 text-2xs text-(--danger) hover:bg-(--row-hover) cursor-pointer"
            >
              <T>Delete</T>
            </button>
            <button
              type="button"
              aria-label={gt("Clear selection")}
              onClick={clearSelection}
              className="inline-flex size-5 items-center justify-center rounded text-(--ink-3) hover:bg-(--row-hover) hover:text-(--ink) cursor-pointer"
            >
              <XIcon className="size-3" aria-hidden />
            </button>
          </div>
        </div>
      ) : null}

      {/* Slide-up Archive drawer */}
      {archiveOpen ? (
        <div
          data-v2-archive-drawer=""
          className="flex max-h-56 shrink-0 flex-col overflow-hidden bg-(--glass-bg) shadow-(--aux-line)"
        >
          <div className="flex h-7 shrink-0 items-center justify-between px-2.5 text-2xs font-medium text-(--ink-2)">
            <span>{gt("Archived · {count}", { count: archivedThreads.length })}</span>
            <button
              type="button"
              aria-label={gt("Close archive")}
              onClick={() => setArchiveOpen(false)}
              className="inline-flex size-5 items-center justify-center rounded text-(--ink-3) hover:bg-(--row-hover) hover:text-(--ink) cursor-pointer"
            >
              <XIcon className="size-3" aria-hidden />
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-1.5">
            {archivedThreads.length === 0 ? (
              <p className="px-2 py-3 text-center text-2xs text-(--ink-3)">
                <T>No archived sessions</T>
              </p>
            ) : (
              <ul className="flex flex-col gap-0.5">
                {archivedThreads.map(({ environmentId, thread }) => {
                  const ref = scopeThreadRef(environmentId, thread.id);
                  return (
                    <li
                      key={`${environmentId}:${thread.id}`}
                      className="group/arch flex h-6 items-center gap-1 rounded px-1.5 text-2xs text-(--ink-2) hover:bg-(--row-hover)"
                    >
                      <span className="min-w-0 flex-1 truncate">{thread.title}</span>
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <button
                              type="button"
                              aria-label={gt("Unarchive {title}", { title: thread.title })}
                              onClick={() => void unarchiveThread(ref)}
                              className="inline-flex size-5 shrink-0 items-center justify-center rounded text-(--ink-2) opacity-0 transition-opacity hover:text-(--ink) group-hover/arch:opacity-100 focus-visible:opacity-100 cursor-pointer"
                            />
                          }
                        >
                          <ArchiveRestoreIcon className="size-3" aria-hidden />
                        </TooltipTrigger>
                        <TooltipPopup side="top">
                          <T>Unarchive</T>
                        </TooltipPopup>
                      </Tooltip>
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <button
                              type="button"
                              aria-label={gt("Delete {title}", { title: thread.title })}
                              onClick={() => void deleteThread(ref)}
                              className="inline-flex size-5 shrink-0 items-center justify-center rounded text-(--danger) opacity-0 transition-opacity hover:bg-(--row-hover) group-hover/arch:opacity-100 focus-visible:opacity-100 cursor-pointer"
                            />
                          }
                        >
                          <Trash2Icon className="size-3" aria-hidden />
                        </TooltipTrigger>
                        <TooltipPopup side="top">
                          <T>Delete</T>
                        </TooltipPopup>
                      </Tooltip>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      ) : null}

      {/* Conditional 26px update-ready / 5s undo pill above footer (0px at rest) */}
      {showConditionalStrip ? (
        <ul
          data-v2-conditional-strip=""
          className="flex h-[26px] shrink-0 items-center gap-1 px-2 text-xs"
        >
          {undoNotice !== null ? <SidebarThreadUndoNotice /> : null}
          {showUpdateBanner ? <SidebarUpdatePill /> : null}
        </ul>
      ) : null}

      {/* Bottom 32px footer: Archive · N on left + 4 ghost icons on right */}
      <footer className="flex h-8 shrink-0 items-center justify-between gap-1 px-2 select-none">
        <button
          type="button"
          aria-expanded={archiveOpen}
          onClick={() => setArchiveOpen((prev) => !prev)}
          className={cn(
            "inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-2xs transition-colors cursor-pointer",
            archiveOpen
              ? "bg-(--accent-soft) text-(--accent)"
              : "text-(--ink-3) hover:bg-(--row-hover) hover:text-(--ink-2)",
          )}
        >
          <ArchiveIcon className="size-3 shrink-0" aria-hidden />
          <span className="tabular-nums">
            {gt("Archive · {count}", { count: archivedThreads.length })}
          </span>
        </button>

        <div className="flex items-center gap-0.5">
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  aria-label={gt("Open terminal pane")}
                  onClick={() => openPanel("terminal")}
                  className="inline-flex size-6 items-center justify-center rounded-md text-(--ink-2) transition-colors hover:bg-(--row-hover) hover:text-(--ink) cursor-pointer"
                />
              }
            >
              <TerminalIcon className="size-3.5" aria-hidden />
            </TooltipTrigger>
            <TooltipPopup side="top">
              <T>Open terminal pane</T>
            </TooltipPopup>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  aria-label={gt("Open diff pane")}
                  onClick={() => openPanel("diff")}
                  className="inline-flex size-6 items-center justify-center rounded-md text-(--ink-2) transition-colors hover:bg-(--row-hover) hover:text-(--ink) cursor-pointer"
                />
              }
            >
              <DiffIcon className="size-3.5" aria-hidden />
            </TooltipTrigger>
            <TooltipPopup side="top">
              <T>Open diff pane</T>
            </TooltipPopup>
          </Tooltip>

          <Popover open={presetsOpen} onOpenChange={setPresetsOpen}>
            <Tooltip>
              <TooltipTrigger
                render={
                  <PopoverTrigger
                    render={
                      <button
                        type="button"
                        aria-label={gt("Spatial layout presets")}
                        className="inline-flex size-6 items-center justify-center rounded-md text-(--ink-2) transition-colors hover:bg-(--row-hover) hover:text-(--ink) cursor-pointer"
                      />
                    }
                  >
                    <Columns2Icon className="size-3.5" aria-hidden />
                  </PopoverTrigger>
                }
              />
              <TooltipPopup side="top">
                <T>Spatial layout presets</T>
              </TooltipPopup>
            </Tooltip>
            <PopoverPopup side="top" align="end" sideOffset={6} className="w-52">
              <div className="flex flex-col gap-0.5">
                <div className="px-2 py-1 text-3xs font-medium uppercase tracking-wider text-(--ink-3)">
                  <T>Layout Presets</T>
                </div>
                {V2_PRESET_IDS.map((presetId) => (
                  <button
                    key={presetId}
                    type="button"
                    onClick={() => {
                      applyPreset(presetId);
                      setPresetsOpen(false);
                    }}
                    className="flex h-7 w-full items-center justify-between rounded-md px-2 text-left text-xs text-(--ink) transition-colors hover:bg-(--row-hover) cursor-pointer"
                  >
                    <span className="truncate">
                      {workspaceLayoutPresetLabel(presetId, messages)}
                    </span>
                    {layout.directoryMode === "arc-drawer" && presetId === "drawer" ? (
                      <CheckIcon className="size-3 text-(--accent)" aria-hidden />
                    ) : null}
                  </button>
                ))}

                {pullRequestsSupported || issuesSupported ? (
                  <div className="my-1 h-px bg-(--ink-3)/15" />
                ) : null}

                {pullRequestsSupported ? (
                  <button
                    type="button"
                    onClick={() => {
                      setPresetsOpen(false);
                      void router.navigate({
                        to: "/pull-requests",
                        search: readPullRequestListPreferences(),
                      });
                    }}
                    className="flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-xs text-(--ink-2) transition-colors hover:bg-(--row-hover) hover:text-(--ink) cursor-pointer"
                  >
                    <PullRequestGlyph.pullRequest className="size-3.5 shrink-0" aria-hidden />
                    <span>
                      <T>Pull requests</T>
                    </span>
                  </button>
                ) : null}

                {issuesSupported ? (
                  <button
                    type="button"
                    onClick={() => {
                      setPresetsOpen(false);
                      void router.navigate({
                        to: "/issues",
                        search: readIssueListPreferences(),
                      });
                    }}
                    className="flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-xs text-(--ink-2) transition-colors hover:bg-(--row-hover) hover:text-(--ink) cursor-pointer"
                  >
                    <CircleDotIcon className="size-3.5 shrink-0" aria-hidden />
                    <span>
                      <T>Issues</T>
                    </span>
                  </button>
                ) : null}
              </div>
            </PopoverPopup>
          </Popover>

          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  aria-label={gt("Settings")}
                  onClick={() => void router.navigate({ to: "/settings" })}
                  className="inline-flex size-6 items-center justify-center rounded-md text-(--ink-2) transition-colors hover:bg-(--row-hover) hover:text-(--ink) cursor-pointer"
                />
              }
            >
              <SettingsIcon className="size-3.5" aria-hidden />
            </TooltipTrigger>
            <TooltipPopup side="top">
              <T>Settings</T>
            </TooltipPopup>
          </Tooltip>
        </div>
      </footer>
    </aside>
  );
}
