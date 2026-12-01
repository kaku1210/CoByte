import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

export const WORKSPACE_DOCK_LAYOUT_STORAGE_KEY = "cobyte:workspace-dock-layout:v1";
export const WORKSPACE_DOCK_LAYOUT_VERSION = 1;
export const WORKSPACE_MAIN_PANEL_ID = "workspace-main";
export const WORKSPACE_MAIN_GROUP_ID = "dock-group-main";
export const WORKSPACE_MIN_PANE_SIZE_PCT = 15;

export const DOCK_SPLIT_DIRECTIONS = ["horizontal", "vertical"] as const;
export type DockSplitDirection = (typeof DOCK_SPLIT_DIRECTIONS)[number];

export const DOCK_DROP_POSITIONS = ["left", "right", "top", "bottom", "center"] as const;
export type DockDropPosition = (typeof DOCK_DROP_POSITIONS)[number];

export const DOCK_PANEL_KINDS = [
  "workspace-main",
  "plugin-dock",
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
] as const;
export type WorkspaceLayoutPresetId = (typeof WORKSPACE_LAYOUT_PRESET_IDS)[number];

export interface DockPanelDescriptor {
  readonly id: string;
  readonly kind: DockPanelKind;
  readonly pluginId?: string | undefined;
  readonly title?: string | undefined;
  readonly closable: boolean;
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

export interface WorkspaceDockLayoutState {
  readonly version: typeof WORKSPACE_DOCK_LAYOUT_VERSION;
  readonly root: DockLayoutNode;
  readonly panels: Readonly<Record<string, DockPanelDescriptor>>;
  readonly activeGroupId: string;
  readonly maximizedGroupId: string | null;
  readonly quickCommandsBarVisible: boolean;
  readonly showSinglePaneHeader: boolean;
}

const VALID_PANEL_KIND_SET = new Set<string>(DOCK_PANEL_KINDS);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function createMainPanelDescriptor(): DockPanelDescriptor {
  return {
    id: WORKSPACE_MAIN_PANEL_ID,
    kind: "workspace-main",
    closable: false,
  };
}

export function createDockPanelDescriptor(input: {
  readonly id?: string | undefined;
  readonly kind: DockPanelKind;
  readonly pluginId?: string | undefined;
  readonly title?: string | undefined;
  readonly closable?: boolean | undefined;
}): DockPanelDescriptor {
  if (input.kind === "workspace-main") {
    return createMainPanelDescriptor();
  }
  const id =
    input.id && input.id.trim().length > 0
      ? input.id.trim()
      : input.kind === "plugin-dock" && input.pluginId
        ? `plugin-dock:${input.pluginId}`
        : input.kind;
  return {
    id,
    kind: input.kind,
    ...(input.pluginId ? { pluginId: input.pluginId } : {}),
    ...(input.title && input.title.trim().length > 0 ? { title: input.title.trim() } : {}),
    closable: input.closable ?? true,
  };
}

export function createDefaultWorkspaceLayout(options?: {
  readonly quickCommandsBarVisible?: boolean | undefined;
  readonly showSinglePaneHeader?: boolean | undefined;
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
    activeGroupId: WORKSPACE_MAIN_GROUP_ID,
    maximizedGroupId: null,
    quickCommandsBarVisible: options?.quickCommandsBarVisible ?? true,
    showSinglePaneHeader: options?.showSinglePaneHeader ?? false,
  };
}

export function createPresetWorkspaceLayout(
  preset: WorkspaceLayoutPresetId,
  options?: {
    readonly quickCommandsBarVisible?: boolean | undefined;
    readonly showSinglePaneHeader?: boolean | undefined;
  },
): WorkspaceDockLayoutState {
  const quickCommandsBarVisible = options?.quickCommandsBarVisible ?? true;
  const showSinglePaneHeader = options?.showSinglePaneHeader ?? false;

  if (preset === "single") {
    return createDefaultWorkspaceLayout({ quickCommandsBarVisible, showSinglePaneHeader });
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

  const effectiveMin = Math.min(minPct, Math.floor(100 / childCount));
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
): DockLayoutNode {
  if (node.type === "group") return node;
  if (node.id === splitId) {
    return {
      ...node,
      sizes: normalizeSplitSizes(sizes, node.children.length),
    };
  }
  let changed = false;
  const nextChildren = node.children.map((child) => {
    const updated = updateSplitSizesInTree(child, splitId, sizes);
    if (updated !== child) changed = true;
    return updated;
  });
  return changed ? { ...node, children: nextChildren } : node;
}

function reconcileLayoutState(state: WorkspaceDockLayoutState): WorkspaceDockLayoutState {
  const panels: Record<string, DockPanelDescriptor> = {
    [WORKSPACE_MAIN_PANEL_ID]: createMainPanelDescriptor(),
  };
  for (const [id, descriptor] of Object.entries(state.panels)) {
    if (id === WORKSPACE_MAIN_PANEL_ID) continue;
    panels[id] = { ...descriptor, id };
  }

  const pruned = pruneLayoutNode(state.root);
  let root: DockLayoutNode = pruned ?? {
    type: "group",
    id: WORKSPACE_MAIN_GROUP_ID,
    panelIds: [WORKSPACE_MAIN_PANEL_ID],
    activePanelId: WORKSPACE_MAIN_PANEL_ID,
  };

  // Guarantee the primary workspace panel is always present and reachable.
  if (!findGroupContainingPanel(root, WORKSPACE_MAIN_PANEL_ID)) {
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

  const activeGroupId = groups.some((group) => group.id === state.activeGroupId)
    ? state.activeGroupId
    : (findGroupContainingPanel(root, WORKSPACE_MAIN_PANEL_ID)?.id ??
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
    activeGroupId,
    maximizedGroupId,
    quickCommandsBarVisible: state.quickCommandsBarVisible,
    showSinglePaneHeader: state.showSinglePaneHeader,
  };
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
    activeGroupId: newGroupId,
    maximizedGroupId: null,
  });
}

export function closeDockPanel(
  state: WorkspaceDockLayoutState,
  panelId: string,
): WorkspaceDockLayoutState {
  const descriptor = state.panels[panelId];
  if (!descriptor || !descriptor.closable || panelId === WORKSPACE_MAIN_PANEL_ID) {
    return state;
  }
  const nextRoot = removePanelFromTree(state.root, panelId);
  const { [panelId]: _removed, ...remainingPanels } = state.panels;
  return reconcileLayoutState({
    ...state,
    root: nextRoot,
    panels: remainingPanels,
  });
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

export function resizeDockSplit(
  state: WorkspaceDockLayoutState,
  splitId: string,
  sizes: readonly number[],
): WorkspaceDockLayoutState {
  const nextRoot = updateSplitSizesInTree(state.root, splitId, sizes);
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
    if (!id || seenNodeIds.has(id) || !Array.isArray(raw.panelIds)) return null;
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
    if (!id || seenNodeIds.has(id) || !Array.isArray(raw.children)) return null;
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

export function decodePersistedWorkspaceLayout(raw: unknown): WorkspaceDockLayoutState {
  if (!isRecord(raw) || raw.version !== WORKSPACE_DOCK_LAYOUT_VERSION) {
    return createDefaultWorkspaceLayout();
  }

  const panels: Record<string, DockPanelDescriptor> = {
    [WORKSPACE_MAIN_PANEL_ID]: createMainPanelDescriptor(),
  };

  if (isRecord(raw.panels)) {
    for (const [id, entry] of Object.entries(raw.panels)) {
      if (
        !id ||
        id === WORKSPACE_MAIN_PANEL_ID ||
        id === "__proto__" ||
        id === "constructor" ||
        id === "prototype" ||
        !isRecord(entry)
      ) {
        continue;
      }
      const rawKind = entry.kind;
      if (
        typeof rawKind !== "string" ||
        rawKind === "workspace-main" ||
        !VALID_PANEL_KIND_SET.has(rawKind)
      ) {
        continue;
      }
      const kind = rawKind as Exclude<DockPanelKind, "workspace-main">;
      panels[id] = createDockPanelDescriptor({
        id,
        kind,
        pluginId: typeof entry.pluginId === "string" ? entry.pluginId : undefined,
        title: typeof entry.title === "string" ? entry.title : undefined,
        closable: true,
      });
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
    });
  }

  return reconcileLayoutState({
    version: WORKSPACE_DOCK_LAYOUT_VERSION,
    root: decodedRoot,
    panels,
    activeGroupId:
      typeof raw.activeGroupId === "string" ? raw.activeGroupId : WORKSPACE_MAIN_GROUP_ID,
    maximizedGroupId: typeof raw.maximizedGroupId === "string" ? raw.maximizedGroupId : null,
    quickCommandsBarVisible:
      typeof raw.quickCommandsBarVisible === "boolean" ? raw.quickCommandsBarVisible : true,
    showSinglePaneHeader:
      typeof raw.showSinglePaneHeader === "boolean" ? raw.showSinglePaneHeader : false,
  });
}

export function dockPanelDefaultTitle(
  kind: DockPanelKind,
  resolve: MFunctionType = mFallback,
): string {
  switch (kind) {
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
  }
}
