import {
  canCloseDockPanel,
  computeGroupToneMap,
  countDockGroups,
  DOCK_PANEL_DRAG_MIME,
  dockPanelDefaultTitle,
  isAllowedAltBodyDragStart,
  resolveV2DragDisposition,
  V2_OBJECT_DRAG_MIME,
  WORKSPACE_LAYOUT_PRESET_IDS,
  WORKSPACE_MAIN_PANEL_ID,
  WORKSPACE_MIN_PANE_SIZE_PCT,
  workspaceLayoutPresetLabel,
  type DockArenaBounds,
  type DockDirectoryMode,
  type DockDropPosition,
  type DockGroupNode,
  type DockLayoutNode,
  type DockPanelDescriptor,
  type DockPanelKind,
  type DockPerimeterSide,
  type DockRect,
  type DockSpatialDropTarget,
  type DockSplitDirection,
  type DockSplitNode,
  type DockToneIndex,
  type V2DragDisposition,
  type WorkspaceDockLayoutState,
  type WorkspaceLayoutPresetId,
} from "@cobyte/client-runtime/state/workspace-layout";
import { T, useGT, useMessages } from "gt-react";
import {
  Columns2Icon,
  ExternalLinkIcon,
  GripVerticalIcon,
  Maximize2Icon,
  Minimize2Icon,
  PanelLeftIcon,
  PlusIcon,
  RotateCcwIcon,
  Rows2Icon,
} from "lucide-react";
import {
  Fragment,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { Button } from "~/components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "~/components/ui/menu";
import { PanelTabCloseButton } from "~/components/ui/panel-tab-close-button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { useStableCallback } from "~/hooks/useStableCallback";
import { cn } from "~/lib/utils";
import {
  clearActiveV2ObjectDragPayload,
  decodeV2ObjectDragPayload,
  getActiveV2ObjectDragPayload,
  resolveSpatialPanelForV2ObjectDrag,
} from "~/lib/v2ComposerTwoLayerRefs";
import { useV2Appearance, type V2ResolvedGlassTier } from "~/v2Appearance";
import { DockPanelKindIcon } from "./quickCommandIcons";
import {
  DockArcDrawerOverlay,
  DockDropPreviewOverlay,
  DockFloatingGroupView,
  DockPanelHostSlot,
  isElementInteractiveForAltDrag,
  isPointerOnScrollbar,
} from "./V2DockOverlays";

const BREATHING_DRAG_THRESHOLD_PX = 5;
const KEYBOARD_RESIZE_STEP_PCT = 4;

const ADDABLE_DOCK_PANEL_KINDS: readonly Exclude<DockPanelKind, "workspace-main">[] = [
  "session",
  "session-directory",
  "terminal",
  "diff",
  "preview",
  "files",
  "settings",
  "plugin-dock",
  "workspace-scratchpad",
  "quick-commands",
  "workspace-inspector",
];

interface ActiveDockDragSource {
  readonly panelId: string;
  readonly floatId: string | null;
  readonly startX: number;
  readonly startY: number;
}

type SpatialDockDisposition = Extract<V2DragDisposition, { readonly kind: "spatial-dock" }>;

export interface DockviewPanelRenderContext {
  readonly panel: DockPanelDescriptor;
  readonly groupId: string;
  readonly isActive: boolean;
  readonly isGroupActive: boolean;
}

export interface DockviewAdapterApi {
  readonly openPanel: (
    kind: DockPanelKind,
    target?: {
      readonly groupId?: string | undefined;
      readonly position?: DockDropPosition | undefined;
    },
  ) => void;
  readonly closePanel: (panelId: string) => void;
  readonly activatePanel: (groupId: string, panelId: string) => void;
  readonly focusGroup: (groupId: string) => void;
  readonly splitGroup: (
    groupId: string,
    direction: DockSplitDirection,
    kind: Exclude<DockPanelKind, "workspace-main">,
  ) => void;
  readonly movePanel: (
    sourcePanelId: string,
    targetGroupId: string,
    position: DockDropPosition,
    targetTabIndex?: number,
  ) => void;
  readonly resizeSplit: (
    splitId: string,
    sizes: readonly number[],
    containerSpanPx?: number | undefined,
    minSpanPx?: number | undefined,
  ) => void;
  readonly toggleMaximizeGroup: (groupId: string) => void;
  readonly applyPreset: (preset: WorkspaceLayoutPresetId) => void;
  readonly resetLayout: () => void;
  readonly tearOffPanelToFloat?: (
    panelId: string,
    rect?: Partial<DockRect> | undefined,
    arena?: DockArenaBounds | undefined,
  ) => void;
  readonly dockFloatingGroupToTree?: (
    floatId: string,
    targetGroupId: string,
    position: DockDropPosition,
    targetTabIndex?: number,
  ) => void;
  readonly dockPanelToRootPerimeter?: (
    panelId: string,
    side: DockPerimeterSide,
    ratioPct?: number | undefined,
    descriptor?: DockPanelDescriptor | undefined,
  ) => void;
  readonly insertOrMovePanelAtZone?: (
    panel: DockPanelDescriptor,
    target: DockSpatialDropTarget,
  ) => void;
  readonly moveFloatingGroup?: (
    floatId: string,
    x: number,
    y: number,
    arena?: DockArenaBounds | undefined,
  ) => void;
  readonly resizeFloatingGroup?: (
    floatId: string,
    rect: Partial<DockRect>,
    arena?: DockArenaBounds | undefined,
  ) => void;
  readonly focusFloatingGroup?: (floatId: string) => void;
  readonly activateFloatingPanel?: (floatId: string, panelId: string) => void;
  readonly closeFloatingPanel?: (floatId: string, panelId: string) => void;
  readonly setDirectoryMode?: (mode: DockDirectoryMode) => void;
  readonly toggleDirectoryMode?: () => void;
}

export interface DockviewAdapterProps {
  readonly layout: WorkspaceDockLayoutState;
  readonly api: DockviewAdapterApi;
  readonly renderPanel: (context: DockviewPanelRenderContext) => ReactNode;
  readonly renderArcDrawer?: (() => ReactNode) | undefined;
  readonly resolvePanelTitle?: (panel: DockPanelDescriptor) => string;
  readonly reserveTrafficLightInset?: boolean | undefined;
  readonly glassTier?: V2ResolvedGlassTier | undefined;
  readonly className?: string | undefined;
}

function pickNextSplitKind(
  panels: Readonly<Record<string, DockPanelDescriptor>>,
): Exclude<DockPanelKind, "workspace-main"> {
  const ids = new Set(Object.keys(panels));
  if (!ids.has("plugin-dock")) return "plugin-dock";
  if (!ids.has("workspace-scratchpad")) return "workspace-scratchpad";
  if (!ids.has("quick-commands")) return "quick-commands";
  return "workspace-inspector";
}

function nodeContainsGroup(node: DockLayoutNode, groupId: string): boolean {
  if (node.type === "group") return node.id === groupId;
  return node.children.some((child) => nodeContainsGroup(child, groupId));
}

function findGroupInTree(node: DockLayoutNode, groupId: string): DockGroupNode | null {
  if (node.type === "group") return node.id === groupId ? node : null;
  for (const child of node.children) {
    const found = findGroupInTree(child, groupId);
    if (found) return found;
  }
  return null;
}

function canTearOffPanel(layout: WorkspaceDockLayoutState, panel: DockPanelDescriptor): boolean {
  if (panel.id === WORKSPACE_MAIN_PANEL_ID || panel.closable === false) return false;
  if (panel.kind === "session-directory") return true;
  const primaryIds = Object.values(layout.panels).filter((p) => p.kind !== "session-directory");
  return primaryIds.length > 1;
}

function DockSplitterHandle({
  splitId,
  direction,
  dividerIndex,
  sizes,
  isBreathing,
  containerRef,
  onResizeSplit,
  onBreathingChange,
}: {
  readonly splitId: string;
  readonly direction: DockSplitDirection;
  readonly dividerIndex: number;
  readonly sizes: readonly number[];
  readonly isBreathing: boolean;
  readonly containerRef: React.RefObject<HTMLDivElement | null>;
  readonly onResizeSplit: (
    splitId: string,
    sizes: readonly number[],
    containerSpanPx?: number | undefined,
  ) => void;
  readonly onBreathingChange: (active: boolean) => void;
}) {
  const gt = useGT();
  const [active, setActive] = useState(false);
  const dragOriginRef = useRef<{
    readonly pointerId: number;
    readonly startX: number;
    readonly startY: number;
    readonly containerSpan: number;
    readonly initialSizes: readonly number[];
    exceededThreshold: boolean;
  } | null>(null);

  const isHorizontal = direction === "horizontal";

  const applyDelta = (
    initialSizes: readonly number[],
    deltaPct: number,
    containerSpanPx?: number,
  ) => {
    const leftInitial = initialSizes[dividerIndex] ?? 50;
    const rightInitial = initialSizes[dividerIndex + 1] ?? 50;
    const pairTotal = leftInitial + rightInitial;
    const minBranch = Math.min(WORKSPACE_MIN_PANE_SIZE_PCT, pairTotal / 2);
    const nextLeft = Math.max(minBranch, Math.min(pairTotal - minBranch, leftInitial + deltaPct));
    const nextRight = pairTotal - nextLeft;
    const nextSizes = [...initialSizes];
    nextSizes[dividerIndex] = nextLeft;
    nextSizes[dividerIndex + 1] = nextRight;
    onResizeSplit(splitId, nextSizes, containerSpanPx);
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const container = containerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const span = isHorizontal ? rect.width : rect.height;
    if (span <= 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragOriginRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      containerSpan: span,
      initialSizes: [...sizes],
      exceededThreshold: false,
    };
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const origin = dragOriginRef.current;
    if (!origin || origin.pointerId !== event.pointerId) return;
    const dx = event.clientX - origin.startX;
    const dy = event.clientY - origin.startY;
    if (!origin.exceededThreshold) {
      if (Math.hypot(dx, dy) <= BREATHING_DRAG_THRESHOLD_PX) return;
      origin.exceededThreshold = true;
      setActive(true);
      onBreathingChange(true);
    }
    const deltaPx = isHorizontal ? dx : dy;
    const deltaPct = (deltaPx / origin.containerSpan) * 100;
    applyDelta(origin.initialSizes, deltaPct, origin.containerSpan);
  };

  const finishDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const origin = dragOriginRef.current;
    if (!origin || origin.pointerId !== event.pointerId) return;
    const wasActive = origin.exceededThreshold;
    dragOriginRef.current = null;
    if (wasActive) {
      setActive(false);
      onBreathingChange(false);
    }
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const handleDoubleClick = () => {
    const left = sizes[dividerIndex] ?? 50;
    const right = sizes[dividerIndex + 1] ?? 50;
    const half = (left + right) / 2;
    const nextSizes = [...sizes];
    nextSizes[dividerIndex] = half;
    nextSizes[dividerIndex + 1] = half;
    const container = containerRef.current;
    const rect = container?.getBoundingClientRect();
    const span = rect ? (isHorizontal ? rect.width : rect.height) : undefined;
    onResizeSplit(splitId, nextSizes, span && span > 0 ? span : undefined);
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const container = containerRef.current;
    const rect = container?.getBoundingClientRect();
    const span = rect ? (isHorizontal ? rect.width : rect.height) : undefined;
    const resolvedSpan = span && span > 0 ? span : undefined;
    if (isHorizontal && event.key === "ArrowLeft") {
      event.preventDefault();
      applyDelta(sizes, -KEYBOARD_RESIZE_STEP_PCT, resolvedSpan);
    } else if (isHorizontal && event.key === "ArrowRight") {
      event.preventDefault();
      applyDelta(sizes, KEYBOARD_RESIZE_STEP_PCT, resolvedSpan);
    } else if (!isHorizontal && event.key === "ArrowUp") {
      event.preventDefault();
      applyDelta(sizes, -KEYBOARD_RESIZE_STEP_PCT, resolvedSpan);
    } else if (!isHorizontal && event.key === "ArrowDown") {
      event.preventDefault();
      applyDelta(sizes, KEYBOARD_RESIZE_STEP_PCT, resolvedSpan);
    } else if (event.key === "Home") {
      event.preventDefault();
      handleDoubleClick();
    }
  };

  const currentPct = Math.round(sizes[dividerIndex] ?? 50);

  // Negative margins offset the 10px hit-zone to 0px static thickness at rest,
  // and to an exact 7px breathing gap when .v2-panel-group opens gap: 7px.
  const marginClass = isHorizontal
    ? isBreathing
      ? "-mx-[8.5px]"
      : "-mx-[5px]"
    : isBreathing
      ? "-my-[8.5px]"
      : "-my-[5px]";

  return (
    <div
      role="separator"
      tabIndex={0}
      aria-label={isHorizontal ? gt("Resize horizontal split") : gt("Resize vertical split")}
      aria-orientation={isHorizontal ? "vertical" : "horizontal"}
      aria-valuemin={WORKSPACE_MIN_PANE_SIZE_PCT}
      aria-valuemax={100 - WORKSPACE_MIN_PANE_SIZE_PCT}
      aria-valuenow={currentPct}
      data-dock-splitter={splitId}
      data-v2-seam-handle={splitId}
      data-active={active ? "true" : undefined}
      data-dragging={active ? "true" : undefined}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={finishDrag}
      onPointerCancel={finishDrag}
      onDoubleClick={handleDoubleClick}
      onKeyDown={handleKeyDown}
      className={cn("v2-seam-handle select-none outline-none", marginClass)}
    />
  );
}

function DockGroupView({
  group,
  layout,
  api,
  groupCount,
  tone,
  isTopLeftCorner,
  isTopRightCorner,
  reserveTrafficLightInset,
  isBreathing,
  draggedPanelId,
  activeDisposition,
  resolvePanelTitle,
  portalContainers,
  onDragStartPanel,
  onDragEndPanel,
  onAltPointerDownGroup,
}: {
  readonly group: DockGroupNode;
  readonly layout: WorkspaceDockLayoutState;
  readonly api: DockviewAdapterApi;
  readonly groupCount: number;
  readonly tone: DockToneIndex;
  readonly isTopLeftCorner: boolean;
  readonly isTopRightCorner: boolean;
  readonly reserveTrafficLightInset: boolean;
  readonly isBreathing: boolean;
  readonly draggedPanelId: string | null;
  readonly activeDisposition: SpatialDockDisposition | null;
  readonly resolvePanelTitle: (panel: DockPanelDescriptor) => string;
  readonly portalContainers: ReadonlyMap<string, HTMLDivElement>;
  readonly onDragStartPanel: (panelId: string, clientX: number, clientY: number) => void;
  readonly onDragEndPanel: () => void;
  readonly onAltPointerDownGroup: (
    event: PointerEvent,
    groupId: string,
    panelId: string,
    boundary: HTMLElement,
  ) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const sectionRef = useRef<HTMLElement | null>(null);
  const [hoverTabIndex, setHoverTabIndex] = useState<number | null>(null);
  if (draggedPanelId === null && hoverTabIndex !== null) {
    setHoverTabIndex(null);
  }

  const isSoleMainGroup =
    groupCount === 1 &&
    group.panelIds.length === 1 &&
    group.panelIds[0] === WORKSPACE_MAIN_PANEL_ID;
  const showHeader = !isSoleMainGroup || layout.showSinglePaneHeader;
  const isGroupActive = layout.activeGroupId === group.id;
  const isMaximized = layout.maximizedGroupId === group.id;

  const groupDisposition =
    activeDisposition &&
    (activeDisposition.zone === "local-split" || activeDisposition.zone === "center-hinge") &&
    activeDisposition.groupId === group.id
      ? activeDisposition
      : null;

  const isBreathingCard =
    isBreathing &&
    (groupDisposition !== null ||
      (draggedPanelId !== null && group.panelIds.includes(draggedPanelId)));

  const activePanel = Object.hasOwn(layout.panels, group.activePanelId)
    ? layout.panels[group.activePanelId]
    : undefined;
  const showTearOffButton =
    Boolean(api.tearOffPanelToFloat) &&
    activePanel !== undefined &&
    canTearOffPanel(layout, activePanel);

  const handleNativePointerDownCapture = useStableCallback((event: PointerEvent) => {
    api.focusGroup(group.id);
    const section = sectionRef.current;
    if (section && event.altKey) {
      onAltPointerDownGroup(event, group.id, group.activePanelId, section);
    }
  });

  // Bind group focus and Alt-body quick-drag capture to the physical <section> node so events
  // originating inside portaled pane bodies still reach this group cleanly.
  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- subscribes native capture listener on physical group element for portaled pane focus & Alt quick-drag
  useEffect(() => {
    const section = sectionRef.current;
    if (!section) return;
    section.addEventListener("pointerdown", handleNativePointerDownCapture, { capture: true });
    return () => {
      section.removeEventListener("pointerdown", handleNativePointerDownCapture, { capture: true });
    };
  }, [handleNativePointerDownCapture]);

  const handleTabDrop = (event: ReactDragEvent<HTMLDivElement>, targetIndex: number) => {
    if (draggedPanelId === null) return;
    event.preventDefault();
    event.stopPropagation();
    const sourcePanelId = draggedPanelId || event.dataTransfer.getData(DOCK_PANEL_DRAG_MIME).trim();
    setHoverTabIndex(null);
    onDragEndPanel();
    if (!sourcePanelId) return;
    api.movePanel(sourcePanelId, group.id, "center", targetIndex);
  };

  const nextSplitKind = pickNextSplitKind(layout.panels);

  return (
    <section
      ref={sectionRef}
      data-dock-group={group.id}
      data-dock-group-active={isGroupActive ? "true" : "false"}
      data-tone={tone}
      data-breathing-cards={isBreathingCard ? "true" : undefined}
      className="v2-panel-group @container h-full w-full overflow-hidden"
    >
      <div className="v2-panel flex h-full min-h-0 min-w-0 flex-1 flex-col">
        {showHeader ? (
          <div
            data-dock-group-header={group.id}
            data-top-left-corner={isTopLeftCorner ? "true" : undefined}
            data-top-right-corner={isTopRightCorner ? "true" : undefined}
            style={{
              paddingLeft:
                isTopLeftCorner && reserveTrafficLightInset
                  ? "calc(0.375rem + var(--v2-traffic-inset-left, 0px))"
                  : undefined,
              paddingRight: isTopRightCorner
                ? "calc(0.375rem + var(--v2-wco-inset-right, 0px))"
                : undefined,
            }}
            className="relative z-[1] flex h-9 shrink-0 items-center gap-1 px-1.5 [-webkit-app-region:no-drag]"
          >
            <div
              role="tablist"
              aria-label={gt("Workspace pane tabs")}
              className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
            >
              {group.panelIds.map((panelId, index) => {
                const panel = Object.hasOwn(layout.panels, panelId) ? layout.panels[panelId] : null;
                if (!panel) return null;
                const active = group.activePanelId === panelId;
                const title = resolvePanelTitle(panel);
                const isDropTarget = hoverTabIndex === index && draggedPanelId !== panelId;
                const closeEligibility = canCloseDockPanel(layout, panelId);

                return (
                  <div
                    key={panelId}
                    role="presentation"
                    draggable
                    data-dock-tab={panelId}
                    data-active-tab={active ? "true" : "false"}
                    onDragStart={(event) => {
                      event.dataTransfer.setData(DOCK_PANEL_DRAG_MIME, panelId);
                      event.dataTransfer.effectAllowed = "move";
                      onDragStartPanel(panelId, event.clientX, event.clientY);
                    }}
                    onDragEnd={() => {
                      setHoverTabIndex(null);
                      onDragEndPanel();
                    }}
                    onDragOver={(event) => {
                      if (!draggedPanelId || draggedPanelId === panelId) return;
                      event.preventDefault();
                      event.stopPropagation();
                      setHoverTabIndex(index);
                    }}
                    onDragLeave={() => {
                      if (hoverTabIndex === index) setHoverTabIndex(null);
                    }}
                    onDrop={(event) => handleTabDrop(event, index)}
                    className={cn(
                      "group/tab relative flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-xs transition-colors",
                      active
                        ? "bg-background/80 text-foreground shadow-2xs"
                        : "text-muted-foreground hover:bg-muted/50 hover:text-foreground",
                      isDropTarget && "ring-2 ring-primary",
                    )}
                  >
                    <GripVerticalIcon
                      aria-hidden
                      className="size-3 shrink-0 cursor-grab text-muted-foreground/60"
                    />
                    <button
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => api.activatePanel(group.id, panelId)}
                      className="inline-flex min-w-0 max-w-36 cursor-pointer items-center gap-1.5 text-left outline-none"
                    >
                      <DockPanelKindIcon kind={panel.kind} className="size-3.5 shrink-0" />
                      <span className="truncate font-medium">{title}</span>
                    </button>
                    {closeEligibility.allowed ? (
                      <PanelTabCloseButton
                        label={gt("Close {title}", { title })}
                        onClick={() => api.closePanel(panelId)}
                      >
                        <span aria-hidden className="size-1.5 rounded-full bg-current opacity-40" />
                      </PanelTabCloseButton>
                    ) : null}
                  </div>
                );
              })}
            </div>

            <div className="flex shrink-0 items-center gap-0.5">
              <Menu>
                <MenuTrigger
                  render={
                    <Button
                      size="icon-xs"
                      variant="ghost-muted"
                      aria-label={gt("Add dock panel")}
                    />
                  }
                >
                  <PlusIcon />
                </MenuTrigger>
                <MenuPopup align="end" side="bottom">
                  {ADDABLE_DOCK_PANEL_KINDS.map((kind) => (
                    <MenuItem
                      key={kind}
                      onClick={() => api.openPanel(kind, { groupId: group.id, position: "center" })}
                    >
                      <DockPanelKindIcon kind={kind} />
                      {dockPanelDefaultTitle(kind, messages)}
                    </MenuItem>
                  ))}
                  <MenuSeparator />
                  <MenuItem onClick={() => api.splitGroup(group.id, "horizontal", nextSplitKind)}>
                    <Columns2Icon />
                    <T>Split pane right</T>
                  </MenuItem>
                  <MenuItem onClick={() => api.splitGroup(group.id, "vertical", nextSplitKind)}>
                    <Rows2Icon />
                    <T>Split pane down</T>
                  </MenuItem>
                  {api.toggleDirectoryMode ? (
                    <MenuItem onClick={api.toggleDirectoryMode}>
                      <PanelLeftIcon />
                      {layout.directoryMode === "arc-drawer" ? (
                        <T>Dock session directory</T>
                      ) : (
                        <T>Float directory drawer</T>
                      )}
                    </MenuItem>
                  ) : null}
                  <MenuSeparator />
                  {WORKSPACE_LAYOUT_PRESET_IDS.map((presetId) => (
                    <MenuItem key={presetId} onClick={() => api.applyPreset(presetId)}>
                      {workspaceLayoutPresetLabel(presetId, messages)}
                    </MenuItem>
                  ))}
                  <MenuSeparator />
                  <MenuItem onClick={api.resetLayout}>
                    <RotateCcwIcon />
                    <T>Reset default layout</T>
                  </MenuItem>
                </MenuPopup>
              </Menu>

              {showTearOffButton && activePanel ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        size="icon-xs"
                        variant="ghost-muted"
                        aria-label={gt("Pop out as floating pane")}
                        data-dock-tear-off={activePanel.id}
                        onClick={() => api.tearOffPanelToFloat?.(activePanel.id)}
                      />
                    }
                  >
                    <ExternalLinkIcon />
                  </TooltipTrigger>
                  <TooltipPopup side="bottom">
                    <T>Pop out as floating pane</T>
                  </TooltipPopup>
                </Tooltip>
              ) : null}

              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      size="icon-xs"
                      variant="ghost-muted"
                      className="hidden @[20rem]:inline-flex"
                      aria-label={gt("Split pane right")}
                      onClick={() => api.splitGroup(group.id, "horizontal", nextSplitKind)}
                    />
                  }
                >
                  <Columns2Icon />
                </TooltipTrigger>
                <TooltipPopup side="bottom">
                  <T>Split pane right</T>
                </TooltipPopup>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      size="icon-xs"
                      variant="ghost-muted"
                      className="hidden @[24rem]:inline-flex"
                      aria-label={gt("Split pane down")}
                      onClick={() => api.splitGroup(group.id, "vertical", nextSplitKind)}
                    />
                  }
                >
                  <Rows2Icon />
                </TooltipTrigger>
                <TooltipPopup side="bottom">
                  <T>Split pane down</T>
                </TooltipPopup>
              </Tooltip>

              {groupCount > 1 ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        size="icon-xs"
                        variant="ghost-muted"
                        aria-label={isMaximized ? gt("Restore pane") : gt("Maximize pane")}
                        onClick={() => api.toggleMaximizeGroup(group.id)}
                      />
                    }
                  >
                    {isMaximized ? <Minimize2Icon /> : <Maximize2Icon />}
                  </TooltipTrigger>
                  <TooltipPopup side="bottom">
                    {isMaximized ? <T>Restore pane</T> : <T>Maximize pane</T>}
                  </TooltipPopup>
                </Tooltip>
              ) : null}
            </div>
          </div>
        ) : null}

        <div className="relative z-[1] flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {group.panelIds.map((panelId) => (
            <DockPanelHostSlot
              key={panelId}
              panelId={panelId}
              isActive={group.activePanelId === panelId}
              portalContainer={portalContainers.get(panelId) ?? null}
            />
          ))}
        </div>
      </div>

      {groupDisposition ? (
        <DockDropPreviewOverlay disposition={groupDisposition} scope="group" />
      ) : null}
    </section>
  );
}

