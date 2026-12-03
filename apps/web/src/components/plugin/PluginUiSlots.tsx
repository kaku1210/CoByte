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
import { T, useGT } from "gt-react";
import {
  BotIcon,
  DownloadIcon,
  FileJsonIcon,
  PuzzleIcon,
  ShieldCheckIcon,
  XIcon,
} from "lucide-react";
import { useEffect } from "react";

import { connectionAtomRuntime } from "../../connection/runtime";
import { cn } from "../../lib/utils";
import { environmentSummaries } from "../../state/presentation";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";
import { CoByteControlCenterModal } from "./CoByteControlCenterModal";
import { PluginNodeRenderer } from "./PluginNodeRenderer";
import {
  clearActivePluginDockPanel,
  clearEnvironmentPendingApprovals,
  clearUiNotification,
  handleControlPlaneStreamPayload,
  openCoByteModal,
  registerUiNavigateHandler,
  setPendingApprovalCount,
  setPendingDecisionGateCount,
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

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- registers TanStack Router navigation sink for real-time MCP UI control commands
  useEffect(() => {
    return registerUiNavigateHandler((safePath) => {
      void router.navigate({ href: safePath });
    });
  }, [router]);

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
 * Seam 11b (`settingsSection` slot in SettingsSidebarNav):
 * Adds CoByte Plugins & Security, Bots & Channels, and CoByte Read-Only Import entries.
 */
export function PluginSettingsSidebarGroup({
  compactSearchOpen,
}: {
  readonly compactSearchOpen: boolean;
}) {
  const { pendingApprovalCount, pendingDecisionGateCount } = usePluginSlotState();
  return (
    <div
      data-cobyte-slot="settingsSection"
      className="flex flex-col gap-1 border-t border-sidebar-border pt-4"
    >
      <PluginControlBusBridge />
      <h3
        className={cn(
          "px-2 text-xs font-medium text-sidebar-muted-foreground/80",
          !compactSearchOpen && "max-md:sr-only",
        )}
      >
        <T>CoByte</T>
      </h3>
      <SidebarMenu>
        <SidebarMenuItem>
          <SidebarMenuButton
            data-settings-section="/settings/plugins"
            onClick={() => openCoByteModal("plugins", "settings")}
          >
            <PuzzleIcon className="size-4 shrink-0 text-(--sidebar-icon-color)" />
            <span className={cn("truncate", !compactSearchOpen && "max-md:sr-only")}>
              <T>Plugins &amp; Guard</T>
            </span>
            {pendingApprovalCount > 0 ? (
              <span className="ml-auto rounded-full bg-warning/20 px-1.5 py-0.5 font-mono text-3xs font-medium text-warning">
                {pendingApprovalCount}
              </span>
            ) : null}
          </SidebarMenuButton>
        </SidebarMenuItem>
        <SidebarMenuItem>
          <SidebarMenuButton
            data-settings-section="/settings/bots"
            onClick={() => openCoByteModal("bots", "settings")}
          >
            <BotIcon className="size-4 shrink-0 text-(--sidebar-icon-color)" />
            <span className={cn("truncate", !compactSearchOpen && "max-md:sr-only")}>
              <T>Bots &amp; Channels</T>
            </span>
            {pendingDecisionGateCount > 0 ? (
              <span className="ml-auto rounded-full bg-warning/20 px-1.5 py-0.5 font-mono text-3xs font-medium text-warning">
                {pendingDecisionGateCount}
              </span>
            ) : null}
          </SidebarMenuButton>
        </SidebarMenuItem>
        <SidebarMenuItem>
          <SidebarMenuButton
            data-settings-section="/settings/config-sync"
            onClick={() => openCoByteModal("sync", "settings")}
          >
            <FileJsonIcon className="size-4 shrink-0 text-(--sidebar-icon-color)" />
            <span className={cn("truncate", !compactSearchOpen && "max-md:sr-only")}>
              <T>Config Import &amp; Export</T>
            </span>
          </SidebarMenuButton>
        </SidebarMenuItem>
        <SidebarMenuItem>
          <SidebarMenuButton
            data-settings-section="/settings/import"
            onClick={() => openCoByteModal("import", "settings")}
          >
            <DownloadIcon className="size-4 shrink-0 text-(--sidebar-icon-color)" />
            <span className={cn("truncate", !compactSearchOpen && "max-md:sr-only")}>
              <T>Import Data to CoByte</T>
            </span>
          </SidebarMenuButton>
        </SidebarMenuItem>
      </SidebarMenu>
      <CoByteControlCenterModal host="settings" />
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
  const { pendingApprovalCount, pendingDecisionGateCount, activeNotification } =
    usePluginSlotState();
  const { summary, config } = useTokenOptimizerObservability(threadRef);
  return (
    <div
      data-cobyte-slot="statusBarItem"
      data-cobyte-thread-id={threadRef.threadId}
      className="mt-1.5 flex flex-col gap-1 px-1 text-2xs text-muted-foreground"
    >
      <PluginControlBusBridge />
      <TokenOptimizerWatchdogBanner threadRef={threadRef} summary={summary} />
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
            onClick={() => openCoByteModal("plugins", "chat", threadRef, threadRef.environmentId)}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-muted hover:text-foreground"
          >
            <ShieldCheckIcon className="size-3 text-success" />
            <span>
              <T>CoByte Guard</T>
            </span>
            {pendingApprovalCount > 0 ? (
              <span
                data-cobyte-pending-approvals={pendingApprovalCount}
                className="rounded-full bg-warning/20 px-1.5 py-0.5 font-mono text-3xs font-medium text-warning"
              >
                {pendingApprovalCount}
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
      <CoByteControlCenterModal host="chat" />
    </div>
  );
}
