import {
  PINNED_QUICK_COMMANDS_MAX_COUNT,
  quickCommandKindLabel,
  resolveQuickCommandLabel,
  workspaceQuickActionLabel,
  type PinnedQuickCommand,
} from "@cobyte/client-runtime/state/pinned-quick-commands";
import { T, useGT, useMessages } from "gt-react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
  PlayIcon,
  PlusIcon,
  SearchIcon,
  Trash2Icon,
} from "lucide-react";
import { useState } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { usePinnedQuickCommandsStore } from "./pinnedQuickCommandsStore";
import { QuickCommandIcon } from "./quickCommandIcons";

export function QuickCommandsDockPane({
  onRunCommand,
  onCreateCommand,
  onEditCommand,
}: {
  readonly onRunCommand: (command: PinnedQuickCommand) => void;
  readonly onCreateCommand: () => void;
  readonly onEditCommand: (command: PinnedQuickCommand) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [query, setQuery] = useState("");
  const commands = usePinnedQuickCommandsStore((store) => store.state.commands);
  const togglePin = usePinnedQuickCommandsStore((store) => store.togglePin);
  const moveCommand = usePinnedQuickCommandsStore((store) => store.moveCommand);
  const removeCommand = usePinnedQuickCommandsStore((store) => store.removeCommand);

  const canAddMore = commands.length < PINNED_QUICK_COMMANDS_MAX_COUNT;
  const normalizedQuery = query.trim().toLowerCase();
  const filteredCommands =
    normalizedQuery.length === 0
      ? commands
      : commands.filter((command) => {
          const label = resolveQuickCommandLabel(command, messages).toLowerCase();
          const detail = (
            command.description ??
            command.payload ??
            (command.actionId ? workspaceQuickActionLabel(command.actionId, messages) : "")
          ).toLowerCase();
          return label.includes(normalizedQuery) || detail.includes(normalizedQuery);
        });

  return (
    <div
      data-cobyte-workspace-pane="quick-commands"
      className="flex h-full min-h-0 flex-col gap-2.5 p-3"
    >
      <div className="flex items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <Input
            size="compact"
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={gt("Filter quick commands...")}
            aria-label={gt("Filter quick commands")}
          />
        </div>
        <Button size="xs" variant="default" disabled={!canAddMore} onClick={onCreateCommand}>
          <PlusIcon />
          <T>New</T>
        </Button>
      </div>

      {filteredCommands.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border p-4 text-center">
          <SearchIcon className="size-4 text-muted-foreground" />
          <p className="text-xs text-muted-foreground">
            <T>No quick commands match your filter.</T>
          </p>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto">
          {filteredCommands.map((command, index) => {
            const label = resolveQuickCommandLabel(command, messages);
            const subtitle =
              command.description ??
              (command.kind === "workspace-action" && command.actionId
                ? workspaceQuickActionLabel(command.actionId, messages)
                : (command.payload ?? ""));

            return (
              <div
                key={command.id}
                data-quick-command-card={command.id}
                className="flex items-center gap-2 rounded-lg border border-border bg-card/60 px-2.5 py-2"
              >
                <button
                  type="button"
                  onClick={() => onRunCommand(command)}
                  className="flex min-w-0 flex-1 cursor-pointer items-start gap-2 text-left outline-none"
                >
                  <span className="mt-0.5 text-muted-foreground">
                    <QuickCommandIcon icon={command.icon} />
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="flex items-center gap-1.5">
                      <span className="truncate text-xs font-medium text-foreground">{label}</span>
                      <Badge variant={command.pinned ? "info" : "secondary"} size="sm">
                        {quickCommandKindLabel(command.kind, messages)}
                      </Badge>
                    </span>
                    {subtitle ? (
                      <span className="truncate text-2xs text-muted-foreground">{subtitle}</span>
                    ) : null}
                  </span>
                </button>

                <div className="flex shrink-0 items-center gap-0.5">
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={gt("Run {label}", { label })}
                    onClick={() => onRunCommand(command)}
                  >
                    <PlayIcon />
                  </Button>
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={
                      command.pinned ? gt("Unpin {label}", { label }) : gt("Pin {label}", { label })
                    }
                    onClick={() => togglePin(command.id)}
                  >
                    {command.pinned ? <PinOffIcon /> : <PinIcon />}
                  </Button>
                  {normalizedQuery.length === 0 ? (
                    <>
                      <Button
                        size="icon-xs"
                        variant="ghost-muted"
                        disabled={index === 0}
                        aria-label={gt("Move {label} up", { label })}
                        onClick={() => moveCommand(command.id, -1)}
                      >
                        <ArrowUpIcon />
                      </Button>
                      <Button
                        size="icon-xs"
                        variant="ghost-muted"
                        disabled={index === filteredCommands.length - 1}
                        aria-label={gt("Move {label} down", { label })}
                        onClick={() => moveCommand(command.id, 1)}
                      >
                        <ArrowDownIcon />
                      </Button>
                    </>
                  ) : null}
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={gt("Edit {label}", { label })}
                    onClick={() => onEditCommand(command)}
                  >
                    <PencilIcon />
                  </Button>
                  <Button
                    size="icon-xs"
                    variant="ghost-destructive"
                    aria-label={gt("Delete {label}", { label })}
                    onClick={() => removeCommand(command.id)}
                  >
                    <Trash2Icon />
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
