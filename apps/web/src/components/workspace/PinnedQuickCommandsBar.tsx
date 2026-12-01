import {
  PINNED_QUICK_COMMANDS_MAX_COUNT,
  resolveQuickCommandLabel,
  workspaceQuickActionLabel,
  type PinnedQuickCommand,
} from "@cobyte/client-runtime/state/pinned-quick-commands";
import {
  countDockGroups,
  countDockPanels,
  dockPanelDefaultTitle,
  WORKSPACE_LAYOUT_PRESET_IDS,
  workspaceLayoutPresetLabel,
  type DockPanelKind,
  type WorkspaceDockLayoutState,
  type WorkspaceLayoutPresetId,
} from "@cobyte/client-runtime/state/workspace-layout";
import {
  closestCenter,
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import { restrictToFirstScrollableAncestor, restrictToHorizontalAxis } from "@dnd-kit/modifiers";
import {
  horizontalListSortingStrategy,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { T, useGT, useMessages } from "gt-react";
import {
  ChevronDownIcon,
  ChevronUpIcon,
  Columns2Icon,
  GripVerticalIcon,
  LayoutGridIcon,
  PinIcon,
  PlusIcon,
  PuzzleIcon,
  RotateCcwIcon,
  Rows2Icon,
  SlidersHorizontalIcon,
} from "lucide-react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "~/components/ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { usePluginSlotState } from "../plugin/PluginSlotStore";
import { usePinnedQuickCommandsStore } from "./pinnedQuickCommandsStore";
import { DockPanelKindIcon, QuickCommandIcon } from "./quickCommandIcons";

const DRAG_MODIFIERS = [restrictToHorizontalAxis, restrictToFirstScrollableAncestor];
const QUICK_DOCK_KINDS: readonly Exclude<DockPanelKind, "workspace-main">[] = [
  "plugin-dock",
  "workspace-scratchpad",
  "quick-commands",
  "workspace-inspector",
];

function SortablePinnedCommandChip({
  command,
  position,
  onRun,
}: {
  readonly command: PinnedQuickCommand;
  readonly position: number;
  readonly onRun: (command: PinnedQuickCommand) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({
    id: command.id,
  });

  const label = resolveQuickCommandLabel(command, messages);
  const tooltipText =
    command.description ??
    (command.kind === "workspace-action" && command.actionId
      ? workspaceQuickActionLabel(command.actionId, messages)
      : (command.payload ?? label));

  return (
    <div
      ref={setNodeRef}
      style={{
        transform: CSS.Transform.toString(transform),
        transition,
      }}
      className={cn("group/chip flex shrink-0 items-center", isDragging && "z-20 opacity-75")}
    >
      <button
        ref={setActivatorNodeRef}
        type="button"
        aria-label={gt("Reorder {route}, position {position}", { route: label, position })}
        className="inline-flex h-6 w-3.5 shrink-0 cursor-grab items-center justify-center rounded-xs text-muted-foreground/45 opacity-60 transition-opacity hover:text-foreground hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring active:cursor-grabbing"
        {...attributes}
        {...listeners}
      >
        <GripVerticalIcon aria-hidden className="size-3" />
      </button>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              size="micro"
              variant="ghost"
              data-pinned-quick-command={command.id}
              onClick={() => onRun(command)}
            />
          }
        >
          <QuickCommandIcon icon={command.icon} />
          <span className="max-w-32 truncate">{label}</span>
        </TooltipTrigger>
        <TooltipPopup side="top">{tooltipText}</TooltipPopup>
      </Tooltip>
    </div>
  );
}

export function PinnedQuickCommandsBar({
  layout,
  onRunCommand,
  onOpenManageDialog,
  onOpenCreateDialog,
  onOpenDockPanel,
  onSplitRight,
  onSplitDown,
  onApplyPreset,
  onToggleSinglePaneHeader,
  onResetLayout,
  onSetBarVisible,
}: {
  readonly layout: WorkspaceDockLayoutState;
  readonly onRunCommand: (command: PinnedQuickCommand) => void;
  readonly onOpenManageDialog: () => void;
  readonly onOpenCreateDialog: () => void;
  readonly onOpenDockPanel: (kind: Exclude<DockPanelKind, "workspace-main">) => void;
  readonly onSplitRight: () => void;
  readonly onSplitDown: () => void;
  readonly onApplyPreset: (preset: WorkspaceLayoutPresetId) => void;
  readonly onToggleSinglePaneHeader: () => void;
  readonly onResetLayout: () => void;
  readonly onSetBarVisible: (visible: boolean) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const commands = usePinnedQuickCommandsStore((store) => store.state.commands);
  const reorderCommands = usePinnedQuickCommandsStore((store) => store.reorderCommands);
  const { activeDockPluginId } = usePluginSlotState();
  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: { distance: 6 },
    }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );

  const canAddMore = commands.length < PINNED_QUICK_COMMANDS_MAX_COUNT;
  const pinnedCommands = commands.filter((entry) => entry.pinned);
  const groupCount = countDockGroups(layout.root);
  const panelCount = countDockPanels(layout);
  const hasCustomLayout = groupCount > 1 || panelCount > 1;
  const barArea = workspaceAreaProps("quick-commands", 5, gt("Pinned quick commands"));

  const handleDragEnd = (event: DragEndEvent) => {
    const activeId = String(event.active.id);
    const overId = event.over ? String(event.over.id) : null;
    if (overId && activeId !== overId) {
      reorderCommands(activeId, overId);
    }
  };

  if (!layout.quickCommandsBarVisible) {
    return (
      <div
        data-cobyte-quick-commands-bar="collapsed"
        className="flex h-6 shrink-0 items-center justify-end border-t border-border/60 bg-background/90 px-2"
      >
        <Button
          size="micro"
          variant="ghost-muted"
          aria-label={gt("Show pinned quick commands bar")}
          onClick={() => onSetBarVisible(true)}
        >
          <ChevronUpIcon />
          <T>Quick Commands &amp; Dock</T>
        </Button>
      </div>
    );
  }

  return (
    <div
      {...barArea}
      data-cobyte-quick-commands-bar="expanded"
      className="flex h-9 shrink-0 items-center gap-1.5 border-t border-border bg-background/95 px-2 text-xs [-webkit-app-region:no-drag]"
    >
      <div className="flex shrink-0 items-center gap-1 text-muted-foreground">
        <PinIcon aria-hidden className="size-3.5" />
      </div>

      <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto py-0.5">
        {pinnedCommands.length === 0 ? (
          <Button size="micro" variant="ghost-muted" onClick={onOpenManageDialog}>
            <PlusIcon />
            <T>Pin quick commands</T>
          </Button>
        ) : (
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            modifiers={DRAG_MODIFIERS}
            onDragEnd={handleDragEnd}
          >
            <SortableContext
              items={pinnedCommands.map((entry) => entry.id)}
              strategy={horizontalListSortingStrategy}
            >
              <div className="flex items-center gap-1">
                {pinnedCommands.map((command, index) => (
                  <SortablePinnedCommandChip
                    key={command.id}
                    command={command}
                    position={index + 1}
                    onRun={onRunCommand}
                  />
                ))}
              </div>
            </SortableContext>
          </DndContext>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1 border-l border-border/70 pl-1.5">
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost-muted"
                disabled={!canAddMore}
                aria-label={gt("Add quick command")}
                onClick={onOpenCreateDialog}
              />
            }
          >
            <PlusIcon />
          </TooltipTrigger>
          <TooltipPopup side="top">
            <T>Add quick command</T>
          </TooltipPopup>
        </Tooltip>

        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt("Manage quick commands")}
                onClick={onOpenManageDialog}
              />
            }
          >
            <SlidersHorizontalIcon />
          </TooltipTrigger>
          <TooltipPopup side="top">
            <T>Manage quick commands</T>
          </TooltipPopup>
        </Tooltip>

        {activeDockPluginId ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  size="micro"
                  variant="secondary"
                  onClick={() => onOpenDockPanel("plugin-dock")}
                />
              }
            >
              <PuzzleIcon />
              <span className="max-w-28 truncate">{activeDockPluginId}</span>
            </TooltipTrigger>
            <TooltipPopup side="top">
              <T>Focus active plugin dock panel</T>
            </TooltipPopup>
          </Tooltip>
        ) : null}

        <Menu>
          <MenuTrigger
            render={
              <Button
                size="micro"
                variant={hasCustomLayout ? "secondary" : "ghost-muted"}
                aria-label={gt("Workspace dock layout")}
              />
            }
          >
            <LayoutGridIcon />
            <span>
              <T>Dock</T>
            </span>
            {panelCount > 1 ? (
              <Badge variant="info" size="sm">
                {panelCount}
              </Badge>
            ) : null}
          </MenuTrigger>
          <MenuPopup align="end" side="top">
            <MenuItem onClick={onSplitRight}>
              <Columns2Icon />
              <T>Split pane right</T>
            </MenuItem>
            <MenuItem onClick={onSplitDown}>
              <Rows2Icon />
              <T>Split pane down</T>
            </MenuItem>
            <MenuSeparator />
            {QUICK_DOCK_KINDS.map((kind) => (
              <MenuItem key={kind} onClick={() => onOpenDockPanel(kind)}>
                <DockPanelKindIcon kind={kind} />
                {dockPanelDefaultTitle(kind, messages)}
              </MenuItem>
            ))}
            <MenuSeparator />
            {WORKSPACE_LAYOUT_PRESET_IDS.map((presetId) => (
              <MenuItem key={presetId} onClick={() => onApplyPreset(presetId)}>
                {workspaceLayoutPresetLabel(presetId, messages)}
              </MenuItem>
            ))}
            <MenuSeparator />
            <MenuItem onClick={onToggleSinglePaneHeader}>
              {layout.showSinglePaneHeader ? (
                <T>Hide single-pane tab bar</T>
              ) : (
                <T>Show single-pane tab bar</T>
              )}
            </MenuItem>
            <MenuItem onClick={onResetLayout}>
              <RotateCcwIcon />
              <T>Reset default layout</T>
            </MenuItem>
          </MenuPopup>
        </Menu>

        {hasCustomLayout ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={gt("Reset default layout")}
                  onClick={onResetLayout}
                />
              }
            >
              <RotateCcwIcon />
            </TooltipTrigger>
            <TooltipPopup side="top">
              <T>Reset default layout</T>
            </TooltipPopup>
          </Tooltip>
        ) : null}

        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt("Hide quick commands bar")}
                onClick={() => onSetBarVisible(false)}
              />
            }
          >
            <ChevronDownIcon />
          </TooltipTrigger>
          <TooltipPopup side="top">
            <T>Hide quick commands bar</T>
          </TooltipPopup>
        </Tooltip>
      </div>
    </div>
  );
}
