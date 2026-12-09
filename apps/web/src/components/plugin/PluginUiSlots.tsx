import { useAtomValue } from "@effect/atom-react";
import { useRouter } from "@tanstack/react-router";
import type { EnvironmentSupervisor } from "@cobyte/client-runtime/connection";
import { subscribe } from "@cobyte/client-runtime/rpc";
import {
  createEnvironmentRpcCommand,
  followStreamInEnvironment,
} from "@cobyte/client-runtime/state/runtime";
import {
  WS_METHODS,
  type EnvironmentId,
  type PluginsStreamEvent,
  type ScopedThreadRef,
} from "@cobyte/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";
import * as Stream from "effect/Stream";
import { msg, T, useGT } from "gt-react";
import {
  BotIcon,
  CheckIcon,
  DownloadIcon,
  FileJsonIcon,
  PuzzleIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { connectionAtomRuntime } from "../../connection/runtime";
import { syncClientSettingsFromControlPlane } from "../../hooks/useSettings";
import { m } from "../../i18n/messages";
import { cn } from "../../lib/utils";
import { useEnvironments } from "../../state/environments";
import { environmentSummaries } from "../../state/presentation";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { isSettingsPage, useCloseAppModal } from "../sidebar/mainAppLocation";
import { useWorkspaceLayoutStore } from "../workspace/workspaceLayoutStore";
import { PluginNodeRenderer } from "./PluginNodeRenderer";
import {
  clearActivePluginDockPanel,
  clearEnvironmentPendingApprovals,
  clearRelayPendingApprovalsForConnection,
  clearUiNotification,
  dismissLatestPendingApproval,
  handleControlPlaneStreamPayload,
  openCoByteModal,
  registerUiCloseControlCenterHandler,
  registerUiNavigateHandler,
  setPendingApprovalCount,
  setPendingDecisionGateCount,
  setRelayPendingApprovalsForConnection,
  usePluginSlotState,
} from "./PluginSlotStore";
import {
  TokenOptimizerMetricsPill,
  TokenOptimizerWatchdogBanner,
  useTokenOptimizerObservability,
} from "./TokenOptimizerStatusBar";

type SubscribePluginEventsFn = (
  tag: typeof WS_METHODS.pluginsSubscribe,
  input: { readonly pluginId: string; readonly topic: string },
) => Stream.Stream<PluginsStreamEvent, unknown, EnvironmentSupervisor.EnvironmentSupervisor>;

const subscribePluginEvents = subscribe as unknown as SubscribePluginEventsFn;

const toastedApprovalIds = new Set<string>();

function notifyApprovalPopup(input: {
  readonly requestId: string;
  readonly hostLabel: string;
  readonly summary: string;
  readonly onReview?: () => void;
}) {
  if (toastedApprovalIds.has(input.requestId)) return;
  toastedApprovalIds.add(input.requestId);
  if (toastedApprovalIds.size > 128) {
    const oldest = toastedApprovalIds.values().next().value;
    if (oldest !== undefined) toastedApprovalIds.delete(oldest);
  }
  toastManager.add({
    type: "warning",
    title: m(msg("{host} · Approval required", { host: input.hostLabel })),
    description: input.summary,
    ...(input.onReview
      ? {
          actionProps: {
            children: m(msg("Review")),
            onClick: input.onReview,
          },
        }
      : {}),
  });
}

const controlPlaneEventsAtom = Atom.family((environmentId: EnvironmentId) =>
  connectionAtomRuntime
    .atom(
      followStreamInEnvironment(
        environmentId,
        subscribePluginEvents(WS_METHODS.pluginsSubscribe, {
          pluginId: "builtin.control-plane",
          topic: "events",
        }).pipe(
          Stream.tap((event) =>
            Effect.sync(() => {
              handleControlPlaneStreamPayload(event.payload, environmentId);
              if (
                event.payload &&
                typeof event.payload === "object" &&
                !Array.isArray(event.payload)
              ) {
                const rec = event.payload as Record<string, unknown>;
                if (rec.kind === "client-settings-updated" && rec.settings !== undefined) {
                  syncClientSettingsFromControlPlane(rec.settings);
                }
                if (rec.kind === "approval-created" && typeof rec.requestId === "string") {
                  const summary =
                    typeof rec.summary === "string" && rec.summary.trim().length > 0
                      ? rec.summary
                      : m(msg("High-risk CoByte change requires human approval"));
                  notifyApprovalPopup({
                    requestId: rec.requestId,
                    hostLabel: m(msg("CoByte")),
                    summary,
                    onReview: () =>
                      openCoByteModal("approvals", undefined, undefined, environmentId),
                  });
                }
              }
            }),
          ),
          Stream.catch(() => Stream.empty),
        ),
      ),
    )
    .pipe(Atom.withLabel(`cobyte-control-plane-events:${environmentId}`)),
);

const botsStatusHydrateCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "cobyte:bots:status-hydrate",
  tag: WS_METHODS.pluginsInvoke,
});

