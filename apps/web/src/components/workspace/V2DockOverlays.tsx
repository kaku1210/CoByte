import {
  canCloseDockPanel,
  DOCK_PANEL_DRAG_MIME,
  isInteractiveAltDragTagOrRole,
  type DockArenaBounds,
  type DockDropPosition,
  type DockFloatingGroup,
  type DockPanelDescriptor,
  type DockRect,
  type V2DragDisposition,
  type WorkspaceDockLayoutState,
} from "@cobyte/client-runtime/state/workspace-layout";
import { T, useGT } from "gt-react";
import { ArrowDownLeftIcon, GripVerticalIcon, PanelLeftIcon, PinIcon, XIcon } from "lucide-react";
import {
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  useLayoutEffect,
  useRef,
} from "react";

import { Button } from "~/components/ui/button";
import { PanelTabCloseButton } from "~/components/ui/panel-tab-close-button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";
import { DockPanelKindIcon } from "./quickCommandIcons";

const ALT_DRAG_EXCLUDED_SELECTOR =
  "[data-dock-group-header], [data-dock-splitter], [data-v2-seam-handle], .ProseMirror, .xterm, .cm-editor";

export function isElementInteractiveForAltDrag(
  target: EventTarget | null,
  boundary: HTMLElement | null,
): boolean {
  if (!(target instanceof Element)) return true;
  if (target.closest(ALT_DRAG_EXCLUDED_SELECTOR)) return true;
  let cursor: Element | null = target;
  while (cursor && cursor !== boundary) {
    const htmlEl = cursor as HTMLElement;
    if (
      isInteractiveAltDragTagOrRole(
        cursor.tagName,
        cursor.getAttribute("role"),
        htmlEl.isContentEditable,
      )
    ) {
      return true;
    }
    cursor = cursor.parentElement;
  }
  return false;
}

export function isPointerOnScrollbar(
  target: EventTarget | null,
  clientX: number,
  clientY: number,
  boundary: HTMLElement | null,
): boolean {
  if (!(target instanceof HTMLElement)) return false;
  let cursor: HTMLElement | null = target;
  while (cursor && cursor !== boundary) {
    const rect = cursor.getBoundingClientRect();
    const hasVerticalScrollbar = cursor.scrollHeight > cursor.clientHeight + 1;
    if (hasVerticalScrollbar && rect.right - clientX <= 16 && rect.right - clientX >= 0) {
      return true;
    }
    const hasHorizontalScrollbar = cursor.scrollWidth > cursor.clientWidth + 1;
    if (hasHorizontalScrollbar && rect.bottom - clientY <= 16 && rect.bottom - clientY >= 0) {
      return true;
    }
    cursor = cursor.parentElement;
  }
  return false;
}

export function DockPanelHostSlot({
  panelId,
  isActive,
  portalContainer,
}: {
  readonly panelId: string;
  readonly isActive: boolean;
  readonly portalContainer: HTMLDivElement | null;
}) {
  const slotRef = useRef<HTMLDivElement | null>(null);

  // Move the panel's persistent portal container into this group or float slot without recreating
  // the portal target, preserving DOM/scroll/editor state across splits, tear-offs, and re-docks.
  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- attaches the panel's stable portal DOM container to its active host slot during commit
  useLayoutEffect(() => {
    const slot = slotRef.current;
    if (!slot || !portalContainer) return;
    if (portalContainer.parentElement !== slot) {
      slot.appendChild(portalContainer);
    }
    return () => {
      if (portalContainer.parentElement === slot) {
        slot.removeChild(portalContainer);
      }
    };
  }, [portalContainer]);

  return (
    <div
      ref={slotRef}
      data-dock-panel-host={panelId}
      data-dock-panel-active={isActive ? "true" : "false"}
      className={
        isActive ? "flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden" : "hidden"
      }
    />
  );
}

function localSplitEdgeClass(position: Exclude<DockDropPosition, "center">): string {
  switch (position) {
    case "left":
      return "left-[26%] top-1/2 h-[calc(100%-12px)] w-[48%] aspect-auto";
    case "right":
      return "left-[74%] top-1/2 h-[calc(100%-12px)] w-[48%] aspect-auto";
    case "top":
      return "left-1/2 top-[26%] h-[48%] w-[calc(100%-12px)] aspect-auto";
    case "bottom":
      return "left-1/2 top-[74%] h-[48%] w-[calc(100%-12px)] aspect-auto";
  }
}

