import type { DesktopRelayHostApproval, EnvironmentId, ScopedThreadRef } from "@cobyte/contracts";
import { useSyncExternalStore } from "react";
import type { JsonNode } from "@cobyte/plugin-ui-renderer/protocol";

import { resolveV2ControlCenterTabTarget } from "../../lib/v2SettingsDeepLinkResolver";

export type CoByteModalTab =
  | "plugins"
  | "xray"
  | "bots"
  | "sync"
  | "import"
  | "security"
  | "approvals";
export type CoByteModalHost = "settings" | "chat";

export interface TokenOptimizerRuntimeConfig {
  readonly enabled: boolean;
  readonly cacheGuardActive: boolean;
  readonly steadyStateTargetPct: number;
  readonly xrayHonestyMode: "strict-no-fabrication";
  readonly showStatusBarMetrics: boolean;
  readonly watchdogEnabled: boolean;
  readonly watchdogWarnAfterSec: number;
  readonly watchdogCriticalAfterSec: number;
}

export const DEFAULT_TOKEN_OPTIMIZER_RUNTIME_CONFIG: TokenOptimizerRuntimeConfig = {
  enabled: true,
  cacheGuardActive: true,
  steadyStateTargetPct: 90,
  xrayHonestyMode: "strict-no-fabrication",
  showStatusBarMetrics: true,
  watchdogEnabled: true,
  watchdogWarnAfterSec: 45,
  watchdogCriticalAfterSec: 120,
};

export interface PluginTimelineCardEntry {
  readonly rowId: string;
  readonly pluginId: string;
  readonly node: JsonNode;
}

export interface CoByteUiNotification {
  readonly id: string;
  readonly message: string;
  readonly level: "info" | "success" | "warning" | "error";
  readonly issuedAt: string;
}

export interface CoByteUiControlCommand {
  readonly commandId?: string | undefined;
  readonly action:
    | "open_control_center"
    | "close_control_center"
    | "open_dock_panel"
    | "close_dock_panel"
    | "navigate"
    | "notify";
  readonly tab?: CoByteModalTab | undefined;
  readonly pluginId?: string | undefined;
  readonly node?: unknown;
  readonly path?: string | undefined;
  readonly message?: string | undefined;
  readonly level?: "info" | "success" | "warning" | "error" | undefined;
  readonly issuedAt?: string | undefined;
}

export interface PendingApprovalAlert {
  readonly requestId: string;
  readonly environmentId: EnvironmentId | null;
  readonly kind: string;
  readonly pluginId: string;
  readonly summary: string;
  readonly expiresAt?: string | undefined;
}

export interface RelayPendingApprovalEntry {
  readonly connectionId: string;
  readonly hostLabel: string;
  readonly access: "read" | "chat" | null;
  readonly approval: DesktopRelayHostApproval;
}

export interface PluginSlotState {
  readonly modalOpen: boolean;
  readonly modalTab: CoByteModalTab;
  readonly modalHost: CoByteModalHost;
  readonly modalEnvironmentId: EnvironmentId | null;
  readonly activeThread: ScopedThreadRef | null;
  readonly activeDockPluginId: string | null;
  readonly activeDockTree: JsonNode | null;
  readonly timelineCards: Readonly<Record<string, PluginTimelineCardEntry>>;
  readonly pendingApprovalCount: number;
  readonly pendingApprovalCountsByEnv: Readonly<Record<string, number>>;
  readonly latestPendingApproval: PendingApprovalAlert | null;
  readonly relayPendingApprovals: ReadonlyArray<RelayPendingApprovalEntry>;
  readonly pendingDecisionGateCount: number;
  readonly activeNotification: CoByteUiNotification | null;
  readonly tokenOptimizerConfig: TokenOptimizerRuntimeConfig;
  readonly configRevision: number;
  readonly botsRevision: number;
  readonly approvalsRevision: number;
}

const DEFAULT_APPROVAL_ENV_KEY = "__default__";

function sumApprovalCounts(byEnv: Readonly<Record<string, number>>): number {
  let total = 0;
  for (const value of Object.values(byEnv)) {
    total += value;
  }
  return total;
}

let state: PluginSlotState = {
  modalOpen: false,
  modalTab: "plugins",
  modalHost: "chat",
  modalEnvironmentId: null,
  activeThread: null,
  activeDockPluginId: null,
  activeDockTree: null,
  timelineCards: {},
  pendingApprovalCount: 0,
  pendingApprovalCountsByEnv: {},
  latestPendingApproval: null,
  relayPendingApprovals: [],
  pendingDecisionGateCount: 0,
  activeNotification: null,
  tokenOptimizerConfig: DEFAULT_TOKEN_OPTIMIZER_RUNTIME_CONFIG,
  configRevision: 0,
  botsRevision: 0,
  approvalsRevision: 0,
};

