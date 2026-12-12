import { isElectron } from "~/env";
import { useUiStateStore } from "~/uiStateStore";
import { scopeProjectRef } from "@cobyte/client-runtime/environment";
import {
  resolveQuickCommandLabel,
  type PinnedQuickCommand,
} from "@cobyte/client-runtime/state/pinned-quick-commands";
import type { ScopedThreadRef } from "@cobyte/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";

import { openCommandPalette } from "~/commandPaletteBus";
import { useComposerDraftStore } from "~/composerDraftStore";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { requestWorkspaceFocus } from "~/lib/workspaceFocus";
import { readThreadShell } from "~/state/entities";
import type { ThreadRouteTarget } from "~/threadRoutes";
import { readActiveQueuedRunEditDraftId } from "../chat/useQueuedRunEdit";
import { openCoByteModal } from "../plugin/PluginSlotStore";
import { toastManager } from "../ui/toast";
import {
  invokeActiveChatPanelAction,
  invokeActiveChatTerminalToggle,
} from "./activeChatActionsBridge";
import { useWorkspaceLayoutStore } from "./workspaceLayoutStore";

function resolveActiveThreadRef(target: ThreadRouteTarget | null): ScopedThreadRef | null {
  if (!target) return null;
  if (target.kind === "server") return target.threadRef;
  const draftSession = useComposerDraftStore.getState().getDraftSession(target.draftId);
  if (!draftSession) return null;
  return {
    environmentId: draftSession.environmentId,
    threadId: draftSession.threadId,
  };
}

function resolveActiveProjectRef(target: ThreadRouteTarget | null) {
  if (!target) return null;
  if (target.kind === "draft") {
    const draftSession = useComposerDraftStore.getState().getDraftSession(target.draftId);
    if (!draftSession?.projectId) return null;
    return scopeProjectRef(draftSession.environmentId, draftSession.projectId);
  }
  const shell = readThreadShell(target.threadRef);
  if (!shell?.projectId) return null;
  return scopeProjectRef(shell.environmentId, shell.projectId);
}

function pickNextSplitPanelKind(
  existingPanelIds: readonly string[],
): "workspace-scratchpad" | "plugin-dock" | "quick-commands" | "workspace-inspector" {
  if (!existingPanelIds.includes("plugin-dock")) return "plugin-dock";
  if (!existingPanelIds.includes("workspace-scratchpad")) return "workspace-scratchpad";
  if (!existingPanelIds.includes("quick-commands")) return "quick-commands";
  return "workspace-inspector";
}

export function insertTextIntoComposerTarget(
  target: ThreadRouteTarget | null,
  text: string,
  mode: "insert" | "append",
): boolean {
  const trimmed = text.trim();
  if (!target || trimmed.length === 0) return false;
  // Respect an active queued-run edit so prompt insertion never clobbers the parked ordinary draft.
  const queuedEditDraftId =
    target.kind === "server" ? readActiveQueuedRunEditDraftId(target.threadRef) : null;
  const draftTarget =
    queuedEditDraftId ?? (target.kind === "draft" ? target.draftId : target.threadRef);
  const store = useComposerDraftStore.getState();
  const existing = store.getComposerDraft(draftTarget)?.prompt ?? "";
  const nextPrompt =
    mode === "append" && existing.trim().length > 0 ? `${existing.trimEnd()}\n\n${trimmed}` : text;
  store.setPrompt(draftTarget, nextPrompt);
  requestWorkspaceFocus({ area: "composer" });
  return true;
}

export function useQuickCommandExecutor(target: ThreadRouteTarget | null) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const handleNewThread = useNewThreadHandler();

  const executeQuickCommand = (command: PinnedQuickCommand) => {
    const label = resolveQuickCommandLabel(command, messages);

    if (command.kind === "prompt") {
      const payload = command.payload ?? "";
      const inserted = insertTextIntoComposerTarget(
        target,
        payload,
        command.submitMode ?? "insert",
      );
      if (!inserted) {
        toastManager.add({
          type: "info",
          title: gt("Open a thread to insert “{label}”", { label }),
        });
      }
      return;
    }

    if (command.kind === "palette-query") {
      openCommandPalette({ query: command.payload ?? "" });
      return;
    }

    const threadRef = resolveActiveThreadRef(target);
    const layoutStore = useWorkspaceLayoutStore.getState();
    const activeGroupId = layoutStore.layout.activeGroupId;
    const existingPanelIds = Object.keys(layoutStore.layout.panels);

    switch (command.actionId) {
      case "new-thread": {
        const projectRef = resolveActiveProjectRef(target);
        if (
          projectRef &&
          (isElectron || useUiStateStore.getState().sidebarProjectScopeKeys.length === 0)
        ) {
          void handleNewThread(projectRef);
        } else {
          openCommandPalette({ open: "new-thread-in" });
        }
        return;
      }
      case "open-command-palette":
        openCommandPalette();
        return;
      case "toggle-terminal": {
        if (!threadRef || !invokeActiveChatTerminalToggle(threadRef)) {
          toastManager.add({
            type: "info",
            title: gt("Open a thread to toggle the terminal drawer"),
          });
        }
        return;
      }
      case "open-diff": {
        if (!threadRef || !invokeActiveChatPanelAction(threadRef, "diff")) {
          toastManager.add({
            type: "info",
            title: gt("Open a thread to view changes"),
          });
        }
        return;
      }
      case "open-files": {
        if (!threadRef || !invokeActiveChatPanelAction(threadRef, "files")) {
          toastManager.add({
            type: "info",
            title: gt("Open a thread to browse files"),
          });
        }
        return;
      }
      case "open-pull-requests": {
        if (!threadRef || !invokeActiveChatPanelAction(threadRef, "pull-requests")) {
          void navigate({ to: "/pull-requests", search: { involvement: "all", state: "open" } });
        }
        return;
      }
      case "open-plugin-dock":
        layoutStore.openPanel({ kind: "plugin-dock" }, { position: "right" });
        return;
      case "open-scratchpad":
        layoutStore.openPanel({ kind: "workspace-scratchpad" }, { position: "right" });
        return;
      case "open-quick-commands-pane":
        layoutStore.openPanel({ kind: "quick-commands" }, { position: "bottom" });
        return;
      case "open-control-center-plugins":
        openCoByteModal("plugins", "chat", threadRef ?? null);
        return;
      case "open-control-center-xray":
        openCoByteModal("xray", "chat", threadRef ?? null);
        return;
      case "open-control-center-bots":
        openCoByteModal("bots", "chat", threadRef ?? null);
        return;
      case "split-dock-horizontal":
        layoutStore.splitGroup(activeGroupId, "horizontal", {
          kind: pickNextSplitPanelKind(existingPanelIds),
        });
        return;
      case "split-dock-vertical":
        layoutStore.splitGroup(activeGroupId, "vertical", {
          kind: pickNextSplitPanelKind(existingPanelIds),
        });
        return;
      case "reset-dock-layout":
        layoutStore.resetLayout();
        toastManager.add({
          type: "success",
          title: gt("Workspace layout reset to default"),
        });
        return;
      case "open-settings":
        void navigate({ to: "/settings" });
        return;
      default:
        return;
    }
  };

  return executeQuickCommand;
}
