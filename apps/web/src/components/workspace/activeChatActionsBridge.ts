import { scopedThreadKey } from "@cobyte/client-runtime/environment";
import type { ScopedThreadRef } from "@cobyte/contracts";
import { createContext } from "react";

export type QuickRightPanelSurfaceAction = "diff" | "files" | "pull-requests";

export interface ActiveChatPanelHandlers {
  readonly toggleDiff: () => boolean;
  readonly toggleFiles: () => boolean;
  readonly togglePullRequests: () => boolean;
}

const terminalToggleByThreadKey = new Map<string, () => boolean>();
const panelHandlersByThreadKey = new Map<string, ActiveChatPanelHandlers>();

/**
 * Measured width (in CSS px) of the Dockview `workspace-main` pane when chat is mounted inside
 * `WorkspaceDockShell`. Null outside the dock shell so `useMediaQuery` falls back to window width.
 */
export const DockMainPaneWidthContext = createContext<number | null>(null);

export function registerActiveChatTerminalToggle(
  threadRef: ScopedThreadRef,
  toggle: () => boolean,
): () => void {
  const key = scopedThreadKey(threadRef);
  terminalToggleByThreadKey.set(key, toggle);
  return () => {
    if (terminalToggleByThreadKey.get(key) === toggle) {
      terminalToggleByThreadKey.delete(key);
    }
  };
}

export function invokeActiveChatTerminalToggle(threadRef: ScopedThreadRef): boolean {
  const handler = terminalToggleByThreadKey.get(scopedThreadKey(threadRef));
  if (!handler) return false;
  return handler();
}

export function registerActiveChatPanelHandlers(
  threadRef: ScopedThreadRef,
  handlers: ActiveChatPanelHandlers,
): () => void {
  const key = scopedThreadKey(threadRef);
  panelHandlersByThreadKey.set(key, handlers);
  return () => {
    if (panelHandlersByThreadKey.get(key) === handlers) {
      panelHandlersByThreadKey.delete(key);
    }
  };
}

export function invokeActiveChatPanelAction(
  threadRef: ScopedThreadRef,
  kind: QuickRightPanelSurfaceAction,
): boolean {
  const handlers = panelHandlersByThreadKey.get(scopedThreadKey(threadRef));
  if (!handlers) return false;
  switch (kind) {
    case "diff":
      return handlers.toggleDiff();
    case "files":
      return handlers.toggleFiles();
    case "pull-requests":
      return handlers.togglePullRequests();
  }
}