const listeners = new Set<() => void>();
const processedCommandIds = new Set<string>();
const navigateHandlers: Array<(safePath: string) => void> = [];
const closeControlCenterHandlers: Array<() => void> = [];
const mountedModalHosts: Record<CoByteModalHost, number> = {
  settings: 0,
  chat: 0,
};

function resolvePreferredModalHost(): CoByteModalHost {
  if (mountedModalHosts.settings > 0) return "settings";
  if (mountedModalHosts.chat > 0) return "chat";
  return state.modalHost;
}

function emit() {
  for (const listener of listeners) {
    listener();
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): PluginSlotState {
  return state;
}

/** Validates that an AI-requested navigation target stays strictly on an internal relative route. */
export function isSafeInternalRoutePath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0 || trimmed.length > 512) return false;
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return false;
  if (trimmed.includes("://") || trimmed.includes("\\")) return false;
  if (/[\r\n\0]/.test(trimmed)) return false;
  if (/^\s*(javascript|data|vbscript):/i.test(trimmed)) return false;
  return true;
}

function isJsonNodeLike(value: unknown): value is JsonNode {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as { readonly t?: unknown };
  return typeof candidate.t === "string" && candidate.t.length > 0;
}

export function registerUiNavigateHandler(handler: (safePath: string) => void): () => void {
  navigateHandlers.push(handler);
  return () => {
    const idx = navigateHandlers.lastIndexOf(handler);
    if (idx >= 0) {
      navigateHandlers.splice(idx, 1);
    }
  };
}

export function registerUiCloseControlCenterHandler(handler: () => void): () => void {
  closeControlCenterHandlers.push(handler);
  return () => {
    const idx = closeControlCenterHandlers.lastIndexOf(handler);
    if (idx >= 0) {
      closeControlCenterHandlers.splice(idx, 1);
    }
  };
}

function resolveControlCenterSettingsUrl(
  tab: CoByteModalTab,
  environmentId: EnvironmentId | null | undefined,
): string {
  const target = resolveV2ControlCenterTabTarget(
    tab,
    environmentId ? { environmentId } : undefined,
  );
  return target.url;
}

function dispatchControlCenterNavigation(
  tab: CoByteModalTab,
  environmentId: EnvironmentId | null | undefined,
  navigateFn?: (safePath: string) => void,
) {
  const url = resolveControlCenterSettingsUrl(tab, environmentId);
  const nav = navigateFn ?? navigateHandlers[navigateHandlers.length - 1];
  if (nav && isSafeInternalRoutePath(url)) {
    nav(url);
  }
}

export function registerCoByteModalHost(host: CoByteModalHost): () => void {
  mountedModalHosts[host] += 1;
  let unregistered = false;
  return () => {
    if (unregistered) return;
    unregistered = true;
    mountedModalHosts[host] = Math.max(0, mountedModalHosts[host] - 1);
    if (mountedModalHosts[host] === 0 && state.modalHost === host) {
      const fallbackHost: CoByteModalHost = mountedModalHosts.settings > 0 ? "settings" : "chat";
      if (state.modalOpen || state.modalHost !== fallbackHost) {
        state = { ...state, modalOpen: false, modalHost: fallbackHost };
        emit();
      }
    }
  };
}

export function openCoByteModal(
  tab: CoByteModalTab = "plugins",
  host?: CoByteModalHost,
  threadRef?: ScopedThreadRef | null,
  environmentId?: EnvironmentId | null,
) {
  const targetHost = host ?? resolvePreferredModalHost();
  const resolvedEnvironmentId =
    environmentId !== undefined ? environmentId : state.modalEnvironmentId;
  state = {
    ...state,
    modalOpen: true,
    modalTab: tab,
    modalHost: targetHost,
    ...(environmentId !== undefined ? { modalEnvironmentId: environmentId } : {}),
    ...(threadRef !== undefined ? { activeThread: threadRef } : {}),
  };
  emit();
  dispatchControlCenterNavigation(tab, resolvedEnvironmentId);
}

export function setActiveObservabilityThread(threadRef: ScopedThreadRef) {
  if (
    state.activeThread?.environmentId === threadRef.environmentId &&
    state.activeThread.threadId === threadRef.threadId
  )
    return;
  state = { ...state, activeThread: threadRef };
  emit();
}

