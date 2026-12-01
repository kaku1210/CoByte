import { describe, expect, it } from "vite-plus/test";
import {
  addPinnedQuickCommand,
  createDefaultPinnedQuickCommandsState,
  PINNED_QUICK_COMMANDS_MAX_COUNT,
  updatePinnedQuickCommand,
} from "./pinnedQuickCommands.ts";
import {
  decodePersistedWorkspaceLayout,
  WORKSPACE_DOCK_LAYOUT_VERSION,
  WORKSPACE_MAIN_PANEL_ID,
} from "./workspaceLayout.ts";

describe("workspaceLayout persistence decoding", () => {
  it("rejects duplicate node IDs, extra workspace-main descriptors, and prototype keys", () => {
    const raw = {
      version: WORKSPACE_DOCK_LAYOUT_VERSION,
      activeGroupId: "dup-group",
      maximizedGroupId: null,
      quickCommandsBarVisible: true,
      showSinglePaneHeader: false,
      panels: {
        [WORKSPACE_MAIN_PANEL_ID]: { id: WORKSPACE_MAIN_PANEL_ID, kind: "workspace-main" },
        "extra-main": { id: "extra-main", kind: "workspace-main" },
        "workspace-scratchpad": { id: "workspace-scratchpad", kind: "workspace-scratchpad" },
        constructor: { id: "constructor", kind: "workspace-inspector" },
      },
      root: {
        type: "split",
        id: "root-split",
        direction: "horizontal",
        sizes: [50, 50],
        children: [
          {
            type: "group",
            id: "dup-group",
            panelIds: [WORKSPACE_MAIN_PANEL_ID, "extra-main"],
            activePanelId: WORKSPACE_MAIN_PANEL_ID,
          },
          {
            type: "group",
            id: "dup-group",
            panelIds: ["workspace-scratchpad"],
            activePanelId: "workspace-scratchpad",
          },
        ],
      },
    };

    const decoded = decodePersistedWorkspaceLayout(raw);
    expect(Object.keys(decoded.panels)).not.toContain("extra-main");
    expect(Object.hasOwn(decoded.panels, "constructor")).toBe(false);
    // Duplicate group ID was rejected so only one group survives with the canonical main panel.
    expect(decoded.root.type).toBe("group");
    if (decoded.root.type === "group") {
      expect(decoded.root.panelIds).toEqual([WORKSPACE_MAIN_PANEL_ID]);
    }
  });
});

describe("pinnedQuickCommands builtin preservation and capacity", () => {
  it("preserves builtinKey and empty stored label on icon-only edits, and clears it on label edits", () => {
    const state = createDefaultPinnedQuickCommandsState();
    const newThread = state.commands.find((entry) => entry.builtinKey === "builtin.new-thread")!;
    expect(newThread).toBeDefined();

    const iconEdited = updatePinnedQuickCommand(state, newThread.id, {
      label: "New thread",
      preserveBuiltinKey: true,
      kind: newThread.kind,
      actionId: newThread.actionId,
      icon: "zap",
      pinned: newThread.pinned,
      description: newThread.description,
    });
    const afterIcon = iconEdited.commands.find((entry) => entry.id === newThread.id)!;
    expect(afterIcon.builtinKey).toBe("builtin.new-thread");
    expect(afterIcon.label).toBe("");
    expect(afterIcon.icon).toBe("zap");

    const labelEdited = updatePinnedQuickCommand(iconEdited, newThread.id, {
      label: "Start fresh",
      kind: afterIcon.kind,
      actionId: afterIcon.actionId,
      icon: afterIcon.icon,
      pinned: afterIcon.pinned,
      description: afterIcon.description,
    });
    const afterLabel = labelEdited.commands.find((entry) => entry.id === newThread.id)!;
    expect(afterLabel.builtinKey).toBeUndefined();
    expect(afterLabel.label).toBe("Start fresh");
  });

  it("refuses additions beyond the maximum command limit", () => {
    let state = createDefaultPinnedQuickCommandsState();
    while (state.commands.length < PINNED_QUICK_COMMANDS_MAX_COUNT) {
      state = addPinnedQuickCommand(state, {
        label: `Cmd ${state.commands.length}`,
        kind: "prompt",
        payload: "hello",
        icon: "zap",
        pinned: false,
      });
    }
    const rejected = addPinnedQuickCommand(state, {
      label: "Overflow",
      kind: "prompt",
      payload: "world",
      icon: "zap",
      pinned: false,
    });
    expect(rejected).toBe(state);
    expect(rejected.commands).toHaveLength(PINNED_QUICK_COMMANDS_MAX_COUNT);
  });
});