function EnvironmentControlPlaneBridge({
  environmentId,
  hydrateBots,
}: {
  readonly environmentId: EnvironmentId;
  readonly hydrateBots: boolean;
}) {
  const runInvoke = useAtomCommand(botsStatusHydrateCommand);

  // Keep a single deduplicated control-plane stream subscription per connected environment (local and remote).
  useAtomValue(controlPlaneEventsAtom(environmentId));

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- hydrates initial pending Control Plane approval (and primary Bot Decision Gate) counts per connected environment so local and remote badges stay accurate
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const approvalsPromise = runInvoke({
        environmentId,
        input: { pluginId: "builtin.control-plane", method: "listApprovals", payload: {} },
      });
      const botsPromise = hydrateBots
        ? runInvoke({
            environmentId,
            input: { pluginId: "builtin.bots-core", method: "status", payload: {} },
          })
        : Promise.resolve(null);
      const [approvalsRes, botsRes] = await Promise.all([approvalsPromise, botsPromise]);
      if (cancelled) return;
      if (
        botsRes &&
        AsyncResult.isSuccess(botsRes) &&
        botsRes.value.result &&
        typeof botsRes.value.result === "object"
      ) {
        const pending = (botsRes.value.result as { readonly pendingDecisionGates?: unknown })
          .pendingDecisionGates;
        if (typeof pending === "number") {
          setPendingDecisionGateCount(pending);
        }
      }
      if (AsyncResult.isSuccess(approvalsRes) && Array.isArray(approvalsRes.value.result)) {
        const pendingCount = approvalsRes.value.result.filter(
          (entry) =>
            entry !== null &&
            typeof entry === "object" &&
            (entry as { readonly status?: unknown }).status === "pending",
        ).length;
        setPendingApprovalCount(pendingCount, environmentId);
      }
    })();
    return () => {
      cancelled = true;
      clearEnvironmentPendingApprovals(environmentId);
    };
  }, [environmentId, hydrateBots, runInvoke]);

  return null;
}