export function clearActiveObservabilityThread(threadRef: ScopedThreadRef) {
  if (
    state.activeThread?.environmentId !== threadRef.environmentId ||
    state.activeThread.threadId !== threadRef.threadId
  )
    return;
  state = { ...state, activeThread: null };
  emit();
}

export function setTokenOptimizerRuntimeConfig(config: TokenOptimizerRuntimeConfig) {
  const prev = state.tokenOptimizerConfig;
  if (
    prev.enabled === config.enabled &&
    prev.cacheGuardActive === config.cacheGuardActive &&
    prev.steadyStateTargetPct === config.steadyStateTargetPct &&
    prev.xrayHonestyMode === config.xrayHonestyMode &&
    prev.showStatusBarMetrics === config.showStatusBarMetrics &&
    prev.watchdogEnabled === config.watchdogEnabled &&
    prev.watchdogWarnAfterSec === config.watchdogWarnAfterSec &&
    prev.watchdogCriticalAfterSec === config.watchdogCriticalAfterSec
  ) {
    return;
  }
  state = { ...state, tokenOptimizerConfig: config };
  emit();
}

function closeCoByteModal() {
  const changed = state.modalOpen || state.modalEnvironmentId !== null;
  if (changed) {
    state = { ...state, modalOpen: false, modalEnvironmentId: null };
    emit();
  }
  const closeHandler = closeControlCenterHandlers[closeControlCenterHandlers.length - 1];
  closeHandler?.();
}

function setActivePluginDockPanel(pluginId: string, node: JsonNode) {
  state = { ...state, activeDockPluginId: pluginId, activeDockTree: node };
  emit();
}

export function clearActivePluginDockPanel() {
  if (state.activeDockPluginId === null) return;
  state = { ...state, activeDockPluginId: null, activeDockTree: null };
  emit();
}

export function setPendingApprovalCount(count: number, environmentId?: EnvironmentId | null) {
  const normalized = Math.max(0, Math.trunc(count));
  const envKey = environmentId ?? DEFAULT_APPROVAL_ENV_KEY;
  const nextByEnv: Record<string, number> = { ...state.pendingApprovalCountsByEnv };
  if (environmentId) {
    delete nextByEnv[DEFAULT_APPROVAL_ENV_KEY];
  }
  if (normalized === 0) {
    delete nextByEnv[envKey];
  } else {
    nextByEnv[envKey] = normalized;
  }
  const nextTotal = sumApprovalCounts(nextByEnv);
  if (
    state.pendingApprovalCount === nextTotal &&
    (state.pendingApprovalCountsByEnv[envKey] ?? 0) === normalized
  ) {
    return;
  }
  state = {
    ...state,
    pendingApprovalCount: nextTotal,
    pendingApprovalCountsByEnv: nextByEnv,
  };
  emit();
}

export function clearEnvironmentPendingApprovals(environmentId: EnvironmentId) {
  if (!(environmentId in state.pendingApprovalCountsByEnv)) return;
  const nextByEnv: Record<string, number> = { ...state.pendingApprovalCountsByEnv };
  delete nextByEnv[environmentId];
  const clearAlert = state.latestPendingApproval?.environmentId === environmentId;
  state = {
    ...state,
    pendingApprovalCount: sumApprovalCounts(nextByEnv),
    pendingApprovalCountsByEnv: nextByEnv,
    ...(clearAlert ? { latestPendingApproval: null } : {}),
  };
  emit();
}

export function dismissLatestPendingApproval() {
  if (state.latestPendingApproval === null) return;
  state = { ...state, latestPendingApproval: null };
  emit();
}

export function setRelayPendingApprovalsForConnection(
  connectionId: string,
  hostLabel: string,
  access: "read" | "chat" | null,
  approvals: ReadonlyArray<DesktopRelayHostApproval>,
) {
  const pending = approvals.filter((item) => item.status === "pending");
  const others = state.relayPendingApprovals.filter((entry) => entry.connectionId !== connectionId);
  const next: Array<RelayPendingApprovalEntry> = [
    ...others,
    ...pending.map((approval) => ({ connectionId, hostLabel, access, approval })),
  ];
  state = { ...state, relayPendingApprovals: next };
  emit();
}

export function clearRelayPendingApprovalsForConnection(connectionId: string) {
  const next = state.relayPendingApprovals.filter((entry) => entry.connectionId !== connectionId);
  if (next.length === state.relayPendingApprovals.length) return;
  state = { ...state, relayPendingApprovals: next };
  emit();
}

export function setPendingDecisionGateCount(count: number) {
  const normalized = Math.max(0, Math.trunc(count));
  if (state.pendingDecisionGateCount === normalized) return;
  state = { ...state, pendingDecisionGateCount: normalized };
  emit();
}

