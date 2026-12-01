import {
  countDockGroups,
  dockPanelDefaultTitle,
  WORKSPACE_LAYOUT_PRESET_IDS,
  WORKSPACE_MAIN_PANEL_ID,
  WORKSPACE_MIN_PANE_SIZE_PCT,
  workspaceLayoutPresetLabel,
  type DockDropPosition,
  type DockGroupNode,
  type DockLayoutNode,
  type DockPanelDescriptor,
  type DockPanelKind,
  type DockSplitDirection,
  type DockSplitNode,
  type WorkspaceDockLayoutState,
  type WorkspaceLayoutPresetId,
} from "@cobyte/client-runtime/state/workspace-layout";
import { T, useGT, useMessages } from "gt-react";
import {
  Columns2Icon,
  GripVerticalIcon,
  Maximize2Icon,
  Minimize2Icon,
  PlusIcon,
  RotateCcwIcon,
  Rows2Icon,
} from "lucide-react";
import {
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  useLayoutEffect,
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
import { DockPanelKindIcon } from "./quickCommandIcons";

const DOCK_PANEL_DRAG_MIME = "application/x-cobyte-dock-panel";
const DROP_EDGE_THRESHOLD = 0.24;
const KEYBOARD_RESIZE_STEP_PCT = 4;

const ADDABLE_DOCK_PANEL_KINDS: readonly Exclude<DockPanelKind, "workspace-main">[] = [
  "plugin-dock",
  "workspace-scratchpad",
  "quick-commands",
  "workspace-inspector",
];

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
  readonly resizeSplit: (splitId: string, sizes: readonly number[]) => void;
  readonly toggleMaximizeGroup: (groupId: string) => void;
  readonly applyPreset: (preset: WorkspaceLayoutPresetId) => void;
  readonly resetLayout: () => void;
}

export interface DockviewAdapterProps {
  readonly layout: WorkspaceDockLayoutState;
  readonly api: DockviewAdapterApi;
  readonly renderPanel: (context: DockviewPanelRenderContext) => ReactNode;
  readonly resolvePanelTitle?: (panel: DockPanelDescriptor) => string;
  readonly className?: string | undefined;
}

function computeDropZone(clientX: number, clientY: number, rect: DOMRect): DockDropPosition {
  if (rect.width <= 0 || rect.height <= 0) return "center";
  const rx = (clientX - rect.left) / rect.width;
  const ry = (clientY - rect.top) / rect.height;

  const distLeft = rx;
  const distRight = 1 - rx;
  const distTop = ry;
  const distBottom = 1 - ry;
  const minDist = Math.min(distLeft, distRight, distTop, distBottom);

  if (minDist > DROP_EDGE_THRESHOLD) return "center";
  if (minDist === distLeft) return "left";
  if (minDist === distRight) return "right";
  if (minDist === distTop) return "top";
  return "bottom";
}