function PluginControlBusBridge() {
  const primaryEnvironmentId = useAtomValue(primaryEnvironmentIdAtom);
  const connectedEnvironmentIds = useAtomValue(environmentSummaries.connectedEnvironmentIdsAtom);
  const router = useRouter();
  const closeAppModal = useCloseAppModal();

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- registers TanStack Router navigation sink for real-time MCP UI control commands
  useEffect(() => {
    return registerUiNavigateHandler((safePath) => {
      void router.navigate({ href: safePath });
    });
  }, [router]);

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- registers Block 7 Settings / split-pane close handler for close_control_center commands
  useEffect(() => {
    return registerUiCloseControlCenterHandler(() => {
      const store = useWorkspaceLayoutStore.getState();
      const settingsPanelIds = new Set<string>();
      for (const panel of Object.values(store.layout.panels)) {
        if (panel.kind === "settings") settingsPanelIds.add(panel.id);
      }
      for (const floatGroup of store.layout.floats) {
        for (const tab of floatGroup.tabs) {
          if (tab.kind === "settings") settingsPanelIds.add(tab.id);
        }
      }
      for (const panelId of settingsPanelIds) {
        store.closePanel(panelId);
      }
      if (isSettingsPage(router.state.location.pathname)) {
        void closeAppModal();
      }
    });
  }, [closeAppModal, router]);

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- subscribes to connected Desktop Relay hosts so remote host approval requests pop up immediately on this machine
  useEffect(() => {
    const relayConnector = window.desktopBridge?.relayConnector;
    if (!relayConnector) return;
    const metaById = new Map<string, { label: string; access: "read" | "chat" | null }>();
    let cancelled = false;
    void relayConnector
      .listConnections()
      .then((list) => {
        if (cancelled) return;
        for (const conn of list) {
          metaById.set(conn.connectionId, { label: conn.label, access: conn.access });
          if (conn.phase === "connected" && (conn.pendingHostApprovalCount ?? 0) > 0) {
            void relayConnector
              .syncShell({ connectionId: conn.connectionId, force: true })
              .then((shell) => {
                if (cancelled) return;
                setRelayPendingApprovalsForConnection(
                  conn.connectionId,
                  conn.label,
                  conn.access,
                  shell.hostApprovals ?? [],
                );
              })
              .catch(() => undefined);
          }
        }
      })
      .catch(() => undefined);
    const unsubscribe = relayConnector.onEvent((event) => {
      if (event.type === "connection-updated") {
        metaById.set(event.connection.connectionId, {
          label: event.connection.label,
          access: event.connection.access,
        });
        if (event.connection.phase !== "connected") {
          clearRelayPendingApprovalsForConnection(event.connection.connectionId);
        }
      } else if (event.type === "connection-removed") {
        metaById.delete(event.connectionId);
        clearRelayPendingApprovalsForConnection(event.connectionId);
      } else if (event.type === "shell-updated") {
        const meta = metaById.get(event.connectionId) ?? {
          label: m(msg("Remote host")),
          access: "chat" as const,
        };
        const approvals = event.shell.hostApprovals ?? [];
        setRelayPendingApprovalsForConnection(
          event.connectionId,
          meta.label,
          meta.access,
          approvals,
        );
        for (const item of approvals) {
          if (item.status === "pending") {
            notifyApprovalPopup({
              requestId: `relay:${event.connectionId}:${item.requestId}`,
              hostLabel: meta.label,
              summary: item.summary,
            });
          }
        }
      }
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  return (
    <>
      {connectedEnvironmentIds.map((envId) => (
        <EnvironmentControlPlaneBridge
          key={envId}
          environmentId={envId}
          hydrateBots={envId === primaryEnvironmentId}
        />
      ))}
    </>
  );
}

/**
 * Seam 11a (`dockPanel` slot in RightPanelSurfaceContent):
 * Stable v0.1 right-dock container interface so v0.2 Dockview swaps without rewriting plugins.
 */
export function PluginDockPanelHost({
  visible,
  variant = "right-panel",
}: {
  readonly visible: boolean;
  readonly variant?: "right-panel" | "dockview";
}) {
  const gt = useGT();
  const { activeDockPluginId, activeDockTree } = usePluginSlotState();
  if (!activeDockPluginId || !activeDockTree) return null;
  if (!visible && variant !== "dockview") return null;

  return (
    <div
      data-cobyte-slot="dockPanel"
      data-cobyte-dock-host={variant}
      data-cobyte-plugin-id={activeDockPluginId}
      inert={!visible}
      aria-hidden={!visible || undefined}
      className={cn("flex h-full min-h-0 flex-col gap-3 overflow-y-auto p-3", !visible && "hidden")}
    >
      <div className="flex items-center justify-between border-b border-border pb-2">
        <span className="truncate text-xs font-semibold text-foreground">{activeDockPluginId}</span>
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          aria-label={gt("Close plugin panel")}
          onClick={clearActivePluginDockPanel}
        >
          <XIcon className="size-3.5" />
        </Button>
      </div>
      <PluginNodeRenderer node={activeDockTree} />
    </div>
  );
}

/**
 * Seam 11b (`settingsSection` slot in V2SettingsSurface Category 4):
 * Exposes quick-jump CoByte plugin, approval, bot, config-sync, and legacy-import controls
 * inside Block 7 Settings without a separate floating modal.
 */
export function PluginSettingsSidebarGroup({
  compactSearchOpen = true,
}: {
  readonly compactSearchOpen?: boolean;
}) {
  const { pendingApprovalCount, pendingDecisionGateCount } = usePluginSlotState();
  return (
    <div
      data-cobyte-slot="settingsSection"
      className="flex flex-wrap items-center gap-2 rounded-xl border border-border/60 bg-background/60 p-3"
    >
      <PluginControlBusBridge />
      <Button
        type="button"
        size="xs"
        variant="outline"
        data-settings-section="/settings/plugins"
        onClick={() => openCoByteModal("plugins", "settings")}
      >
        <PuzzleIcon className="size-3.5 shrink-0 text-(--ink-2)" />
        <span className={cn("truncate", !compactSearchOpen && "max-md:sr-only")}>
          <T>Plugins &amp; Guard</T>
        </span>
      </Button>
      <Button
        type="button"
        size="xs"
        variant="outline"
        data-settings-section="/settings/privacy-firewall"
        onClick={() => openCoByteModal("approvals", "settings")}
      >
        <ShieldCheckIcon className="size-3.5 shrink-0 text-success" />
        <span className={cn("truncate", !compactSearchOpen && "max-md:sr-only")}>
          <T>Approvals &amp; Firewall</T>
        </span>
        {pendingApprovalCount > 0 ? (
          <span className="rounded-full bg-warning/20 px-1.5 py-0.5 font-mono text-3xs font-medium text-warning">
            {pendingApprovalCount}
          </span>
        ) : null}
      </Button>
      <Button
        type="button"
        size="xs"
        variant="outline"
        data-settings-section="/settings/bots"
        onClick={() => openCoByteModal("bots", "settings")}
      >
        <BotIcon className="size-3.5 shrink-0 text-(--ink-2)" />
        <span className={cn("truncate", !compactSearchOpen && "max-md:sr-only")}>
          <T>Bots &amp; Channels</T>
        </span>
        {pendingDecisionGateCount > 0 ? (
          <span className="rounded-full bg-warning/20 px-1.5 py-0.5 font-mono text-3xs font-medium text-warning">
            {pendingDecisionGateCount}
          </span>
        ) : null}
      </Button>
      <Button
        type="button"
        size="xs"
        variant="outline"
        data-settings-section="/settings/config-sync"
        onClick={() => openCoByteModal("sync", "settings")}
      >
        <FileJsonIcon className="size-3.5 shrink-0 text-(--ink-2)" />
        <span className={cn("truncate", !compactSearchOpen && "max-md:sr-only")}>
          <T>Config Import &amp; Export</T>
        </span>
      </Button>
      <Button
        type="button"
        size="xs"
        variant="outline"
        data-settings-section="/settings/import"
        onClick={() => openCoByteModal("import", "settings")}
      >
        <DownloadIcon className="size-3.5 shrink-0 text-(--ink-2)" />
        <span className={cn("truncate", !compactSearchOpen && "max-md:sr-only")}>
          <T>Import Data to CoByte</T>
        </span>
      </Button>
    </div>
  );
}

/**
 * Seam 11c (`timelineRenderer` slot in MessagesTimeline):
 * Renders registered `"plugin-card"` timeline items safely via the 12-primitive renderer.
 */
export function PluginTimelineCardHost({ rowId }: { readonly rowId: string }) {
  const { timelineCards } = usePluginSlotState();
  const entry = timelineCards[rowId];
  if (!entry) return null;

  return (
    <div
      data-cobyte-slot="timelineRenderer"
      data-cobyte-plugin-id={entry.pluginId}
      className="my-2"
    >
      <PluginNodeRenderer node={entry.node} />
    </div>
  );
}

/**
 * Seam 11d (`statusBarItem` slot in ChatView):
 * Compact bottom status strip exposing live TTFT/TPS/Cache metrics, anti-stall Watchdog,
 * Egress Guard shield, Plugins, Legacy Import trigger, and AI UI notifications.
 */
export function PluginStatusBarStrip({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const { environments } = useEnvironments();
  const {
    pendingApprovalCount,
    latestPendingApproval,
    relayPendingApprovals,
    pendingDecisionGateCount,
    activeNotification,
  } = usePluginSlotState();
  const [busyRelayApprovalId, setBusyRelayApprovalId] = useState<string | null>(null);
  const { summary, config } = useTokenOptimizerObservability(threadRef);
  const totalApprovals = pendingApprovalCount + relayPendingApprovals.length;

  const latestApprovalHostLabel = latestPendingApproval?.environmentId
    ? (environments.find((env) => env.environmentId === latestPendingApproval.environmentId)
        ?.label ?? gt("CoByte"))
    : gt("CoByte");

  const handleResolveRelayApproval = async (
    connectionId: string,
    requestId: string,
    decision: "approve" | "reject",
  ) => {
    const relayConnector = window.desktopBridge?.relayConnector;
    if (!relayConnector) return;
    setBusyRelayApprovalId(requestId);
    try {
      await relayConnector.respondHostApproval({ connectionId, requestId, decision });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt("Could not resolve remote approval"),
        description: error instanceof Error ? error.message : gt("Request failed"),
      });
    }
    setBusyRelayApprovalId((cur) => (cur === requestId ? null : cur));
  };

  return (
    <div
      data-cobyte-slot="statusBarItem"
      data-cobyte-thread-id={threadRef.threadId}
      className="mt-1.5 flex flex-col gap-1 px-1 text-2xs text-muted-foreground"
    >
      <PluginControlBusBridge />
      <TokenOptimizerWatchdogBanner threadRef={threadRef} summary={summary} />
      {latestPendingApproval ? (
        <div
          data-cobyte-pending-approval-alert={latestPendingApproval.requestId}
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/50 bg-warning/10 px-2 py-1.5 text-2xs text-foreground"
        >
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <ShieldAlertIcon className="size-3.5 shrink-0 text-warning" />
            <span className="truncate font-medium">
              {`${latestApprovalHostLabel}: ${latestPendingApproval.summary || gt("High-risk CoByte change requires human approval")}`}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <Button
              type="button"
              size="xs"
              variant="default"
              onClick={() =>
                openCoByteModal(
                  "approvals",
                  "chat",
                  threadRef,
                  latestPendingApproval.environmentId ?? threadRef.environmentId,
                )
              }
            >
              <T>Review &amp; Approve</T>
            </Button>
            <button
              type="button"
              aria-label={gt("Dismiss approval alert")}
              onClick={dismissLatestPendingApproval}
              className="shrink-0 rounded p-0.5 hover:bg-background/60"
            >
              <XIcon className="size-3" />
            </button>
          </div>
        </div>
      ) : null}
      {relayPendingApprovals.map((entry) => {
        const busy = busyRelayApprovalId === entry.approval.requestId;
        return (
          <div
            key={`${entry.connectionId}:${entry.approval.requestId}`}
            data-cobyte-relay-approval-alert={entry.approval.requestId}
            className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/50 bg-warning/10 px-2 py-1.5 text-2xs text-foreground"
          >
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <ShieldAlertIcon className="size-3.5 shrink-0 text-warning" />
              <span className="truncate font-medium">
                {`${entry.hostLabel}: ${entry.approval.summary}`}
              </span>
            </div>
            {entry.access !== "read" ? (
              <div className="flex shrink-0 items-center gap-1">
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={busy}
                  onClick={() =>
                    void handleResolveRelayApproval(
                      entry.connectionId,
                      entry.approval.requestId,
                      "reject",
                    )
                  }
                >
                  <T>Reject</T>
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="default"
                  disabled={busy}
                  onClick={() =>
                    void handleResolveRelayApproval(
                      entry.connectionId,
                      entry.approval.requestId,
                      "approve",
                    )
                  }
                >
                  <CheckIcon className="size-3" />
                  <T>Approve &amp; Apply</T>
                </Button>
              </div>
            ) : null}
          </div>
        );
      })}
      {activeNotification ? (
        <div
          data-cobyte-ui-notification="true"
          data-cobyte-notification-level={activeNotification.level}
          className={cn(
            "flex items-center justify-between gap-2 rounded-md border px-2 py-1 text-2xs",
            activeNotification.level === "error"
              ? "border-error/40 bg-error-surface text-error"
              : activeNotification.level === "warning"
                ? "border-warning/40 bg-warning/10 text-warning"
                : activeNotification.level === "success"
                  ? "border-success/40 bg-success/10 text-success"
                  : "border-border bg-muted/40 text-foreground",
          )}
        >
          <span className="truncate">{activeNotification.message}</span>
          <button
            type="button"
            aria-label={gt("Dismiss notification")}
            onClick={clearUiNotification}
            className="shrink-0 rounded p-0.5 hover:bg-background/60"
          >
            <XIcon className="size-3" />
          </button>
        </div>
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center">
          <TokenOptimizerMetricsPill threadRef={threadRef} summary={summary} config={config} />
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-2">
          <button
            type="button"
            onClick={() =>
              openCoByteModal(
                totalApprovals > 0 ? "approvals" : "plugins",
                "chat",
                threadRef,
                threadRef.environmentId,
              )
            }
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-muted hover:text-foreground"
          >
            <ShieldCheckIcon className="size-3 text-success" />
            <span>
              <T>CoByte Guard</T>
            </span>
            {totalApprovals > 0 ? (
              <span
                data-cobyte-pending-approvals={totalApprovals}
                className="rounded-full bg-warning/20 px-1.5 py-0.5 font-mono text-3xs font-medium text-warning"
              >
                {totalApprovals}
              </span>
            ) : null}
          </button>
          <button
            type="button"
            onClick={() => openCoByteModal("bots", "chat", threadRef)}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-muted hover:text-foreground"
          >
            <BotIcon className="size-3 text-primary" />
            <span>
              <T>Bots &amp; Channels</T>
            </span>
            {pendingDecisionGateCount > 0 ? (
              <span
                data-cobyte-pending-gates={pendingDecisionGateCount}
                className="rounded-full bg-warning/20 px-1.5 py-0.5 font-mono text-3xs font-medium text-warning"
              >
                {pendingDecisionGateCount}
              </span>
            ) : null}
          </button>
          <button
            type="button"
            onClick={() => openCoByteModal("import", "chat", threadRef)}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-muted hover:text-foreground"
          >
            <DownloadIcon className="size-3" />
            <span>
              <T>CoByte Import</T>
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}
