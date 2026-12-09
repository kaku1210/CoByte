import {
  canCloseDockPanel,
  closeOrRestoreLastDockPanel,
  type DockPanelDescriptor,
  type WorkspaceDockLayoutState,
} from "@cobyte/client-runtime/state/workspace-layout";
import type { EnvironmentId, ThreadId } from "@cobyte/contracts";

export type V2SideChatCloseState =
  | "unsent-local-draft"
  | "server-created-side-chat"
  | "used-parked";

export type V2SideChatPaneExitMode =
  | "park-pane"
  | "restore-parent"
  | "restore-clean-draft"
  | "none";

export interface V2SideChatDeleteThreadRequest {
  readonly environmentId: string;
  readonly input: {
    readonly threadId: string;
    readonly onlyIfUnused: true;
  };
}

export interface V2SideChatCloseInput {
  readonly panelId: string;
  readonly layout: WorkspaceDockLayoutState;
  readonly environmentId?: EnvironmentId | string | null | undefined;
  readonly threadId?: ThreadId | string | null | undefined;
  readonly parentThreadId?: ThreadId | string | null | undefined;
  readonly isSideChat: boolean;
  readonly canOperateOrchestration: boolean;
  /**
   * True when the client already knows the side chat has messages or runs.
   * False or undefined delegates the delete check to the server's `onlyIfUnused: true` lock.
   */
  readonly hasMessagesOrRuns?: boolean | undefined;
  /**
   * False when the parent thread was deleted so closing the sole remaining side-chat pane
   * restores a clean New Session draft instead of a dead parent thread.
   */
  readonly parentThreadExists?: boolean | undefined;
  readonly createFallbackDraftPanel?: (() => DockPanelDescriptor) | undefined;
}

export interface V2SideChatClosePlan {
  readonly state: V2SideChatCloseState;
  readonly paneExitMode: V2SideChatPaneExitMode;
  readonly shouldDiscardLocalDraft: boolean;
  readonly shouldParkOffCanvas: boolean;
  readonly shouldCallDeleteThreadRpc: boolean;
  readonly deleteThreadRequest: V2SideChatDeleteThreadRequest | null;
  readonly restoredParentThreadId: string | null;
  readonly restoredEnvironmentId: string | null;
  readonly restoredDraftId: string | null;
  readonly restoredPanelId: string | null;
  readonly nextLayout: WorkspaceDockLayoutState;
}

export type V2SideChatRestoredRouteTarget =
  | {
      readonly kind: "parent";
      readonly environmentId: string;
      readonly threadId: string;
    }
  | {
      readonly kind: "draft";
      readonly draftId: string;
    };

export interface V2SideChatCloseDeps {
  readonly applyLayout: (nextLayout: WorkspaceDockLayoutState) => void;
  readonly discardLocalDraft?: ((panelId: string) => void) | undefined;
  readonly deleteThread: (request: V2SideChatDeleteThreadRequest) => unknown;
  readonly onNavigateToRestoredTarget?:
    | ((target: V2SideChatRestoredRouteTarget) => void)
    | undefined;
}

