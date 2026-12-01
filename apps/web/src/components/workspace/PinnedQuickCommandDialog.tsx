import {
  PINNED_QUICK_COMMAND_DESCRIPTION_MAX_LENGTH,
  PINNED_QUICK_COMMAND_ICONS,
  PINNED_QUICK_COMMAND_LABEL_MAX_LENGTH,
  PINNED_QUICK_COMMAND_PAYLOAD_MAX_LENGTH,
  PINNED_QUICK_COMMANDS_MAX_COUNT,
  PROMPT_SUBMIT_MODES,
  QUICK_COMMAND_KINDS,
  quickCommandKindLabel,
  resolveQuickCommandLabel,
  validatePinnedQuickCommandDraft,
  WORKSPACE_QUICK_ACTION_IDS,
  workspaceQuickActionLabel,
  type PinnedQuickCommand,
  type PinnedQuickCommandDraft,
  type PinnedQuickCommandIcon,
  type PromptSubmitMode,
  type QuickCommandKind,
  type WorkspaceQuickActionId,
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
  RotateCcwIcon,
  Trash2Icon,
} from "lucide-react";
import { useState } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Switch } from "~/components/ui/switch";
import { Textarea } from "~/components/ui/textarea";
import { toastManager } from "~/components/ui/toast";
import { usePinnedQuickCommandsStore } from "./pinnedQuickCommandsStore";
import { QuickCommandIcon, quickCommandIconLabel } from "./quickCommandIcons";

export type PinnedQuickCommandDialogMode =
  | { readonly kind: "manage" }
  | { readonly kind: "create" }
  | { readonly kind: "edit"; readonly commandId: string };

function emptyDraft(): PinnedQuickCommandDraft {
  return {
    label: "",
    kind: "prompt",
    actionId: "open-diff",
    payload: "",
    submitMode: "insert",
    icon: "prompt",
    pinned: true,
    description: "",
  };
}

function draftFromCommand(
  command: PinnedQuickCommand,
  resolvedLabel: string,
): PinnedQuickCommandDraft {
  return {
    label: resolvedLabel,
    kind: command.kind,
    actionId: command.actionId ?? "open-diff",
    payload: command.payload ?? "",
    submitMode: command.submitMode ?? "insert",
    icon: command.icon,
    pinned: command.pinned,
    description: command.description ?? "",
  };
}