export function DockDropPreviewOverlay({
  disposition,
  scope,
}: {
  readonly disposition: Extract<V2DragDisposition, { readonly kind: "spatial-dock" }>;
  readonly scope: "arena" | "group";
}) {
  const gt = useGT();

  if (scope === "arena") {
    if (disposition.zone === "root-perimeter") {
      return (
        <div
          className="v2-dock-drop-preview"
          data-zone="root-perimeter"
          data-edge={disposition.side}
          data-active="true"
          data-dock-drop-zone={disposition.side}
        />
      );
    }
    if (disposition.zone === "float") {
      return (
        <div
          className="v2-dock-drop-preview -translate-x-1/2"
          data-zone="float"
          data-active="true"
          data-dock-drop-zone="float"
        >
          {gt("Drop to float")}
        </div>
      );
    }
    return null;
  }

  if (disposition.zone === "local-split") {
    return (
      <div
        className={cn("v2-dock-drop-preview", localSplitEdgeClass(disposition.position))}
        data-zone="local-split"
        data-edge={disposition.position}
        data-active="true"
        data-dock-drop-zone={disposition.position}
      />
    );
  }

  if (disposition.zone === "center-hinge") {
    return (
      <div
        className="v2-dock-drop-preview"
        data-zone="center-hinge"
        data-active="true"
        data-dock-drop-zone="center"
      />
    );
  }

  return null;
}

export function DockFloatingGroupView({
  floatGroup,
  layout,
  arenaRef,
  portalContainers,
  resolvePanelTitle,
  onFocusFloat,
  onMoveFloat,
  onResizeFloat,
  onActivateTab,
  onCloseTab,
  onDockFloatBack,
  onDragStartFloatTab,
  onDragEndPanel,
}: {
  readonly floatGroup: DockFloatingGroup;
  readonly layout: WorkspaceDockLayoutState;
  readonly arenaRef: React.RefObject<HTMLDivElement | null>;
  readonly portalContainers: ReadonlyMap<string, HTMLDivElement>;
  readonly resolvePanelTitle: (panel: DockPanelDescriptor) => string;
  readonly onFocusFloat: (floatId: string) => void;
  readonly onMoveFloat: (
    floatId: string,
    x: number,
    y: number,
    arena?: DockArenaBounds | undefined,
  ) => void;
  readonly onResizeFloat: (
    floatId: string,
    rect: Partial<DockRect>,
    arena?: DockArenaBounds | undefined,
  ) => void;
  readonly onActivateTab: (floatId: string, panelId: string) => void;
  readonly onCloseTab: (floatId: string, panelId: string) => void;
  readonly onDockFloatBack: (floatId: string) => void;
  readonly onDragStartFloatTab: (
    panelId: string,
    floatId: string,
    clientX: number,
    clientY: number,
  ) => void;
  readonly onDragEndPanel: () => void;
}) {
  const gt = useGT();
  const moveOriginRef = useRef<{
    readonly pointerId: number;
    readonly startX: number;
    readonly startY: number;
    readonly originX: number;
    readonly originY: number;
  } | null>(null);
  const resizeOriginRef = useRef<{
    readonly pointerId: number;
    readonly startX: number;
    readonly startY: number;
    readonly originWidth: number;
    readonly originHeight: number;
  } | null>(null);

  const readArenaBounds = (): DockArenaBounds | undefined => {
    const rect = arenaRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return undefined;
    return { width: rect.width, height: rect.height };
  };

  const handleHeaderPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    if (event.target instanceof Element && event.target.closest("button, [data-dock-tab]")) {
      return;
    }
    event.preventDefault();
    onFocusFloat(floatGroup.id);
    event.currentTarget.setPointerCapture(event.pointerId);
    moveOriginRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: floatGroup.x,
      originY: floatGroup.y,
    };
  };

  const handleHeaderPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const origin = moveOriginRef.current;
    if (!origin || origin.pointerId !== event.pointerId) return;
    const dx = event.clientX - origin.startX;
    const dy = event.clientY - origin.startY;
    onMoveFloat(floatGroup.id, origin.originX + dx, origin.originY + dy, readArenaBounds());
  };

  const finishHeaderMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const origin = moveOriginRef.current;
    if (!origin || origin.pointerId !== event.pointerId) return;
    moveOriginRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const handleResizePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    onFocusFloat(floatGroup.id);
    event.currentTarget.setPointerCapture(event.pointerId);
    resizeOriginRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originWidth: floatGroup.width,
      originHeight: floatGroup.height,
    };
  };

  const handleResizePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const origin = resizeOriginRef.current;
    if (!origin || origin.pointerId !== event.pointerId) return;
    const dx = event.clientX - origin.startX;
    const dy = event.clientY - origin.startY;
    onResizeFloat(
      floatGroup.id,
      { width: origin.originWidth + dx, height: origin.originHeight + dy },
      readArenaBounds(),
    );
  };

  const finishResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    const origin = resizeOriginRef.current;
    if (!origin || origin.pointerId !== event.pointerId) return;
    resizeOriginRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  return (
    <section
      data-dock-float={floatGroup.id}
      onPointerDownCapture={() => onFocusFloat(floatGroup.id)}
      className="v2-floating-group"
      style={{
        position: "absolute",
        left: `${floatGroup.x}px`,
        top: `${floatGroup.y}px`,
        width: `${floatGroup.width}px`,
        height: `${floatGroup.height}px`,
        zIndex: 10 + floatGroup.zIndex,
      }}
    >
      <div
        data-dock-float-header={floatGroup.id}
        onPointerDown={handleHeaderPointerDown}
        onPointerMove={handleHeaderPointerMove}
        onPointerUp={finishHeaderMove}
        onPointerCancel={finishHeaderMove}
        className="flex h-9 shrink-0 cursor-move items-center gap-1 px-2 select-none [-webkit-app-region:no-drag]"
      >
        <div
          role="tablist"
          aria-label={gt("Floating pane tabs")}
          className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
        >
          {floatGroup.tabs.map((panel) => {
            const active = floatGroup.activeTabId === panel.id;
            const title = resolvePanelTitle(panel);
            const closeEligibility = canCloseDockPanel(layout, panel.id);
            return (
              <div
                key={panel.id}
                role="presentation"
                draggable
                data-dock-tab={panel.id}
                data-active-tab={active ? "true" : "false"}
                onDragStart={(event) => {
                  event.dataTransfer.setData(DOCK_PANEL_DRAG_MIME, panel.id);
                  event.dataTransfer.effectAllowed = "move";
                  onDragStartFloatTab(panel.id, floatGroup.id, event.clientX, event.clientY);
                }}
                onDragEnd={onDragEndPanel}
                className={cn(
                  "group/tab relative flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-xs transition-colors",
                  active
                    ? "bg-background/80 text-foreground shadow-2xs"
                    : "text-muted-foreground hover:bg-muted/50 hover:text-foreground",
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
                  onClick={() => onActivateTab(floatGroup.id, panel.id)}
                  className="inline-flex min-w-0 max-w-36 cursor-pointer items-center gap-1.5 text-left outline-none"
                >
                  <DockPanelKindIcon kind={panel.kind} className="size-3.5 shrink-0" />
                  <span className="truncate font-medium">{title}</span>
                </button>
                {closeEligibility.allowed ? (
                  <PanelTabCloseButton
                    label={gt("Close {title}", { title })}
                    onClick={() => onCloseTab(floatGroup.id, panel.id)}
                  >
                    <span aria-hidden className="size-1.5 rounded-full bg-current opacity-40" />
                  </PanelTabCloseButton>
                ) : null}
              </div>
            );
          })}
        </div>

        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt("Dock back into workspace")}
                data-dock-float-redock={floatGroup.id}
                onClick={() => onDockFloatBack(floatGroup.id)}
              />
            }
          >
            <ArrowDownLeftIcon />
          </TooltipTrigger>
          <TooltipPopup side="bottom">
            <T>Dock back into workspace</T>
          </TooltipPopup>
        </Tooltip>
      </div>

      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {floatGroup.tabs.map((panel) => (
          <DockPanelHostSlot
            key={panel.id}
            panelId={panel.id}
            isActive={floatGroup.activeTabId === panel.id}
            portalContainer={portalContainers.get(panel.id) ?? null}
          />
        ))}
      </div>

      <div
        role="separator"
        aria-label={gt("Resize floating pane")}
        data-dock-float-resize={floatGroup.id}
        onPointerDown={handleResizePointerDown}
        onPointerMove={handleResizePointerMove}
        onPointerUp={finishResize}
        onPointerCancel={finishResize}
        className="absolute right-0 bottom-0 z-20 size-3.5 cursor-nwse-resize touch-none"
      />
    </section>
  );
}

