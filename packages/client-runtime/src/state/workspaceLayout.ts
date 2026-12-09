import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

export const LEGACY_WORKSPACE_DOCK_LAYOUT_STORAGE_KEY = "cobyte:workspace-dock-layout:v1";
export const WORKSPACE_DOCK_LAYOUT_STORAGE_KEY = "cobyte:workspace-dock-layout:v2";
export const WORKSPACE_DOCK_LAYOUT_VERSION = 2;
export const WORKSPACE_MAIN_PANEL_ID = "workspace-main";
export const WORKSPACE_MAIN_GROUP_ID = "dock-group-main";
export const WORKSPACE_SESSION_DIRECTORY_PANEL_ID = "session-directory";
export const WORKSPACE_MIN_PANE_SIZE_PCT = 15;

export const WORKSPACE_MIN_COLUMN_WIDTH_PX = 180;
export const WORKSPACE_MIN_FLOAT_WIDTH_PX = 180;
export const WORKSPACE_MIN_FLOAT_HEIGHT_PX = 120;
export const WORKSPACE_FLOAT_ARENA_MARGIN_PX = 4;
export const WORKSPACE_ROOT_PERIMETER_BAND_PX = 14;
export const WORKSPACE_LOCAL_SPLIT_EDGE_RATIO = 0.25;
export const WORKSPACE_DIRECTORY_DEFAULT_WIDTH_PX = 220;

export const DOCK_PANEL_DRAG_MIME = "application/x-cobyte-dock-panel";
export const V2_OBJECT_DRAG_MIME = "application/x-cobyte-v2-object";

export const DOCK_SPLIT_DIRECTIONS = ["horizontal", "vertical"] as const;
export type DockSplitDirection = (typeof DOCK_SPLIT_DIRECTIONS)[number];

export const DOCK_DROP_POSITIONS = ["left", "right", "top", "bottom", "center"] as const;
export type DockDropPosition = (typeof DOCK_DROP_POSITIONS)[number];

export type DockPerimeterSide = Exclude<DockDropPosition, "center">;
export type DockToneIndex = 0 | 1 | 2 | 3;

export const DOCK_DIRECTORY_MODES = ["docked", "arc-drawer"] as const;
export type DockDirectoryMode = (typeof DOCK_DIRECTORY_MODES)[number];

export const DOCK_PANEL_KINDS = [
  "session",
  "session-directory",
  "terminal",
  "diff",
  "preview",
  "files",
  "settings",
  "plugin-dock",
  "workspace-main",
  "quick-commands",
  "workspace-scratchpad",
  "workspace-inspector",
] as const;
export type DockPanelKind = (typeof DOCK_PANEL_KINDS)[number];

export const WORKSPACE_LAYOUT_PRESET_IDS = [
  "single",
  "chat-plugin-right",
  "chat-bottom-dock",
  "three-column",
  "underdir",
  "standard",
  "drawer",
  "focus",
  "pair",
  "wall",
] as const;
export type WorkspaceLayoutPresetId = (typeof WORKSPACE_LAYOUT_PRESET_IDS)[number];

export interface DockPanelDescriptor {
  readonly id: string;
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
}

export interface DockGroupNode {
  readonly type: "group";
  readonly id: string;
  readonly panelIds: readonly string[];
  readonly activePanelId: string;
}

export interface DockSplitNode {
  readonly type: "split";
  readonly id: string;
  readonly direction: DockSplitDirection;
  readonly sizes: readonly number[];
  readonly children: readonly DockLayoutNode[];
}

export type DockLayoutNode = DockGroupNode | DockSplitNode;

export interface DockRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface DockArenaBounds {
  readonly width: number;
  readonly height: number;
}

export interface DockBoundsRect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
  readonly right?: number | undefined;
  readonly bottom?: number | undefined;
}

export interface DockFloatingGroup {
  readonly id: string;
  readonly tabs: readonly DockPanelDescriptor[];
  readonly activeTabId: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly zIndex: number;
}

export interface WorkspaceDockLayoutState {
  readonly version: typeof WORKSPACE_DOCK_LAYOUT_VERSION;
  readonly root: DockLayoutNode;
  readonly panels: Readonly<Record<string, DockPanelDescriptor>>;
  readonly floats: readonly DockFloatingGroup[];
  readonly directoryMode: DockDirectoryMode;
  readonly activeGroupId: string;
  readonly maximizedGroupId: string | null;
  readonly quickCommandsBarVisible: boolean;
  readonly showSinglePaneHeader: boolean;
}

export type ParsedSessionPanelId =
  | {
      readonly kind: "thread";
      readonly environmentId: string;
      readonly threadId: string;
    }
  | {
      readonly kind: "draft";
      readonly draftId: string;
    };

export interface V2DragDispositionInput {
  readonly mimeTypes: readonly string[];
  readonly clientX: number;
  readonly clientY: number;
  readonly arenaRect: DockBoundsRect;
  readonly insideComposerDropZone?: boolean | undefined;
  readonly tearOffRequested?: boolean | undefined;
  readonly targetGroupId?: string | null | undefined;
  readonly targetGroupRect?: DockBoundsRect | null | undefined;
}

export type V2DragDisposition =
  | { readonly kind: "passthrough-plain-text" }
  | { readonly kind: "composer-object-drop" }
  | { readonly kind: "spatial-dock"; readonly zone: "float" }
  | {
      readonly kind: "spatial-dock";
      readonly zone: "root-perimeter";
      readonly side: DockPerimeterSide;
    }
  | {
      readonly kind: "spatial-dock";
      readonly zone: "local-split";
      readonly groupId: string;
      readonly position: DockPerimeterSide;
    }
  | {
      readonly kind: "spatial-dock";
      readonly zone: "center-hinge";
      readonly groupId: string;
      readonly position: "center";
    }
  | { readonly kind: "none" };

export interface AltBodyDragStartInput {
  readonly altKey: boolean;
  readonly button: number;
  readonly hasNonEmptyTextSelection: boolean;
  readonly insideInteractiveControl: boolean;
  readonly onScrollbar?: boolean | undefined;
}

export interface DockPanelCloseEligibility {
  readonly allowed: boolean;
  readonly mode: "park" | "restore-parent" | "blocked-last-primary";
  readonly fallbackParentThreadId?: string | undefined;
  readonly fallbackEnvironmentId?: string | undefined;
}

const VALID_PANEL_KIND_SET = new Set<string>(DOCK_PANEL_KINDS);
const SESSION_PANEL_PREFIX = "session:";
const DRAFT_SESSION_PREFIX = "session:draft:";
const FLOAT_TEAR_OFF_OFFSET_PX = 12;
const DEFAULT_FLOAT_RECT: DockRect = { x: 80, y: 60, width: 480, height: 360 };
const DEFAULT_DIRECTORY_SPLIT_PCT = 22;
const DEFAULT_ROOT_PERIMETER_PCT = 25;

const INTERACTIVE_ALT_DRAG_TAGS = new Set<string>([
  "input",
  "textarea",
  "select",
  "option",
  "optgroup",
  "button",
  "a",
  "label",
  "summary",
  "details",
  "audio",
  "video",
  "iframe",
]);

