import { describe, expect, it } from "vite-plus/test";
import {
  addPinnedQuickCommand,
  createDefaultPinnedQuickCommands,
  createDefaultPinnedQuickCommandsState,
  decodePersistedPinnedQuickCommands,
  movePinnedQuickCommand,
  PINNED_QUICK_COMMAND_DESCRIPTION_MAX_LENGTH,
  PINNED_QUICK_COMMAND_LABEL_MAX_LENGTH,
  PINNED_QUICK_COMMAND_PAYLOAD_MAX_LENGTH,
  PINNED_QUICK_COMMANDS_MAX_COUNT,
  PINNED_QUICK_COMMANDS_VERSION,
  quickCommandKindLabel,
  removePinnedQuickCommand,
  reorderPinnedQuickCommands,
  resolveQuickCommandLabel,
  togglePinQuickCommand,
  updatePinnedQuickCommand,
  validatePinnedQuickCommandDraft,
  WORKSPACE_QUICK_ACTION_IDS,
  workspaceQuickActionLabel,
  type PinnedQuickCommandDraft,
} from "./pinnedQuickCommands.ts";

describe("pinnedQuickCommands validation", () => {
  it("validates label, description, workspace action, and payload constraints", () => {
    expect(
      validatePinnedQuickCommandDraft({
        label: "   ",
        kind: "prompt",
        payload: "hello",
        icon: "zap",
        pinned: true,
      }),
    ).toBe("Enter a command label.");

    expect(
      validatePinnedQuickCommandDraft({
        label: "a".repeat(PINNED_QUICK_COMMAND_LABEL_MAX_LENGTH + 1),
        kind: "prompt",
        payload: "hello",
        icon: "zap",
        pinned: true,
      }),
    ).toContain(String(PINNED_QUICK_COMMAND_LABEL_MAX_LENGTH));

    expect(
      validatePinnedQuickCommandDraft({
        label: "Valid",
        description: "d".repeat(PINNED_QUICK_COMMAND_DESCRIPTION_MAX_LENGTH + 1),
        kind: "prompt",
        payload: "hello",
        icon: "zap",
        pinned: true,
      }),
    ).toContain(String(PINNED_QUICK_COMMAND_DESCRIPTION_MAX_LENGTH));

    expect(
      validatePinnedQuickCommandDraft({
        label: "Action",
        kind: "workspace-action",
        icon: "zap",
        pinned: true,
      }),
    ).toBe("Choose a workspace action.");

    expect(
      validatePinnedQuickCommandDraft({
        label: "Prompt",
        kind: "prompt",
        payload: "   ",
        icon: "prompt",
        pinned: true,
      }),
    ).toBe("Enter prompt text to insert.");

    expect(
      validatePinnedQuickCommandDraft({
        label: "Search",
        kind: "palette-query",
        payload: "",
        icon: "search",
        pinned: false,
      }),
    ).toBe("Enter a command palette query.");

    expect(
      validatePinnedQuickCommandDraft({
        label: "Too long",
        kind: "prompt",
        payload: "x".repeat(PINNED_QUICK_COMMAND_PAYLOAD_MAX_LENGTH + 1),
        icon: "prompt",
        pinned: true,
      }),
    ).toContain(String(PINNED_QUICK_COMMAND_PAYLOAD_MAX_LENGTH));

    expect(
      validatePinnedQuickCommandDraft({
        label: "Run diff",
        kind: "workspace-action",
        actionId: "open-diff",
        icon: "git-diff",
        pinned: true,
      }),
    ).toBeNull();
  });
});

describe("pinnedQuickCommands state mutations", () => {
  it("adds, updates, toggles pin, removes, reorders, and moves commands", () => {
    const initial = createDefaultPinnedQuickCommandsState();
    const initialCount = initial.commands.length;

    const draft: PinnedQuickCommandDraft = {
      label: "  Explain failure  ",
      kind: "prompt",
      payload: "  Explain why the test failed.  ",
      submitMode: "append",
      icon: "prompt",
      pinned: true,
      description: "  Ask for root cause  ",
    };

    const withAdded = addPinnedQuickCommand(initial, draft, "custom-explain");
    expect(withAdded.commands).toHaveLength(initialCount + 1);
    const added = withAdded.commands.find((entry) => entry.id === "custom-explain")!;
    expect(added).toEqual({
      id: "custom-explain",
      label: "Explain failure",
      kind: "prompt",
      payload: "Explain why the test failed.",
      submitMode: "append",
      icon: "prompt",
      pinned: true,
      description: "Ask for root cause",
    });

    // Duplicate customId falls back to an auto-generated unique ID.
    const withDuplicateId = addPinnedQuickCommand(withAdded, draft, "custom-explain");
    expect(withDuplicateId.commands).toHaveLength(initialCount + 2);
    expect(withDuplicateId.commands.at(-1)?.id).toMatch(/^quick-cmd-custom-\d+$/);

    // Invalid draft returns original reference.
    expect(addPinnedQuickCommand(withAdded, { ...draft, label: "" }, "ignored")).toBe(withAdded);

    // Toggle pin flips pinned state and leaves unknown IDs untouched.
    const unpinned = togglePinQuickCommand(withAdded, "custom-explain");
    expect(unpinned.commands.find((entry) => entry.id === "custom-explain")?.pinned).toBe(false);
    expect(togglePinQuickCommand(unpinned, "missing-id")).toBe(unpinned);

    // Update existing command; unknown ID returns same state reference.
    const updated = updatePinnedQuickCommand(unpinned, "custom-explain", {
      label: "Find symbol",
      kind: "palette-query",
      payload: "Settings",
      icon: "search",
      pinned: true,
    });
    expect(updated.commands.find((entry) => entry.id === "custom-explain")).toEqual({
      id: "custom-explain",
      label: "Find symbol",
      kind: "palette-query",
      payload: "Settings",
      icon: "search",
      pinned: true,
    });
    expect(updatePinnedQuickCommand(updated, "missing-id", draft)).toBe(updated);

    // Reorder & move respect bounds and preserve order.
    const firstId = updated.commands[0]!.id;
    const secondId = updated.commands[1]!.id;
    const reordered = reorderPinnedQuickCommands(updated, "custom-explain", firstId);
    expect(reordered.commands[0]?.id).toBe("custom-explain");
    expect(reorderPinnedQuickCommands(reordered, firstId, firstId)).toBe(reordered);
    expect(reorderPinnedQuickCommands(reordered, "missing", firstId)).toBe(reordered);

    expect(movePinnedQuickCommand(reordered, "custom-explain", -1)).toBe(reordered);
    const movedDown = movePinnedQuickCommand(reordered, "custom-explain", 1);
    expect(movedDown.commands[0]?.id).toBe(firstId);
    expect(movedDown.commands[1]?.id).toBe("custom-explain");
    expect(movedDown.commands[2]?.id).toBe(secondId);

    // Remove deletes target and returns same reference for unknown IDs.
    const removed = removePinnedQuickCommand(movedDown, "custom-explain");
    expect(removed.commands).toHaveLength(initialCount);
    expect(removePinnedQuickCommand(removed, "missing-id")).toBe(removed);
  });
});