function setUiNotification(notification: CoByteUiNotification) {
  state = { ...state, activeNotification: notification };
  emit();
}

export function clearUiNotification() {
  if (state.activeNotification === null) return;
  state = { ...state, activeNotification: null };
  emit();
}

/** Applies a real-time CoByte UI control command from MCP/control-plane safely. */
export function applyUiControlCommand(
  command: CoByteUiControlCommand,
  navigateFn?: (safePath: string) => void,
  environmentId?: EnvironmentId | null,
): { readonly applied: boolean; readonly reason?: string | undefined } {
  if (command.commandId) {
    if (processedCommandIds.has(command.commandId)) {
      return { applied: false, reason: "duplicate-command" };
    }
    processedCommandIds.add(command.commandId);
    if (processedCommandIds.size > 256) {
      const oldest = processedCommandIds.values().next().value;
      if (oldest !== undefined) processedCommandIds.delete(oldest);
    }
  }

  if (command.action === "open_control_center") {
    const tab: CoByteModalTab =
      command.tab === "import"
        ? "import"
        : command.tab === "sync"
          ? "sync"
          : command.tab === "xray"
            ? "xray"
            : command.tab === "bots"
              ? "bots"
              : command.tab === "security"
                ? "security"
                : command.tab === "approvals"
                  ? "approvals"
                  : "plugins";
    const targetHost = resolvePreferredModalHost();
    const resolvedEnvironmentId =
      environmentId !== undefined ? environmentId : state.modalEnvironmentId;
    state = {
      ...state,
      modalOpen: true,
      modalTab: tab,
      modalHost: targetHost,
      ...(environmentId !== undefined ? { modalEnvironmentId: environmentId } : {}),
    };
    emit();
    dispatchControlCenterNavigation(tab, resolvedEnvironmentId, navigateFn);
    return { applied: true };
  }

  if (command.action === "close_control_center") {
    closeCoByteModal();
    return { applied: true };
  }

  if (command.action === "open_dock_panel") {
    if (!command.pluginId || !isJsonNodeLike(command.node)) {
      return { applied: false, reason: "invalid-dock-panel-payload" };
    }
    setActivePluginDockPanel(command.pluginId, command.node);
    return { applied: true };
  }

  if (command.action === "close_dock_panel") {
    clearActivePluginDockPanel();
    return { applied: true };
  }

  if (command.action === "navigate") {
    const targetPath = typeof command.path === "string" ? command.path.trim() : "";
    if (!isSafeInternalRoutePath(targetPath)) {
      return { applied: false, reason: "unsafe-navigation-path" };
    }
    const nav = navigateFn ?? navigateHandlers[navigateHandlers.length - 1];
    if (nav) {
      nav(targetPath);
    }
    return { applied: true };
  }

  if (command.action === "notify") {
    const message = typeof command.message === "string" ? command.message.trim() : "";
    if (!message) {
      return { applied: false, reason: "empty-notification" };
    }
    setUiNotification({
      id: command.commandId ?? `notify-${message.length}`,
      message,
      level: command.level ?? "info",
      issuedAt: command.issuedAt ?? "",
    });
    return { applied: true };
  }

  return { applied: false, reason: "unknown-action" };
}