function normalizeOptionalId(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function findActivePanelIdForGroup(
  layout: WorkspaceDockLayoutState,
  groupId: string,
): string | null {
  const stack = [layout.root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    if (node.type === "group") {
      if (node.id === groupId) return node.activePanelId;
      continue;
    }
    for (const child of node.children) {
      stack.push(child);
    }
  }
  return null;
}

function prepareLayoutForSideChatClose(
  input: V2SideChatCloseInput,
  effectiveEnvironmentId: string | undefined,
  effectiveParentThreadId: string | undefined,
): WorkspaceDockLayoutState {
  const existingPanel = input.layout.panels[input.panelId];
  if (!existingPanel) return input.layout;

  const canRestoreParent = Boolean(
    effectiveParentThreadId && effectiveEnvironmentId && input.parentThreadExists !== false,
  );
  const { parentThreadId: _droppedParent, ...panelWithoutParent } = existingPanel;
  const adjustedPanel: DockPanelDescriptor = {
    ...panelWithoutParent,
    ...(input.isSideChat || existingPanel.isSideChat ? { isSideChat: true } : {}),
    ...(effectiveEnvironmentId ? { environmentId: effectiveEnvironmentId } : {}),
    ...(canRestoreParent && effectiveParentThreadId
      ? { parentThreadId: effectiveParentThreadId }
      : {}),
  };

  return {
    ...input.layout,
    panels: {
      ...input.layout.panels,
      [input.panelId]: adjustedPanel,
    },
  };
}

/**
 * Resolves the 3-state Side Chat close plan (`unsent-local-draft`, `server-created-side-chat`
 * with `onlyIfUnused: true`, or `used-parked`) and last-pane restore fallback.
 */
export function resolveV2SideChatClosePlan(input: V2SideChatCloseInput): V2SideChatClosePlan {
  const existingPanel = input.layout.panels[input.panelId];
  const effectiveThreadId =
    input.threadId === undefined
      ? normalizeOptionalId(existingPanel?.threadId)
      : normalizeOptionalId(input.threadId);
  const effectiveEnvironmentId =
    input.environmentId === undefined
      ? normalizeOptionalId(existingPanel?.environmentId)
      : normalizeOptionalId(input.environmentId);
  const effectiveParentThreadId =
    input.parentThreadId === undefined
      ? normalizeOptionalId(existingPanel?.parentThreadId)
      : normalizeOptionalId(input.parentThreadId);

  const state: V2SideChatCloseState = !effectiveThreadId
    ? "unsent-local-draft"
    : input.hasMessagesOrRuns === true
      ? "used-parked"
      : "server-created-side-chat";

  const deleteThreadRequest: V2SideChatDeleteThreadRequest | null =
    state === "server-created-side-chat" &&
    input.isSideChat &&
    input.canOperateOrchestration &&
    effectiveEnvironmentId !== undefined &&
    effectiveThreadId !== undefined
      ? {
          environmentId: effectiveEnvironmentId,
          input: {
            threadId: effectiveThreadId,
            onlyIfUnused: true,
          },
        }
      : null;

  const preparedLayout = prepareLayoutForSideChatClose(
    input,
    effectiveEnvironmentId,
    effectiveParentThreadId,
  );
  const eligibility = canCloseDockPanel(preparedLayout, input.panelId);

  if (!eligibility.allowed) {
    return {
      state,
      paneExitMode: "none",
      shouldDiscardLocalDraft: state === "unsent-local-draft",
      shouldParkOffCanvas: state === "used-parked",
      shouldCallDeleteThreadRpc: deleteThreadRequest !== null,
      deleteThreadRequest,
      restoredParentThreadId: null,
      restoredEnvironmentId: null,
      restoredDraftId: null,
      restoredPanelId: null,
      nextLayout: input.layout,
    };
  }

  const nextLayout = closeOrRestoreLastDockPanel(
    preparedLayout,
    input.panelId,
    input.createFallbackDraftPanel,
  );

  let paneExitMode: V2SideChatPaneExitMode;
  let restoredParentThreadId: string | null = null;
  let restoredEnvironmentId: string | null = null;
  let restoredDraftId: string | null = null;
  let restoredPanelId: string | null = null;

  if (eligibility.mode === "park") {
    paneExitMode = "park-pane";
  } else if (eligibility.fallbackParentThreadId && eligibility.fallbackEnvironmentId) {
    paneExitMode = "restore-parent";
    restoredParentThreadId = eligibility.fallbackParentThreadId;
    restoredEnvironmentId = eligibility.fallbackEnvironmentId;
    restoredPanelId = findActivePanelIdForGroup(nextLayout, nextLayout.activeGroupId);
  } else {
    paneExitMode = "restore-clean-draft";
    restoredPanelId = findActivePanelIdForGroup(nextLayout, nextLayout.activeGroupId);
    const restoredPanel = restoredPanelId ? nextLayout.panels[restoredPanelId] : undefined;
    restoredDraftId = restoredPanel?.draftId ?? null;
    restoredEnvironmentId =
      restoredPanel?.environmentId ?? eligibility.fallbackEnvironmentId ?? null;
  }

  return {
    state,
    paneExitMode,
    shouldDiscardLocalDraft: state === "unsent-local-draft",
    shouldParkOffCanvas: state === "used-parked",
    shouldCallDeleteThreadRpc: deleteThreadRequest !== null,
    deleteThreadRequest,
    restoredParentThreadId,
    restoredEnvironmentId,
    restoredDraftId,
    restoredPanelId,
    nextLayout,
  };
}

export async function executeV2SideChatClose(
  input: V2SideChatCloseInput,
  deps: V2SideChatCloseDeps,
): Promise<V2SideChatClosePlan> {
  const plan = resolveV2SideChatClosePlan(input);

  if (plan.paneExitMode !== "none") {
    deps.applyLayout(plan.nextLayout);
  }

  if (
    plan.paneExitMode === "restore-parent" &&
    plan.restoredParentThreadId &&
    plan.restoredEnvironmentId
  ) {
    deps.onNavigateToRestoredTarget?.({
      kind: "parent",
      environmentId: plan.restoredEnvironmentId,
      threadId: plan.restoredParentThreadId,
    });
  } else if (plan.paneExitMode === "restore-clean-draft" && plan.restoredDraftId) {
    deps.onNavigateToRestoredTarget?.({
      kind: "draft",
      draftId: plan.restoredDraftId,
    });
  }

  if (plan.shouldDiscardLocalDraft) {
    deps.discardLocalDraft?.(input.panelId);
  }

  if (plan.deleteThreadRequest !== null) {
    await deps.deleteThread(plan.deleteThreadRequest);
  }

  return plan;
}
