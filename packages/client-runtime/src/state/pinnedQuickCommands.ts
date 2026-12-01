import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

export const PINNED_QUICK_COMMANDS_STORAGE_KEY = "cobyte:pinned-quick-commands:v1";
export const PINNED_QUICK_COMMANDS_VERSION = 1;
export const PINNED_QUICK_COMMAND_LABEL_MAX_LENGTH = 40;
export const PINNED_QUICK_COMMAND_DESCRIPTION_MAX_LENGTH = 160;
export const PINNED_QUICK_COMMAND_PAYLOAD_MAX_LENGTH = 4000;
export const PINNED_QUICK_COMMANDS_MAX_COUNT = 40;

export const QUICK_COMMAND_KINDS = ["prompt", "workspace-action", "palette-query"] as const;
export type QuickCommandKind = (typeof QUICK_COMMAND_KINDS)[number];

export const PROMPT_SUBMIT_MODES = ["insert", "append"] as const;
export type PromptSubmitMode = (typeof PROMPT_SUBMIT_MODES)[number];

export const PINNED_QUICK_COMMAND_ICONS = [
  "prompt",
  "terminal",
  "git-diff",
  "folder",
  "layout",
  "puzzle",
  "bot",
  "activity",
  "zap",
  "file-text",
  "search",
  "settings",
  "rotate-ccw",
  "plus",
] as const;
export type PinnedQuickCommandIcon = (typeof PINNED_QUICK_COMMAND_ICONS)[number];

export const WORKSPACE_QUICK_ACTION_IDS = [
  "new-thread",
  "open-command-palette",
  "toggle-terminal",
  "open-diff",
  "open-files",
  "open-pull-requests",
  "open-plugin-dock",
  "open-scratchpad",
  "open-quick-commands-pane",
  "open-control-center-plugins",
  "open-control-center-xray",
  "open-control-center-bots",
  "split-dock-horizontal",
  "split-dock-vertical",
  "reset-dock-layout",
  "open-settings",
] as const;
export type WorkspaceQuickActionId = (typeof WORKSPACE_QUICK_ACTION_IDS)[number];

export type BuiltinQuickCommandKey =
  | "builtin.new-thread"
  | "builtin.diff"
  | "builtin.terminal"
  | "builtin.plugin-dock"
  | "builtin.scratchpad"
  | "builtin.review-changes"
  | "builtin.context-xray"
  | "builtin.cobyte-guard";

export interface PinnedQuickCommand {
  readonly id: string;
  readonly label: string;
  readonly builtinKey?: BuiltinQuickCommandKey | undefined;
  readonly kind: QuickCommandKind;
  readonly actionId?: WorkspaceQuickActionId | undefined;
  readonly payload?: string | undefined;
  readonly submitMode?: PromptSubmitMode | undefined;
  readonly icon: PinnedQuickCommandIcon;
  readonly pinned: boolean;
  readonly description?: string | undefined;
}

export interface PinnedQuickCommandsState {
  readonly version: typeof PINNED_QUICK_COMMANDS_VERSION;
  readonly commands: readonly PinnedQuickCommand[];
}

export interface PinnedQuickCommandDraft {
  readonly label: string;
  readonly preserveBuiltinKey?: boolean | undefined;
  readonly kind: QuickCommandKind;
  readonly actionId?: WorkspaceQuickActionId | undefined;
  readonly payload?: string | undefined;
  readonly submitMode?: PromptSubmitMode | undefined;
  readonly icon: PinnedQuickCommandIcon;
  readonly pinned: boolean;
  readonly description?: string | undefined;
}