const INTERACTIVE_ALT_DRAG_ROLES = new Set<string>([
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "option",
  "button",
  "link",
  "menu",
  "menubar",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "tab",
  "tablist",
  "slider",
  "spinbutton",
  "switch",
  "checkbox",
  "radio",
  "radiogroup",
  "scrollbar",
  "treeitem",
  "gridcell",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isUnsafeObjectKey(key: string): boolean {
  return key === "__proto__" || key === "constructor" || key === "prototype";
}

function isDirectoryPanelId(
  panelId: string,
  panels?: Readonly<Record<string, DockPanelDescriptor>> | undefined,
): boolean {
  const descriptor = panels?.[panelId];
  if (descriptor) {
    return descriptor.kind === "session-directory";
  }
  return (
    panelId === WORKSPACE_SESSION_DIRECTORY_PANEL_ID ||
    panelId.startsWith(`${WORKSPACE_SESSION_DIRECTORY_PANEL_ID}:`)
  );
}

function createMainPanelDescriptor(): DockPanelDescriptor {
  return {
    id: WORKSPACE_MAIN_PANEL_ID,
    kind: "workspace-main",
    closable: false,
  };
}

export function createSessionPanelId(environmentId: string, threadId: string): string {
  return `${SESSION_PANEL_PREFIX}${environmentId}:${threadId}`;
}

export function createDraftSessionPanelId(draftId: string): string {
  return `${DRAFT_SESSION_PREFIX}${draftId}`;
}

export function parseSessionPanelId(panelId: string): ParsedSessionPanelId | null {
  if (!panelId.startsWith(SESSION_PANEL_PREFIX)) return null;
  if (panelId.startsWith(DRAFT_SESSION_PREFIX)) {
    const draftId = panelId.slice(DRAFT_SESSION_PREFIX.length);
    return draftId.length > 0 ? { kind: "draft", draftId } : null;
  }
  const rest = panelId.slice(SESSION_PANEL_PREFIX.length);
  const separatorIndex = rest.indexOf(":");
  if (separatorIndex <= 0) return null;
  const environmentId = rest.slice(0, separatorIndex);
  const threadId = rest.slice(separatorIndex + 1);
  if (!environmentId || environmentId === "draft" || !threadId) return null;
  return { kind: "thread", environmentId, threadId };
}

export function createSessionDockPanel(options: {
  readonly environmentId?: string | undefined;
  readonly threadId?: string | undefined;
  readonly draftId?: string | undefined;
  readonly title?: string | undefined;
  readonly parentThreadId?: string | undefined;
  readonly isSideChat?: boolean | undefined;
  readonly closable?: boolean | undefined;
}): DockPanelDescriptor {
  const environmentId = options.environmentId?.trim();
  const threadId = options.threadId?.trim();
  const draftId = options.draftId?.trim();
  const parentThreadId = options.parentThreadId?.trim();
  const title = options.title?.trim();

  const isThreadSession = Boolean(environmentId && threadId);
  const resolvedDraftId = isThreadSession ? undefined : draftId || "default";
  const id = isThreadSession
    ? createSessionPanelId(environmentId!, threadId!)
    : createDraftSessionPanelId(resolvedDraftId!);

  return {
    id,
    kind: "session",
    ...(environmentId ? { environmentId } : {}),
    ...(threadId ? { threadId } : {}),
    ...(resolvedDraftId ? { draftId: resolvedDraftId } : {}),
    ...(parentThreadId ? { parentThreadId } : {}),
    ...(options.isSideChat !== undefined ? { isSideChat: options.isSideChat } : {}),
    ...(title ? { title } : {}),
    closable: options.closable ?? true,
  };
}

export function createDockPanelDescriptor(input: {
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
}): DockPanelDescriptor {
  if (input.kind === "workspace-main") {
    return createMainPanelDescriptor();
  }
  const trimmedId = input.id?.trim();
  const targetId = input.targetId?.trim();
  const diffItemId = input.diffItemId?.trim();
  const diffRevision = input.diffRevision?.trim();
  const environmentId = input.environmentId?.trim();
  const threadId = input.threadId?.trim();
  const parentThreadId = input.parentThreadId?.trim();
  const draftId = input.draftId?.trim();
  const title = input.title?.trim();

  let id: string;
  if (trimmedId && trimmedId.length > 0) {
    id = trimmedId;
  } else if (input.kind === "session") {
    id =
      environmentId && threadId
        ? createSessionPanelId(environmentId, threadId)
        : createDraftSessionPanelId(draftId || "default");
  } else if (input.kind === "plugin-dock" && input.pluginId) {
    id = `plugin-dock:${input.pluginId}`;
  } else if (input.kind === "diff") {
    const scopeParts = [environmentId, threadId, diffItemId, targetId].filter(
      (part): part is string => Boolean(part && part.length > 0),
    );
    id = scopeParts.length > 0 ? `diff:${scopeParts.join(":")}` : "diff";
  } else if (targetId && targetId.length > 0) {
    id = `${input.kind}:${targetId}`;
  } else {
    id = input.kind;
  }

  return {
    id,
    kind: input.kind,
    ...(input.pluginId ? { pluginId: input.pluginId } : {}),
    ...(targetId ? { targetId } : {}),
    ...(diffItemId ? { diffItemId } : {}),
    ...(diffRevision ? { diffRevision } : {}),
    ...(title ? { title } : {}),
    ...(environmentId ? { environmentId } : {}),
    ...(threadId ? { threadId } : {}),
    ...(parentThreadId ? { parentThreadId } : {}),
    ...(input.isSideChat !== undefined ? { isSideChat: input.isSideChat } : {}),
    ...(draftId ? { draftId } : {}),
    closable: input.closable ?? true,
  };
}

export function createDefaultWorkspaceLayout(options?: {
  readonly quickCommandsBarVisible?: boolean | undefined;
  readonly showSinglePaneHeader?: boolean | undefined;
  readonly directoryMode?: DockDirectoryMode | undefined;
}): WorkspaceDockLayoutState {
  return {
    version: WORKSPACE_DOCK_LAYOUT_VERSION,
    root: {
      type: "group",
      id: WORKSPACE_MAIN_GROUP_ID,
      panelIds: [WORKSPACE_MAIN_PANEL_ID],
      activePanelId: WORKSPACE_MAIN_PANEL_ID,
    },
    panels: {
      [WORKSPACE_MAIN_PANEL_ID]: createMainPanelDescriptor(),
    },
    floats: [],
    directoryMode: options?.directoryMode ?? "docked",
    activeGroupId: WORKSPACE_MAIN_GROUP_ID,
    maximizedGroupId: null,
    quickCommandsBarVisible: options?.quickCommandsBarVisible ?? true,
    showSinglePaneHeader: options?.showSinglePaneHeader ?? false,
  };
}

function buildPresetSessionPanels(
  count: number,
  provided?: readonly DockPanelDescriptor[] | undefined,
): DockPanelDescriptor[] {
  const result: DockPanelDescriptor[] = [];
  const usedIds = new Set<string>();
  if (provided) {
    for (const candidate of provided) {
      if (result.length >= count) break;
      if (usedIds.has(candidate.id)) continue;
      usedIds.add(candidate.id);
      result.push(candidate);
    }
  }
  let slot = 1;
  while (result.length < count) {
    const panel = createSessionDockPanel({ draftId: `slot-${slot}` });
    slot += 1;
    if (usedIds.has(panel.id)) continue;
    usedIds.add(panel.id);
    result.push(panel);
  }
  return result;
}

function createParallelSessionsNode(
  sessions: readonly DockPanelDescriptor[],
  splitId: string,
): DockLayoutNode {
  if (sessions.length <= 1) {
    const first = sessions[0] ?? createSessionDockPanel({ draftId: "slot-1" });
    return {
      type: "group",
      id: "dock-group-session-1",
      panelIds: [first.id],
      activePanelId: first.id,
    };
  }
  const equal = 100 / sessions.length;
  return {
    type: "split",
    id: splitId,
    direction: "horizontal",
    sizes: normalizeSplitSizes(
      sessions.map(() => equal),
      sessions.length,
    ),
    children: sessions.map((session, index) => ({
      type: "group",
      id: `dock-group-session-${index + 1}`,
      panelIds: [session.id],
      activePanelId: session.id,
    })),
  };
}

function indexPanels(list: readonly DockPanelDescriptor[]): Record<string, DockPanelDescriptor> {
  const panels: Record<string, DockPanelDescriptor> = {};
  for (const descriptor of list) {
    panels[descriptor.id] = descriptor;
  }
  return panels;
}

export function createPresetWorkspaceLayout(
  preset: WorkspaceLayoutPresetId,
  options?: {
    readonly quickCommandsBarVisible?: boolean | undefined;
    readonly showSinglePaneHeader?: boolean | undefined;
    readonly directoryMode?: DockDirectoryMode | undefined;
    readonly sessions?: readonly DockPanelDescriptor[] | undefined;
  },
): WorkspaceDockLayoutState {
  const quickCommandsBarVisible = options?.quickCommandsBarVisible ?? true;
  const showSinglePaneHeader = options?.showSinglePaneHeader ?? false;

  if (preset === "single") {
    return createDefaultWorkspaceLayout({
      quickCommandsBarVisible,
      showSinglePaneHeader,
      directoryMode: options?.directoryMode,
    });
  }

  if (preset === "underdir") {
    const directoryPanel = createDockPanelDescriptor({ kind: "session-directory" });
    const terminalPanel = createDockPanelDescriptor({ kind: "terminal" });
    const previewPanel = createDockPanelDescriptor({ kind: "preview" });
    const sessionCount = Math.max(2, Math.min(3, options?.sessions?.length ?? 2));
    const sessions = buildPresetSessionPanels(sessionCount, options?.sessions);

    return {
      version: WORKSPACE_DOCK_LAYOUT_VERSION,
      root: {
        type: "split",
        id: "dock-split-root",
        direction: "horizontal",
        sizes: [24, 76],
        children: [
          {
            type: "split",
            id: "dock-split-left-rail",
            direction: "vertical",
            sizes: [62, 38],
            children: [
              {
                type: "group",
                id: "dock-group-directory",
                panelIds: [directoryPanel.id],
                activePanelId: directoryPanel.id,
              },
              {
                type: "group",
                id: "dock-group-left-aux",
                panelIds: [terminalPanel.id, previewPanel.id],
                activePanelId: terminalPanel.id,
              },
            ],
          },
          createParallelSessionsNode(sessions, "dock-split-sessions"),
        ],
      },
      panels: indexPanels([directoryPanel, terminalPanel, previewPanel, ...sessions]),
      floats: [],
      directoryMode: "docked",
      activeGroupId: "dock-group-session-1",
      maximizedGroupId: null,
      quickCommandsBarVisible,
      showSinglePaneHeader,
    };
  }

  if (preset === "standard") {
    const directoryPanel = createDockPanelDescriptor({ kind: "session-directory" });
    const terminalPanel = createDockPanelDescriptor({ kind: "terminal" });
    const diffPanel = createDockPanelDescriptor({ kind: "diff" });
    const previewPanel = createDockPanelDescriptor({ kind: "preview" });
    const sessionCount = Math.max(2, Math.min(3, options?.sessions?.length ?? 2));
    const sessions = buildPresetSessionPanels(sessionCount, options?.sessions);

    return {
      version: WORKSPACE_DOCK_LAYOUT_VERSION,
      root: {
        type: "split",
        id: "dock-split-root",
        direction: "horizontal",
        sizes: [22, 78],
        children: [
          {
            type: "group",
            id: "dock-group-directory",
            panelIds: [directoryPanel.id],
            activePanelId: directoryPanel.id,
          },
          {
            type: "split",
            id: "dock-split-workspace",
            direction: "vertical",
            sizes: [76, 24],
            children: [
              createParallelSessionsNode(sessions, "dock-split-sessions"),
              {
                type: "group",
                id: "dock-group-bottom-workbench",
                panelIds: [terminalPanel.id, diffPanel.id, previewPanel.id],
                activePanelId: terminalPanel.id,
              },
            ],
          },
        ],
      },
      panels: indexPanels([directoryPanel, terminalPanel, diffPanel, previewPanel, ...sessions]),
      floats: [],
      directoryMode: "docked",
      activeGroupId: "dock-group-session-1",
      maximizedGroupId: null,
      quickCommandsBarVisible,
      showSinglePaneHeader,
    };
  }

  if (preset === "drawer") {
    const terminalPanel = createDockPanelDescriptor({ kind: "terminal" });
    const diffPanel = createDockPanelDescriptor({ kind: "diff" });
    const previewPanel = createDockPanelDescriptor({ kind: "preview" });
    const sessionCount = Math.max(2, Math.min(3, options?.sessions?.length ?? 2));
    const sessions = buildPresetSessionPanels(sessionCount, options?.sessions);

    return {
      version: WORKSPACE_DOCK_LAYOUT_VERSION,
      root: {
        type: "split",
        id: "dock-split-root",
        direction: "vertical",
        sizes: [78, 22],
        children: [
          createParallelSessionsNode(sessions, "dock-split-sessions"),
          {
            type: "group",
            id: "dock-group-bottom-workbench",
            panelIds: [terminalPanel.id, diffPanel.id, previewPanel.id],
            activePanelId: terminalPanel.id,
          },
        ],
      },
      panels: indexPanels([terminalPanel, diffPanel, previewPanel, ...sessions]),
      floats: [],
      directoryMode: "arc-drawer",
      activeGroupId: "dock-group-session-1",
      maximizedGroupId: null,
      quickCommandsBarVisible,
      showSinglePaneHeader,
    };
  }

  if (preset === "focus") {
    const [session] = buildPresetSessionPanels(1, options?.sessions);
    const primary = session!;
    return {
      version: WORKSPACE_DOCK_LAYOUT_VERSION,
      root: {
        type: "group",
        id: "dock-group-session-1",
        panelIds: [primary.id],
        activePanelId: primary.id,
      },
      panels: indexPanels([primary]),
      floats: [],
      directoryMode: "arc-drawer",
      activeGroupId: "dock-group-session-1",
      maximizedGroupId: null,
      quickCommandsBarVisible,
      showSinglePaneHeader,
    };
  }

  if (preset === "pair") {
    const [leftSession, rightSession] = buildPresetSessionPanels(2, options?.sessions);
    const s1 = leftSession!;
    const s2 = rightSession!;
    const directoryMode = options?.directoryMode ?? "docked";

    if (directoryMode === "arc-drawer") {
      return {
        version: WORKSPACE_DOCK_LAYOUT_VERSION,
        root: {
          type: "split",
          id: "dock-split-root",
          direction: "horizontal",
          sizes: [50, 50],
          children: [
            {
              type: "group",
              id: "dock-group-session-1",
              panelIds: [s1.id],
              activePanelId: s1.id,
            },
            {
              type: "group",
              id: "dock-group-session-2",
              panelIds: [s2.id],
              activePanelId: s2.id,
            },
          ],
        },
        panels: indexPanels([s1, s2]),
        floats: [],
        directoryMode: "arc-drawer",
        activeGroupId: "dock-group-session-1",
        maximizedGroupId: null,
        quickCommandsBarVisible,
        showSinglePaneHeader,
      };
    }

    const directoryPanel = createDockPanelDescriptor({ kind: "session-directory" });
    return {
      version: WORKSPACE_DOCK_LAYOUT_VERSION,
      root: {
        type: "split",
        id: "dock-split-root",
        direction: "horizontal",
        sizes: [20, 40, 40],
        children: [
          {
            type: "group",
            id: "dock-group-directory",
            panelIds: [directoryPanel.id],
            activePanelId: directoryPanel.id,
          },
          {
            type: "group",
            id: "dock-group-session-1",
            panelIds: [s1.id],
            activePanelId: s1.id,
          },
          {
            type: "group",
            id: "dock-group-session-2",
            panelIds: [s2.id],
            activePanelId: s2.id,
          },
        ],
      },
      panels: indexPanels([directoryPanel, s1, s2]),
      floats: [],
      directoryMode: "docked",
      activeGroupId: "dock-group-session-1",
      maximizedGroupId: null,
      quickCommandsBarVisible,
      showSinglePaneHeader,
    };
  }

  if (preset === "wall") {
    const [s1, s2, s3, s4] = buildPresetSessionPanels(4, options?.sessions);
    return {
      version: WORKSPACE_DOCK_LAYOUT_VERSION,
      root: {
        type: "split",
        id: "dock-split-root",
        direction: "vertical",
        sizes: [50, 50],
        children: [
          {
            type: "split",
            id: "dock-split-wall-top",
            direction: "horizontal",
            sizes: [50, 50],
            children: [
              {
                type: "group",
                id: "dock-group-session-1",
                panelIds: [s1!.id],
                activePanelId: s1!.id,
              },
              {
                type: "group",
                id: "dock-group-session-2",
                panelIds: [s2!.id],
                activePanelId: s2!.id,
              },
            ],
          },
          {
            type: "split",
            id: "dock-split-wall-bottom",
            direction: "horizontal",
            sizes: [50, 50],
            children: [
              {
                type: "group",
                id: "dock-group-session-3",
                panelIds: [s3!.id],
                activePanelId: s3!.id,
              },
              {
                type: "group",
                id: "dock-group-session-4",
                panelIds: [s4!.id],
                activePanelId: s4!.id,
              },
            ],
          },
        ],
      },
      panels: indexPanels([s1!, s2!, s3!, s4!]),
      floats: [],
      directoryMode: "arc-drawer",
      activeGroupId: "dock-group-session-1",
      maximizedGroupId: null,
      quickCommandsBarVisible,
      showSinglePaneHeader,
    };
  }

  const mainPanel = createMainPanelDescriptor();
  const pluginPanel = createDockPanelDescriptor({ kind: "plugin-dock" });
  const scratchpadPanel = createDockPanelDescriptor({ kind: "workspace-scratchpad" });
  const quickCommandsPanel = createDockPanelDescriptor({ kind: "quick-commands" });

  if (preset === "chat-plugin-right") {
    return {
      version: WORKSPACE_DOCK_LAYOUT_VERSION,
      root: {
        type: "split",
        id: "dock-split-root",
        direction: "horizontal",
        sizes: [68, 32],
        children: [
          {
            type: "group",
            id: WORKSPACE_MAIN_GROUP_ID,
            panelIds: [mainPanel.id],
            activePanelId: mainPanel.id,
          },
          {
            type: "group",
            id: "dock-group-right",
            panelIds: [pluginPanel.id],
            activePanelId: pluginPanel.id,
          },
        ],
      },
      panels: {
        [mainPanel.id]: mainPanel,
        [pluginPanel.id]: pluginPanel,
      },
      floats: [],
      directoryMode: options?.directoryMode ?? "docked",
      activeGroupId: WORKSPACE_MAIN_GROUP_ID,
      maximizedGroupId: null,
      quickCommandsBarVisible,
      showSinglePaneHeader,
    };
  }

  if (preset === "chat-bottom-dock") {
    return {
      version: WORKSPACE_DOCK_LAYOUT_VERSION,
      root: {
        type: "split",
        id: "dock-split-root",
        direction: "vertical",
        sizes: [66, 34],
        children: [
          {
            type: "group",
            id: WORKSPACE_MAIN_GROUP_ID,
            panelIds: [mainPanel.id],
            activePanelId: mainPanel.id,
          },
          {
            type: "group",
            id: "dock-group-bottom",
            panelIds: [quickCommandsPanel.id, scratchpadPanel.id, pluginPanel.id],
            activePanelId: quickCommandsPanel.id,
          },
        ],
      },
      panels: {
        [mainPanel.id]: mainPanel,
        [quickCommandsPanel.id]: quickCommandsPanel,
        [scratchpadPanel.id]: scratchpadPanel,
        [pluginPanel.id]: pluginPanel,
      },
      floats: [],
      directoryMode: options?.directoryMode ?? "docked",
      activeGroupId: WORKSPACE_MAIN_GROUP_ID,
      maximizedGroupId: null,
      quickCommandsBarVisible,
      showSinglePaneHeader,
    };
  }

  return {
    version: WORKSPACE_DOCK_LAYOUT_VERSION,
    root: {
      type: "split",
      id: "dock-split-root",
      direction: "horizontal",
      sizes: [52, 24, 24],
      children: [
        {
          type: "group",
          id: WORKSPACE_MAIN_GROUP_ID,
          panelIds: [mainPanel.id],
          activePanelId: mainPanel.id,
        },
        {
          type: "group",
          id: "dock-group-middle",
          panelIds: [pluginPanel.id],
          activePanelId: pluginPanel.id,
        },
        {
          type: "group",
          id: "dock-group-right",
          panelIds: [scratchpadPanel.id],
          activePanelId: scratchpadPanel.id,
        },
      ],
    },
    panels: {
      [mainPanel.id]: mainPanel,
      [pluginPanel.id]: pluginPanel,
      [scratchpadPanel.id]: scratchpadPanel,
    },
    floats: [],
    directoryMode: options?.directoryMode ?? "docked",
    activeGroupId: WORKSPACE_MAIN_GROUP_ID,
    maximizedGroupId: null,
    quickCommandsBarVisible,
    showSinglePaneHeader,
  };
}

export function normalizeSplitSizes(
  rawSizes: readonly number[],
  childCount: number,
  minPct: number = WORKSPACE_MIN_PANE_SIZE_PCT,
): number[] {
  if (childCount <= 0) return [];
  if (childCount === 1) return [100];

  const effectiveMin = Math.min(minPct, 100 / childCount);
  const equal = 100 / childCount;
  const sanitized = Array.from({ length: childCount }, (_, index) => {
    const value = rawSizes[index];
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : equal;
  });

  const initialTotal = sanitized.reduce((sum, item) => sum + item, 0);
  const scaled =
    initialTotal > 0 ? sanitized.map((value) => (value / initialTotal) * 100) : sanitized;

  const clamped = scaled.map((value) => Math.max(effectiveMin, value));
  const clampedTotal = clamped.reduce((sum, item) => sum + item, 0);
  if (clampedTotal <= 100.0001) {
    const remainder = 100 - clampedTotal;
    if (Math.abs(remainder) > 0.0001 && clamped.length > 0) {
      clamped[clamped.length - 1] = (clamped[clamped.length - 1] ?? 0) + remainder;
    }
    return clamped.map((value) => Math.round(value * 100) / 100);
  }

  // Proportionally shrink branches above the floor so every pane respects effectiveMin.
  const excess = clampedTotal - 100;
  const reducible = clamped.reduce((sum, value) => sum + Math.max(0, value - effectiveMin), 0);
  const adjusted =
    reducible > 0
      ? clamped.map((value) => {
          const room = Math.max(0, value - effectiveMin);
          return value - (room / reducible) * excess;
        })
      : Array.from({ length: childCount }, () => equal);

  return adjusted.map((value) => Math.round(value * 100) / 100);
}

export function clampSplitSizesToMinPx(
  sizesPct: readonly number[],
  containerSpanPx: number,
  minSpanPx: number = WORKSPACE_MIN_COLUMN_WIDTH_PX,
): number[] {
  const childCount = sizesPct.length;
  if (childCount <= 0) return [];
  if (childCount === 1) return [100];
  if (
    !Number.isFinite(containerSpanPx) ||
    containerSpanPx <= 0 ||
    !Number.isFinite(minSpanPx) ||
    minSpanPx <= 0
  ) {
    return normalizeSplitSizes(sizesPct, childCount);
  }

  const rawMinPct = (minSpanPx / containerSpanPx) * 100;
  const ceiledMinPct = Math.ceil(rawMinPct * 100) / 100;
  const effectiveMinPct = Math.min(ceiledMinPct, 100 / childCount);
  const normalized = normalizeSplitSizes(sizesPct, childCount, effectiveMinPct);

  // Absorb rounding drift on the widest branch so percentages sum to 100 without violating the floor.
  const roundedTotal = Math.round(normalized.reduce((sum, v) => sum + v, 0) * 100) / 100;
  const drift = Math.round((100 - roundedTotal) * 100) / 100;
  if (Math.abs(drift) >= 0.01 && normalized.length > 0) {
    let widestIndex = 0;
    for (let index = 1; index < normalized.length; index += 1) {
      if ((normalized[index] ?? 0) > (normalized[widestIndex] ?? 0)) {
        widestIndex = index;
      }
    }
    normalized[widestIndex] = Math.round(((normalized[widestIndex] ?? 0) + drift) * 100) / 100;
  }

  return normalized;
}

export function clampFloatingGroupRect(
  rect: DockRect,
  arenaWidth: number,
  arenaHeight: number,
): DockRect {
  const margin = WORKSPACE_FLOAT_ARENA_MARGIN_PX;
  const validArenaWidth = Number.isFinite(arenaWidth) && arenaWidth > 0 ? arenaWidth : 0;
  const validArenaHeight = Number.isFinite(arenaHeight) && arenaHeight > 0 ? arenaHeight : 0;

  const rawWidth = Number.isFinite(rect.width) ? rect.width : WORKSPACE_MIN_FLOAT_WIDTH_PX;
  const rawHeight = Number.isFinite(rect.height) ? rect.height : WORKSPACE_MIN_FLOAT_HEIGHT_PX;
  const maxWidth =
    validArenaWidth > 0
      ? Math.max(WORKSPACE_MIN_FLOAT_WIDTH_PX, validArenaWidth - margin * 2)
      : Number.POSITIVE_INFINITY;
  const maxHeight =
    validArenaHeight > 0
      ? Math.max(WORKSPACE_MIN_FLOAT_HEIGHT_PX, validArenaHeight - margin * 2)
      : Number.POSITIVE_INFINITY;

  const width = Math.min(Math.max(rawWidth, WORKSPACE_MIN_FLOAT_WIDTH_PX), maxWidth);
  const height = Math.min(Math.max(rawHeight, WORKSPACE_MIN_FLOAT_HEIGHT_PX), maxHeight);

  const rawX = Number.isFinite(rect.x) ? rect.x : margin;
  const rawY = Number.isFinite(rect.y) ? rect.y : margin;
  const maxX =
    validArenaWidth > 0
      ? Math.max(margin, validArenaWidth - width - margin)
      : Number.POSITIVE_INFINITY;
  const maxY =
    validArenaHeight > 0
      ? Math.max(margin, validArenaHeight - height - margin)
      : Number.POSITIVE_INFINITY;

  const x = Math.min(Math.max(rawX, margin), maxX);
  const y = Math.min(Math.max(rawY, margin), maxY);

  return { x, y, width, height };
}

export function listDockGroups(node: DockLayoutNode): DockGroupNode[] {
  if (node.type === "group") return [node];
  const groups: DockGroupNode[] = [];
  for (const child of node.children) {
    groups.push(...listDockGroups(child));
  }
  return groups;
}

export function countDockGroups(node: DockLayoutNode): number {
  return listDockGroups(node).length;
}

export function countDockPanels(state: WorkspaceDockLayoutState): number {
  return Object.keys(state.panels).length;
}

export function findDockGroupById(node: DockLayoutNode, groupId: string): DockGroupNode | null {
  if (node.type === "group") {
    return node.id === groupId ? node : null;
  }
  for (const child of node.children) {
    const match = findDockGroupById(child, groupId);
    if (match) return match;
  }
  return null;
}

export function findGroupContainingPanel(
  node: DockLayoutNode,
  panelId: string,
): DockGroupNode | null {
  if (node.type === "group") {
    return node.panelIds.includes(panelId) ? node : null;
  }
  for (const child of node.children) {
    const match = findGroupContainingPanel(child, panelId);
    if (match) return match;
  }
  return null;
}

function findFloatContainingPanel(
  floats: readonly DockFloatingGroup[],
  panelId: string,
): { readonly floatGroup: DockFloatingGroup; readonly tab: DockPanelDescriptor } | null {
  for (const floatGroup of floats) {
    const tab = floatGroup.tabs.find((entry) => entry.id === panelId);
    if (tab) return { floatGroup, tab };
  }
  return null;
}

function collectNodeIds(node: DockLayoutNode, target: Set<string>): void {
  target.add(node.id);
  if (node.type === "split") {
    for (const child of node.children) {
      collectNodeIds(child, target);
    }
  }
}

function createUniqueNodeId(root: DockLayoutNode, prefix: string): string {
  const existing = new Set<string>();
  collectNodeIds(root, existing);
  let index = 1;
  while (existing.has(`${prefix}-${index}`)) {
    index += 1;
  }
  return `${prefix}-${index}`;
}

function createUniqueFloatId(floats: readonly DockFloatingGroup[]): string {
  const existing = new Set(floats.map((entry) => entry.id));
  let index = 1;
  while (existing.has(`dock-float-${index}`)) {
    index += 1;
  }
  return `dock-float-${index}`;
}

function getNextFloatZIndex(floats: readonly DockFloatingGroup[]): number {
  let maxZ = 0;
  for (const entry of floats) {
    if (entry.zIndex > maxZ) maxZ = entry.zIndex;
  }
  return maxZ + 1;
}

function pruneLayoutNode(node: DockLayoutNode): DockLayoutNode | null {
  if (node.type === "group") {
    if (node.panelIds.length === 0) return null;
    const activePanelId = node.panelIds.includes(node.activePanelId)
      ? node.activePanelId
      : (node.panelIds[0] ?? WORKSPACE_MAIN_PANEL_ID);
    return activePanelId === node.activePanelId ? node : { ...node, activePanelId };
  }

  const nextChildren: DockLayoutNode[] = [];
  const nextSizes: number[] = [];

  for (let index = 0; index < node.children.length; index += 1) {
    const child = node.children[index];
    if (!child) continue;
    const pruned = pruneLayoutNode(child);
    if (!pruned) continue;
    const weight = node.sizes[index] ?? 100 / node.children.length;

    // Flatten adjacent nested splits sharing the same orientation to keep the tree shallow.
    if (pruned.type === "split" && pruned.direction === node.direction) {
      const normalizedNested = normalizeSplitSizes(pruned.sizes, pruned.children.length);
      for (let nestedIndex = 0; nestedIndex < pruned.children.length; nestedIndex += 1) {
        const nestedChild = pruned.children[nestedIndex];
        if (!nestedChild) continue;
        nextChildren.push(nestedChild);
        nextSizes.push((weight * (normalizedNested[nestedIndex] ?? 100)) / 100);
      }
    } else {
      nextChildren.push(pruned);
      nextSizes.push(weight);
    }
  }

  if (nextChildren.length === 0) return null;
  if (nextChildren.length === 1) return nextChildren[0] ?? null;

  return {
    ...node,
    children: nextChildren,
    sizes: normalizeSplitSizes(nextSizes, nextChildren.length),
  };
}

function removePanelFromTree(node: DockLayoutNode, panelId: string): DockLayoutNode {
  if (node.type === "group") {
    if (!node.panelIds.includes(panelId)) return node;
    const nextPanelIds = node.panelIds.filter((id) => id !== panelId);
    const removedIndex = node.panelIds.indexOf(panelId);
    const nextActive =
      node.activePanelId === panelId
        ? (nextPanelIds[Math.min(removedIndex, nextPanelIds.length - 1)] ?? nextPanelIds[0] ?? "")
        : node.activePanelId;
    return {
      ...node,
      panelIds: nextPanelIds,
      activePanelId: nextActive,
    };
  }
  return {
    ...node,
    children: node.children.map((child) => removePanelFromTree(child, panelId)),
  };
}

function mapGroupInTree(
  node: DockLayoutNode,
  groupId: string,
  transform: (group: DockGroupNode) => DockLayoutNode,
): DockLayoutNode {
  if (node.type === "group") {
    return node.id === groupId ? transform(node) : node;
  }
  let changed = false;
  const nextChildren = node.children.map((child) => {
    const mapped = mapGroupInTree(child, groupId, transform);
    if (mapped !== child) changed = true;
    return mapped;
  });
  return changed ? { ...node, children: nextChildren } : node;
}

function updateSplitSizesInTree(
  node: DockLayoutNode,
  splitId: string,
  sizes: readonly number[],
  containerSpanPx?: number | undefined,
  minSpanPx?: number | undefined,
): DockLayoutNode {
  if (node.type === "group") return node;
  if (node.id === splitId) {
    const nextSizes =
      containerSpanPx !== undefined && Number.isFinite(containerSpanPx) && containerSpanPx > 0
        ? clampSplitSizesToMinPx(
            sizes.slice(0, node.children.length),
            containerSpanPx,
            minSpanPx ?? WORKSPACE_MIN_COLUMN_WIDTH_PX,
          )
        : normalizeSplitSizes(sizes, node.children.length);
    return {
      ...node,
      sizes: nextSizes,
    };
  }
  let changed = false;
  const nextChildren = node.children.map((child) => {
    const updated = updateSplitSizesInTree(child, splitId, sizes, containerSpanPx, minSpanPx);
    if (updated !== child) changed = true;
    return updated;
  });
  return changed ? { ...node, children: nextChildren } : node;
}

function reconcileLayoutState(
  state: WorkspaceDockLayoutState,
  options?: { readonly ensureMainPanel?: boolean | undefined },
): WorkspaceDockLayoutState {
  const panels: Record<string, DockPanelDescriptor> = {};
  for (const [id, descriptor] of Object.entries(state.panels)) {
    if (id === WORKSPACE_MAIN_PANEL_ID) {
      panels[id] = createMainPanelDescriptor();
      continue;
    }
    panels[id] = { ...descriptor, id };
  }

  const pruned = pruneLayoutNode(state.root);
  let root: DockLayoutNode = pruned ?? {
    type: "group",
    id: WORKSPACE_MAIN_GROUP_ID,
    panelIds: [WORKSPACE_MAIN_PANEL_ID],
    activePanelId: WORKSPACE_MAIN_PANEL_ID,
  };

  if (options?.ensureMainPanel && !findGroupContainingPanel(root, WORKSPACE_MAIN_PANEL_ID)) {
    panels[WORKSPACE_MAIN_PANEL_ID] = createMainPanelDescriptor();
    const firstGroup = listDockGroups(root)[0];
    if (firstGroup) {
      root = mapGroupInTree(root, firstGroup.id, (group) => ({
        ...group,
        panelIds: [WORKSPACE_MAIN_PANEL_ID, ...group.panelIds],
        activePanelId: group.activePanelId || WORKSPACE_MAIN_PANEL_ID,
      }));
    } else {
      root = {
        type: "group",
        id: WORKSPACE_MAIN_GROUP_ID,
        panelIds: [WORKSPACE_MAIN_PANEL_ID],
        activePanelId: WORKSPACE_MAIN_PANEL_ID,
      };
    }
  }

  const groups = listDockGroups(root);
  const referencedPanelIds = new Set<string>();
  for (const group of groups) {
    for (const panelId of group.panelIds) {
      referencedPanelIds.add(panelId);
    }
  }
  const activePanels: Record<string, DockPanelDescriptor> = {};
  for (const panelId of referencedPanelIds) {
    activePanels[panelId] =
      panels[panelId] ??
      (panelId === WORKSPACE_MAIN_PANEL_ID
        ? createMainPanelDescriptor()
        : createDockPanelDescriptor({ id: panelId, kind: "plugin-dock" }));
  }

  const seenFloatIds = new Set<string>();
  const seenFloatPanelIds = new Set<string>(referencedPanelIds);
  const reconciledFloats: DockFloatingGroup[] = [];
  for (const entry of state.floats) {
    if (!entry.id || seenFloatIds.has(entry.id)) continue;
    const validTabs: DockPanelDescriptor[] = [];
    for (const tab of entry.tabs) {
      if (!tab.id || seenFloatPanelIds.has(tab.id)) continue;
      seenFloatPanelIds.add(tab.id);
      validTabs.push(tab);
    }
    if (validTabs.length === 0) continue;
    seenFloatIds.add(entry.id);
    const activeTabId = validTabs.some((tab) => tab.id === entry.activeTabId)
      ? entry.activeTabId
      : validTabs[0]!.id;
    reconciledFloats.push({
      ...entry,
      tabs: validTabs,
      activeTabId,
      width: Math.max(WORKSPACE_MIN_FLOAT_WIDTH_PX, entry.width),
      height: Math.max(WORKSPACE_MIN_FLOAT_HEIGHT_PX, entry.height),
      x: Math.max(WORKSPACE_FLOAT_ARENA_MARGIN_PX, entry.x),
      y: Math.max(WORKSPACE_FLOAT_ARENA_MARGIN_PX, entry.y),
      zIndex: Number.isFinite(entry.zIndex) && entry.zIndex > 0 ? entry.zIndex : 1,
    });
  }

  const firstContentGroup = groups.find((group) =>
    group.panelIds.some((id) => !isDirectoryPanelId(id, activePanels)),
  );
  const activeGroupId = groups.some((group) => group.id === state.activeGroupId)
    ? state.activeGroupId
    : (findGroupContainingPanel(root, WORKSPACE_MAIN_PANEL_ID)?.id ??
      firstContentGroup?.id ??
      groups[0]?.id ??
      WORKSPACE_MAIN_GROUP_ID);

  const maximizedGroupId =
    state.maximizedGroupId !== null &&
    groups.length > 1 &&
    groups.some((group) => group.id === state.maximizedGroupId)
      ? state.maximizedGroupId
      : null;

  return {
    version: WORKSPACE_DOCK_LAYOUT_VERSION,
    root,
    panels: activePanels,
    floats: reconciledFloats,
    directoryMode: state.directoryMode,
    activeGroupId,
    maximizedGroupId,
    quickCommandsBarVisible: state.quickCommandsBarVisible,
    showSinglePaneHeader: state.showSinglePaneHeader,
  };
}

function listPrimaryContentPanelIdsInRoot(state: WorkspaceDockLayoutState): string[] {
  const result: string[] = [];
  for (const group of listDockGroups(state.root)) {
    for (const panelId of group.panelIds) {
      if (!isDirectoryPanelId(panelId, state.panels)) {
        result.push(panelId);
      }
    }
  }
  return result;
}

export function canCloseDockPanel(
  state: WorkspaceDockLayoutState,
  panelId: string,
): DockPanelCloseEligibility {
  const floatingMatch = findFloatContainingPanel(state.floats, panelId);
  if (floatingMatch) {
    if (floatingMatch.tab.closable === false || panelId === WORKSPACE_MAIN_PANEL_ID) {
      return { allowed: false, mode: "blocked-last-primary" };
    }
    return { allowed: true, mode: "park" };
  }

  const group = findGroupContainingPanel(state.root, panelId);
  const panel = state.panels[panelId];
  if (!group || !panel) {
    return { allowed: false, mode: "blocked-last-primary" };
  }
  if (panel.kind === "workspace-main" || panel.closable === false) {
    return { allowed: false, mode: "blocked-last-primary" };
  }

  if (panel.kind === "session-directory") {
    const totalRootPanels = listDockGroups(state.root).reduce(
      (count, entry) => count + entry.panelIds.length,
      0,
    );
    return totalRootPanels > 1
      ? { allowed: true, mode: "park" }
      : { allowed: false, mode: "blocked-last-primary" };
  }

  const contentPanelIds = listPrimaryContentPanelIdsInRoot(state);
  if (contentPanelIds.length > 1) {
    return { allowed: true, mode: "park" };
  }

  if (contentPanelIds.length === 1 && contentPanelIds[0] === panelId) {
    if (panel.isSideChat || panel.parentThreadId) {
      return {
        allowed: true,
        mode: "restore-parent",
        ...(panel.parentThreadId ? { fallbackParentThreadId: panel.parentThreadId } : {}),
        ...(panel.environmentId ? { fallbackEnvironmentId: panel.environmentId } : {}),
      };
    }
    return { allowed: false, mode: "blocked-last-primary" };
  }

  return { allowed: false, mode: "blocked-last-primary" };
}

export function closeOrRestoreLastDockPanel(
  state: WorkspaceDockLayoutState,
  panelId: string,
  createFallbackDraftPanel?: (() => DockPanelDescriptor) | undefined,
): WorkspaceDockLayoutState {
  const eligibility = canCloseDockPanel(state, panelId);
  if (!eligibility.allowed) {
    return state;
  }

  const floatingMatch = findFloatContainingPanel(state.floats, panelId);
  if (floatingMatch) {
    return closeFloatingPanel(state, floatingMatch.floatGroup.id, panelId);
  }

  if (eligibility.mode === "park") {
    const nextRoot = removePanelFromTree(state.root, panelId);
    const { [panelId]: _removed, ...remainingPanels } = state.panels;
    return reconcileLayoutState({
      ...state,
      root: nextRoot,
      panels: remainingPanels,
    });
  }

  const group = findGroupContainingPanel(state.root, panelId);
  if (!group) return state;

  const replacement =
    eligibility.fallbackParentThreadId && eligibility.fallbackEnvironmentId
      ? createSessionDockPanel({
          environmentId: eligibility.fallbackEnvironmentId,
          threadId: eligibility.fallbackParentThreadId,
        })
      : createFallbackDraftPanel
        ? createFallbackDraftPanel()
        : createSessionDockPanel({
            draftId: "new",
            ...(eligibility.fallbackEnvironmentId
              ? { environmentId: eligibility.fallbackEnvironmentId }
              : {}),
          });

  const nextRoot = mapGroupInTree(state.root, group.id, (current) => ({
    ...current,
    panelIds: current.panelIds.map((id) => (id === panelId ? replacement.id : id)),
    activePanelId: current.activePanelId === panelId ? replacement.id : current.activePanelId,
  }));
  const { [panelId]: _removed, ...remainingPanels } = state.panels;
  const nextPanels: Record<string, DockPanelDescriptor> = {
    ...remainingPanels,
    [replacement.id]: replacement,
  };

  return reconcileLayoutState({
    ...state,
    root: nextRoot,
    panels: nextPanels,
    activeGroupId: group.id,
  });
}

export function openOrFocusDockPanel(
  state: WorkspaceDockLayoutState,
  descriptor: DockPanelDescriptor,
  target?: {
    readonly groupId?: string | undefined;
    readonly position?: DockDropPosition | undefined;
  },
): WorkspaceDockLayoutState {
  const existingGroup = findGroupContainingPanel(state.root, descriptor.id);
  const nextPanels: Record<string, DockPanelDescriptor> = {
    ...state.panels,
    [descriptor.id]: descriptor,
  };

  if (existingGroup) {
    const activatedRoot = mapGroupInTree(state.root, existingGroup.id, (group) => ({
      ...group,
      activePanelId: descriptor.id,
    }));
    const updated: WorkspaceDockLayoutState = {
      ...state,
      root: activatedRoot,
      panels: nextPanels,
      activeGroupId: existingGroup.id,
      maximizedGroupId:
        state.maximizedGroupId && state.maximizedGroupId !== existingGroup.id
          ? null
          : state.maximizedGroupId,
    };
    if (target?.groupId && target.position) {
      return moveDockPanel(updated, descriptor.id, target.groupId, target.position);
    }
    return reconcileLayoutState(updated);
  }

  let baseFloats = state.floats;
  const floatingMatch = findFloatContainingPanel(state.floats, descriptor.id);
  if (floatingMatch) {
    if (!target?.groupId && !target?.position) {
      const nextZ = getNextFloatZIndex(state.floats);
      const nextFloats = state.floats.map((entry) =>
        entry.id === floatingMatch.floatGroup.id
          ? {
              ...entry,
              tabs: entry.tabs.map((tab) => (tab.id === descriptor.id ? descriptor : tab)),
              activeTabId: descriptor.id,
              zIndex: nextZ,
            }
          : entry,
      );
      return { ...state, floats: nextFloats };
    }
    baseFloats = state.floats
      .map((entry) => {
        if (entry.id !== floatingMatch.floatGroup.id) return entry;
        const remainingTabs = entry.tabs.filter((tab) => tab.id !== descriptor.id);
        if (remainingTabs.length === 0) return null;
        return {
          ...entry,
          tabs: remainingTabs,
          activeTabId:
            entry.activeTabId === descriptor.id ? remainingTabs[0]!.id : entry.activeTabId,
        };
      })
      .filter((entry): entry is DockFloatingGroup => entry !== null);
  }

  const targetGroupId =
    target?.groupId && findDockGroupById(state.root, target.groupId)
      ? target.groupId
      : (findDockGroupById(state.root, state.activeGroupId)?.id ??
        findGroupContainingPanel(state.root, WORKSPACE_MAIN_PANEL_ID)?.id ??
        listDockGroups(state.root)[0]?.id ??
        WORKSPACE_MAIN_GROUP_ID);
  const position = target?.position ?? "right";

  if (position === "center") {
    const nextRoot = mapGroupInTree(state.root, targetGroupId, (group) => ({
      ...group,
      panelIds: [...group.panelIds, descriptor.id],
      activePanelId: descriptor.id,
    }));
    return reconcileLayoutState({
      ...state,
      root: nextRoot,
      panels: nextPanels,
      floats: baseFloats,
      activeGroupId: targetGroupId,
      maximizedGroupId: null,
    });
  }

  const newGroupId = createUniqueNodeId(state.root, "dock-group");
  const newSplitId = createUniqueNodeId(state.root, "dock-split");
  const direction: DockSplitDirection =
    position === "left" || position === "right" ? "horizontal" : "vertical";
  const insertBefore = position === "left" || position === "top";
  const newGroup: DockGroupNode = {
    type: "group",
    id: newGroupId,
    panelIds: [descriptor.id],
    activePanelId: descriptor.id,
  };

  const nextRoot = mapGroupInTree(state.root, targetGroupId, (group) => ({
    type: "split",
    id: newSplitId,
    direction,
    sizes: insertBefore ? [34, 66] : [66, 34],
    children: insertBefore ? [newGroup, group] : [group, newGroup],
  }));

  return reconcileLayoutState({
    ...state,
    root: nextRoot,
    panels: nextPanels,
    floats: baseFloats,
    activeGroupId: newGroupId,
    maximizedGroupId: null,
  });
}

export function closeDockPanel(
  state: WorkspaceDockLayoutState,
  panelId: string,
): WorkspaceDockLayoutState {
  return closeOrRestoreLastDockPanel(state, panelId);
}

export function activateDockPanel(
  state: WorkspaceDockLayoutState,
  groupId: string,
  panelId: string,
): WorkspaceDockLayoutState {
  const group = findDockGroupById(state.root, groupId);
  if (!group || !group.panelIds.includes(panelId)) return state;
  if (group.activePanelId === panelId && state.activeGroupId === groupId) return state;

  const nextRoot = mapGroupInTree(state.root, groupId, (current) => ({
    ...current,
    activePanelId: panelId,
  }));
  return {
    ...state,
    root: nextRoot,
    activeGroupId: groupId,
  };
}

export function focusDockGroup(
  state: WorkspaceDockLayoutState,
  groupId: string,
): WorkspaceDockLayoutState {
  if (state.activeGroupId === groupId) return state;
  if (!findDockGroupById(state.root, groupId)) return state;
  return {
    ...state,
    activeGroupId: groupId,
  };
}

export function splitDockGroup(
  state: WorkspaceDockLayoutState,
  groupId: string,
  direction: DockSplitDirection,
  panel: DockPanelDescriptor,
): WorkspaceDockLayoutState {
  return openOrFocusDockPanel(state, panel, {
    groupId,
    position: direction === "horizontal" ? "right" : "bottom",
  });
}

export function moveDockPanel(
  state: WorkspaceDockLayoutState,
  sourcePanelId: string,
  targetGroupId: string,
  position: DockDropPosition,
  targetTabIndex?: number,
): WorkspaceDockLayoutState {
  const sourceGroup = findGroupContainingPanel(state.root, sourcePanelId);
  const targetGroup = findDockGroupById(state.root, targetGroupId);
  if (!sourceGroup || !targetGroup) return state;

  // Dropping the sole tab of a group back onto the same group is always a no-op.
  if (sourceGroup.id === targetGroup.id && sourceGroup.panelIds.length === 1) {
    return state;
  }

  // Reordering tabs inside the same group.
  if (sourceGroup.id === targetGroup.id && position === "center") {
    const remaining = sourceGroup.panelIds.filter((id) => id !== sourcePanelId);
    const clampedIndex =
      targetTabIndex === undefined
        ? remaining.length
        : Math.max(0, Math.min(targetTabIndex, remaining.length));
    const reordered = [
      ...remaining.slice(0, clampedIndex),
      sourcePanelId,
      ...remaining.slice(clampedIndex),
    ];
    const nextRoot = mapGroupInTree(state.root, targetGroup.id, (group) => ({
      ...group,
      panelIds: reordered,
      activePanelId: sourcePanelId,
    }));
    return {
      ...state,
      root: nextRoot,
      activeGroupId: targetGroup.id,
    };
  }

  const detachedTree = removePanelFromTree(state.root, sourcePanelId);
  const prunedAfterDetach = pruneLayoutNode(detachedTree);
  if (!prunedAfterDetach) return state;

  const resolvedTargetGroup =
    findDockGroupById(prunedAfterDetach, targetGroupId) ?? listDockGroups(prunedAfterDetach)[0];
  if (!resolvedTargetGroup) return state;

  if (position === "center") {
    const insertIndex =
      targetTabIndex === undefined
        ? resolvedTargetGroup.panelIds.length
        : Math.max(0, Math.min(targetTabIndex, resolvedTargetGroup.panelIds.length));
    const nextPanelIds = [
      ...resolvedTargetGroup.panelIds.slice(0, insertIndex),
      sourcePanelId,
      ...resolvedTargetGroup.panelIds.slice(insertIndex),
    ];
    const nextRoot = mapGroupInTree(prunedAfterDetach, resolvedTargetGroup.id, (group) => ({
      ...group,
      panelIds: nextPanelIds,
      activePanelId: sourcePanelId,
    }));
    return reconcileLayoutState({
      ...state,
      root: nextRoot,
      activeGroupId: resolvedTargetGroup.id,
      maximizedGroupId: null,
    });
  }

  const newGroupId = createUniqueNodeId(prunedAfterDetach, "dock-group");
  const newSplitId = createUniqueNodeId(prunedAfterDetach, "dock-split");
  const direction: DockSplitDirection =
    position === "left" || position === "right" ? "horizontal" : "vertical";
  const insertBefore = position === "left" || position === "top";
  const newGroup: DockGroupNode = {
    type: "group",
    id: newGroupId,
    panelIds: [sourcePanelId],
    activePanelId: sourcePanelId,
  };

  const nextRoot = mapGroupInTree(prunedAfterDetach, resolvedTargetGroup.id, (group) => ({
    type: "split",
    id: newSplitId,
    direction,
    sizes: [50, 50],
    children: insertBefore ? [newGroup, group] : [group, newGroup],
  }));

  return reconcileLayoutState({
    ...state,
    root: nextRoot,
    activeGroupId: newGroupId,
    maximizedGroupId: null,
  });
}

export function tearOffPanelToFloat(
  state: WorkspaceDockLayoutState,
  panelId: string,
  rect?: Partial<DockRect> | undefined,
  arena?: DockArenaBounds | undefined,
): WorkspaceDockLayoutState {
  const sourceGroup = findGroupContainingPanel(state.root, panelId);
  const descriptor = state.panels[panelId];
  if (!sourceGroup || !descriptor) return state;
  if (panelId === WORKSPACE_MAIN_PANEL_ID || descriptor.closable === false) return state;

  // Preserve at least one primary content panel in the split tree.
  const isDirectory = isDirectoryPanelId(panelId, state.panels);
  if (!isDirectory && listPrimaryContentPanelIdsInRoot(state).length <= 1) {
    return state;
  }

  const detachedTree = removePanelFromTree(state.root, panelId);
  const prunedRoot = pruneLayoutNode(detachedTree);
  if (!prunedRoot) return state;

  const candidateRect: DockRect = {
    x: rect?.x ?? DEFAULT_FLOAT_RECT.x,
    y: rect?.y ?? DEFAULT_FLOAT_RECT.y,
    width: rect?.width ?? DEFAULT_FLOAT_RECT.width,
    height: rect?.height ?? DEFAULT_FLOAT_RECT.height,
  };
  const resolvedRect = arena
    ? clampFloatingGroupRect(candidateRect, arena.width, arena.height)
    : clampFloatingGroupRect(candidateRect, 0, 0);

  const floatGroup: DockFloatingGroup = {
    id: createUniqueFloatId(state.floats),
    tabs: [descriptor],
    activeTabId: descriptor.id,
    ...resolvedRect,
    zIndex: getNextFloatZIndex(state.floats),
  };

  const { [panelId]: _removed, ...remainingPanels } = state.panels;
  return reconcileLayoutState({
    ...state,
    root: prunedRoot,
    panels: remainingPanels,
    floats: [...state.floats, floatGroup],
    maximizedGroupId: null,
  });
}

export function dockFloatingGroupToTree(
  state: WorkspaceDockLayoutState,
  floatId: string,
  targetGroupId: string,
  position: DockDropPosition,
  targetTabIndex?: number,
): WorkspaceDockLayoutState {
  const floatGroup = state.floats.find((entry) => entry.id === floatId);
  if (!floatGroup || floatGroup.tabs.length === 0) return state;

  const remainingFloats = state.floats.filter((entry) => entry.id !== floatId);
  const nextPanels: Record<string, DockPanelDescriptor> = { ...state.panels };
  for (const tab of floatGroup.tabs) {
    nextPanels[tab.id] = tab;
  }

  const targetGroup =
    findDockGroupById(state.root, targetGroupId) ??
    findDockGroupById(state.root, state.activeGroupId) ??
    listDockGroups(state.root)[0];
  if (!targetGroup) return state;

  const tabIds = floatGroup.tabs.map((tab) => tab.id);
  const activePanelId = tabIds.includes(floatGroup.activeTabId)
    ? floatGroup.activeTabId
    : tabIds[0]!;

  if (position === "center") {
    const uniqueIncoming = tabIds.filter((id) => !targetGroup.panelIds.includes(id));
    const insertIndex =
      targetTabIndex === undefined
        ? targetGroup.panelIds.length
        : Math.max(0, Math.min(targetTabIndex, targetGroup.panelIds.length));
    const nextPanelIds = [
      ...targetGroup.panelIds.slice(0, insertIndex),
      ...uniqueIncoming,
      ...targetGroup.panelIds.slice(insertIndex),
    ];
    const nextRoot = mapGroupInTree(state.root, targetGroup.id, (group) => ({
      ...group,
      panelIds: nextPanelIds,
      activePanelId,
    }));
    return reconcileLayoutState({
      ...state,
      root: nextRoot,
      panels: nextPanels,
      floats: remainingFloats,
      activeGroupId: targetGroup.id,
      maximizedGroupId: null,
    });
  }

  const newGroupId = createUniqueNodeId(state.root, "dock-group");
  const newSplitId = createUniqueNodeId(state.root, "dock-split");
  const direction: DockSplitDirection =
    position === "left" || position === "right" ? "horizontal" : "vertical";
  const insertBefore = position === "left" || position === "top";
  const newGroup: DockGroupNode = {
    type: "group",
    id: newGroupId,
    panelIds: tabIds,
    activePanelId,
  };

  const nextRoot = mapGroupInTree(state.root, targetGroup.id, (group) => ({
    type: "split",
    id: newSplitId,
    direction,
    sizes: [50, 50],
    children: insertBefore ? [newGroup, group] : [group, newGroup],
  }));

  return reconcileLayoutState({
    ...state,
    root: nextRoot,
    panels: nextPanels,
    floats: remainingFloats,
    activeGroupId: newGroupId,
    maximizedGroupId: null,
  });
}

export function dockPanelToRootPerimeter(
  state: WorkspaceDockLayoutState,
  panelId: string,
  side: DockPerimeterSide,
  ratioPct: number = DEFAULT_ROOT_PERIMETER_PCT,
  descriptor?: DockPanelDescriptor | undefined,
): WorkspaceDockLayoutState {
  const clampedRatio = Math.max(
    WORKSPACE_MIN_PANE_SIZE_PCT,
    Math.min(100 - WORKSPACE_MIN_PANE_SIZE_PCT, Number.isFinite(ratioPct) ? ratioPct : 25),
  );
  const direction: DockSplitDirection =
    side === "left" || side === "right" ? "horizontal" : "vertical";
  const insertBefore = side === "left" || side === "top";

  let baseRoot = state.root;
  let baseFloats = state.floats;
  let resolvedDescriptor: DockPanelDescriptor | undefined = descriptor;

  const existingInRoot = findGroupContainingPanel(state.root, panelId);
  if (existingInRoot) {
    resolvedDescriptor = state.panels[panelId] ?? resolvedDescriptor;
    const detached = pruneLayoutNode(removePanelFromTree(state.root, panelId));
    if (!detached) return state;
    baseRoot = detached;
  } else {
    const floatingMatch = findFloatContainingPanel(state.floats, panelId);
    if (floatingMatch) {
      resolvedDescriptor = floatingMatch.tab;
      baseFloats = state.floats
        .map((entry) => {
          if (entry.id !== floatingMatch.floatGroup.id) return entry;
          const remainingTabs = entry.tabs.filter((tab) => tab.id !== panelId);
          if (remainingTabs.length === 0) return null;
          return {
            ...entry,
            tabs: remainingTabs,
            activeTabId: entry.activeTabId === panelId ? remainingTabs[0]!.id : entry.activeTabId,
          };
        })
        .filter((entry): entry is DockFloatingGroup => entry !== null);
    }
  }

  if (!resolvedDescriptor) return state;

  const newGroupId = createUniqueNodeId(baseRoot, "dock-group");
  const newSplitId = createUniqueNodeId(baseRoot, "dock-split");
  const newGroup: DockGroupNode = {
    type: "group",
    id: newGroupId,
    panelIds: [resolvedDescriptor.id],
    activePanelId: resolvedDescriptor.id,
  };

  const wrappedRoot: DockSplitNode = {
    type: "split",
    id: newSplitId,
    direction,
    sizes: insertBefore ? [clampedRatio, 100 - clampedRatio] : [100 - clampedRatio, clampedRatio],
    children: insertBefore ? [newGroup, baseRoot] : [baseRoot, newGroup],
  };

  return reconcileLayoutState({
    ...state,
    root: wrappedRoot,
    panels: {
      ...state.panels,
      [resolvedDescriptor.id]: resolvedDescriptor,
    },
    floats: baseFloats,
    activeGroupId: newGroupId,
    maximizedGroupId: null,
  });
}

export type DockSpatialDropTarget =
  | {
      readonly zone: "root-perimeter";
      readonly side: DockPerimeterSide;
      readonly ratioPct?: number | undefined;
    }
  | {
      readonly zone: "local-split";
      readonly groupId: string;
      readonly position: DockPerimeterSide;
    }
  | {
      readonly zone: "center-hinge";
      readonly groupId: string;
      readonly position: "center";
      readonly targetTabIndex?: number | undefined;
    }
  | {
      readonly zone: "float";
      readonly rect?: Partial<DockRect> | undefined;
      readonly arena?: DockArenaBounds | undefined;
    };

/**
 * Inserts an unopened panel descriptor or relocates an already-mounted panel to any spatial dock zone
 * (`root-perimeter`, `local-split`, `center-hinge`, or `float`).
 */
export function insertOrMoveDockPanelAtZone(
  state: WorkspaceDockLayoutState,
  descriptor: DockPanelDescriptor,
  target: DockSpatialDropTarget,
): WorkspaceDockLayoutState {
  if (target.zone === "root-perimeter") {
    return dockPanelToRootPerimeter(state, descriptor.id, target.side, target.ratioPct, descriptor);
  }

  const existingGroup = findGroupContainingPanel(state.root, descriptor.id);
  const floatingMatch = findFloatContainingPanel(state.floats, descriptor.id);

  if (target.zone === "float") {
    if (existingGroup) {
      return tearOffPanelToFloat(state, descriptor.id, target.rect, target.arena);
    }
    if (floatingMatch) {
      let next = activateFloatingPanel(state, floatingMatch.floatGroup.id, descriptor.id);
      if (target.rect?.x !== undefined && target.rect?.y !== undefined) {
        next = moveFloatingGroup(
          next,
          floatingMatch.floatGroup.id,
          target.rect.x,
          target.rect.y,
          target.arena,
        );
      }
      return next;
    }

    const candidateRect: DockRect = {
      x: target.rect?.x ?? DEFAULT_FLOAT_RECT.x,
      y: target.rect?.y ?? DEFAULT_FLOAT_RECT.y,
      width: target.rect?.width ?? DEFAULT_FLOAT_RECT.width,
      height: target.rect?.height ?? DEFAULT_FLOAT_RECT.height,
    };
    const resolvedRect = target.arena
      ? clampFloatingGroupRect(candidateRect, target.arena.width, target.arena.height)
      : clampFloatingGroupRect(candidateRect, 0, 0);
    const floatGroup: DockFloatingGroup = {
      id: createUniqueFloatId(state.floats),
      tabs: [descriptor],
      activeTabId: descriptor.id,
      ...resolvedRect,
      zIndex: getNextFloatZIndex(state.floats),
    };
    return reconcileLayoutState({
      ...state,
      floats: [...state.floats, floatGroup],
      maximizedGroupId: null,
    });
  }

  if (existingGroup) {
    const withUpdatedDescriptor: WorkspaceDockLayoutState = {
      ...state,
      panels: {
        ...state.panels,
        [descriptor.id]: descriptor,
      },
    };
    return moveDockPanel(
      withUpdatedDescriptor,
      descriptor.id,
      target.groupId,
      target.position,
      target.zone === "center-hinge" ? target.targetTabIndex : undefined,
    );
  }

  return openOrFocusDockPanel(state, descriptor, {
    groupId: target.groupId,
    position: target.position,
  });
}

export function moveFloatingGroup(
  state: WorkspaceDockLayoutState,
  floatId: string,
  x: number,
  y: number,
  arena?: DockArenaBounds | undefined,
): WorkspaceDockLayoutState {
  const existing = state.floats.find((entry) => entry.id === floatId);
  if (!existing) return state;

  const nextRect = clampFloatingGroupRect(
    { x, y, width: existing.width, height: existing.height },
    arena?.width ?? 0,
    arena?.height ?? 0,
  );
  if (nextRect.x === existing.x && nextRect.y === existing.y) {
    return state;
  }

  return {
    ...state,
    floats: state.floats.map((entry) =>
      entry.id === floatId ? { ...entry, x: nextRect.x, y: nextRect.y } : entry,
    ),
  };
}

export function resizeFloatingGroup(
  state: WorkspaceDockLayoutState,
  floatId: string,
  rect: Partial<DockRect>,
  arena?: DockArenaBounds | undefined,
): WorkspaceDockLayoutState {
  const existing = state.floats.find((entry) => entry.id === floatId);
  if (!existing) return state;

  const nextRect = clampFloatingGroupRect(
    {
      x: rect.x ?? existing.x,
      y: rect.y ?? existing.y,
      width: rect.width ?? existing.width,
      height: rect.height ?? existing.height,
    },
    arena?.width ?? 0,
    arena?.height ?? 0,
  );
  if (
    nextRect.x === existing.x &&
    nextRect.y === existing.y &&
    nextRect.width === existing.width &&
    nextRect.height === existing.height
  ) {
    return state;
  }

  return {
    ...state,
    floats: state.floats.map((entry) => (entry.id === floatId ? { ...entry, ...nextRect } : entry)),
  };
}

export function focusFloatingGroup(
  state: WorkspaceDockLayoutState,
  floatId: string,
): WorkspaceDockLayoutState {
  const existing = state.floats.find((entry) => entry.id === floatId);
  if (!existing) return state;

  const isStrictTop = state.floats.every(
    (entry) => entry.id === floatId || entry.zIndex < existing.zIndex,
  );
  if (isStrictTop) return state;

  const nextZ = getNextFloatZIndex(state.floats);
  return {
    ...state,
    floats: state.floats.map((entry) =>
      entry.id === floatId ? { ...entry, zIndex: nextZ } : entry,
    ),
  };
}

export function activateFloatingPanel(
  state: WorkspaceDockLayoutState,
  floatId: string,
  panelId: string,
): WorkspaceDockLayoutState {
  const existing = state.floats.find((entry) => entry.id === floatId);
  if (!existing || !existing.tabs.some((tab) => tab.id === panelId)) return state;

  const isStrictTop = state.floats.every(
    (entry) => entry.id === floatId || entry.zIndex < existing.zIndex,
  );
  if (existing.activeTabId === panelId && isStrictTop) return state;

  const nextZ = isStrictTop ? existing.zIndex : getNextFloatZIndex(state.floats);
  return {
    ...state,
    floats: state.floats.map((entry) =>
      entry.id === floatId ? { ...entry, activeTabId: panelId, zIndex: nextZ } : entry,
    ),
  };
}

export function closeFloatingPanel(
  state: WorkspaceDockLayoutState,
  floatId: string,
  panelId: string,
): WorkspaceDockLayoutState {
  const existing = state.floats.find((entry) => entry.id === floatId);
  if (!existing) return state;
  const tabIndex = existing.tabs.findIndex((tab) => tab.id === panelId);
  if (tabIndex < 0) return state;
  const targetTab = existing.tabs[tabIndex];
  if (!targetTab || targetTab.closable === false) return state;

  const remainingTabs = existing.tabs.filter((tab) => tab.id !== panelId);
  if (remainingTabs.length === 0) {
    return {
      ...state,
      floats: state.floats.filter((entry) => entry.id !== floatId),
    };
  }

  const nextActiveTabId =
    existing.activeTabId === panelId
      ? (remainingTabs[Math.min(tabIndex, remainingTabs.length - 1)]?.id ?? remainingTabs[0]!.id)
      : existing.activeTabId;

  return {
    ...state,
    floats: state.floats.map((entry) =>
      entry.id === floatId
        ? { ...entry, tabs: remainingTabs, activeTabId: nextActiveTabId }
        : entry,
    ),
  };
}

export function setDirectoryMode(
  state: WorkspaceDockLayoutState,
  mode: DockDirectoryMode,
): WorkspaceDockLayoutState {
  const dockedDirectoryIds = listDockGroups(state.root)
    .flatMap((group) => group.panelIds)
    .filter((id) => isDirectoryPanelId(id, state.panels));

  if (mode === "arc-drawer") {
    if (state.directoryMode === "arc-drawer" && dockedDirectoryIds.length === 0) {
      return state;
    }
    let nextRoot = state.root;
    const nextPanels: Record<string, DockPanelDescriptor> = { ...state.panels };
    for (const dirId of dockedDirectoryIds) {
      const candidate = pruneLayoutNode(removePanelFromTree(nextRoot, dirId));
      if (candidate) {
        nextRoot = candidate;
        delete nextPanels[dirId];
      }
    }
    return reconcileLayoutState({
      ...state,
      root: nextRoot,
      panels: nextPanels,
      directoryMode: "arc-drawer",
    });
  }

  // Docked mode: insert session-directory on the left (~22%) if not already docked.
  if (dockedDirectoryIds.length > 0) {
    return state.directoryMode === "docked" ? state : { ...state, directoryMode: "docked" };
  }

  const directoryPanel = createDockPanelDescriptor({
    id: WORKSPACE_SESSION_DIRECTORY_PANEL_ID,
    kind: "session-directory",
    closable: true,
  });
  const dirGroupId = createUniqueNodeId(state.root, "dock-group");
  const dirSplitId = createUniqueNodeId(state.root, "dock-split");
  const dirGroup: DockGroupNode = {
    type: "group",
    id: dirGroupId,
    panelIds: [directoryPanel.id],
    activePanelId: directoryPanel.id,
  };

  const nextFloats = state.floats
    .map((entry) => {
      const filteredTabs = entry.tabs.filter(
        (tab) => tab.kind !== "session-directory" && tab.id !== directoryPanel.id,
      );
      if (filteredTabs.length === 0) return null;
      return filteredTabs.length === entry.tabs.length
        ? entry
        : {
            ...entry,
            tabs: filteredTabs,
            activeTabId: filteredTabs.some((tab) => tab.id === entry.activeTabId)
              ? entry.activeTabId
              : filteredTabs[0]!.id,
          };
    })
    .filter((entry): entry is DockFloatingGroup => entry !== null);

  const wrappedRoot: DockSplitNode = {
    type: "split",
    id: dirSplitId,
    direction: "horizontal",
    sizes: [DEFAULT_DIRECTORY_SPLIT_PCT, 100 - DEFAULT_DIRECTORY_SPLIT_PCT],
    children: [dirGroup, state.root],
  };

  return reconcileLayoutState({
    ...state,
    root: wrappedRoot,
    panels: {
      ...state.panels,
      [directoryPanel.id]: directoryPanel,
    },
    floats: nextFloats,
    directoryMode: "docked",
  });
}

export function toggleDirectoryMode(state: WorkspaceDockLayoutState): WorkspaceDockLayoutState {
  return setDirectoryMode(state, state.directoryMode === "docked" ? "arc-drawer" : "docked");
}

interface NormalizedGroupBox {
  readonly group: DockGroupNode;
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

function collectNormalizedGroupBoxes(
  node: DockLayoutNode,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  target: NormalizedGroupBox[],
): void {
  if (node.type === "group") {
    target.push({ group: node, x0, y0, x1, y1 });
    return;
  }

  const count = node.children.length;
  if (count === 0) return;
  const rawSizes = node.children.map((_, index) => {
    const val = node.sizes[index];
    return typeof val === "number" && Number.isFinite(val) && val > 0 ? val : 100 / count;
  });
  const total = rawSizes.reduce((sum, item) => sum + item, 0) || 1;

  let cursor = node.direction === "horizontal" ? x0 : y0;
  const span = node.direction === "horizontal" ? x1 - x0 : y1 - y0;
  for (let index = 0; index < count; index += 1) {
    const child = node.children[index]!;
    const nextCursor =
      index === count - 1
        ? node.direction === "horizontal"
          ? x1
          : y1
        : cursor + (span * rawSizes[index]!) / total;

    if (node.direction === "horizontal") {
      collectNormalizedGroupBoxes(child, cursor, y0, nextCursor, y1, target);
    } else {
      collectNormalizedGroupBoxes(child, x0, cursor, x1, nextCursor, target);
    }
    cursor = nextCursor;
  }
}

function areBoxesSpatiallyAdjacent(a: NormalizedGroupBox, b: NormalizedGroupBox): boolean {
  const eps = 1e-4;
  const sharesVerticalSeam =
    (Math.abs(a.x1 - b.x0) < eps || Math.abs(b.x1 - a.x0) < eps) &&
    Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0) > eps;
  if (sharesVerticalSeam) return true;

  const sharesHorizontalSeam =
    (Math.abs(a.y1 - b.y0) < eps || Math.abs(b.y1 - a.y0) < eps) &&
    Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0) > eps;
  return sharesHorizontalSeam;
}

export function computeGroupToneMap(
  root: DockLayoutNode,
  panels?: Readonly<Record<string, DockPanelDescriptor>> | undefined,
  activeGroupId?: string | undefined,
): Readonly<Record<string, DockToneIndex>> {
  const boxes: NormalizedGroupBox[] = [];
  collectNormalizedGroupBoxes(root, 0, 0, 1, 1, boxes);
  if (boxes.length === 0) return {};

  const neighbors = new Map<string, Set<string>>();
  for (const box of boxes) {
    neighbors.set(box.group.id, new Set<string>());
  }
  for (let i = 0; i < boxes.length; i += 1) {
    for (let j = i + 1; j < boxes.length; j += 1) {
      const a = boxes[i]!;
      const b = boxes[j]!;
      if (areBoxesSpatiallyAdjacent(a, b)) {
        neighbors.get(a.group.id)!.add(b.group.id);
        neighbors.get(b.group.id)!.add(a.group.id);
      }
    }
  }

  const assigned = new Map<string, DockToneIndex>();
  const isDirGroup = (group: DockGroupNode) =>
    group.panelIds.some((id) => isDirectoryPanelId(id, panels));

  for (const { group } of boxes) {
    if (isDirGroup(group)) {
      assigned.set(group.id, 1);
    }
  }

  const nonDirBoxes = boxes.filter(({ group }) => !assigned.has(group.id));
  const primaryBox =
    (activeGroupId ? nonDirBoxes.find(({ group }) => group.id === activeGroupId) : undefined) ??
    nonDirBoxes.find(({ group }) =>
      group.panelIds.some(
        (id) =>
          panels?.[id]?.kind === "session" ||
          id.startsWith(SESSION_PANEL_PREFIX) ||
          id === WORKSPACE_MAIN_PANEL_ID,
      ),
    ) ??
    nonDirBoxes[0];

  if (primaryBox) {
    assigned.set(primaryBox.group.id, 0);
  }

  const remainingIds = boxes.map(({ group }) => group.id).filter((id) => !assigned.has(id));
  const preferredOrder: readonly DockToneIndex[] = [0, 2, 3, 1];
  let steps = 0;
  const maxSteps = 2048;

  const solve = (index: number): boolean => {
    if (index >= remainingIds.length) return true;
    if (steps >= maxSteps) return false;
    steps += 1;

    const groupId = remainingIds[index]!;
    const adjacent = neighbors.get(groupId)!;
    const blocked = new Set<DockToneIndex>();
    for (const neighborId of adjacent) {
      const tone = assigned.get(neighborId);
      if (tone !== undefined) blocked.add(tone);
    }

    for (const candidate of preferredOrder) {
      if (blocked.has(candidate)) continue;
      assigned.set(groupId, candidate);
      if (solve(index + 1)) return true;
      assigned.delete(groupId);
    }
    return false;
  };

  if (!solve(0)) {
    for (const groupId of remainingIds) {
      if (assigned.has(groupId)) continue;
      const adjacent = neighbors.get(groupId)!;
      let bestTone: DockToneIndex = 0;
      let bestConflicts = Number.POSITIVE_INFINITY;
      for (const candidate of preferredOrder) {
        let conflicts = 0;
        for (const neighborId of adjacent) {
          if (assigned.get(neighborId) === candidate) conflicts += 1;
        }
        if (conflicts < bestConflicts) {
          bestConflicts = conflicts;
          bestTone = candidate;
        }
      }
      assigned.set(groupId, bestTone);
    }
  }

  const result: Record<string, DockToneIndex> = {};
  for (const { group } of boxes) {
    result[group.id] = assigned.get(group.id) ?? 0;
  }
  return result;
}

export function resolveV2DragDisposition(input: V2DragDispositionInput): V2DragDisposition {
  const hasPlainText = input.mimeTypes.includes("text/plain");
  const hasV2Object = input.mimeTypes.includes(V2_OBJECT_DRAG_MIME);
  const hasDockPanel = input.mimeTypes.includes(DOCK_PANEL_DRAG_MIME);

  // Priority 1: Plain-text selection drag never triggers spatial dock splits.
  if (hasPlainText && !hasV2Object && !hasDockPanel) {
    return { kind: "passthrough-plain-text" };
  }

  // Priority 2: V2 UI-object drag inside composer drop zone takes strict precedence.
  if (hasV2Object && input.insideComposerDropZone === true) {
    return { kind: "composer-object-drop" };
  }

  const arenaLeft = input.arenaRect.left;
  const arenaTop = input.arenaRect.top;
  const arenaRight = input.arenaRect.right ?? arenaLeft + input.arenaRect.width;
  const arenaBottom = input.arenaRect.bottom ?? arenaTop + input.arenaRect.height;

  // Priority 3.1: Tear-off floating window above arena top threshold or explicit tear-off.
  if (input.tearOffRequested === true || input.clientY < arenaTop - FLOAT_TEAR_OFF_OFFSET_PX) {
    return { kind: "spatial-dock", zone: "float" };
  }

  // Priority 3.2: 14px root perimeter band wraps the entire split tree.
  const distLeft = input.clientX - arenaLeft;
  const distRight = arenaRight - input.clientX;
  const distTop = input.clientY - arenaTop;
  const distBottom = arenaBottom - input.clientY;
  if (distLeft >= 0 && distRight >= 0 && distTop >= 0 && distBottom >= 0) {
    const edges: ReadonlyArray<{ readonly side: DockPerimeterSide; readonly distance: number }> = [
      { side: "left", distance: distLeft },
      { side: "right", distance: distRight },
      { side: "top", distance: distTop },
      { side: "bottom", distance: distBottom },
    ];
    let nearest = edges[0]!;
    for (let index = 1; index < edges.length; index += 1) {
      if (edges[index]!.distance < nearest.distance) {
        nearest = edges[index]!;
      }
    }
    if (nearest.distance <= WORKSPACE_ROOT_PERIMETER_BAND_PX) {
      return { kind: "spatial-dock", zone: "root-perimeter", side: nearest.side };
    }
  }

  // Priority 3.3 & 3.4: Local 4-way split (<= 25% edge band) or center hinge (> 25%).
  if (input.targetGroupId && input.targetGroupRect) {
    const groupLeft = input.targetGroupRect.left;
    const groupTop = input.targetGroupRect.top;
    const groupWidth = input.targetGroupRect.width;
    const groupHeight = input.targetGroupRect.height;
    const groupRight = input.targetGroupRect.right ?? groupLeft + groupWidth;
    const groupBottom = input.targetGroupRect.bottom ?? groupTop + groupHeight;

    if (
      groupWidth > 0 &&
      groupHeight > 0 &&
      input.clientX >= groupLeft &&
      input.clientX <= groupRight &&
      input.clientY >= groupTop &&
      input.clientY <= groupBottom
    ) {
      const rx = (input.clientX - groupLeft) / groupWidth;
      const ry = (input.clientY - groupTop) / groupHeight;
      const ratios: ReadonlyArray<{
        readonly position: DockPerimeterSide;
        readonly ratio: number;
      }> = [
        { position: "left", ratio: rx },
        { position: "right", ratio: 1 - rx },
        { position: "top", ratio: ry },
        { position: "bottom", ratio: 1 - ry },
      ];
      let nearest = ratios[0]!;
      for (let index = 1; index < ratios.length; index += 1) {
        if (ratios[index]!.ratio < nearest.ratio) {
          nearest = ratios[index]!;
        }
      }

      if (nearest.ratio <= WORKSPACE_LOCAL_SPLIT_EDGE_RATIO) {
        const isHorizontalSplit = nearest.position === "left" || nearest.position === "right";
        if (isHorizontalSplit && groupWidth < 2 * WORKSPACE_MIN_COLUMN_WIDTH_PX) {
          return {
            kind: "spatial-dock",
            zone: "center-hinge",
            groupId: input.targetGroupId,
            position: "center",
          };
        }
        return {
          kind: "spatial-dock",
          zone: "local-split",
          groupId: input.targetGroupId,
          position: nearest.position,
        };
      }

      return {
        kind: "spatial-dock",
        zone: "center-hinge",
        groupId: input.targetGroupId,
        position: "center",
      };
    }
  }

  return { kind: "none" };
}

export function isAllowedAltBodyDragStart(input: AltBodyDragStartInput): boolean {
  return (
    input.altKey &&
    input.button === 0 &&
    !input.hasNonEmptyTextSelection &&
    !input.insideInteractiveControl &&
    input.onScrollbar !== true
  );
}

export function isInteractiveAltDragTagOrRole(
  tagName: string,
  role?: string | null | undefined,
  isContentEditable?: boolean | undefined,
): boolean {
  if (isContentEditable === true) return true;
  const normalizedTag = tagName.trim().toLowerCase();
  if (INTERACTIVE_ALT_DRAG_TAGS.has(normalizedTag)) return true;
  const normalizedRole = role?.trim().toLowerCase() ?? "";
  return normalizedRole.length > 0 && INTERACTIVE_ALT_DRAG_ROLES.has(normalizedRole);
}

export function resizeDockSplit(
  state: WorkspaceDockLayoutState,
  splitId: string,
  sizes: readonly number[],
  containerSpanPx?: number | undefined,
  minSpanPx?: number | undefined,
): WorkspaceDockLayoutState {
  const nextRoot = updateSplitSizesInTree(state.root, splitId, sizes, containerSpanPx, minSpanPx);
  return nextRoot === state.root ? state : { ...state, root: nextRoot };
}

export function toggleMaximizeDockGroup(
  state: WorkspaceDockLayoutState,
  groupId: string,
): WorkspaceDockLayoutState {
  if (countDockGroups(state.root) <= 1) {
    return state.maximizedGroupId === null ? state : { ...state, maximizedGroupId: null };
  }
  if (!findDockGroupById(state.root, groupId)) return state;
  return {
    ...state,
    activeGroupId: groupId,
    maximizedGroupId: state.maximizedGroupId === groupId ? null : groupId,
  };
}

export function setQuickCommandsBarVisible(
  state: WorkspaceDockLayoutState,
  visible: boolean,
): WorkspaceDockLayoutState {
  return state.quickCommandsBarVisible === visible
    ? state
    : { ...state, quickCommandsBarVisible: visible };
}

export function setShowSinglePaneHeader(
  state: WorkspaceDockLayoutState,
  show: boolean,
): WorkspaceDockLayoutState {
  return state.showSinglePaneHeader === show ? state : { ...state, showSinglePaneHeader: show };
}

export function resetWorkspaceLayout(state: WorkspaceDockLayoutState): WorkspaceDockLayoutState {
  return createDefaultWorkspaceLayout({
    quickCommandsBarVisible: state.quickCommandsBarVisible,
    showSinglePaneHeader: false,
  });
}

function decodePanelDescriptor(
  id: string,
  entry: unknown,
  allowWorkspaceMain: boolean,
): DockPanelDescriptor | null {
  if (!id || isUnsafeObjectKey(id) || !isRecord(entry)) return null;
  const rawKind = entry.kind;
  if (typeof rawKind !== "string" || !VALID_PANEL_KIND_SET.has(rawKind)) return null;
  if (rawKind === "workspace-main") {
    if (!allowWorkspaceMain || id !== WORKSPACE_MAIN_PANEL_ID) return null;
    return createMainPanelDescriptor();
  }
  const kind = rawKind as Exclude<DockPanelKind, "workspace-main">;
  return createDockPanelDescriptor({
    id,
    kind,
    pluginId: typeof entry.pluginId === "string" ? entry.pluginId : undefined,
    targetId: typeof entry.targetId === "string" ? entry.targetId : undefined,
    diffItemId: typeof entry.diffItemId === "string" ? entry.diffItemId : undefined,
    diffRevision: typeof entry.diffRevision === "string" ? entry.diffRevision : undefined,
    title: typeof entry.title === "string" ? entry.title : undefined,
    environmentId: typeof entry.environmentId === "string" ? entry.environmentId : undefined,
    threadId: typeof entry.threadId === "string" ? entry.threadId : undefined,
    parentThreadId: typeof entry.parentThreadId === "string" ? entry.parentThreadId : undefined,
    isSideChat: typeof entry.isSideChat === "boolean" ? entry.isSideChat : undefined,
    draftId: typeof entry.draftId === "string" ? entry.draftId : undefined,
    closable: typeof entry.closable === "boolean" ? entry.closable : true,
  });
}

function decodeLayoutNode(
  raw: unknown,
  validPanelIds: ReadonlySet<string>,
  seenPanelIds: Set<string>,
  seenNodeIds: Set<string>,
  depth = 0,
): DockLayoutNode | null {
  if (depth > 16 || !isRecord(raw)) return null;
  if (raw.type === "group") {
    const id = typeof raw.id === "string" && raw.id.trim().length > 0 ? raw.id.trim() : "";
    if (!id || isUnsafeObjectKey(id) || seenNodeIds.has(id) || !Array.isArray(raw.panelIds)) {
      return null;
    }
    const panelIds: string[] = [];
    for (const entry of raw.panelIds) {
      if (typeof entry !== "string" || !validPanelIds.has(entry) || seenPanelIds.has(entry)) {
        continue;
      }
      seenPanelIds.add(entry);
      panelIds.push(entry);
    }
    if (panelIds.length === 0) return null;
    seenNodeIds.add(id);
    const activePanelId =
      typeof raw.activePanelId === "string" && panelIds.includes(raw.activePanelId)
        ? raw.activePanelId
        : (panelIds[0] ?? WORKSPACE_MAIN_PANEL_ID);
    return { type: "group", id, panelIds, activePanelId };
  }

  if (raw.type === "split") {
    const id = typeof raw.id === "string" && raw.id.trim().length > 0 ? raw.id.trim() : "";
    const direction: DockSplitDirection = raw.direction === "vertical" ? "vertical" : "horizontal";
    if (!id || isUnsafeObjectKey(id) || seenNodeIds.has(id) || !Array.isArray(raw.children)) {
      return null;
    }
    seenNodeIds.add(id);
    const children: DockLayoutNode[] = [];
    const rawSizes = Array.isArray(raw.sizes) ? raw.sizes : [];
    const sizes: number[] = [];
    for (let index = 0; index < raw.children.length; index += 1) {
      const decodedChild = decodeLayoutNode(
        raw.children[index],
        validPanelIds,
        seenPanelIds,
        seenNodeIds,
        depth + 1,
      );
      if (!decodedChild) continue;
      children.push(decodedChild);
      const size = rawSizes[index];
      sizes.push(typeof size === "number" && Number.isFinite(size) ? size : 50);
    }
    if (children.length === 0) return null;
    if (children.length === 1) return children[0] ?? null;
    return {
      type: "split",
      id,
      direction,
      sizes: normalizeSplitSizes(sizes, children.length),
      children,
    };
  }

  return null;
}

function decodeFloatingGroups(rawFloats: unknown, seenPanelIds: Set<string>): DockFloatingGroup[] {
  if (!Array.isArray(rawFloats)) return [];
  const seenFloatIds = new Set<string>();
  const decoded: DockFloatingGroup[] = [];

  for (const entry of rawFloats) {
    if (!isRecord(entry)) continue;
    const id = typeof entry.id === "string" && entry.id.trim().length > 0 ? entry.id.trim() : "";
    if (!id || isUnsafeObjectKey(id) || seenFloatIds.has(id) || !Array.isArray(entry.tabs)) {
      continue;
    }

    const tabs: DockPanelDescriptor[] = [];
    for (const rawTab of entry.tabs) {
      if (!isRecord(rawTab) || typeof rawTab.id !== "string") continue;
      const tabId = rawTab.id.trim();
      if (!tabId || seenPanelIds.has(tabId)) continue;
      const descriptor = decodePanelDescriptor(tabId, rawTab, false);
      if (!descriptor) continue;
      seenPanelIds.add(descriptor.id);
      tabs.push(descriptor);
    }
    if (tabs.length === 0) continue;

    seenFloatIds.add(id);
    const activeTabId =
      typeof entry.activeTabId === "string" && tabs.some((tab) => tab.id === entry.activeTabId)
        ? entry.activeTabId
        : tabs[0]!.id;
    const rect = clampFloatingGroupRect(
      {
        x: typeof entry.x === "number" ? entry.x : DEFAULT_FLOAT_RECT.x,
        y: typeof entry.y === "number" ? entry.y : DEFAULT_FLOAT_RECT.y,
        width: typeof entry.width === "number" ? entry.width : DEFAULT_FLOAT_RECT.width,
        height: typeof entry.height === "number" ? entry.height : DEFAULT_FLOAT_RECT.height,
      },
      0,
      0,
    );
    const zIndex =
      typeof entry.zIndex === "number" && Number.isFinite(entry.zIndex) && entry.zIndex > 0
        ? Math.floor(entry.zIndex)
        : decoded.length + 1;

    decoded.push({
      id,
      tabs,
      activeTabId,
      ...rect,
      zIndex,
    });
  }

  return decoded;
}

export function decodePersistedWorkspaceLayout(raw: unknown): WorkspaceDockLayoutState {
  if (!isRecord(raw) || (raw.version !== WORKSPACE_DOCK_LAYOUT_VERSION && raw.version !== 1)) {
    return createDefaultWorkspaceLayout();
  }

  const isLegacyV1 = raw.version === 1;
  const directoryMode: DockDirectoryMode =
    raw.directoryMode === "arc-drawer" ? "arc-drawer" : "docked";

  const panels: Record<string, DockPanelDescriptor> = {};
  if (isLegacyV1) {
    panels[WORKSPACE_MAIN_PANEL_ID] = createMainPanelDescriptor();
  }

  if (isRecord(raw.panels)) {
    for (const [id, entry] of Object.entries(raw.panels)) {
      if (isUnsafeObjectKey(id)) continue;
      const descriptor = decodePanelDescriptor(id, entry, true);
      if (!descriptor) continue;
      panels[descriptor.id] = descriptor;
    }
  }

  const validPanelIds = new Set(Object.keys(panels));
  const seenPanelIds = new Set<string>();
  const seenNodeIds = new Set<string>();
  const decodedRoot = decodeLayoutNode(raw.root, validPanelIds, seenPanelIds, seenNodeIds);
  if (!decodedRoot) {
    return createDefaultWorkspaceLayout({
      quickCommandsBarVisible:
        typeof raw.quickCommandsBarVisible === "boolean" ? raw.quickCommandsBarVisible : true,
      showSinglePaneHeader:
        typeof raw.showSinglePaneHeader === "boolean" ? raw.showSinglePaneHeader : false,
      directoryMode,
    });
  }

  const decodedFloats = isLegacyV1 ? [] : decodeFloatingGroups(raw.floats, seenPanelIds);

  return reconcileLayoutState(
    {
      version: WORKSPACE_DOCK_LAYOUT_VERSION,
      root: decodedRoot,
      panels,
      floats: decodedFloats,
      directoryMode,
      activeGroupId:
        typeof raw.activeGroupId === "string" ? raw.activeGroupId : WORKSPACE_MAIN_GROUP_ID,
      maximizedGroupId: typeof raw.maximizedGroupId === "string" ? raw.maximizedGroupId : null,
      quickCommandsBarVisible:
        typeof raw.quickCommandsBarVisible === "boolean" ? raw.quickCommandsBarVisible : true,
      showSinglePaneHeader:
        typeof raw.showSinglePaneHeader === "boolean" ? raw.showSinglePaneHeader : false,
    },
    { ensureMainPanel: isLegacyV1 },
  );
}

export function dockPanelDefaultTitle(
  kind: DockPanelKind,
  resolve: MFunctionType = mFallback,
): string {
  switch (kind) {
    case "session":
      return resolve(msg("Session"));
    case "session-directory":
      return resolve(msg("Session Directory"));
    case "terminal":
      return resolve(msg("Terminal"));
    case "diff":
      return resolve(msg("Diff"));
    case "preview":
      return resolve(msg("Preview"));
    case "files":
      return resolve(msg("Files"));
    case "settings":
      return resolve(msg("Settings"));
    case "workspace-main":
      return resolve(msg("Workspace"));
    case "plugin-dock":
      return resolve(msg("Plugin Dock"));
    case "quick-commands":
      return resolve(msg("Quick Commands"));
    case "workspace-scratchpad":
      return resolve(msg("Scratchpad"));
    case "workspace-inspector":
      return resolve(msg("Layout & Dock"));
  }
}

export function workspaceLayoutPresetLabel(
  preset: WorkspaceLayoutPresetId,
  resolve: MFunctionType = mFallback,
): string {
  switch (preset) {
    case "single":
      return resolve(msg("Single pane"));
    case "chat-plugin-right":
      return resolve(msg("Workspace + Plugin Dock"));
    case "chat-bottom-dock":
      return resolve(msg("Workspace + Bottom Dock"));
    case "three-column":
      return resolve(msg("Three-column studio"));
    case "underdir":
      return resolve(msg("Directory + Bottom Aux"));
    case "standard":
      return resolve(msg("Standard"));
    case "drawer":
      return resolve(msg("Arc Floating Drawer"));
    case "focus":
      return resolve(msg("Focus"));
    case "pair":
      return resolve(msg("Pair"));
    case "wall":
      return resolve(msg("Wall (2×2)"));
  }
}