function DockSplitView({
  split,
  layout,
  api,
  groupCount,
  toneMap,
  isTopEdge,
  isLeftEdge,
  isRightEdge,
  reserveTrafficLightInset,
  isBreathing,
  draggedPanelId,
  activeDisposition,
  resolvePanelTitle,
  portalContainers,
  onDragStartPanel,
  onDragEndPanel,
  onResizeBreathingChange,
  onAltPointerDownGroup,
}: {
  readonly split: DockSplitNode;
  readonly layout: WorkspaceDockLayoutState;
  readonly api: DockviewAdapterApi;
  readonly groupCount: number;
  readonly toneMap: Readonly<Record<string, DockToneIndex>>;
  readonly isTopEdge: boolean;
  readonly isLeftEdge: boolean;
  readonly isRightEdge: boolean;
  readonly reserveTrafficLightInset: boolean;
  readonly isBreathing: boolean;
  readonly draggedPanelId: string | null;
  readonly activeDisposition: SpatialDockDisposition | null;
  readonly resolvePanelTitle: (panel: DockPanelDescriptor) => string;
  readonly portalContainers: ReadonlyMap<string, HTMLDivElement>;
  readonly onDragStartPanel: (panelId: string, clientX: number, clientY: number) => void;
  readonly onDragEndPanel: () => void;
  readonly onResizeBreathingChange: (active: boolean) => void;
  readonly onAltPointerDownGroup: (
    event: PointerEvent,
    groupId: string,
    panelId: string,
    boundary: HTMLElement,
  ) => void;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const isHorizontal = split.direction === "horizontal";
  const maximizedGroupId = layout.maximizedGroupId;

  return (
    <div
      ref={containerRef}
      data-dock-split={split.id}
      data-dock-split-direction={split.direction}
      data-direction={split.direction}
      className={cn(
        "v2-panel-group h-full w-full overflow-hidden",
        isHorizontal ? "flex-row" : "flex-col",
      )}
    >
      {split.children.map((child, index) => {
        const sizePct = split.sizes[index] ?? 100 / split.children.length;
        const hiddenByMaximize =
          maximizedGroupId !== null && !nodeContainsGroup(child, maximizedGroupId);
        const childTopEdge =
          maximizedGroupId !== null ? true : isTopEdge && (isHorizontal || index === 0);
        const childLeftEdge =
          maximizedGroupId !== null ? true : isLeftEdge && (!isHorizontal || index === 0);
        const childRightEdge =
          maximizedGroupId !== null
            ? true
            : isRightEdge && (!isHorizontal || index === split.children.length - 1);

        return (
          <Fragment key={child.id}>
            <div
              className={cn(hiddenByMaximize ? "hidden" : "flex min-h-0 min-w-0 overflow-hidden")}
              style={
                hiddenByMaximize
                  ? undefined
                  : { flex: maximizedGroupId !== null ? "1 1 0%" : `${sizePct} 1 0%` }
              }
            >
              <DockLayoutBranch
                node={child}
                layout={layout}
                api={api}
                groupCount={groupCount}
                toneMap={toneMap}
                isTopEdge={childTopEdge}
                isLeftEdge={childLeftEdge}
                isRightEdge={childRightEdge}
                reserveTrafficLightInset={reserveTrafficLightInset}
                isBreathing={isBreathing}
                draggedPanelId={draggedPanelId}
                activeDisposition={activeDisposition}
                resolvePanelTitle={resolvePanelTitle}
                portalContainers={portalContainers}
                onDragStartPanel={onDragStartPanel}
                onDragEndPanel={onDragEndPanel}
                onResizeBreathingChange={onResizeBreathingChange}
                onAltPointerDownGroup={onAltPointerDownGroup}
              />
            </div>
            {maximizedGroupId === null && index < split.children.length - 1 ? (
              <DockSplitterHandle
                splitId={split.id}
                direction={split.direction}
                dividerIndex={index}
                sizes={split.sizes}
                isBreathing={isBreathing}
                containerRef={containerRef}
                onResizeSplit={api.resizeSplit}
                onBreathingChange={onResizeBreathingChange}
              />
            ) : null}
          </Fragment>
        );
      })}
    </div>
  );
}

function DockLayoutBranch({
  node,
  layout,
  api,
  groupCount,
  toneMap,
  isTopEdge,
  isLeftEdge,
  isRightEdge,
  reserveTrafficLightInset,
  isBreathing,
  draggedPanelId,
  activeDisposition,
  resolvePanelTitle,
  portalContainers,
  onDragStartPanel,
  onDragEndPanel,
  onResizeBreathingChange,
  onAltPointerDownGroup,
}: {
  readonly node: DockLayoutNode;
  readonly layout: WorkspaceDockLayoutState;
  readonly api: DockviewAdapterApi;
  readonly groupCount: number;
  readonly toneMap: Readonly<Record<string, DockToneIndex>>;
  readonly isTopEdge: boolean;
  readonly isLeftEdge: boolean;
  readonly isRightEdge: boolean;
  readonly reserveTrafficLightInset: boolean;
  readonly isBreathing: boolean;
  readonly draggedPanelId: string | null;
  readonly activeDisposition: SpatialDockDisposition | null;
  readonly resolvePanelTitle: (panel: DockPanelDescriptor) => string;
  readonly portalContainers: ReadonlyMap<string, HTMLDivElement>;
  readonly onDragStartPanel: (panelId: string, clientX: number, clientY: number) => void;
  readonly onDragEndPanel: () => void;
  readonly onResizeBreathingChange: (active: boolean) => void;
  readonly onAltPointerDownGroup: (
    event: PointerEvent,
    groupId: string,
    panelId: string,
    boundary: HTMLElement,
  ) => void;
}) {
  if (node.type === "group") {
    return (
      <DockGroupView
        group={node}
        layout={layout}
        api={api}
        groupCount={groupCount}
        tone={toneMap[node.id] ?? 0}
        isTopLeftCorner={isTopEdge && isLeftEdge}
        isTopRightCorner={isTopEdge && isRightEdge}
        reserveTrafficLightInset={reserveTrafficLightInset}
        isBreathing={isBreathing}
        draggedPanelId={draggedPanelId}
        activeDisposition={activeDisposition}
        resolvePanelTitle={resolvePanelTitle}
        portalContainers={portalContainers}
        onDragStartPanel={onDragStartPanel}
        onDragEndPanel={onDragEndPanel}
        onAltPointerDownGroup={onAltPointerDownGroup}
      />
    );
  }
  return (
    <DockSplitView
      split={node}
      layout={layout}
      api={api}
      groupCount={groupCount}
      toneMap={toneMap}
      isTopEdge={isTopEdge}
      isLeftEdge={isLeftEdge}
      isRightEdge={isRightEdge}
      reserveTrafficLightInset={reserveTrafficLightInset}
      isBreathing={isBreathing}
      draggedPanelId={draggedPanelId}
      activeDisposition={activeDisposition}
      resolvePanelTitle={resolvePanelTitle}
      portalContainers={portalContainers}
      onDragStartPanel={onDragStartPanel}
      onDragEndPanel={onDragEndPanel}
      onResizeBreathingChange={onResizeBreathingChange}
      onAltPointerDownGroup={onAltPointerDownGroup}
    />
  );
}

function createPanelPortalContainer(panelId: string): HTMLDivElement {
  const container = document.createElement("div");
  container.dataset.dockPortalContainer = panelId;
  container.className = "flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden";
  return container;
}

function collectPanelGroupMap(node: DockLayoutNode, map: Map<string, DockGroupNode>): void {
  if (node.type === "group") {
    for (const panelId of node.panelIds) {
      map.set(panelId, node);
    }
    return;
  }
  for (const child of node.children) {
    collectPanelGroupMap(child, map);
  }
}

function collectAllMountedPanels(layout: WorkspaceDockLayoutState): DockPanelDescriptor[] {
  const seen = new Set<string>();
  const list: DockPanelDescriptor[] = [];
  for (const panel of Object.values(layout.panels)) {
    if (seen.has(panel.id)) continue;
    seen.add(panel.id);
    list.push(panel);
  }
  for (const floatGroup of layout.floats) {
    for (const tab of floatGroup.tabs) {
      if (seen.has(tab.id)) continue;
      seen.add(tab.id);
      list.push(tab);
    }
  }
  return list;
}

function isPanelMountedInLayout(layout: WorkspaceDockLayoutState, panelId: string): boolean {
  return (
    Object.hasOwn(layout.panels, panelId) ||
    layout.floats.some((floatGroup) => floatGroup.tabs.some((tab) => tab.id === panelId))
  );
}

type ResolvedSpatialDragCandidate =
  | {
      readonly kind: "existing-panel";
      readonly panelId: string;
      readonly floatId: string | null;
    }
  | { readonly kind: "descriptor"; readonly descriptor: DockPanelDescriptor }
  | { readonly kind: "opaque-dock-panel" }
  | { readonly kind: "reject" };

function resolveSpatialDragCandidate(
  layout: WorkspaceDockLayoutState,
  activeDrag: ActiveDockDragSource | null,
  dataTransfer: DataTransfer | null,
  rawTypes: readonly string[],
): ResolvedSpatialDragCandidate {
  if (activeDrag !== null) {
    return { kind: "existing-panel", panelId: activeDrag.panelId, floatId: activeDrag.floatId };
  }

  const rawDockId = dataTransfer?.getData(DOCK_PANEL_DRAG_MIME).trim() ?? "";
  if (rawDockId && isPanelMountedInLayout(layout, rawDockId)) {
    return { kind: "existing-panel", panelId: rawDockId, floatId: null };
  }

  if (rawTypes.includes(V2_OBJECT_DRAG_MIME)) {
    const rawV2Payload = dataTransfer?.getData(V2_OBJECT_DRAG_MIME).trim() ?? "";
    const v2Payload = decodeV2ObjectDragPayload(rawV2Payload) ?? getActiveV2ObjectDragPayload();
    const descriptor = resolveSpatialPanelForV2ObjectDrag(v2Payload);
    if (!descriptor) {
      return { kind: "reject" };
    }
    if (isPanelMountedInLayout(layout, descriptor.id)) {
      return { kind: "existing-panel", panelId: descriptor.id, floatId: null };
    }
    return { kind: "descriptor", descriptor };
  }

  if (rawTypes.includes(DOCK_PANEL_DRAG_MIME)) {
    return rawDockId ? { kind: "reject" } : { kind: "opaque-dock-panel" };
  }

  return { kind: "reject" };
}

function buildSpatialDropTarget(
  disposition: SpatialDockDisposition,
  arenaRect: DOMRect | undefined,
  clientX: number,
  clientY: number,
): DockSpatialDropTarget {
  if (disposition.zone === "root-perimeter") {
    return { zone: "root-perimeter", side: disposition.side };
  }
  if (disposition.zone === "local-split") {
    return {
      zone: "local-split",
      groupId: disposition.groupId,
      position: disposition.position,
    };
  }
  if (disposition.zone === "center-hinge") {
    return {
      zone: "center-hinge",
      groupId: disposition.groupId,
      position: "center",
    };
  }
  const arena: DockArenaBounds | undefined =
    arenaRect && arenaRect.width > 0 && arenaRect.height > 0
      ? { width: arenaRect.width, height: arenaRect.height }
      : undefined;
  const rect: Partial<DockRect> | undefined = arenaRect
    ? {
        x: Math.max(8, clientX - arenaRect.left - 180),
        y: Math.max(8, clientY - arenaRect.top),
      }
    : undefined;
  return {
    zone: "float",
    ...(rect ? { rect } : {}),
    ...(arena ? { arena } : {}),
  };
}

function isSelfSingleTabDrop(
  layout: WorkspaceDockLayoutState,
  sourcePanelId: string,
  disposition: SpatialDockDisposition,
): boolean {
  if (disposition.zone !== "local-split" && disposition.zone !== "center-hinge") {
    return false;
  }
  const targetGroup = findGroupInTree(layout.root, disposition.groupId);
  return (
    targetGroup !== null &&
    targetGroup.panelIds.length === 1 &&
    targetGroup.panelIds[0] === sourcePanelId
  );
}

/**
 * CoByte V2 optical equal-citizen portal dock engine.
 * Portals every docked and floating panel into stable per-panel DOM containers so splits,
 * tear-off floats, re-docks, presets, and resets keep active streams and drafts mounted intact.
 */
export function DockviewAdapter({
  layout,
  api,
  renderPanel,
  renderArcDrawer,
  resolvePanelTitle,
  reserveTrafficLightInset = true,
  glassTier,
  className,
}: DockviewAdapterProps) {
  const messages = useMessages();
  const { glassTier: detectedGlassTier } = useV2Appearance();
  const resolvedGlassTier = glassTier ?? detectedGlassTier;

  const arenaRef = useRef<HTMLDivElement | null>(null);
  const [draggedPanelId, setDraggedPanelId] = useState<string | null>(null);
  const activeDragRef = useRef<ActiveDockDragSource | null>(null);
  const [isResizeBreathing, setIsResizeBreathing] = useState(false);
  const [isDragBreathing, setIsDragBreathing] = useState(false);
  const [activeDisposition, setActiveDisposition] = useState<SpatialDockDisposition | null>(null);
  const [arcDrawerOpen, setArcDrawerOpen] = useState(false);
  const altDragRef = useRef<{
    readonly pointerId: number;
    readonly panelId: string;
    readonly startX: number;
    readonly startY: number;
    active: boolean;
    disposition: SpatialDockDisposition | null;
    cleanup: () => void;
  } | null>(null);

  if (layout.directoryMode !== "arc-drawer" && arcDrawerOpen) {
    setArcDrawerOpen(false);
  }

  const handleDragStartPanel = (panelId: string, clientX: number, clientY: number) => {
    activeDragRef.current = { panelId, floatId: null, startX: clientX, startY: clientY };
    setDraggedPanelId(panelId);
  };

  const handleDragStartFloatTab = (
    panelId: string,
    floatId: string,
    clientX: number,
    clientY: number,
  ) => {
    activeDragRef.current = { panelId, floatId, startX: clientX, startY: clientY };
    setDraggedPanelId(panelId);
  };

  const clearDragState = useStableCallback(() => {
    activeDragRef.current = null;
    setDraggedPanelId(null);
    setIsDragBreathing(false);
    setActiveDisposition(null);
  });

  const commitSpatialDisposition = useStableCallback(
    (
      sourcePanelId: string,
      sourceFloatId: string | null,
      disposition: SpatialDockDisposition,
      clientX: number,
      clientY: number,
    ) => {
      const arenaRect = arenaRef.current?.getBoundingClientRect();
      if (sourceFloatId !== null) {
        if (disposition.zone === "root-perimeter") {
          api.dockPanelToRootPerimeter?.(sourcePanelId, disposition.side);
          return;
        }
        if (disposition.zone === "local-split") {
          api.dockFloatingGroupToTree?.(sourceFloatId, disposition.groupId, disposition.position);
          return;
        }
        if (disposition.zone === "center-hinge") {
          api.dockFloatingGroupToTree?.(sourceFloatId, disposition.groupId, "center");
          return;
        }
        return;
      }

      if (disposition.zone === "float") {
        const bounds: DockArenaBounds | undefined =
          arenaRect && arenaRect.width > 0 && arenaRect.height > 0
            ? { width: arenaRect.width, height: arenaRect.height }
            : undefined;
        const rect: Partial<DockRect> | undefined = arenaRect
          ? {
              x: Math.max(8, clientX - arenaRect.left - 180),
              y: Math.max(8, clientY - arenaRect.top),
            }
          : undefined;
        api.tearOffPanelToFloat?.(sourcePanelId, rect, bounds);
        return;
      }

      if (disposition.zone === "root-perimeter") {
        api.dockPanelToRootPerimeter?.(sourcePanelId, disposition.side);
        return;
      }

      if (isSelfSingleTabDrop(layout, sourcePanelId, disposition)) return;
      api.movePanel(sourcePanelId, disposition.groupId, disposition.position);
    },
  );

  const commitSpatialDescriptorDisposition = useStableCallback(
    (
      descriptor: DockPanelDescriptor,
      disposition: SpatialDockDisposition,
      clientX: number,
      clientY: number,
    ) => {
      const arenaRect = arenaRef.current?.getBoundingClientRect();
      const target = buildSpatialDropTarget(disposition, arenaRect, clientX, clientY);
      if (api.insertOrMovePanelAtZone) {
        api.insertOrMovePanelAtZone(descriptor, target);
        return;
      }
      if (target.zone === "root-perimeter") {
        api.dockPanelToRootPerimeter?.(descriptor.id, target.side, target.ratioPct, descriptor);
      }
    },
  );

  const evaluatePointerDisposition = useStableCallback(
    (
      mimeTypes: readonly string[],
      clientX: number,
      clientY: number,
      target: EventTarget | null,
    ): V2DragDisposition => {
      const arena = arenaRef.current;
      if (!arena) return { kind: "none" };
      const arenaRect = arena.getBoundingClientRect();
      const targetElement = target instanceof Element ? target : null;
      const insideComposerDropZone = Boolean(targetElement?.closest(".composer-drop-zone"));
      const hoveredGroupEl = targetElement?.closest<HTMLElement>("[data-dock-group]") ?? null;
      const targetGroupId = hoveredGroupEl?.dataset.dockGroup ?? null;
      const targetGroupRect = hoveredGroupEl?.getBoundingClientRect() ?? null;

      return resolveV2DragDisposition({
        mimeTypes,
        clientX,
        clientY,
        arenaRect,
        insideComposerDropZone,
        targetGroupId,
        targetGroupRect,
      });
    },
  );

  const handleArenaDragOver = useStableCallback((event: DragEvent) => {
    if (event.target instanceof Element && event.target.closest("[data-dock-tab]")) return;
    const activeDrag = activeDragRef.current;
    const rawTypes = Array.from(event.dataTransfer?.types ?? []);
    const hasNativeDockMime =
      rawTypes.includes(DOCK_PANEL_DRAG_MIME) || rawTypes.includes(V2_OBJECT_DRAG_MIME);
    const mimeTypes =
      activeDrag !== null && !hasNativeDockMime ? [...rawTypes, DOCK_PANEL_DRAG_MIME] : rawTypes;

    const disposition = evaluatePointerDisposition(
      mimeTypes,
      event.clientX,
      event.clientY,
      event.target,
    );

    if (
      disposition.kind === "passthrough-plain-text" ||
      disposition.kind === "composer-object-drop" ||
      disposition.kind === "none"
    ) {
      if (activeDisposition !== null) setActiveDisposition(null);
      return;
    }

    // Ignore OS/external file drags that carry neither dock-panel nor V2-object MIME types.
    if (activeDrag === null && !hasNativeDockMime) {
      return;
    }

    const candidate = resolveSpatialDragCandidate(layout, activeDrag, event.dataTransfer, rawTypes);
    if (candidate.kind === "reject") {
      if (activeDisposition !== null) setActiveDisposition(null);
      if (isDragBreathing) setIsDragBreathing(false);
      return;
    }

    const sourcePanelId =
      candidate.kind === "existing-panel"
        ? candidate.panelId
        : candidate.kind === "descriptor"
          ? candidate.descriptor.id
          : "";
    if (sourcePanelId && isSelfSingleTabDrop(layout, sourcePanelId, disposition)) {
      if (activeDisposition !== null) setActiveDisposition(null);
      return;
    }

    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = candidate.kind === "descriptor" ? "copy" : "move";
    }

    if (activeDrag) {
      const distance = Math.hypot(
        event.clientX - activeDrag.startX,
        event.clientY - activeDrag.startY,
      );
      if (distance > BREATHING_DRAG_THRESHOLD_PX) {
        setIsDragBreathing(true);
      }
    } else {
      setIsDragBreathing(true);
    }
    setActiveDisposition(disposition);
  });

  const handleArenaDragLeave = useStableCallback((event: DragEvent) => {
    const arena = arenaRef.current;
    const nextTarget = event.relatedTarget;
    if (arena && nextTarget instanceof Node && arena.contains(nextTarget)) {
      return;
    }
    setActiveDisposition(null);
  });

  const handleArenaDrop = useStableCallback((event: DragEvent) => {
    if (event.target instanceof Element && event.target.closest("[data-dock-tab]")) return;
    const activeDrag = activeDragRef.current;
    const rawTypes = Array.from(event.dataTransfer?.types ?? []);
    const hasNativeDockMime =
      rawTypes.includes(DOCK_PANEL_DRAG_MIME) || rawTypes.includes(V2_OBJECT_DRAG_MIME);
    const mimeTypes =
      activeDrag !== null && !hasNativeDockMime ? [...rawTypes, DOCK_PANEL_DRAG_MIME] : rawTypes;

    const disposition = evaluatePointerDisposition(
      mimeTypes,
      event.clientX,
      event.clientY,
      event.target,
    );

    if (
      disposition.kind === "passthrough-plain-text" ||
      disposition.kind === "composer-object-drop" ||
      disposition.kind === "none"
    ) {
      clearDragState();
      clearActiveV2ObjectDragPayload();
      return;
    }

    if (activeDrag === null && !hasNativeDockMime) {
      return;
    }

    const candidate = resolveSpatialDragCandidate(layout, activeDrag, event.dataTransfer, rawTypes);
    clearDragState();
    clearActiveV2ObjectDragPayload();

    if (candidate.kind === "reject" || candidate.kind === "opaque-dock-panel") return;

    if (candidate.kind === "existing-panel") {
      if (
        candidate.floatId === null &&
        isSelfSingleTabDrop(layout, candidate.panelId, disposition)
      ) {
        return;
      }
      event.preventDefault();
      commitSpatialDisposition(
        candidate.panelId,
        candidate.floatId,
        disposition,
        event.clientX,
        event.clientY,
      );
      return;
    }

    if (isSelfSingleTabDrop(layout, candidate.descriptor.id, disposition)) return;
    event.preventDefault();
    commitSpatialDescriptorDisposition(
      candidate.descriptor,
      disposition,
      event.clientX,
      event.clientY,
    );
  });

  const handleAltPointerDownGroup = useStableCallback(
    (event: PointerEvent, _groupId: string, panelId: string, boundary: HTMLElement) => {
      const selectionText = window.getSelection?.()?.toString().trim() ?? "";
      const allowed = isAllowedAltBodyDragStart({
        altKey: event.altKey,
        button: event.button,
        hasNonEmptyTextSelection: selectionText.length > 0,
        insideInteractiveControl: isElementInteractiveForAltDrag(event.target, boundary),
        onScrollbar: isPointerOnScrollbar(event.target, event.clientX, event.clientY, boundary),
      });
      if (!allowed) return;

      event.preventDefault();
      altDragRef.current?.cleanup();

      const onMove = (moveEvent: PointerEvent) => {
        const altDrag = altDragRef.current;
        if (!altDrag || altDrag.pointerId !== moveEvent.pointerId) return;
        if (!altDrag.active) {
          if (
            Math.hypot(moveEvent.clientX - altDrag.startX, moveEvent.clientY - altDrag.startY) <=
            BREATHING_DRAG_THRESHOLD_PX
          ) {
            return;
          }
          altDrag.active = true;
          setDraggedPanelId(altDrag.panelId);
          setIsDragBreathing(true);
        }

        const hitTarget = document.elementFromPoint(moveEvent.clientX, moveEvent.clientY);
        const disposition = evaluatePointerDisposition(
          [DOCK_PANEL_DRAG_MIME],
          moveEvent.clientX,
          moveEvent.clientY,
          hitTarget,
        );
        const spatial = disposition.kind === "spatial-dock" ? disposition : null;
        altDrag.disposition = spatial;
        setActiveDisposition(spatial);
      };

      const finish = (endEvent: PointerEvent, commit: boolean) => {
        const altDrag = altDragRef.current;
        if (!altDrag || altDrag.pointerId !== endEvent.pointerId) return;
        altDrag.cleanup();
        altDragRef.current = null;
        if (commit && altDrag.active && altDrag.disposition) {
          commitSpatialDisposition(
            altDrag.panelId,
            null,
            altDrag.disposition,
            endEvent.clientX,
            endEvent.clientY,
          );
        }
        clearDragState();
      };

      const onUp = (upEvent: PointerEvent) => finish(upEvent, true);
      const onCancel = (cancelEvent: PointerEvent) => finish(cancelEvent, false);

      const cleanup = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onCancel);
      };

      altDragRef.current = {
        pointerId: event.pointerId,
        panelId,
        startX: event.clientX,
        startY: event.clientY,
        active: false,
        disposition: null,
        cleanup,
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onCancel);
    },
  );

  // Bind arena-level dragover/dragleave/drop on the physical DOM container so events from
  // portaled pane bodies honor 4-gesture priority (plain-text & composer drops pass through untouched).
  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- subscribes native drag listeners on the arena container for portaled pane drag-and-drop
  useEffect(() => {
    const arena = arenaRef.current;
    if (!arena) return;
    const handleWindowDragEnd = () => {
      clearActiveV2ObjectDragPayload();
      clearDragState();
    };
    arena.addEventListener("dragover", handleArenaDragOver);
    arena.addEventListener("dragleave", handleArenaDragLeave);
    arena.addEventListener("drop", handleArenaDrop);
    window.addEventListener("dragend", handleWindowDragEnd);
    return () => {
      arena.removeEventListener("dragover", handleArenaDragOver);
      arena.removeEventListener("dragleave", handleArenaDragLeave);
      arena.removeEventListener("drop", handleArenaDrop);
      window.removeEventListener("dragend", handleWindowDragEnd);
      altDragRef.current?.cleanup();
      altDragRef.current = null;
    };
  }, [clearDragState, handleArenaDragLeave, handleArenaDragOver, handleArenaDrop]);

  const allMountedPanels = collectAllMountedPanels(layout);

  const [portalContainers, setPortalContainers] = useState<ReadonlyMap<string, HTMLDivElement>>(
    () => {
      const initial = new Map<string, HTMLDivElement>();
      if (typeof document !== "undefined") {
        for (const panel of allMountedPanels) {
          initial.set(panel.id, createPanelPortalContainer(panel.id));
        }
      }
      return initial;
    },
  );

  // Reconcile persistent portal container instances across BOTH docked panels and floats[]
  // so tear-off to float and re-docking into the tree never destroy or remount a panel's React subtree.
  if (typeof document !== "undefined") {
    const activeIds = new Set(allMountedPanels.map((panel) => panel.id));
    const hasMissing = allMountedPanels.some((panel) => !portalContainers.has(panel.id));
    const hasStale = Array.from(portalContainers.keys()).some((panelId) => !activeIds.has(panelId));
    if (hasMissing || hasStale) {
      const next = new Map(portalContainers);
      for (const panel of allMountedPanels) {
        if (!next.has(panel.id)) {
          next.set(panel.id, createPanelPortalContainer(panel.id));
        }
      }
      for (const panelId of portalContainers.keys()) {
        if (!activeIds.has(panelId)) {
          next.delete(panelId);
        }
      }
      setPortalContainers(next);
    }
  }

  const titleResolver = (panel: DockPanelDescriptor) =>
    resolvePanelTitle
      ? resolvePanelTitle(panel)
      : (panel.title ?? dockPanelDefaultTitle(panel.kind, messages));

  const groupCount = countDockGroups(layout.root);
  const toneMap = computeGroupToneMap(layout.root, layout.panels, layout.activeGroupId);
  const panelGroupMap = new Map<string, DockGroupNode>();
  collectPanelGroupMap(layout.root, panelGroupMap);
  const panelFloatMap = new Map<string, { readonly id: string; readonly activeTabId: string }>();
  for (const floatGroup of layout.floats) {
    for (const tab of floatGroup.tabs) {
      panelFloatMap.set(tab.id, floatGroup);
    }
  }

  const isBreathing = isResizeBreathing || isDragBreathing;
  const arenaDisposition =
    activeDisposition &&
    (activeDisposition.zone === "root-perimeter" || activeDisposition.zone === "float")
      ? activeDisposition
      : null;

  return (
    <div
      ref={arenaRef}
      data-cobyte-dockview="true"
      data-dock-group-count={groupCount}
      data-directory-mode={layout.directoryMode}
      data-glass-tier={resolvedGlassTier}
      data-breathing={isBreathing ? "true" : undefined}
      className={cn(
        "v2-dock-arena relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden",
        className,
      )}
    >
      <DockLayoutBranch
        node={layout.root}
        layout={layout}
        api={api}
        groupCount={groupCount}
        toneMap={toneMap}
        isTopEdge
        isLeftEdge
        isRightEdge
        reserveTrafficLightInset={reserveTrafficLightInset}
        isBreathing={isBreathing}
        draggedPanelId={draggedPanelId}
        activeDisposition={activeDisposition}
        resolvePanelTitle={titleResolver}
        portalContainers={portalContainers}
        onDragStartPanel={handleDragStartPanel}
        onDragEndPanel={clearDragState}
        onResizeBreathingChange={setIsResizeBreathing}
        onAltPointerDownGroup={handleAltPointerDownGroup}
      />

      {layout.floats.map((floatGroup) => (
        <DockFloatingGroupView
          key={floatGroup.id}
          floatGroup={floatGroup}
          layout={layout}
          arenaRef={arenaRef}
          portalContainers={portalContainers}
          resolvePanelTitle={titleResolver}
          onFocusFloat={(floatId) => api.focusFloatingGroup?.(floatId)}
          onMoveFloat={(floatId, x, y, arena) => api.moveFloatingGroup?.(floatId, x, y, arena)}
          onResizeFloat={(floatId, rect, arena) => api.resizeFloatingGroup?.(floatId, rect, arena)}
          onActivateTab={(floatId, panelId) => api.activateFloatingPanel?.(floatId, panelId)}
          onCloseTab={(floatId, panelId) => api.closeFloatingPanel?.(floatId, panelId)}
          onDockFloatBack={(floatId) =>
            api.dockFloatingGroupToTree?.(floatId, layout.activeGroupId, "right")
          }
          onDragStartFloatTab={handleDragStartFloatTab}
          onDragEndPanel={clearDragState}
        />
      ))}

      {layout.directoryMode === "arc-drawer" ? (
        <DockArcDrawerOverlay
          open={arcDrawerOpen}
          onOpenChange={setArcDrawerOpen}
          onPinDirectory={() => api.setDirectoryMode?.("docked")}
          renderArcDrawer={renderArcDrawer}
        />
      ) : null}

      {arenaDisposition ? (
        <DockDropPreviewOverlay disposition={arenaDisposition} scope="arena" />
      ) : null}

      {allMountedPanels.map((panel) => {
        const host = portalContainers.get(panel.id);
        if (!host) return null;
        const dockedGroup = panelGroupMap.get(panel.id);
        if (dockedGroup) {
          const isActive =
            dockedGroup.activePanelId === panel.id &&
            (layout.maximizedGroupId === null || layout.maximizedGroupId === dockedGroup.id);
          const isGroupActive = layout.activeGroupId === dockedGroup.id;
          return (
            <div key={panel.id} className="contents">
              {createPortal(
                renderPanel({ panel, groupId: dockedGroup.id, isActive, isGroupActive }),
                host,
              )}
            </div>
          );
        }
        const floatGroup = panelFloatMap.get(panel.id);
        if (!floatGroup) return null;
        return (
          <div key={panel.id} className="contents">
            {createPortal(
              renderPanel({
                panel,
                groupId: floatGroup.id,
                isActive: floatGroup.activeTabId === panel.id,
                isGroupActive: true,
              }),
              host,
            )}
          </div>
        );
      })}
    </div>
  );
}