function dropOverlayPositionClass(zone: DockDropPosition): string {
  switch (zone) {
    case "left":
      return "inset-y-1.5 left-1.5 w-[calc(50%-0.5rem)]";
    case "right":
      return "inset-y-1.5 right-1.5 w-[calc(50%-0.5rem)]";
    case "top":
      return "inset-x-1.5 top-1.5 h-[calc(50%-0.5rem)]";
    case "bottom":
      return "inset-x-1.5 bottom-1.5 h-[calc(50%-0.5rem)]";
    case "center":
      return "inset-1.5";
  }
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

function DockPanelHostSlot({
  panelId,
  isActive,
  onAttachHost,
  onDetachHost,
}: {
  readonly panelId: string;
  readonly isActive: boolean;
  readonly onAttachHost: (panelId: string, element: HTMLDivElement | null) => void;
  readonly onDetachHost: (panelId: string, element: HTMLDivElement | null) => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- registers this pane's DOM mount container for portal rendering so moving panes preserves subtree state
  useLayoutEffect(() => {
    const element = ref.current;
    onAttachHost(panelId, element);
    return () => {
      onDetachHost(panelId, element);
    };
  }, [onAttachHost, onDetachHost, panelId]);

  return (
    <div
      ref={ref}
      data-dock-panel-host={panelId}
      data-dock-panel-active={isActive ? "true" : "false"}
      className={
        isActive ? "flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden" : "hidden"
      }
    />
  );
}

function DockSplitterHandle({
  splitId,
  direction,
  dividerIndex,
  sizes,
  containerRef,
  onResizeSplit,
}: {
  readonly splitId: string;
  readonly direction: DockSplitDirection;
  readonly dividerIndex: number;
  readonly sizes: readonly number[];
  readonly containerRef: React.RefObject<HTMLDivElement | null>;
  readonly onResizeSplit: (splitId: string, sizes: readonly number[]) => void;
}) {
  const gt = useGT();
  const [dragging, setDragging] = useState(false);
  const dragOriginRef = useRef<{
    readonly pointerId: number;
    readonly startPos: number;
    readonly containerSpan: number;
    readonly initialSizes: readonly number[];
  } | null>(null);

  const isHorizontal = direction === "horizontal";

  const applyDelta = (initialSizes: readonly number[], deltaPct: number) => {
    const leftInitial = initialSizes[dividerIndex] ?? 50;
    const rightInitial = initialSizes[dividerIndex + 1] ?? 50;
    const pairTotal = leftInitial + rightInitial;
    const minBranch = Math.min(WORKSPACE_MIN_PANE_SIZE_PCT, pairTotal / 2);
    const nextLeft = Math.max(minBranch, Math.min(pairTotal - minBranch, leftInitial + deltaPct));
    const nextRight = pairTotal - nextLeft;
    const nextSizes = [...initialSizes];
    nextSizes[dividerIndex] = nextLeft;
    nextSizes[dividerIndex + 1] = nextRight;
    onResizeSplit(splitId, nextSizes);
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
      startPos: isHorizontal ? event.clientX : event.clientY,
      containerSpan: span,
      initialSizes: [...sizes],
    };
    setDragging(true);
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const origin = dragOriginRef.current;
    if (!origin || origin.pointerId !== event.pointerId) return;
    const currentPos = isHorizontal ? event.clientX : event.clientY;
    const deltaPct = ((currentPos - origin.startPos) / origin.containerSpan) * 100;
    applyDelta(origin.initialSizes, deltaPct);
  };

  const finishDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const origin = dragOriginRef.current;
    if (!origin || origin.pointerId !== event.pointerId) return;
    dragOriginRef.current = null;
    setDragging(false);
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
    onResizeSplit(splitId, nextSizes);
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (isHorizontal && event.key === "ArrowLeft") {
      event.preventDefault();
      applyDelta(sizes, -KEYBOARD_RESIZE_STEP_PCT);
    } else if (isHorizontal && event.key === "ArrowRight") {
      event.preventDefault();
      applyDelta(sizes, KEYBOARD_RESIZE_STEP_PCT);
    } else if (!isHorizontal && event.key === "ArrowUp") {
      event.preventDefault();
      applyDelta(sizes, -KEYBOARD_RESIZE_STEP_PCT);
    } else if (!isHorizontal && event.key === "ArrowDown") {
      event.preventDefault();
      applyDelta(sizes, KEYBOARD_RESIZE_STEP_PCT);
    } else if (event.key === "Home") {
      event.preventDefault();
      handleDoubleClick();
    }
  };

  const currentPct = Math.round(sizes[dividerIndex] ?? 50);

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
      data-dragging={dragging ? "true" : undefined}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={finishDrag}
      onPointerCancel={finishDrag}
      onDoubleClick={handleDoubleClick}
      onKeyDown={handleKeyDown}
      className={cn(
        "group relative z-20 shrink-0 select-none bg-border/80 outline-none transition-colors hover:bg-primary/60 focus-visible:bg-primary data-[dragging=true]:bg-primary",
        isHorizontal
          ? "w-1 cursor-col-resize after:absolute after:inset-y-0 after:-inset-x-1"
          : "h-1 cursor-row-resize after:absolute after:inset-x-0 after:-inset-y-1",
      )}
    />
  );
}