describe("pinnedQuickCommands persistence decoding and labels", () => {
  it("falls back to defaults for malformed or version-mismatched payloads", () => {
    const defaults = createDefaultPinnedQuickCommandsState();
    expect(decodePersistedPinnedQuickCommands(null)).toEqual(defaults);
    expect(decodePersistedPinnedQuickCommands("bad")).toEqual(defaults);
    expect(
      decodePersistedPinnedQuickCommands({
        version: PINNED_QUICK_COMMANDS_VERSION + 1,
        commands: [],
      }),
    ).toEqual(defaults);
  });

  it("sanitizes entries, deduplicates IDs, enforces capacity, and defaults invalid icons/modes", () => {
    const oversizedCommands = Array.from(
      { length: PINNED_QUICK_COMMANDS_MAX_COUNT + 5 },
      (_, i) => ({
        id: `cmd-${i}`,
        label: `Cmd ${i}`,
        kind: "prompt",
        payload: `Prompt ${i}`,
        icon: "unknown-icon",
        submitMode: "invalid-mode",
      }),
    );

    const capped = decodePersistedPinnedQuickCommands({
      version: PINNED_QUICK_COMMANDS_VERSION,
      commands: oversizedCommands,
    });
    expect(capped.commands).toHaveLength(PINNED_QUICK_COMMANDS_MAX_COUNT);
    expect(capped.commands[0]).toEqual({
      id: "cmd-0",
      label: "Cmd 0",
      kind: "prompt",
      payload: "Prompt 0",
      submitMode: "insert",
      icon: "zap",
      pinned: true,
    });

    const filtered = decodePersistedPinnedQuickCommands({
      version: PINNED_QUICK_COMMANDS_VERSION,
      commands: [
        // Builtin with empty stored label is preserved for dynamic i18n resolution.
        {
          id: "b1",
          builtinKey: "builtin.diff",
          label: "",
          kind: "workspace-action",
          actionId: "open-diff",
          icon: "git-diff",
          pinned: true,
        },
        // Duplicate ID is dropped.
        {
          id: "b1",
          label: "Dup",
          kind: "prompt",
          payload: "dup",
        },
        // Invalid workspace action is dropped.
        {
          id: "bad-action",
          label: "Bad Action",
          kind: "workspace-action",
          actionId: "non-existent",
        },
        // Empty prompt payload is dropped.
        {
          id: "empty-prompt",
          label: "Empty",
          kind: "prompt",
          payload: "   ",
        },
        // Custom command without builtinKey and empty label is dropped.
        {
          id: "no-label",
          label: "",
          kind: "palette-query",
          payload: "foo",
        },
      ],
    });
    expect(filtered.commands).toEqual([
      {
        id: "b1",
        builtinKey: "builtin.diff",
        label: "",
        kind: "workspace-action",
        actionId: "open-diff",
        icon: "git-diff",
        pinned: true,
      },
    ]);
  });

  it("resolves dynamic labels for all built-in commands, workspace actions, and kinds", () => {
    for (const command of createDefaultPinnedQuickCommands()) {
      expect(resolveQuickCommandLabel(command).length).toBeGreaterThan(0);
    }
    expect(resolveQuickCommandLabel({ label: "Custom Label" })).toBe("Custom Label");

    for (const actionId of WORKSPACE_QUICK_ACTION_IDS) {
      expect(workspaceQuickActionLabel(actionId).length).toBeGreaterThan(0);
    }

    expect(quickCommandKindLabel("prompt")).toBe("Prompt snippet");
    expect(quickCommandKindLabel("workspace-action")).toBe("Workspace action");
    expect(quickCommandKindLabel("palette-query")).toBe("Command palette search");
  });
});
