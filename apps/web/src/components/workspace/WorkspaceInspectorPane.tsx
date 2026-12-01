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
import { T, useGT, useMessages, Var } from "gt-react";
import { Columns2Icon, PuzzleIcon, RotateCcwIcon, Rows2Icon } from "lucide-react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Label } from "~/components/ui/label";
import { Switch } from "~/components/ui/switch";
import { toastManager } from "~/components/ui/toast";
import {
  clearActivePluginDockPanel,
  openCoByteModal,
  usePluginSlotState,
} from "../plugin/PluginSlotStore";
import { DockPanelKindIcon } from "./quickCommandIcons";

const LAUNCHABLE_PANES: readonly Exclude<DockPanelKind, "workspace-main">[] = [
  "plugin-dock",
  "workspace-scratchpad",
  "quick-commands",
];

export function WorkspaceInspectorPane({
  layout,
  onOpenPanel,
  onApplyPreset,
  onResetLayout,
  onSetShowSinglePaneHeader,
  onSetQuickCommandsBarVisible,
}: {
  readonly layout: WorkspaceDockLayoutState;
  readonly onOpenPanel: (kind: Exclude<DockPanelKind, "workspace-main">) => void;
  readonly onApplyPreset: (preset: WorkspaceLayoutPresetId) => void;
  readonly onResetLayout: () => void;
  readonly onSetShowSinglePaneHeader: (show: boolean) => void;
  readonly onSetQuickCommandsBarVisible: (visible: boolean) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { activeDockPluginId } = usePluginSlotState();
  const groupCount = countDockGroups(layout.root);
  const panelCount = countDockPanels(layout);

  const handleReset = () => {
    onResetLayout();
    toastManager.add({
      type: "success",
      title: gt("Workspace layout reset to default"),
    });
  };

  return (
    <div
      data-cobyte-workspace-pane="inspector"
      className="flex h-full min-h-0 flex-col gap-4 overflow-y-auto p-3"
    >
      <div className="flex items-center justify-between gap-2 border-b border-border pb-2.5">
        <div className="flex flex-col gap-0.5">
          <h3 className="text-sm font-semibold text-foreground">
            <T>Dockview Workspace</T>
          </h3>
          <p className="text-xs text-muted-foreground">
            <T>
              <Var>{groupCount}</Var> split groups · <Var>{panelCount}</Var> docked panes
            </T>
          </p>
        </div>
        <Button size="xs" variant="outline" onClick={handleReset}>
          <RotateCcwIcon />
          <T>Reset layout</T>
        </Button>
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-xs font-medium text-muted-foreground">
          <T>Layout presets</T>
        </span>
        <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
          {WORKSPACE_LAYOUT_PRESET_IDS.map((presetId) => (
            <Button
              key={presetId}
              size="sm"
              variant="outline"
              onClick={() => onApplyPreset(presetId)}
            >
              {presetId === "chat-bottom-dock" ? <Rows2Icon /> : <Columns2Icon />}
              <span className="truncate">{workspaceLayoutPresetLabel(presetId, messages)}</span>
            </Button>
          ))}
        </div>
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-xs font-medium text-muted-foreground">
          <T>Open dockable panes</T>
        </span>
        <div className="flex flex-wrap gap-1.5">
          {LAUNCHABLE_PANES.map((kind) => (
            <Button key={kind} size="xs" variant="secondary" onClick={() => onOpenPanel(kind)}>
              <DockPanelKindIcon kind={kind} />
              {dockPanelDefaultTitle(kind, messages)}
            </Button>
          ))}
        </div>
      </div>

      <div className="flex flex-col gap-2 rounded-lg border border-border bg-muted/25 p-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
            <PuzzleIcon className="size-3.5 text-primary" />
            <T>Plugin Dock Slot</T>
          </div>
          <Badge variant={activeDockPluginId ? "success" : "secondary"} size="sm">
            {activeDockPluginId ? <T>Active</T> : <T>Idle</T>}
          </Badge>
        </div>
        <p className="text-xs text-muted-foreground">
          {activeDockPluginId ? (
            <T>
              Hosting plugin panel <Var>{activeDockPluginId}</Var>. Drag its tab to dock anywhere.
            </T>
          ) : (
            <T>
              Panels opened by plugins or MCP UI controls dock directly into the Plugin Dock pane.
            </T>
          )}
        </p>
        <div className="flex flex-wrap gap-1.5">
          <Button size="xs" variant="outline" onClick={() => onOpenPanel("plugin-dock")}>
            <T>Focus Plugin Dock</T>
          </Button>
          <Button size="xs" variant="ghost" onClick={() => openCoByteModal("plugins", "chat")}>
            <T>Open Control Center</T>
          </Button>
          {activeDockPluginId ? (
            <Button size="xs" variant="ghost-destructive" onClick={clearActivePluginDockPanel}>
              <T>Clear slot</T>
            </Button>
          ) : null}
        </div>
      </div>

      <div className="flex flex-col gap-3 border-t border-border pt-3">
        <div className="flex items-center justify-between gap-3">
          <Label htmlFor="cobyte-dock-single-header">
            <T>Show tab bar in single-pane mode</T>
          </Label>
          <Switch
            id="cobyte-dock-single-header"
            size="sm"
            checked={layout.showSinglePaneHeader}
            onCheckedChange={onSetShowSinglePaneHeader}
          />
        </div>
        <div className="flex items-center justify-between gap-3">
          <Label htmlFor="cobyte-dock-quick-bar">
            <T>Show pinned quick commands bar</T>
          </Label>
          <Switch
            id="cobyte-dock-quick-bar"
            size="sm"
            checked={layout.quickCommandsBarVisible}
            onCheckedChange={onSetQuickCommandsBarVisible}
          />
        </div>
      </div>
    </div>
  );
}