const VALID_KIND_SET = new Set<string>(QUICK_COMMAND_KINDS);
const VALID_ICON_SET = new Set<string>(PINNED_QUICK_COMMAND_ICONS);
const VALID_ACTION_SET = new Set<string>(WORKSPACE_QUICK_ACTION_IDS);
const VALID_SUBMIT_MODE_SET = new Set<string>(PROMPT_SUBMIT_MODES);
const VALID_BUILTIN_KEYS = new Set<string>([
  "builtin.new-thread",
  "builtin.diff",
  "builtin.terminal",
  "builtin.plugin-dock",
  "builtin.scratchpad",
  "builtin.review-changes",
  "builtin.context-xray",
  "builtin.cobyte-guard",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function createDefaultPinnedQuickCommands(): readonly PinnedQuickCommand[] {
  return [
    {
      id: "quick-cmd-new-thread",
      builtinKey: "builtin.new-thread",
      label: "",
      kind: "workspace-action",
      actionId: "new-thread",
      icon: "plus",
      pinned: true,
    },
    {
      id: "quick-cmd-diff",
      builtinKey: "builtin.diff",
      label: "",
      kind: "workspace-action",
      actionId: "open-diff",
      icon: "git-diff",
      pinned: true,
    },
    {
      id: "quick-cmd-terminal",
      builtinKey: "builtin.terminal",
      label: "",
      kind: "workspace-action",
      actionId: "toggle-terminal",
      icon: "terminal",
      pinned: true,
    },
    {
      id: "quick-cmd-plugin-dock",
      builtinKey: "builtin.plugin-dock",
      label: "",
      kind: "workspace-action",
      actionId: "open-plugin-dock",
      icon: "puzzle",
      pinned: true,
    },
    {
      id: "quick-cmd-scratchpad",
      builtinKey: "builtin.scratchpad",
      label: "",
      kind: "workspace-action",
      actionId: "open-scratchpad",
      icon: "file-text",
      pinned: true,
    },
    {
      id: "quick-cmd-review-changes",
      builtinKey: "builtin.review-changes",
      label: "",
      kind: "prompt",
      payload:
        "Review my current uncommitted changes for bugs, edge cases, and potential regressions.",
      submitMode: "insert",
      icon: "prompt",
      pinned: true,
    },
    {
      id: "quick-cmd-context-xray",
      builtinKey: "builtin.context-xray",
      label: "",
      kind: "workspace-action",
      actionId: "open-control-center-xray",
      icon: "activity",
      pinned: false,
    },
    {
      id: "quick-cmd-cobyte-guard",
      builtinKey: "builtin.cobyte-guard",
      label: "",
      kind: "workspace-action",
      actionId: "open-control-center-plugins",
      icon: "zap",
      pinned: false,
    },
  ];
}

export function createDefaultPinnedQuickCommandsState(): PinnedQuickCommandsState {
  return {
    version: PINNED_QUICK_COMMANDS_VERSION,
    commands: createDefaultPinnedQuickCommands(),
  };
}

export function validatePinnedQuickCommandDraft(
  draft: PinnedQuickCommandDraft,
  resolve: MFunctionType = mFallback,
): string | null {
  const label = draft.label.trim();
  if (label.length === 0) {
    return resolve(msg("Enter a command label."));
  }
  if (label.length > PINNED_QUICK_COMMAND_LABEL_MAX_LENGTH) {
    return resolve(
      msg("Use {max} characters or fewer.", { max: PINNED_QUICK_COMMAND_LABEL_MAX_LENGTH }),
    );
  }
  if (
    draft.description &&
    draft.description.trim().length > PINNED_QUICK_COMMAND_DESCRIPTION_MAX_LENGTH
  ) {
    return resolve(
      msg("Description must be {max} characters or fewer.", {
        max: PINNED_QUICK_COMMAND_DESCRIPTION_MAX_LENGTH,
      }),
    );
  }
  if (draft.kind === "workspace-action") {
    if (!draft.actionId || !VALID_ACTION_SET.has(draft.actionId)) {
      return resolve(msg("Choose a workspace action."));
    }
    return null;
  }
  const payload = draft.payload?.trim() ?? "";
  if (payload.length === 0) {
    return draft.kind === "prompt"
      ? resolve(msg("Enter prompt text to insert."))
      : resolve(msg("Enter a command palette query."));
  }
  if (payload.length > PINNED_QUICK_COMMAND_PAYLOAD_MAX_LENGTH) {
    return resolve(
      msg("Command content must be {max} characters or fewer.", {
        max: PINNED_QUICK_COMMAND_PAYLOAD_MAX_LENGTH,
      }),
    );
  }
  return null;
}

function createQuickCommandId(existing: readonly PinnedQuickCommand[]): string {
  const used = new Set(existing.map((entry) => entry.id));
  let counter = existing.length + 1;
  while (used.has(`quick-cmd-custom-${counter}`)) {
    counter += 1;
  }
  return `quick-cmd-custom-${counter}`;
}

function normalizeDraftToCommand(
  id: string,
  draft: PinnedQuickCommandDraft,
  builtinKey?: BuiltinQuickCommandKey,
): PinnedQuickCommand {
  const description = draft.description?.trim();
  return {
    id,
    label: draft.label.trim().slice(0, PINNED_QUICK_COMMAND_LABEL_MAX_LENGTH),
    ...(builtinKey ? { builtinKey } : {}),
    kind: draft.kind,
    ...(draft.kind === "workspace-action"
      ? { actionId: draft.actionId ?? "open-command-palette" }
      : {
          payload: (draft.payload ?? "").trim().slice(0, PINNED_QUICK_COMMAND_PAYLOAD_MAX_LENGTH),
          ...(draft.kind === "prompt" ? { submitMode: draft.submitMode ?? "insert" } : {}),
        }),
    icon: VALID_ICON_SET.has(draft.icon) ? draft.icon : "zap",
    pinned: draft.pinned,
    ...(description
      ? { description: description.slice(0, PINNED_QUICK_COMMAND_DESCRIPTION_MAX_LENGTH) }
      : {}),
  };
}

export function addPinnedQuickCommand(
  state: PinnedQuickCommandsState,
  draft: PinnedQuickCommandDraft,
  customId?: string,
): PinnedQuickCommandsState {
  if (state.commands.length >= PINNED_QUICK_COMMANDS_MAX_COUNT) return state;
  if (validatePinnedQuickCommandDraft(draft) !== null) return state;
  const id =
    customId && customId.trim().length > 0 && !state.commands.some((entry) => entry.id === customId)
      ? customId.trim()
      : createQuickCommandId(state.commands);
  return {
    ...state,
    commands: [...state.commands, normalizeDraftToCommand(id, draft)],
  };
}

export function updatePinnedQuickCommand(
  state: PinnedQuickCommandsState,
  id: string,
  draft: PinnedQuickCommandDraft,
): PinnedQuickCommandsState {
  if (validatePinnedQuickCommandDraft(draft) !== null) return state;
  const existing = state.commands.find((entry) => entry.id === id);
  if (!existing) return state;

  // Keep builtinKey and empty stored label when the user edited non-label fields (e.g. icon/pin).
  const keepBuiltinKey =
    existing.builtinKey &&
    (draft.preserveBuiltinKey === true || draft.label.trim() === existing.label)
      ? existing.builtinKey
      : undefined;
  const normalizedDraft = keepBuiltinKey ? { ...draft, label: "" } : draft;

  return {
    ...state,
    commands: state.commands.map((entry) =>
      entry.id === id ? normalizeDraftToCommand(id, normalizedDraft, keepBuiltinKey) : entry,
    ),
  };
}

export function removePinnedQuickCommand(
  state: PinnedQuickCommandsState,
  id: string,
): PinnedQuickCommandsState {
  const next = state.commands.filter((entry) => entry.id !== id);
  return next.length === state.commands.length ? state : { ...state, commands: next };
}

export function togglePinQuickCommand(
  state: PinnedQuickCommandsState,
  id: string,
): PinnedQuickCommandsState {
  let changed = false;
  const commands = state.commands.map((entry) => {
    if (entry.id !== id) return entry;
    changed = true;
    return { ...entry, pinned: !entry.pinned };
  });
  return changed ? { ...state, commands } : state;
}

export function reorderPinnedQuickCommands(
  state: PinnedQuickCommandsState,
  activeId: string,
  overId: string,
): PinnedQuickCommandsState {
  if (activeId === overId) return state;
  const fromIndex = state.commands.findIndex((entry) => entry.id === activeId);
  const toIndex = state.commands.findIndex((entry) => entry.id === overId);
  if (fromIndex < 0 || toIndex < 0) return state;
  const next = [...state.commands];
  const [moved] = next.splice(fromIndex, 1);
  if (!moved) return state;
  next.splice(toIndex, 0, moved);
  return { ...state, commands: next };
}

export function movePinnedQuickCommand(
  state: PinnedQuickCommandsState,
  id: string,
  direction: -1 | 1,
): PinnedQuickCommandsState {
  const index = state.commands.findIndex((entry) => entry.id === id);
  if (index < 0) return state;
  const targetIndex = index + direction;
  if (targetIndex < 0 || targetIndex >= state.commands.length) return state;
  const next = [...state.commands];
  const [moved] = next.splice(index, 1);
  if (!moved) return state;
  next.splice(targetIndex, 0, moved);
  return { ...state, commands: next };
}

export function decodePersistedPinnedQuickCommands(raw: unknown): PinnedQuickCommandsState {
  if (
    !isRecord(raw) ||
    raw.version !== PINNED_QUICK_COMMANDS_VERSION ||
    !Array.isArray(raw.commands)
  ) {
    return createDefaultPinnedQuickCommandsState();
  }

  const seenIds = new Set<string>();
  const commands: PinnedQuickCommand[] = [];

  for (const item of raw.commands) {
    if (commands.length >= PINNED_QUICK_COMMANDS_MAX_COUNT) break;
    if (!isRecord(item)) continue;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    const label = typeof item.label === "string" ? item.label.trim() : "";
    const rawKind = item.kind;
    const builtinKey =
      typeof item.builtinKey === "string" && VALID_BUILTIN_KEYS.has(item.builtinKey)
        ? (item.builtinKey as BuiltinQuickCommandKey)
        : undefined;
    if (
      !id ||
      seenIds.has(id) ||
      (!label && !builtinKey) ||
      typeof rawKind !== "string" ||
      !VALID_KIND_SET.has(rawKind)
    ) {
      continue;
    }
    const kind = rawKind as QuickCommandKind;
    const icon: PinnedQuickCommandIcon =
      typeof item.icon === "string" && VALID_ICON_SET.has(item.icon)
        ? (item.icon as PinnedQuickCommandIcon)
        : "zap";
    const pinned = typeof item.pinned === "boolean" ? item.pinned : true;
    const description =
      typeof item.description === "string" && item.description.trim().length > 0
        ? item.description.trim().slice(0, PINNED_QUICK_COMMAND_DESCRIPTION_MAX_LENGTH)
        : undefined;

    if (kind === "workspace-action") {
      if (typeof item.actionId !== "string" || !VALID_ACTION_SET.has(item.actionId)) continue;
      seenIds.add(id);
      commands.push({
        id,
        label: label.slice(0, PINNED_QUICK_COMMAND_LABEL_MAX_LENGTH),
        ...(builtinKey ? { builtinKey } : {}),
        kind,
        actionId: item.actionId as WorkspaceQuickActionId,
        icon,
        pinned,
        ...(description ? { description } : {}),
      });
      continue;
    }

    const payload = typeof item.payload === "string" ? item.payload.trim() : "";
    if (!payload) continue;
    seenIds.add(id);
    const submitMode: PromptSubmitMode =
      typeof item.submitMode === "string" && VALID_SUBMIT_MODE_SET.has(item.submitMode)
        ? (item.submitMode as PromptSubmitMode)
        : "insert";
    commands.push({
      id,
      label: label.slice(0, PINNED_QUICK_COMMAND_LABEL_MAX_LENGTH),
      ...(builtinKey ? { builtinKey } : {}),
      kind,
      payload: payload.slice(0, PINNED_QUICK_COMMAND_PAYLOAD_MAX_LENGTH),
      ...(kind === "prompt" ? { submitMode } : {}),
      icon,
      pinned,
      ...(description ? { description } : {}),
    });
  }

  return {
    version: PINNED_QUICK_COMMANDS_VERSION,
    commands,
  };
}

export function resolveQuickCommandLabel(
  command: Pick<PinnedQuickCommand, "label" | "builtinKey">,
  resolve: MFunctionType = mFallback,
): string {
  switch (command.builtinKey) {
    case "builtin.new-thread":
      return resolve(msg("New thread"));
    case "builtin.diff":
      return resolve(msg("Diff"));
    case "builtin.terminal":
      return resolve(msg("Terminal"));
    case "builtin.plugin-dock":
      return resolve(msg("Plugin Dock"));
    case "builtin.scratchpad":
      return resolve(msg("Scratchpad"));
    case "builtin.review-changes":
      return resolve(msg("Review changes"));
    case "builtin.context-xray":
      return resolve(msg("Context X-Ray"));
    case "builtin.cobyte-guard":
      return resolve(msg("CoByte Guard"));
    default:
      return command.label;
  }
}

export function workspaceQuickActionLabel(
  actionId: WorkspaceQuickActionId,
  resolve: MFunctionType = mFallback,
): string {
  switch (actionId) {
    case "new-thread":
      return resolve(msg("Start a new thread"));
    case "open-command-palette":
      return resolve(msg("Open command palette"));
    case "toggle-terminal":
      return resolve(msg("Toggle terminal drawer"));
    case "open-diff":
      return resolve(msg("Toggle diff panel"));
    case "open-files":
      return resolve(msg("Toggle files panel"));
    case "open-pull-requests":
      return resolve(msg("Toggle pull requests panel"));
    case "open-plugin-dock":
      return resolve(msg("Open Plugin Dock pane"));
    case "open-scratchpad":
      return resolve(msg("Open Scratchpad pane"));
    case "open-quick-commands-pane":
      return resolve(msg("Open Quick Commands pane"));
    case "open-control-center-plugins":
      return resolve(msg("Open Plugins & Guard"));
    case "open-control-center-xray":
      return resolve(msg("Open Context X-Ray"));
    case "open-control-center-bots":
      return resolve(msg("Open Bots & Channels"));
    case "split-dock-horizontal":
      return resolve(msg("Split workspace right"));
    case "split-dock-vertical":
      return resolve(msg("Split workspace down"));
    case "reset-dock-layout":
      return resolve(msg("Reset default layout"));
    case "open-settings":
      return resolve(msg("Open Settings"));
  }
}

export function quickCommandKindLabel(
  kind: QuickCommandKind,
  resolve: MFunctionType = mFallback,
): string {
  switch (kind) {
    case "prompt":
      return resolve(msg("Prompt snippet"));
    case "workspace-action":
      return resolve(msg("Workspace action"));
    case "palette-query":
      return resolve(msg("Command palette search"));
  }
}
