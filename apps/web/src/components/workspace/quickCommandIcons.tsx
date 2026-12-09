import type { PinnedQuickCommandIcon } from "@cobyte/client-runtime/state/pinned-quick-commands";
import type { DockPanelKind } from "@cobyte/client-runtime/state/workspace-layout";
import { msg } from "gt-react";
import {
  ActivityIcon,
  BotIcon,
  FileDiffIcon,
  FileTextIcon,
  FolderIcon,
  GlobeIcon,
  LayoutGridIcon,
  MessageSquareIcon,
  MessageSquareTextIcon,
  PanelLeftIcon,
  PinIcon,
  PlusIcon,
  PuzzleIcon,
  RotateCcwIcon,
  SearchIcon,
  SettingsIcon,
  TerminalSquareIcon,
  ZapIcon,
} from "lucide-react";

import { m, type MessageResolver } from "~/i18n/messages";

export function QuickCommandIcon({
  icon,
  className = "size-3.5 shrink-0",
}: {
  readonly icon: PinnedQuickCommandIcon;
  readonly className?: string | undefined;
}) {
  switch (icon) {
    case "prompt":
      return <MessageSquareTextIcon className={className} />;
    case "terminal":
      return <TerminalSquareIcon className={className} />;
    case "git-diff":
      return <FileDiffIcon className={className} />;
    case "folder":
      return <FolderIcon className={className} />;
    case "layout":
      return <LayoutGridIcon className={className} />;
    case "puzzle":
      return <PuzzleIcon className={className} />;
    case "bot":
      return <BotIcon className={className} />;
    case "activity":
      return <ActivityIcon className={className} />;
    case "zap":
      return <ZapIcon className={className} />;
    case "file-text":
      return <FileTextIcon className={className} />;
    case "search":
      return <SearchIcon className={className} />;
    case "settings":
      return <SettingsIcon className={className} />;
    case "rotate-ccw":
      return <RotateCcwIcon className={className} />;
    case "plus":
      return <PlusIcon className={className} />;
  }
}

export function DockPanelKindIcon({
  kind,
  className = "size-3.5 shrink-0",
}: {
  readonly kind: DockPanelKind;
  readonly className?: string | undefined;
}) {
  switch (kind) {
    case "session":
      return <MessageSquareTextIcon className={className} />;
    case "session-directory":
      return <PanelLeftIcon className={className} />;
    case "terminal":
      return <TerminalSquareIcon className={className} />;
    case "diff":
      return <FileDiffIcon className={className} />;
    case "preview":
      return <GlobeIcon className={className} />;
    case "files":
      return <FolderIcon className={className} />;
    case "settings":
      return <SettingsIcon className={className} />;
    case "workspace-main":
      return <MessageSquareIcon className={className} />;
    case "plugin-dock":
      return <PuzzleIcon className={className} />;
    case "quick-commands":
      return <PinIcon className={className} />;
    case "workspace-scratchpad":
      return <FileTextIcon className={className} />;
    case "workspace-inspector":
      return <LayoutGridIcon className={className} />;
  }
}

export function quickCommandIconLabel(
  icon: PinnedQuickCommandIcon,
  resolve: MessageResolver = m,
): string {
  switch (icon) {
    case "prompt":
      return resolve(msg("Prompt"));
    case "terminal":
      return resolve(msg("Terminal"));
    case "git-diff":
      return resolve(msg("Diff"));
    case "folder":
      return resolve(msg("Folder"));
    case "layout":
      return resolve(msg("Layout"));
    case "puzzle":
      return resolve(msg("Plugin"));
    case "bot":
      return resolve(msg("Bot"));
    case "activity":
      return resolve(msg("Activity"));
    case "zap":
      return resolve(msg("Bolt"));
    case "file-text":
      return resolve(msg("Notes"));
    case "search":
      return resolve(msg("Search"));
    case "settings":
      return resolve(msg("Settings"));
    case "rotate-ccw":
      return resolve(msg("Reset", { $context: "icon label" }));
    case "plus":
      return resolve(msg("Plus"));
  }
}