function QuickCommandForm({
  initialDraft,
  hasBuiltinKey = false,
  submitError = null,
  submitLabel,
  onSubmit,
  onCancel,
}: {
  readonly initialDraft: PinnedQuickCommandDraft;
  readonly hasBuiltinKey?: boolean;
  readonly submitError?: string | null;
  readonly submitLabel: string;
  readonly onSubmit: (draft: PinnedQuickCommandDraft) => void;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [draft, setDraft] = useState<PinnedQuickCommandDraft>(initialDraft);
  const [labelTouched, setLabelTouched] = useState(false);
  const [submitted, setSubmitted] = useState(false);

  const validationError = validatePinnedQuickCommandDraft(draft, messages);

  const handleSave = (event: React.FormEvent) => {
    event.preventDefault();
    setSubmitted(true);
    if (validationError !== null) return;
    onSubmit({
      ...draft,
      ...(hasBuiltinKey && !labelTouched ? { preserveBuiltinKey: true } : {}),
    });
  };

  return (
    <form onSubmit={handleSave} className="flex flex-col gap-3.5">
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="cobyte-quick-cmd-label">
          <T>Label</T>
        </Label>
        <Input
          id="cobyte-quick-cmd-label"
          value={draft.label}
          maxLength={PINNED_QUICK_COMMAND_LABEL_MAX_LENGTH}
          placeholder={gt("e.g. Review PR, Run tests, Open Plugin Dock")}
          onChange={(event) => {
            setLabelTouched(true);
            setDraft((prev) => ({ ...prev, label: event.target.value }));
          }}
          autoFocus
        />
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="cobyte-quick-cmd-kind">
            <T>Command type</T>
          </Label>
          <Select
            value={draft.kind}
            onValueChange={(value) => {
              if (!value) return;
              setDraft((prev) => ({ ...prev, kind: value as QuickCommandKind }));
            }}
          >
            <SelectTrigger id="cobyte-quick-cmd-kind" size="sm">
              <SelectValue>{quickCommandKindLabel(draft.kind, messages)}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {QUICK_COMMAND_KINDS.map((kind) => (
                <SelectItem key={kind} value={kind}>
                  {quickCommandKindLabel(kind, messages)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>

        <div className="flex flex-col gap-1.5">
          <Label htmlFor="cobyte-quick-cmd-icon">
            <T>Icon</T>
          </Label>
          <Select
            value={draft.icon}
            onValueChange={(value) => {
              if (!value) return;
              setDraft((prev) => ({ ...prev, icon: value as PinnedQuickCommandIcon }));
            }}
          >
            <SelectTrigger id="cobyte-quick-cmd-icon" size="sm">
              <SelectValue>
                <span className="inline-flex items-center gap-1.5">
                  <QuickCommandIcon icon={draft.icon} />
                  <span>{quickCommandIconLabel(draft.icon, messages)}</span>
                </span>
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {PINNED_QUICK_COMMAND_ICONS.map((icon) => (
                <SelectItem key={icon} value={icon}>
                  <span className="inline-flex items-center gap-2">
                    <QuickCommandIcon icon={icon} />
                    <span>{quickCommandIconLabel(icon, messages)}</span>
                  </span>
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      </div>

      {draft.kind === "workspace-action" ? (
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="cobyte-quick-cmd-action">
            <T>Workspace action</T>
          </Label>
          <Select
            value={draft.actionId ?? "open-diff"}
            onValueChange={(value) => {
              if (!value) return;
              setDraft((prev) => ({ ...prev, actionId: value as WorkspaceQuickActionId }));
            }}
          >
            <SelectTrigger id="cobyte-quick-cmd-action" size="sm">
              <SelectValue>
                {workspaceQuickActionLabel(draft.actionId ?? "open-diff", messages)}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {WORKSPACE_QUICK_ACTION_IDS.map((actionId) => (
                <SelectItem key={actionId} value={actionId}>
                  {workspaceQuickActionLabel(actionId, messages)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      ) : null}

      {draft.kind === "prompt" ? (
        <>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="cobyte-quick-cmd-prompt">
              <T>Prompt text</T>
            </Label>
            <Textarea
              id="cobyte-quick-cmd-prompt"
              rows={4}
              maxLength={PINNED_QUICK_COMMAND_PAYLOAD_MAX_LENGTH}
              value={draft.payload ?? ""}
              placeholder={gt("Enter the prompt or slash command to insert into the composer...")}
              onChange={(event) => setDraft((prev) => ({ ...prev, payload: event.target.value }))}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="cobyte-quick-cmd-submit-mode">
              <T>Composer insertion mode</T>
            </Label>
            <Select
              value={draft.submitMode ?? "insert"}
              onValueChange={(value) => {
                if (!value) return;
                setDraft((prev) => ({ ...prev, submitMode: value as PromptSubmitMode }));
              }}
            >
              <SelectTrigger id="cobyte-quick-cmd-submit-mode" size="sm">
                <SelectValue>
                  {(draft.submitMode ?? "insert") === "append"
                    ? gt("Append to existing draft")
                    : gt("Replace composer draft")}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {PROMPT_SUBMIT_MODES.map((mode) => (
                  <SelectItem key={mode} value={mode}>
                    {mode === "append"
                      ? gt("Append to existing draft")
                      : gt("Replace composer draft")}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
        </>
      ) : null}

      {draft.kind === "palette-query" ? (
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="cobyte-quick-cmd-query">
            <T>Command palette query</T>
          </Label>
          <Input
            id="cobyte-quick-cmd-query"
            value={draft.payload ?? ""}
            maxLength={PINNED_QUICK_COMMAND_PAYLOAD_MAX_LENGTH}
            placeholder={gt("e.g. theme, settings, branch")}
            onChange={(event) => setDraft((prev) => ({ ...prev, payload: event.target.value }))}
          />
        </div>
      ) : null}

      <div className="flex flex-col gap-1.5">
        <Label htmlFor="cobyte-quick-cmd-description">
          <T>Description (optional)</T>
        </Label>
        <Input
          id="cobyte-quick-cmd-description"
          value={draft.description ?? ""}
          maxLength={PINNED_QUICK_COMMAND_DESCRIPTION_MAX_LENGTH}
          placeholder={gt("Short tooltip explaining what this command does")}
          onChange={(event) => setDraft((prev) => ({ ...prev, description: event.target.value }))}
        />
      </div>

      <div className="flex items-center justify-between gap-3 rounded-lg border border-border px-3 py-2">
        <Label htmlFor="cobyte-quick-cmd-pinned">
          <T>Pin to quick command bar</T>
        </Label>
        <Switch
          id="cobyte-quick-cmd-pinned"
          size="sm"
          checked={draft.pinned}
          onCheckedChange={(checked) => setDraft((prev) => ({ ...prev, pinned: checked }))}
        />
      </div>

      {submitted && (validationError !== null || submitError !== null) ? (
        <p role="alert" className="text-xs text-destructive">
          {validationError ?? submitError}
        </p>
      ) : null}

      <div className="flex items-center justify-end gap-2 pt-1">
        <Button size="sm" variant="ghost" onClick={onCancel}>
          <T>Cancel</T>
        </Button>
        <Button size="sm" type="submit">
          {submitLabel}
        </Button>
      </div>
    </form>
  );
}

export function PinnedQuickCommandDialog({
  open,
  mode,
  onOpenChange,
  onModeChange,
  onRunCommand,
}: {
  readonly open: boolean;
  readonly mode: PinnedQuickCommandDialogMode;
  readonly onOpenChange: (open: boolean) => void;
  readonly onModeChange: (mode: PinnedQuickCommandDialogMode) => void;
  readonly onRunCommand: (command: PinnedQuickCommand) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const commands = usePinnedQuickCommandsStore((store) => store.state.commands);
  const addCommand = usePinnedQuickCommandsStore((store) => store.addCommand);
  const updateCommand = usePinnedQuickCommandsStore((store) => store.updateCommand);
  const removeCommand = usePinnedQuickCommandsStore((store) => store.removeCommand);
  const togglePin = usePinnedQuickCommandsStore((store) => store.togglePin);
  const moveCommand = usePinnedQuickCommandsStore((store) => store.moveCommand);
  const resetDefaults = usePinnedQuickCommandsStore((store) => store.resetDefaults);

  const editingCommand =
    mode.kind === "edit" ? (commands.find((entry) => entry.id === mode.commandId) ?? null) : null;

  const canAddMore = commands.length < PINNED_QUICK_COMMANDS_MAX_COUNT;
  const [createRejected, setCreateRejected] = useState(false);
  if (mode.kind !== "create" && createRejected) {
    setCreateRejected(false);
  }
  const createLimitError =
    createRejected || !canAddMore
      ? gt("{count, plural, one {{count} command saved} other {{count} commands saved}}", {
          count: PINNED_QUICK_COMMANDS_MAX_COUNT,
        })
      : null;

  const handleResetDefaults = () => {
    resetDefaults();
    onModeChange({ kind: "manage" });
    toastManager.add({
      type: "success",
      title: gt("Pinned quick commands restored to defaults"),
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {mode.kind === "create" ? (
              <T>Add quick command</T>
            ) : mode.kind === "edit" && editingCommand ? (
              <T>Edit quick command</T>
            ) : (
              <T>Pinned Quick Commands</T>
            )}
          </DialogTitle>
          <DialogDescription>
            {mode.kind === "manage" ? (
              <T>
                Pin frequent prompts, command palette searches, and workspace actions for one-click
                access.
              </T>
            ) : (
              <T>Configure the label, action, and pinning behavior for this quick command.</T>
            )}
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          {mode.kind === "create" ? (
            <QuickCommandForm
              key="create"
              initialDraft={emptyDraft()}
              submitError={createLimitError}
              submitLabel={gt("Add command")}
              onCancel={() => onModeChange({ kind: "manage" })}
              onSubmit={(draft) => {
                if (!addCommand(draft)) {
                  setCreateRejected(true);
                  return;
                }
                setCreateRejected(false);
                onModeChange({ kind: "manage" });
              }}
            />
          ) : mode.kind === "edit" && editingCommand ? (
            <QuickCommandForm
              key={editingCommand.id}
              hasBuiltinKey={editingCommand.builtinKey !== undefined}
              initialDraft={draftFromCommand(
                editingCommand,
                resolveQuickCommandLabel(editingCommand, messages),
              )}
              submitLabel={gt("Save changes")}
              onCancel={() => onModeChange({ kind: "manage" })}
              onSubmit={(draft) => {
                updateCommand(editingCommand.id, draft);
                onModeChange({ kind: "manage" });
              }}
            />
          ) : (
            <div className="flex flex-col gap-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs text-muted-foreground">
                  {gt(
                    "{count, plural, one {{count} command saved} other {{count} commands saved}}",
                    {
                      count: commands.length,
                    },
                  )}
                </span>
                <Button
                  size="xs"
                  variant="default"
                  disabled={!canAddMore}
                  onClick={() => onModeChange({ kind: "create" })}
                >
                  <PlusIcon />
                  <T>Add command</T>
                </Button>
              </div>

              {commands.length === 0 ? (
                <div className="rounded-lg border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
                  <T>No quick commands yet. Add one or restore the default commands.</T>
                </div>
              ) : (
                <div className="flex flex-col gap-1.5">
                  {commands.map((command, index) => {
                    const label = resolveQuickCommandLabel(command, messages);
                    const subtitle =
                      command.description ??
                      (command.kind === "workspace-action" && command.actionId
                        ? workspaceQuickActionLabel(command.actionId, messages)
                        : (command.payload ?? ""));

                    return (
                      <div
                        key={command.id}
                        className="flex items-center gap-2 rounded-lg border border-border bg-card/60 px-2.5 py-2"
                      >
                        <QuickCommandIcon icon={command.icon} />
                        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate text-sm font-medium text-foreground">
                              {label}
                            </span>
                            <Badge variant={command.pinned ? "info" : "secondary"} size="sm">
                              {command.pinned ? <T>Pinned</T> : <T>Saved</T>}
                            </Badge>
                          </div>
                          {subtitle ? (
                            <span className="truncate text-xs text-muted-foreground">
                              {subtitle}
                            </span>
                          ) : null}
                        </div>

                        <div className="flex shrink-0 items-center gap-0.5">
                          <Button
                            size="icon-xs"
                            variant="ghost-muted"
                            aria-label={gt("Run {label}", { label })}
                            onClick={() => {
                              onRunCommand(command);
                              onOpenChange(false);
                            }}
                          >
                            <PlayIcon />
                          </Button>
                          <Button
                            size="icon-xs"
                            variant="ghost-muted"
                            aria-label={
                              command.pinned
                                ? gt("Unpin {label}", { label })
                                : gt("Pin {label}", { label })
                            }
                            onClick={() => togglePin(command.id)}
                          >
                            {command.pinned ? <PinOffIcon /> : <PinIcon />}
                          </Button>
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
                            disabled={index === commands.length - 1}
                            aria-label={gt("Move {label} down", { label })}
                            onClick={() => moveCommand(command.id, 1)}
                          >
                            <ArrowDownIcon />
                          </Button>
                          <Button
                            size="icon-xs"
                            variant="ghost-muted"
                            aria-label={gt("Edit {label}", { label })}
                            onClick={() => onModeChange({ kind: "edit", commandId: command.id })}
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
          )}
        </DialogPanel>

        {mode.kind === "manage" ? (
          <DialogFooter>
            <Button size="sm" variant="outline" onClick={handleResetDefaults}>
              <RotateCcwIcon />
              <T>Reset defaults</T>
            </Button>
            <Button size="sm" variant="default" onClick={() => onOpenChange(false)}>
              <T>Done</T>
            </Button>
          </DialogFooter>
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}