function DockGroupView({
  group,
  layout,
  api,
  groupCount,
  isTopRightCorner,
  draggedPanelId,
  resolvePanelTitle,
  onAttachHost,
  onDetachHost,
  onDragStartPanel,
  onDragEndPanel,
}: {
  readonly group: DockGroupNode;
  readonly layout: WorkspaceDockLayoutState;
  readonly api: DockviewAdapterApi;
  readonly groupCount: number;
  readonly isTopRightCorner: boolean;
  readonly draggedPanelId: string | null;
  readonly resolvePanelTitle: (panel: DockPanelDescriptor) => string;
  readonly onAttachHost: (panelId: string, element: HTMLDivElement | null) => void;
  readonly onDetachHost: (panelId: string, element: HTMLDivElement | null) => void;
  readonly onDragStartPanel: (panelId: string) => void;
  readonly onDragEndPanel: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [hoverZone, setHoverZone] = useState<DockDropPosition | null>(null);
  const [hoverTabIndex, setHoverTabIndex] = useState<number | null>(null);
  if (draggedPanelId === null && (hoverZone !== null || hoverTabIndex !== null)) {
    setHoverZone(null);
    setHoverTabIndex(null);
  }

  const isSoleMainGroup =
    groupCount === 1 &&
    group.panelIds.length === 1 &&
    group.panelIds[0] === WORKSPACE_MAIN_PANEL_ID;
  const showHeader = !isSoleMainGroup || layout.showSinglePaneHeader;
  const isGroupActive = layout.activeGroupId === group.id;
  const isMaximized = layout.maximizedGroupId === group.id;
  const canDropIntoGroup =
    draggedPanelId !== null &&
    !(group.panelIds.length === 1 && group.panelIds[0] === draggedPanelId);

  const dropZoneLabel = (zone: DockDropPosition): string => {
    switch (zone) {
      case "left":
        return gt("Dock left");
      case "right":
        return gt("Dock right");
      case "top":
        return gt("Dock top");
      case "bottom":
        return gt("Dock bottom");
      case "center":
        return gt("Dock as tab");
    }
  };

  const handleGroupDragOver = (event: ReactDragEvent<HTMLDivElement>) => {
    if (!canDropIntoGroup) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    const zone = computeDropZone(
      event.clientX,
      event.clientY,
      event.currentTarget.getBoundingClientRect(),
    );
    if (zone !== hoverZone) {
      setHoverZone(zone);
    }
  };

  const handleGroupDragLeave = (event: ReactDragEvent<HTMLDivElement>) => {
    const nextTarget = event.relatedTarget;
    if (nextTarget instanceof Node && event.currentTarget.contains(nextTarget)) {
      return;
    }
    setHoverZone(null);
  };

  const handleGroupDrop = (event: ReactDragEvent<HTMLDivElement>) => {
    event.preventDefault();
    const sourcePanelId = draggedPanelId ?? event.dataTransfer.getData(DOCK_PANEL_DRAG_MIME).trim();
    const zone =
      hoverZone ??
      computeDropZone(event.clientX, event.clientY, event.currentTarget.getBoundingClientRect());
    setHoverZone(null);
    setHoverTabIndex(null);
    onDragEndPanel();
    if (!sourcePanelId) return;
    if (group.panelIds.length === 1 && group.panelIds[0] === sourcePanelId) return;
    api.movePanel(sourcePanelId, group.id, zone);
  };

  const handleTabDrop = (event: ReactDragEvent<HTMLDivElement>, targetIndex: number) => {
    event.preventDefault();
    event.stopPropagation();
    const sourcePanelId = draggedPanelId ?? event.dataTransfer.getData(DOCK_PANEL_DRAG_MIME).trim();
    setHoverZone(null);
    setHoverTabIndex(null);
    onDragEndPanel();
    if (!sourcePanelId) return;
    api.movePanel(sourcePanelId, group.id, "center", targetIndex);
  };

  const nextSplitKind = pickNextSplitKind(layout.panels);

  return (
    <section
      data-dock-group={group.id}
      data-dock-group-active={isGroupActive ? "true" : "false"}
      onPointerDownCapture={() => api.focusGroup(group.id)}
      onDragOver={handleGroupDragOver}
      onDragLeave={handleGroupDragLeave}
      onDrop={handleGroupDrop}
      className={cn(
        "relative flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background",
        groupCount > 1 && isGroupActive && "ring-1 ring-inset ring-primary/25",
      )}
    >
      {showHeader ? (
        <div
          data-dock-group-header={group.id}
          className={cn(
            "flex h-9 shrink-0 items-center gap-1 border-b border-border bg-muted/30 px-1.5 [-webkit-app-region:no-drag]",
            isTopRightCorner &&
              groupCount > 1 &&
              "pr-36 wco:pr-(--workspace-native-controls-inset)",
          )}
        >
          <div
            role="tablist"
            aria-label={gt("Workspace pane tabs")}
            className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
          >
            {group.panelIds.map((panelId, index) => {
              const panel = layout.panels[panelId];
              if (!panel) return null;
              const active = group.activePanelId === panelId;
              const title = resolvePanelTitle(panel);
              const isDropTarget = hoverTabIndex === index && draggedPanelId !== panelId;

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
                    onDragStartPanel(panelId);
                  }}
                  onDragEnd={() => {
                    setHoverZone(null);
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
                    "group/tab relative flex h-7 shrink-0 items-center gap-1 rounded-md border px-2 text-xs transition-colors",
                    active
                      ? "border-border bg-background text-foreground shadow-2xs"
                      : "border-transparent text-muted-foreground hover:bg-muted/60 hover:text-foreground",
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
                  {panel.closable ? (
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
                  <Button size="icon-xs" variant="ghost-muted" aria-label={gt("Add dock panel")} />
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

            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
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

      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {group.panelIds.map((panelId) => (
          <DockPanelHostSlot
            key={panelId}
            panelId={panelId}
            isActive={group.activePanelId === panelId}
            onAttachHost={onAttachHost}
            onDetachHost={onDetachHost}
          />
        ))}
      </div>

      {canDropIntoGroup && hoverZone !== null ? (
        <div
          data-dock-drop-zone={hoverZone}
          className={cn(
            "pointer-events-none absolute z-30 flex items-center justify-center rounded-md border-2 border-primary bg-primary/12 backdrop-blur-xs transition-all duration-100",
            dropOverlayPositionClass(hoverZone),
          )}
        >
          <span className="rounded-md bg-popover/95 px-2.5 py-1 text-xs font-medium text-foreground shadow-sm">
            {dropZoneLabel(hoverZone)}
          </span>
        </div>
      ) : null}
    </section>
  );
}

function DockSplitView({
  split,
  layout,
  api,
  groupCount,
  isTopEdge,
  isRightEdge,
  draggedPanelId,
  resolvePanelTitle,
  onAttachHost,
  onDetachHost,
  onDragStartPanel,
  onDragEndPanel,
}: {
  readonly split: DockSplitNode;
  readonly layout: WorkspaceDockLayoutState;
  readonly api: DockviewAdapterApi;
  readonly groupCount: number;
  readonly isTopEdge: boolean;
  readonly isRightEdge: boolean;
  readonly draggedPanelId: string | null;
  readonly resolvePanelTitle: (panel: DockPanelDescriptor) => string;
  readonly onAttachHost: (panelId: string, element: HTMLDivElement | null) => void;
  readonly onDetachHost: (panelId: string, element: HTMLDivElement | null) => void;
  readonly onDragStartPanel: (panelId: string) => void;
  readonly onDragEndPanel: () => void;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const isHorizontal = split.direction === "horizontal";
  const maximizedGroupId = layout.maximizedGroupId;

  return (
    <div
      ref={containerRef}
      data-dock-split={split.id}
      data-dock-split-direction={split.direction}
      className={cn(
        "flex h-full min-h-0 min-w-0 flex-1 overflow-hidden",
        isHorizontal ? "flex-row" : "flex-col",
      )}
    >
      {split.children.map((child, index) => {
        const sizePct = split.sizes[index] ?? 100 / split.children.length;
        const hiddenByMaximize =
          maximizedGroupId !== null && !nodeContainsGroup(child, maximizedGroupId);
        const childTopEdge =
          maximizedGroupId !== null ? true : isTopEdge && (isHorizontal || index === 0);
        const childRightEdge =
          maximizedGroupId !== null
            ? true
            : isRightEdge && (!isHorizontal || index === split.children.length - 1);

        return (
          <div
            key={child.id}
            className={cn(
              hiddenByMaximize
                ? "hidden"
                : cn(
                    "flex min-h-0 min-w-0 overflow-hidden",
                    isHorizontal ? "flex-row" : "flex-col",
                  ),
            )}
            style={
              hiddenByMaximize
                ? undefined
                : { flex: maximizedGroupId !== null ? "1 1 0%" : `${sizePct} 1 0%` }
            }
          >
            <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
              <DockLayoutBranch
                node={child}
                layout={layout}
                api={api}
                groupCount={groupCount}
                isTopEdge={childTopEdge}
                isRightEdge={childRightEdge}
                draggedPanelId={draggedPanelId}
                resolvePanelTitle={resolvePanelTitle}
                onAttachHost={onAttachHost}
                onDetachHost={onDetachHost}
                onDragStartPanel={onDragStartPanel}
                onDragEndPanel={onDragEndPanel}
              />
            </div>
            {maximizedGroupId === null && index < split.children.length - 1 ? (
              <DockSplitterHandle
                splitId={split.id}
                direction={split.direction}
                dividerIndex={index}
                sizes={split.sizes}
                containerRef={containerRef}
                onResizeSplit={api.resizeSplit}
              />
            ) : null}
          </div>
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
  isTopEdge,
  isRightEdge,
  draggedPanelId,
  resolvePanelTitle,
  onAttachHost,
  onDetachHost,
  onDragStartPanel,
  onDragEndPanel,
}: {
  readonly node: DockLayoutNode;
  readonly layout: WorkspaceDockLayoutState;
  readonly api: DockviewAdapterApi;
  readonly groupCount: number;
  readonly isTopEdge: boolean;
  readonly isRightEdge: boolean;
  readonly draggedPanelId: string | null;
  readonly resolvePanelTitle: (panel: DockPanelDescriptor) => string;
  readonly onAttachHost: (panelId: string, element: HTMLDivElement | null) => void;
  readonly onDetachHost: (panelId: string, element: HTMLDivElement | null) => void;
  readonly onDragStartPanel: (panelId: string) => void;
  readonly onDragEndPanel: () => void;
}) {
  if (node.type === "group") {
    return (
      <DockGroupView
        group={node}
        layout={layout}
        api={api}
        groupCount={groupCount}
        isTopRightCorner={isTopEdge && isRightEdge}
        draggedPanelId={draggedPanelId}
        resolvePanelTitle={resolvePanelTitle}
        onAttachHost={onAttachHost}
        onDetachHost={onDetachHost}
        onDragStartPanel={onDragStartPanel}
        onDragEndPanel={onDragEndPanel}
      />
    );
  }
  return (
    <DockSplitView
      split={node}
      layout={layout}
      api={api}
      groupCount={groupCount}
      isTopEdge={isTopEdge}
      isRightEdge={isRightEdge}
      draggedPanelId={draggedPanelId}
      resolvePanelTitle={resolvePanelTitle}
      onAttachHost={onAttachHost}
      onDetachHost={onDetachHost}
      onDragStartPanel={onDragStartPanel}
      onDragEndPanel={onDragEndPanel}
    />
  );
}

function withoutHostEntry(
  record: Readonly<Record<string, HTMLDivElement | null>>,
  panelId: string,
): Readonly<Record<string, HTMLDivElement | null>> {
  const next: Record<string, HTMLDivElement | null> = { ...record };
  delete next[panelId];
  return next;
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

/**
 * Track-3 first-party compiled React Dockview adapter layer.
 * Portals panel trees into layout host slots so dragging, splitting, maximizing,
 * or resetting layout keeps mounted workspaces and plugin panes alive without remounting.
 */
export function DockviewAdapter({
  layout,
  api,
  renderPanel,
  resolvePanelTitle,
  className,
}: DockviewAdapterProps) {
  const messages = useMessages();
  const [draggedPanelId, setDraggedPanelId] = useState<string | null>(null);
  const [hostElements, setHostElements] = useState<Readonly<Record<string, HTMLDivElement | null>>>(
    {},
  );

  const attachHost = useStableCallback((panelId: string, element: HTMLDivElement | null) => {
    setHostElements((prev) => {
      if (prev[panelId] === element) return prev;
      return { ...prev, [panelId]: element };
    });
  });

  const detachHost = useStableCallback(
    (panelId: string, expectedElement: HTMLDivElement | null) => {
      setHostElements((prev) => {
        if (prev[panelId] !== expectedElement) return prev;
        return withoutHostEntry(prev, panelId);
      });
    },
  );

  const titleResolver = (panel: DockPanelDescriptor) =>
    resolvePanelTitle
      ? resolvePanelTitle(panel)
      : (panel.title ?? dockPanelDefaultTitle(panel.kind, messages));

  const groupCount = countDockGroups(layout.root);
  const panelGroupMap = new Map<string, DockGroupNode>();
  collectPanelGroupMap(layout.root, panelGroupMap);
  const panelEntries = Object.values(layout.panels);

  return (
    <div
      data-cobyte-dockview="true"
      data-dock-group-count={groupCount}
      className={cn("relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden", className)}
    >
      <DockLayoutBranch
        node={layout.root}
        layout={layout}
        api={api}
        groupCount={groupCount}
        isTopEdge
        isRightEdge
        draggedPanelId={draggedPanelId}
        resolvePanelTitle={titleResolver}
        onAttachHost={attachHost}
        onDetachHost={detachHost}
        onDragStartPanel={setDraggedPanelId}
        onDragEndPanel={() => setDraggedPanelId(null)}
      />

      {panelEntries.map((panel) => {
        const host = hostElements[panel.id];
        if (!host) return null;
        const group = panelGroupMap.get(panel.id);
        if (!group) return null;
        const isActive =
          group.activePanelId === panel.id &&
          (layout.maximizedGroupId === null || layout.maximizedGroupId === group.id);
        const isGroupActive = layout.activeGroupId === group.id;
        return (
          <div key={panel.id} className="contents">
            {createPortal(renderPanel({ panel, groupId: group.id, isActive, isGroupActive }), host)}
          </div>
        );
      })}
    </div>
  );
}