export function DockArcDrawerOverlay({
  open,
  onOpenChange,
  onPinDirectory,
  renderArcDrawer,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onPinDirectory: () => void;
  readonly renderArcDrawer?: (() => ReactNode) | undefined;
}) {
  const gt = useGT();
  return (
    <>
      <button
        type="button"
        className="v2-arc-drawer-trigger"
        data-v2-arc-drawer-trigger="true"
        aria-label={gt("Open session directory drawer")}
        aria-expanded={open}
        onMouseEnter={() => onOpenChange(true)}
        onClick={() => onOpenChange(!open)}
      />
      <aside
        className="v2-arc-drawer flex flex-col"
        data-v2-arc-drawer="true"
        data-open={open ? "true" : "false"}
        onMouseLeave={() => onOpenChange(false)}
      >
        <div className="flex h-9 shrink-0 items-center justify-between gap-1.5 px-2.5">
          <div className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-foreground">
            <PanelLeftIcon className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="truncate">
              <T>Session Directory</T>
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-0.5">
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={gt("Dock session directory")}
                    onClick={() => {
                      onOpenChange(false);
                      onPinDirectory();
                    }}
                  />
                }
              >
                <PinIcon />
              </TooltipTrigger>
              <TooltipPopup side="bottom">
                <T>Dock session directory</T>
              </TooltipPopup>
            </Tooltip>
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt("Close drawer")}
              onClick={() => onOpenChange(false)}
            >
              <XIcon />
            </Button>
          </div>
        </div>
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
          {renderArcDrawer ? (
            renderArcDrawer()
          ) : (
            <div className="flex flex-1 items-center justify-center p-4 text-center text-xs text-muted-foreground">
              <T>Pin the directory to dock it alongside your sessions.</T>
            </div>
          )}
        </div>
      </aside>
    </>
  );
}