/** Handles one PluginsStreamEvent from builtin.control-plane/events. */
export function handleControlPlaneStreamPayload(
  payload: unknown,
  environmentId?: EnvironmentId | null,
): void {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;
  const record = payload as Record<string, unknown>;
  if (record.kind === "ui-command" && record.command && typeof record.command === "object") {
    applyUiControlCommand(record.command as CoByteUiControlCommand, undefined, environmentId);
    return;
  }
  if (
    record.kind === "approval-created" ||
    record.kind === "approval-resolved" ||
    record.kind === "approval-expired"
  ) {
    const envKey = environmentId ?? DEFAULT_APPROVAL_ENV_KEY;
    const prevForEnv = state.pendingApprovalCountsByEnv[envKey] ?? 0;
    let nextForEnv: number;
    if (typeof record.pendingApprovals === "number" && Number.isFinite(record.pendingApprovals)) {
      nextForEnv = Math.max(0, Math.floor(record.pendingApprovals));
    } else if (record.kind === "approval-created") {
      nextForEnv = prevForEnv + 1;
    } else if (record.kind === "approval-resolved") {
      nextForEnv = Math.max(0, prevForEnv - 1);
    } else {
      const expiredCount = Array.isArray(record.requestIds) ? record.requestIds.length : 1;
      nextForEnv = Math.max(0, prevForEnv - expiredCount);
    }
    const nextByEnv: Record<string, number> = { ...state.pendingApprovalCountsByEnv };
    if (environmentId) {
      delete nextByEnv[DEFAULT_APPROVAL_ENV_KEY];
    }
    if (nextForEnv === 0) {
      delete nextByEnv[envKey];
    } else {
      nextByEnv[envKey] = nextForEnv;
    }
    let nextAlert = state.latestPendingApproval;
    if (record.kind === "approval-created" && typeof record.requestId === "string") {
      nextAlert = {
        requestId: record.requestId,
        environmentId: environmentId ?? null,
        kind:
          typeof record.kind === "string" && typeof record.approvalKind === "string"
            ? record.approvalKind
            : typeof record.targetId === "string"
              ? record.targetId
              : "approval",
        pluginId:
          typeof record.pluginId === "string"
            ? record.pluginId
            : typeof record.targetId === "string"
              ? record.targetId
              : "builtin.control-plane",
        summary: typeof record.summary === "string" ? record.summary.trim() : "",
        ...(typeof record.expiresAt === "string" ? { expiresAt: record.expiresAt } : {}),
      };
    } else if (
      record.kind === "approval-resolved" &&
      nextAlert !== null &&
      (record.requestId === nextAlert.requestId || nextForEnv === 0)
    ) {
      nextAlert = null;
    } else if (record.kind === "approval-expired" && nextForEnv === 0) {
      if (nextAlert?.environmentId === (environmentId ?? null)) {
        nextAlert = null;
      }
    }
    state = {
      ...state,
      pendingApprovalCount: sumApprovalCounts(nextByEnv),
      pendingApprovalCountsByEnv: nextByEnv,
      latestPendingApproval: nextAlert,
      approvalsRevision: state.approvalsRevision + 1,
    };
    emit();
    return;
  }
  if (record.kind === "decision-gate-created") {
    const nextPending =
      typeof record.pendingDecisionGates === "number"
        ? Math.max(0, Math.trunc(record.pendingDecisionGates))
        : state.pendingDecisionGateCount + 1;
    state = {
      ...state,
      pendingDecisionGateCount: nextPending,
      botsRevision: state.botsRevision + 1,
    };
    emit();
    return;
  }
  if (record.kind === "decision-gate-resolved") {
    const nextPending =
      typeof record.pendingDecisionGates === "number"
        ? Math.max(0, Math.trunc(record.pendingDecisionGates))
        : Math.max(0, state.pendingDecisionGateCount - 1);
    state = {
      ...state,
      pendingDecisionGateCount: nextPending,
      botsRevision: state.botsRevision + 1,
    };
    emit();
    return;
  }
  if (
    record.kind === "bots-updated" ||
    record.kind === "napcat-event" ||
    record.kind === "channel-event"
  ) {
    const nextPending =
      typeof record.pendingDecisionGates === "number"
        ? Math.max(0, Math.trunc(record.pendingDecisionGates))
        : state.pendingDecisionGateCount;
    state = {
      ...state,
      pendingDecisionGateCount: nextPending,
      botsRevision: state.botsRevision + 1,
    };
    emit();
    return;
  }
  if (
    record.kind === "state-updated" ||
    record.kind === "config-changed" ||
    record.kind === "plugin-enabled-changed" ||
    record.kind === "reloaded"
  ) {
    state = {
      ...state,
      configRevision: state.configRevision + 1,
      botsRevision: state.botsRevision + 1,
    };
    emit();
  }
}

export function resetPluginSlotStoreForTest() {
  processedCommandIds.clear();
  navigateHandlers.length = 0;
  closeControlCenterHandlers.length = 0;
  mountedModalHosts.settings = 0;
  mountedModalHosts.chat = 0;
  state = {
    modalOpen: false,
    modalTab: "plugins",
    modalHost: "chat",
    modalEnvironmentId: null,
    activeThread: null,
    activeDockPluginId: null,
    activeDockTree: null,
    timelineCards: {},
    pendingApprovalCount: 0,
    pendingApprovalCountsByEnv: {},
    latestPendingApproval: null,
    relayPendingApprovals: [],
    pendingDecisionGateCount: 0,
    activeNotification: null,
    tokenOptimizerConfig: DEFAULT_TOKEN_OPTIMIZER_RUNTIME_CONFIG,
    configRevision: 0,
    botsRevision: 0,
    approvalsRevision: 0,
  };
  emit();
}

export function getPluginSlotSnapshot(): PluginSlotState {
  return getSnapshot();
}

export function usePluginSlotState(): PluginSlotState {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
