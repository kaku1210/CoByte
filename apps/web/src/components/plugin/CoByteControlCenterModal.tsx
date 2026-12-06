import { useAtomValue } from "@effect/atom-react";
import { WS_METHODS, type ClientSettingsPatch, type EnvironmentId } from "@cobyte/contracts";
import {
  createEnvironmentRpcCommand,
  squashAtomCommandFailure,
} from "@cobyte/client-runtime/state/runtime";
import { AsyncResult } from "effect/reactivity";
import { T, useGT, Var } from "gt-react";
import {
  ActivityIcon,
  AlertTriangleIcon,
  BotIcon,
  CheckIcon,
  ClockIcon,
  DownloadIcon,
  GitBranchIcon,
  PuzzleIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { JsonNode } from "@cobyte/plugin-ui-renderer/protocol";

import { useNowSecond } from "~/hooks/useNowSecond";
import { isHostedByThisApp } from "../sidebar/useUpdateEverything";
import { isDesktopLocalConnectionTarget } from "../../connection/desktopLocal";
import { isLoopbackHostname } from "../../environments/primary/target";
import { useStableCallback } from "../../hooks/useStableCallback";
import { connectionAtomRuntime } from "../../connection/runtime";
import { useEnvironments } from "../../state/environments";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import { Dialog, DialogHeader, DialogPopup, DialogTitle } from "../ui/dialog";
import { BotsNapCatPanel } from "./BotsNapCatPanel";
import { LegacyMigrationPanel } from "./LegacyMigrationPanel";
import { PortableConfigSyncPanel } from "./PortableConfigSyncPanel";
import { RemoteControlPanel } from "./RemoteControlPanel";
import {
  PluginManagementSections,
  type ControlPlanePluginListItem,
  type ControlPlaneRegistryCatalogView,
} from "./PluginManagementSections";
import { PluginNodeRenderer } from "./PluginNodeRenderer";
import { PluginSandboxFrame } from "./PluginSandboxFrame";
import { TokenOptimizerXRayPanel } from "./TokenOptimizerXRayPanel";
import {
  closeCoByteModal,
  registerCoByteModalHost,
  setCoByteModalEnvironmentId,
  setCoByteModalTab,
  setPendingApprovalCount,
  usePluginSlotState,
  type CoByteModalHost,
} from "./PluginSlotStore";

const pluginsListCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "cobyte:plugins:list",
  tag: WS_METHODS.pluginsList,
});

const pluginsReloadCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "cobyte:plugins:reload",
  tag: WS_METHODS.pluginsReload,
});

const pluginsInvokeCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "cobyte:plugins:invoke",
  tag: WS_METHODS.pluginsInvoke,
});

type PluginListItem = ControlPlanePluginListItem;

interface ControlPlaneApprovalItem {
  readonly requestId: string;
  readonly kind: string;
  readonly pluginId: string;
  readonly riskLevel: string;
  readonly reasons: ReadonlyArray<string>;
  readonly summary: string;
  readonly diffPreview: {
    readonly before: unknown;
    readonly after: unknown;
  };
  readonly status: "pending" | "approved" | "rejected" | "expired";
  readonly createdAt: string;
  readonly createdAtMs?: number;
  readonly expiresAt: string;
  readonly expiresAtMs?: number;
  readonly resolvedAt?: string;
  readonly resolvedBy?: string;
  readonly resolutionNote?: string;
}

interface ControlPlaneStatePayload {
  readonly pluginConfigPath?: string;
  readonly pluginsDir?: string;
  readonly mtimeMs?: number;
  readonly activeRevision?: number;
  readonly plugins?: ReadonlyArray<PluginListItem>;
  readonly lastConfigDiagnostic?: {
    readonly filePath: string;
    readonly pluginId?: string;
    readonly message: string;
    readonly observedAt: string;
  };
  readonly lastReloadDiagnostic?: {
    readonly pluginId: string;
    readonly file: string;
    readonly line: number;
    readonly column: number;
    readonly message: string;
  };
  readonly approvals?: ReadonlyArray<ControlPlaneApprovalItem>;
  readonly restartRequiredPlugins?: ReadonlyArray<string>;
  readonly pendingCleanupCount?: number;
}

interface EgressStatusPayload {
  readonly policy?: { readonly mode?: string };
  readonly blockedCount?: number;
  readonly allowedCount?: number;
  readonly disclosures?: {
    readonly coverageScope: string;
    readonly verifiablePromise: string;
    readonly tierMatrix: string;
  };
}

interface EgressProofSummary {
  readonly liveAttribution?: { readonly verdict?: string };
  readonly detachedAllBlock?: {
    readonly verdict?: string;
    readonly probes?: ReadonlyArray<{ readonly name: string; readonly blocked: boolean }>;
  };
}

function buildEgressKpiNode(
  status: EgressStatusPayload | null,
  proof: EgressProofSummary | null,
): JsonNode {
  const proofVerdict =
    proof?.liveAttribution?.verdict === "pass" && proof?.detachedAllBlock?.verdict === "pass"
      ? "PASS"
      : proof
        ? "CHECK"
        : "IDLE";
  return {
    k: "cobyte-egress-overview",
    t: "Card",
    p: {
      titleI18n: "Egress Guard L1",
      kpiColumns: 4,
      kpi: [
        {
          labelI18n: "Mode",
          value: status?.policy?.mode ?? "audit-only",
          tone: "info",
        },
        {
          labelI18n: "Blocked",
          value: status?.blockedCount ?? 0,
          tone: (status?.blockedCount ?? 0) > 0 ? "warning" : "success",
        },
        {
          labelI18n: "Allowed",
          value: status?.allowedCount ?? 0,
          tone: "neutral",
        },
        {
          labelI18n: "EgressProof",
          value: proofVerdict,
          tone: proofVerdict === "PASS" ? "success" : "info",
        },
      ],
    },
  };
}

function isLoopbackUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl) return false;
  try {
    return isLoopbackHostname(new URL(rawUrl).hostname);
  } catch {
    return false;
  }
}

// Restrict browser setting persistence to desktop-hosted local targets or loopback web primaries,
// excluding remote secondary environments and remote web primary origins.
function isLocalApprovalTarget(
  environment: ReturnType<typeof useEnvironments>["environments"][number] | undefined,
): boolean {
  if (!environment) return false;
  if (isHostedByThisApp(environment)) return true;
  const target = environment.entry?.target;
  if (!target) return false;
  if (isDesktopLocalConnectionTarget(target)) return true;
  if (target._tag === "PrimaryConnectionTarget") {
    return isLoopbackUrl(target.httpBaseUrl) && isLoopbackUrl(target.wsBaseUrl);
  }
  return false;
}

function resolveApprovalExpiresAtMs(item: ControlPlaneApprovalItem): number | undefined {
  if (typeof item.expiresAtMs === "number" && Number.isFinite(item.expiresAtMs)) {
    return item.expiresAtMs;
  }
  const parsed = Date.parse(item.expiresAt);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function formatRemainingMmSs(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1_000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function formatApprovalTimestamp(iso: string | undefined): string | null {
  if (!iso) return null;
  return formatDateTimeTimestamp(iso, "locale") || iso;
}

async function persistClientSettingsPatchLazy(patch: ClientSettingsPatch): Promise<void> {
  const { persistClientSettingsPatch } = await import("../../hooks/useSettings");
  persistClientSettingsPatch(patch);
}

function PendingApprovalCountdown({ expiresAtMs }: { readonly expiresAtMs: number | undefined }) {
  const gt = useGT();
  const nowMs = useNowSecond();
  if (expiresAtMs === undefined || !Number.isFinite(expiresAtMs)) {
    return null;
  }
  const remainingMs = expiresAtMs - nowMs;
  const isExpired = remainingMs <= 0;
  const isWarning = !isExpired && remainingMs < 60_000;
  return (
    <span
      data-cobyte-approval-countdown="true"
      data-cobyte-approval-expired={isExpired ? "true" : "false"}
      className={
        isExpired
          ? "inline-flex items-center gap-1 rounded bg-error-surface px-1.5 py-0.5 font-mono text-3xs font-medium text-error"
          : isWarning
            ? "inline-flex items-center gap-1 rounded bg-warning/15 px-1.5 py-0.5 font-mono text-3xs font-medium text-warning"
            : "inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 font-mono text-3xs text-muted-foreground"
      }
    >
      <ClockIcon className="size-3" />
      {isExpired ? gt("Expired") : formatRemainingMmSs(remainingMs)}
    </span>
  );
}

function PendingApprovalCard({
  item,
  busy,
  onResolve,
}: {
  readonly item: ControlPlaneApprovalItem;
  readonly busy: boolean;
  readonly onResolve: (requestId: string, decision: "approve" | "reject") => Promise<void>;
}) {
  const nowMs = useNowSecond();
  const expiresAtMs = resolveApprovalExpiresAtMs(item);
  const isLocallyExpired = expiresAtMs !== undefined && expiresAtMs - nowMs <= 0;

  return (
    <div
      data-cobyte-approval-id={item.requestId}
      data-cobyte-approval-status={item.status}
      className="flex flex-col gap-1.5 rounded-md border border-warning/40 bg-background/80 p-2.5 text-xs"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="rounded bg-primary/15 px-1.5 py-0.5 font-mono text-3xs text-primary">
            {item.kind}
          </span>
          <span className="font-medium text-foreground">{item.summary}</span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <PendingApprovalCountdown expiresAtMs={expiresAtMs} />
          <span className="rounded bg-warning/15 px-1.5 py-0.5 font-mono text-3xs uppercase text-warning">
            {item.status}
          </span>
        </div>
      </div>
      <div className="font-mono text-2xs text-muted-foreground">
        {`${item.pluginId} · ${item.reasons.join(", ")}`}
      </div>
      <pre className="max-h-28 overflow-auto rounded bg-muted/40 p-2 font-mono text-3xs text-foreground">
        {JSON.stringify(item.diffPreview, null, 2)}
      </pre>
      <div className="flex items-center justify-end gap-2">
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={busy || isLocallyExpired}
          onClick={() => void onResolve(item.requestId, "reject")}
        >
          <T>Reject</T>
        </Button>
        <Button
          type="button"
          size="xs"
          variant="default"
          disabled={busy || isLocallyExpired}
          onClick={() => void onResolve(item.requestId, "approve")}
        >
          <CheckIcon className="size-3.5" />
          <T>Approve &amp; Apply</T>
        </Button>
      </div>
    </div>
  );
}

function ResolvedApprovalCard({ item }: { readonly item: ControlPlaneApprovalItem }) {
  const timestamp = formatApprovalTimestamp(item.resolvedAt ?? item.expiresAt ?? item.createdAt);
  const statusBadgeClass =
    item.status === "approved"
      ? "rounded bg-success/15 px-1.5 py-0.5 font-mono text-3xs uppercase text-success"
      : item.status === "expired"
        ? "rounded bg-warning/15 px-1.5 py-0.5 font-mono text-3xs uppercase text-warning"
        : "rounded bg-error-surface px-1.5 py-0.5 font-mono text-3xs uppercase text-error";

  return (
    <div
      data-cobyte-approval-id={item.requestId}
      data-cobyte-approval-status={item.status}
      className="flex flex-col gap-1 rounded-md border border-border bg-background/60 p-2.5 text-xs"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-3xs text-muted-foreground">
            {item.kind}
          </span>
          <span className="font-medium text-foreground">{item.summary}</span>
        </div>
        <span className={statusBadgeClass}>{item.status}</span>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-2xs text-muted-foreground">
        <span>{`${item.pluginId} · ${item.reasons.join(", ")}`}</span>
        {timestamp ? <span>{timestamp}</span> : null}
      </div>
      {item.resolvedBy ? (
        <div className="text-2xs text-muted-foreground">
          <T>
            Resolved by <Var>{item.resolvedBy}</Var>
          </T>
        </div>
      ) : null}
      {item.resolutionNote ? (
        <div
          data-cobyte-approval-note="true"
          className="rounded bg-muted/40 px-2 py-1 text-2xs text-muted-foreground"
        >
          {item.resolutionNote}
        </div>
      ) : null}
    </div>
  );
}

interface ControlPlaneSnapshot {
  readonly environmentId: EnvironmentId;
  readonly activeRevision: number | null;
  readonly configMtimeMs: number | undefined;
  readonly pluginConfigPath: string;
  readonly pluginsDir: string;
  readonly plugins: ReadonlyArray<PluginListItem>;
  readonly registryCatalog: ControlPlaneRegistryCatalogView | null;
  readonly restartRequiredPlugins: ReadonlyArray<string>;
  readonly pendingCleanupCount: number;
  readonly approvals: ReadonlyArray<ControlPlaneApprovalItem>;
  readonly configDiagnostic: ControlPlaneStatePayload["lastConfigDiagnostic"];
  readonly reloadDiagnostic: ControlPlaneStatePayload["lastReloadDiagnostic"];
  readonly egressStatus: EgressStatusPayload | null;
}

export function CoByteControlCenterModal({ host }: { readonly host: CoByteModalHost }) {
  const gt = useGT();
  const slotState = usePluginSlotState();
  const primaryEnvironmentId = useAtomValue(primaryEnvironmentIdAtom);
  const { environments } = useEnvironments();
  const connectedEnvironments = environments.filter((env) => env.connection.phase === "connected");
  const connectedEnvIds = new Set(connectedEnvironments.map((env) => env.environmentId));
  const pendingEnvWithWork = connectedEnvironments.find(
    (env) => (slotState.pendingApprovalCountsByEnv[env.environmentId] ?? 0) > 0,
  );
  const primaryHasPending =
    primaryEnvironmentId !== null &&
    (slotState.pendingApprovalCountsByEnv[primaryEnvironmentId] ?? 0) > 0;
  const environmentId: EnvironmentId | null = (() => {
    if (
      slotState.modalEnvironmentId &&
      (connectedEnvIds.size === 0 || connectedEnvIds.has(slotState.modalEnvironmentId))
    ) {
      return slotState.modalEnvironmentId;
    }
    if (!primaryHasPending && pendingEnvWithWork) {
      return pendingEnvWithWork.environmentId;
    }
    return primaryEnvironmentId ?? connectedEnvironments[0]?.environmentId ?? null;
  })();
  const selectedEnvironment = connectedEnvironments.find(
    (env) => env.environmentId === environmentId,
  );
  const isRemoteSelected =
    selectedEnvironment !== undefined && !isHostedByThisApp(selectedEnvironment);
  const runList = useAtomCommand(pluginsListCommand);
  const runReload = useAtomCommand(pluginsReloadCommand);
  const runInvoke = useAtomCommand(pluginsInvokeCommand);

  const refreshRequestRef = useRef(0);
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<ControlPlaneSnapshot | null>(null);
  const [editingPluginId, setEditingPluginId] = useState<string | null>(null);
  const [configDraft, setConfigDraft] = useState<string>("{}");
  const [egressProof, setEgressProof] = useState<EgressProofSummary | null>(null);
  const [showSandboxDemo, setShowSandboxDemo] = useState(false);
  const [sandboxReady, setSandboxReady] = useState(false);

  // Pair inventory and catalog atomically per environment so switching primary environments never mixes state.
  const activeSnapshot =
    environmentId !== null && snapshot?.environmentId === environmentId ? snapshot : null;
  const activeRevision = activeSnapshot?.activeRevision ?? null;
  const configMtimeMs = activeSnapshot?.configMtimeMs;
  const pluginConfigPath = activeSnapshot?.pluginConfigPath ?? "";
  const pluginsDir = activeSnapshot?.pluginsDir ?? "";
  const plugins = activeSnapshot?.plugins ?? [];
  const registryCatalog = activeSnapshot ? activeSnapshot.registryCatalog : undefined;
  const restartRequiredPlugins = activeSnapshot?.restartRequiredPlugins ?? [];
  const pendingCleanupCount = activeSnapshot?.pendingCleanupCount ?? 0;
  const approvals = activeSnapshot?.approvals ?? [];
  const configDiagnostic = activeSnapshot?.configDiagnostic;
  const reloadDiagnostic = activeSnapshot?.reloadDiagnostic;
  const egressStatus = activeSnapshot?.egressStatus ?? null;

  const xrayPlugin = plugins.find((item) => item.id === "official.context-xray");
  const disabledXray =
    xrayPlugin?.trust === "builtin" && xrayPlugin.status === "disabled" ? xrayPlugin : undefined;
  const xrayRelease = registryCatalog?.entries.find(
    (entry) => entry.id === "official.context-xray",
  );
  const canInstallXray =
    activeSnapshot !== null &&
    registryCatalog?.signatureVerified &&
    xrayRelease?.signatureVerified &&
    xrayRelease.compatible &&
    ((!xrayPlugin && !xrayRelease.installed) || xrayRelease.updateAvailable);
  const isVisible = slotState.modalOpen && slotState.modalHost === host;

  const requireEnvId = (): EnvironmentId | null => {
    if (!environmentId) {
      setErrorText(gt("No connected CoByte server environment."));
      return null;
    }
    return environmentId;
  };

  const refreshControlPlane = useStableCallback(
    async (
      envId: EnvironmentId,
      statePayload: Record<string, unknown> = {},
      reportError = true,
    ) => {
      const requestId = ++refreshRequestRef.current;
      let nextActiveRevision: number | null = null;
      let nextConfigMtimeMs: number | undefined = undefined;
      let nextPluginConfigPath = "";
      let nextPluginsDir = "";
      let nextPlugins: ReadonlyArray<PluginListItem> = [];
      let nextRestartRequiredPlugins: ReadonlyArray<string> = [];
      let nextPendingCleanupCount = 0;
      let nextConfigDiagnostic: ControlPlaneStatePayload["lastConfigDiagnostic"] = undefined;
      let nextReloadDiagnostic: ControlPlaneStatePayload["lastReloadDiagnostic"] = undefined;
      let nextApprovals: ReadonlyArray<ControlPlaneApprovalItem> = [];

      const cpRes = await runInvoke({
        environmentId: envId,
        input: { pluginId: "builtin.control-plane", method: "getState", payload: statePayload },
      });
      if (refreshRequestRef.current !== requestId) return;
      if (AsyncResult.isSuccess(cpRes) && cpRes.value.result) {
        const payload = cpRes.value.result as ControlPlaneStatePayload;
        nextActiveRevision = payload.activeRevision ?? cpRes.value.revision;
        nextConfigMtimeMs = payload.mtimeMs;
        nextPluginConfigPath = payload.pluginConfigPath ?? "";
        nextPluginsDir = payload.pluginsDir ?? "";
        nextPlugins = payload.plugins ?? [];
        nextRestartRequiredPlugins = payload.restartRequiredPlugins ?? [];
        nextPendingCleanupCount = payload.pendingCleanupCount ?? 0;
        nextConfigDiagnostic = payload.lastConfigDiagnostic;
        nextReloadDiagnostic = payload.lastReloadDiagnostic;
        nextApprovals = payload.approvals ?? [];
      } else {
        const listRes = await runList({ environmentId: envId, input: {} });
        if (refreshRequestRef.current !== requestId) return;
        if (AsyncResult.isSuccess(listRes)) {
          nextActiveRevision = listRes.value.activeRevision;
          nextPlugins = listRes.value.plugins as ReadonlyArray<PluginListItem>;
        } else if (reportError) {
          setErrorText(gt("Failed to load CoByte plugin registry."));
        }
      }

      const catalogRes = await runInvoke({
        environmentId: envId,
        input: { pluginId: "builtin.control-plane", method: "getRegistryCatalog", payload: {} },
      });
      if (refreshRequestRef.current !== requestId) return;
      const nextRegistryCatalog =
        AsyncResult.isSuccess(catalogRes) &&
        catalogRes.value.result &&
        typeof catalogRes.value.result === "object" &&
        Array.isArray((catalogRes.value.result as { entries?: unknown }).entries)
          ? (catalogRes.value.result as ControlPlaneRegistryCatalogView)
          : null;

      const egressRes = await runInvoke({
        environmentId: envId,
        input: { pluginId: "builtin.egress-guard", method: "status", payload: {} },
      });
      if (refreshRequestRef.current !== requestId) return;
      const nextEgressStatus =
        AsyncResult.isSuccess(egressRes) && egressRes.value.result
          ? (egressRes.value.result as EgressStatusPayload)
          : null;

      setSnapshot({
        environmentId: envId,
        activeRevision: nextActiveRevision,
        configMtimeMs: nextConfigMtimeMs,
        pluginConfigPath: nextPluginConfigPath,
        pluginsDir: nextPluginsDir,
        plugins: nextPlugins,
        registryCatalog: nextRegistryCatalog,
        restartRequiredPlugins: nextRestartRequiredPlugins,
        pendingCleanupCount: nextPendingCleanupCount,
        approvals: nextApprovals,
        configDiagnostic: nextConfigDiagnostic,
        reloadDiagnostic: nextReloadDiagnostic,
        egressStatus: nextEgressStatus,
      });
      setPendingApprovalCount(nextApprovals.filter((a) => a.status === "pending").length, envId);
    },
  );

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- tracks mounted modal hosts so AI commands target a live host and unmount clears stale open state
  useEffect(() => registerCoByteModalHost(host), [host]);

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- fetches live CoByte control-plane state from the server when the modal opens or config/approval revisions advance
  useEffect(() => {
    if (!isVisible || !environmentId) return;
    const rev = slotState.configRevision;
    const approvalsRev = slotState.approvalsRevision;
    void refreshControlPlane(environmentId, { rev, approvalsRev }, false);
    return () => {
      refreshRequestRef.current += 1;
    };
  }, [
    isVisible,
    environmentId,
    refreshControlPlane,
    slotState.configRevision,
    slotState.approvalsRevision,
  ]);

  const handleLoadPlugins = async () => {
    const envId = requireEnvId();
    if (!envId) return;
    setBusy(true);
    setErrorText(null);
    await refreshControlPlane(envId);
    setBusy(false);
  };

  const handleReloadPlugins = async () => {
    const envId = requireEnvId();
    if (!envId) return;
    setBusy(true);
    setErrorText(null);
    const res = await runReload({ environmentId: envId, input: {} });
    if (AsyncResult.isSuccess(res)) {
      await refreshControlPlane(envId);
    } else {
      setErrorText(gt("Plugin reload failed."));
    }
    setBusy(false);
  };

  const changePluginEnabled = async (
    pluginId: string,
    enabled: boolean,
    transportPluginId?: string,
  ) => {
    const envId = requireEnvId();
    if (!envId) throw new Error(gt("No connected CoByte server environment."));
    const invoke = async (
      method: string,
      payload: { pluginId?: string; enabled?: boolean; expectedMtimeMs?: number },
    ) => {
      const response = await runInvoke({
        environmentId: envId,
        input: { pluginId: "builtin.control-plane", method, payload },
      });
      if (AsyncResult.isFailure(response)) throw squashAtomCommandFailure(response);
      if (!AsyncResult.isSuccess(response))
        throw new Error(gt("Failed to update plugin enabled state."));
      return response.value.result;
    };
    let expectedMtimeMs = configMtimeMs;
    if (enabled && transportPluginId) {
      const transport = plugins.find((p) => p.id === transportPluginId);
      if (transport?.status !== "active" || transport.trust !== "builtin") {
        if (transport?.trust === "builtin" && transport.status === "disabled") {
          await invoke("setEnabled", { pluginId: transportPluginId, enabled: true });
        } else {
          await invoke("installCatalogPlugin", { pluginId: transportPluginId });
        }
        const state = await invoke("getState", {});
        expectedMtimeMs = (state as { mtimeMs: number }).mtimeMs;
      }
    }
    await invoke("setEnabled", {
      pluginId,
      enabled,
      ...(expectedMtimeMs !== undefined ? { expectedMtimeMs } : {}),
    });
  };

  const handleTogglePlugin = async (plugin: PluginListItem) => {
    if (!environmentId) return;
    setBusy(true);
    setErrorText(null);
    try {
      await changePluginEnabled(
        plugin.id,
        !(plugin.enabled ?? plugin.status === "active"),
        plugin.transportPluginId,
      );
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : String(error));
    }
    await refreshControlPlane(environmentId);
    setBusy(false);
  };

  const handleOpenConfigEditor = (plugin: PluginListItem) => {
    if (editingPluginId === plugin.id) {
      setEditingPluginId(null);
      return;
    }
    setEditingPluginId(plugin.id);
    setConfigDraft(JSON.stringify(plugin.config ?? {}, null, 2));
  };

  const handleSavePluginConfig = async (pluginId: string) => {
    const envId = requireEnvId();
    if (!envId) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(configDraft);
    } catch {
      setErrorText(gt("Invalid JSON in plugin config editor."));
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      setErrorText(gt("Plugin config must be a JSON object."));
      return;
    }
    setBusy(true);
    setErrorText(null);
    const res = await runInvoke({
      environmentId: envId,
      input: {
        pluginId: "builtin.control-plane",
        method: "patchConfig",
        payload: {
          pluginId,
          patch: parsed,
          ...(configMtimeMs !== undefined ? { expectedMtimeMs: configMtimeMs } : {}),
        },
      },
    });
    if (AsyncResult.isSuccess(res)) {
      setEditingPluginId(null);
    } else {
      setErrorText(gt("Failed to save plugin config (validation or concurrent edit conflict)."));
    }
    await refreshControlPlane(envId);
    setBusy(false);
  };

  const handleResolveApproval = async (requestId: string, decision: "approve" | "reject") => {
    const envId = requireEnvId();
    if (!envId) return;
    setBusy(true);
    setErrorText(null);
    const res = await runInvoke({
      environmentId: envId,
      input: {
        pluginId: "builtin.control-plane",
        method: "resolveApproval",
        payload: { requestId, decision },
      },
    });
    if (!AsyncResult.isSuccess(res)) {
      setErrorText(gt("Failed to resolve approval request."));
    } else if (decision === "approve" && isLocalApprovalTarget(selectedEnvironment)) {
      const resolution = res.value.result as
        | {
            readonly request?: {
              readonly kind?: string | undefined;
              readonly status?: string | undefined;
            };
            readonly hostResult?: {
              readonly clientSettingsPatch?: Readonly<Record<string, unknown>> | undefined;
            };
          }
        | undefined;
      const clientSettingsPatch = resolution?.hostResult?.clientSettingsPatch;
      if (
        resolution?.request?.status === "approved" &&
        resolution?.request?.kind === "config-sync" &&
        clientSettingsPatch &&
        typeof clientSettingsPatch === "object" &&
        !Array.isArray(clientSettingsPatch) &&
        Object.keys(clientSettingsPatch).length > 0
      ) {
        await persistClientSettingsPatchLazy(clientSettingsPatch as ClientSettingsPatch);
      }
    }
    await refreshControlPlane(envId);
    setBusy(false);
  };

  const handleInstallPlugin = async (pluginId: string) => {
    const envId = requireEnvId();
    if (!envId) return;
    setBusy(true);
    setErrorText(null);
    const res = await runInvoke({
      environmentId: envId,
      input: {
        pluginId: "builtin.control-plane",
        method: "installCatalogPlugin",
        payload: { pluginId },
      },
    });
    if (!AsyncResult.isSuccess(res)) {
      setErrorText(gt("Failed to install plugin."));
    }
    await refreshControlPlane(envId);
    setBusy(false);
  };

  const handleRevertBundled = async (pluginId: string) => {
    const envId = requireEnvId();
    if (!envId) return;
    setBusy(true);
    setErrorText(null);
    const res = await runInvoke({
      environmentId: envId,
      input: {
        pluginId: "builtin.control-plane",
        method: "revertBundled",
        payload: { pluginId },
      },
    });
    if (!AsyncResult.isSuccess(res)) {
      setErrorText(gt("Failed to revert plugin to its bundled version."));
    }
    await refreshControlPlane(envId);
    setBusy(false);
  };

  const handleUninstallPlugin = async (pluginId: string, deleteData: boolean) => {
    const envId = requireEnvId();
    if (!envId) return;
    setBusy(true);
    setErrorText(null);
    const res = await runInvoke({
      environmentId: envId,
      input: {
        pluginId: "builtin.control-plane",
        method: "uninstallPlugin",
        payload: { pluginId, deleteData },
      },
    });
    if (!AsyncResult.isSuccess(res)) {
      setErrorText(gt("Failed to uninstall plugin."));
    }
    await refreshControlPlane(envId);
    setBusy(false);
  };

  const handleRestartApp = () => {
    if (!isRemoteSelected && window.desktopBridge?.relaunchApp) {
      void window.desktopBridge.relaunchApp("plugin-restart-required");
      return;
    }
    setErrorText(gt("Restart the CoByte server or desktop app to apply pending plugin changes."));
  };

  const handleRunEgressProof = async () => {
    const envId = requireEnvId();
    if (!envId) return;
    setBusy(true);
    setErrorText(null);
    const res = await runInvoke({
      environmentId: envId,
      input: { pluginId: "builtin.egress-guard", method: "runProof", payload: {} },
    });
    if (AsyncResult.isSuccess(res) && res.value.result) {
      setEgressProof(res.value.result as EgressProofSummary);
    } else {
      setErrorText(gt("Failed to execute dual-segment EgressProof."));
    }
    setBusy(false);
  };

  const pendingApprovals = approvals.filter((item) => item.status === "pending");
  const historyApprovals = approvals.filter((item) => item.status !== "pending");

  return (
    <Dialog
      open={isVisible}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) closeCoByteModal();
      }}
    >
      <DialogPopup
        data-cobyte-control-center="true"
        data-cobyte-modal-host={host}
        className="max-h-[85dvh] overflow-hidden sm:max-w-3xl"
      >
        <DialogHeader>
          <DialogTitle>
            <span className="flex items-center gap-2 pr-8">
              <ShieldCheckIcon className="size-4 shrink-0 text-primary" />
              <T>CoByte Plugins &amp; Data Importer</T>
            </span>
          </DialogTitle>
        </DialogHeader>

        {connectedEnvironments.length > 1 || isRemoteSelected ? (
          <div
            data-cobyte-control-center-environments="true"
            className="flex shrink-0 flex-wrap items-center gap-1.5 border-t border-border bg-muted/20 px-6 py-1.5 text-2xs"
          >
            <span className="font-medium text-muted-foreground">{gt("Environment")}</span>
            {connectedEnvironments.map((env) => {
              const isActive = env.environmentId === environmentId;
              const pendingForEnv = slotState.pendingApprovalCountsByEnv[env.environmentId] ?? 0;
              const envLabel = env.label || env.environmentId;
              return (
                <Button
                  key={env.environmentId}
                  type="button"
                  size="xs"
                  variant={isActive ? "secondary" : "ghost"}
                  data-cobyte-env-option={env.environmentId}
                  onClick={() => setCoByteModalEnvironmentId(env.environmentId)}
                >
                  <span>{envLabel}</span>
                  <span className="rounded bg-muted px-1 py-0.25 font-mono text-3xs text-muted-foreground">
                    {isHostedByThisApp(env) ? gt("Local") : gt("Remote")}
                  </span>
                  {pendingForEnv > 0 ? (
                    <span
                      data-cobyte-env-pending={pendingForEnv}
                      className="rounded-full bg-warning/20 px-1.5 font-mono text-3xs font-medium text-warning"
                    >
                      {pendingForEnv}
                    </span>
                  ) : null}
                </Button>
              );
            })}
          </div>
        ) : null}

        <div className="flex shrink-0 items-center gap-2 border-y border-border bg-muted/30 px-6 py-2">
          <Button
            type="button"
            size="xs"
            variant={slotState.modalTab === "plugins" ? "default" : "ghost"}
            onClick={() => setCoByteModalTab("plugins")}
          >
            <PuzzleIcon className="size-3.5" />
            <T>Plugins &amp; Egress Guard</T>
            {pendingApprovals.length > 0 ? (
              <span className="ml-1 rounded-full bg-warning/20 px-1.5 font-mono text-3xs text-warning">
                {pendingApprovals.length}
              </span>
            ) : null}
          </Button>
          <Button
            type="button"
            size="xs"
            variant={slotState.modalTab === "xray" ? "default" : "ghost"}
            onClick={() => setCoByteModalTab("xray")}
          >
            <ActivityIcon className="size-3.5" />
            <T>Context X-Ray</T>
          </Button>
          <Button
            type="button"
            size="xs"
            variant={slotState.modalTab === "bots" ? "default" : "ghost"}
            onClick={() => setCoByteModalTab("bots")}
          >
            <BotIcon className="size-3.5" />
            <T>Bots &amp; Channels</T>
            {slotState.pendingDecisionGateCount > 0 ? (
              <span className="ml-1 rounded-full bg-warning/20 px-1.5 font-mono text-3xs text-warning">
                {slotState.pendingDecisionGateCount}
              </span>
            ) : null}
          </Button>
          <Button
            type="button"
            size="xs"
            variant={slotState.modalTab === "sync" ? "default" : "ghost"}
            onClick={() => setCoByteModalTab("sync")}
          >
            <GitBranchIcon className="size-3.5" />
            <T>Config Sync</T>
          </Button>
          <Button
            type="button"
            size="xs"
            variant={slotState.modalTab === "import" ? "default" : "ghost"}
            onClick={() => setCoByteModalTab("import")}
          >
            <DownloadIcon className="size-3.5" />
            <T>Import into CoByte</T>
          </Button>
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
          {errorText ? (
            <div className="rounded-md border border-error/30 bg-error-surface px-3 py-2 text-xs text-error">
              {errorText}
            </div>
          ) : null}

          {slotState.modalTab === "plugins" ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-col gap-0.5 text-xs text-muted-foreground">
                  <span>
                    <T>
                      Active revision: <Var>{activeRevision ?? "-"}</Var>
                    </T>
                  </span>
                  {pluginConfigPath ? (
                    <span className="font-mono text-2xs">{pluginConfigPath}</span>
                  ) : null}
                  {pluginsDir ? <span className="font-mono text-2xs">{pluginsDir}</span> : null}
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void handleLoadPlugins()}
                  >
                    <RefreshCwIcon className="size-3.5" />
                    <T>Refresh Registry</T>
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void handleReloadPlugins()}
                  >
                    <T>Hot Reload</T>
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="default"
                    disabled={busy}
                    onClick={() => void handleRunEgressProof()}
                  >
                    <T>Run EgressProof</T>
                  </Button>
                </div>
              </div>

              {configDiagnostic || reloadDiagnostic ? (
                <section className="flex flex-col gap-1.5 rounded-lg border border-warning/40 bg-warning/10 p-3 text-xs">
                  <div className="flex items-center gap-1.5 font-medium text-warning">
                    <AlertTriangleIcon className="size-3.5" />
                    <T>Hot-Reload Diagnostic (Previous Valid State Kept)</T>
                  </div>
                  {configDiagnostic ? (
                    <div className="font-mono text-2xs text-foreground">
                      {`${configDiagnostic.pluginId ?? "plugins.yml"}: ${configDiagnostic.message}`}
                    </div>
                  ) : null}
                  {reloadDiagnostic ? (
                    <div className="font-mono text-2xs text-foreground">
                      {`${reloadDiagnostic.pluginId} (${reloadDiagnostic.file}:${reloadDiagnostic.line}:${reloadDiagnostic.column}): ${reloadDiagnostic.message}`}
                    </div>
                  ) : null}
                </section>
              ) : null}

              {approvals.length > 0 ? (
                <section
                  data-cobyte-approvals-section="true"
                  className={
                    pendingApprovals.length > 0
                      ? "flex flex-col gap-3 rounded-lg border border-warning/40 bg-muted/20 p-3"
                      : "flex flex-col gap-3 rounded-lg border border-border bg-muted/20 p-3"
                  }
                >
                  <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                    <ShieldAlertIcon
                      className={
                        pendingApprovals.length > 0
                          ? "size-4 text-warning"
                          : "size-4 text-muted-foreground"
                      }
                    />
                    <T>
                      Privileged Permission Approvals (<Var>{pendingApprovals.length}</Var> pending)
                    </T>
                  </div>
                  {pendingApprovals.length > 0 ? (
                    <div data-cobyte-pending-approvals-list="true" className="flex flex-col gap-2">
                      {pendingApprovals.map((item) => (
                        <PendingApprovalCard
                          key={item.requestId}
                          item={item}
                          busy={busy}
                          onResolve={handleResolveApproval}
                        />
                      ))}
                    </div>
                  ) : null}
                  {historyApprovals.length > 0 ? (
                    <div data-cobyte-resolved-approvals-list="true" className="flex flex-col gap-2">
                      <div className="text-2xs font-medium text-muted-foreground">
                        <T>Recent Expired &amp; Resolved Approvals</T>
                      </div>
                      {historyApprovals.map((item) => (
                        <ResolvedApprovalCard key={item.requestId} item={item} />
                      ))}
                    </div>
                  ) : null}
                </section>
              ) : null}

              <PluginNodeRenderer node={buildEgressKpiNode(egressStatus, egressProof)} />

              {egressStatus?.disclosures ? (
                <section className="flex flex-col gap-1.5 rounded-lg border border-border bg-muted/20 p-3 text-xs text-muted-foreground">
                  <div className="font-medium text-foreground">
                    <T>Egress Security Boundaries (Honest Disclosures)</T>
                  </div>
                  <p>{egressStatus.disclosures.coverageScope}</p>
                  <p>{egressStatus.disclosures.verifiablePromise}</p>
                  <p>{egressStatus.disclosures.tierMatrix}</p>
                </section>
              ) : null}

              <PluginManagementSections
                plugins={plugins}
                registryCatalog={registryCatalog ?? null}
                restartRequiredPlugins={restartRequiredPlugins}
                pendingCleanupCount={pendingCleanupCount}
                busy={busy}
                editingPluginId={editingPluginId}
                configDraft={configDraft}
                onConfigDraftChange={setConfigDraft}
                onCancelEditConfig={() => setEditingPluginId(null)}
                onSaveConfig={(pluginId) => void handleSavePluginConfig(pluginId)}
                onTogglePlugin={(plugin) => void handleTogglePlugin(plugin)}
                onOpenConfigEditor={handleOpenConfigEditor}
                onInstallPlugin={(pluginId) => void handleInstallPlugin(pluginId)}
                onRevertBundled={(pluginId) => void handleRevertBundled(pluginId)}
                onUninstallPlugin={(pluginId, deleteData) =>
                  void handleUninstallPlugin(pluginId, deleteData)
                }
                onRestartApp={handleRestartApp}
              />
              {isVisible && window.desktopBridge ? <RemoteControlPanel /> : null}

              <section className="flex flex-col gap-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-foreground">
                    <T>Track-2 Sandbox Frame Self-Check</T>
                  </span>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => setShowSandboxDemo((prev) => !prev)}
                  >
                    {showSandboxDemo ? gt("Hide Sandbox Preview") : gt("Test Sandbox Frame")}
                  </Button>
                </div>
                {showSandboxDemo ? (
                  <div className="flex flex-col gap-1.5">
                    <span className="text-xs text-muted-foreground">
                      <T>
                        Handshake status: <Var>{sandboxReady ? "nonce-verified" : "waiting"}</Var>
                      </T>
                    </span>
                    <PluginSandboxFrame
                      pluginId="builtin.sandbox-selfcheck"
                      title={gt("CoByte Sandbox Self-Check")}
                      html="<div style='font-family:sans-serif;padding:12px;font-size:12px;'>Track-2 opaque origin sandbox active (allow-scripts only, no allow-forms).</div>"
                      onMessage={(envelope) => {
                        if (envelope.type === "ready") setSandboxReady(true);
                      }}
                    />
                  </div>
                ) : null}
              </section>
            </>
          ) : slotState.modalTab === "xray" ? (
            xrayPlugin?.trust === "builtin" && xrayPlugin.status === "active" ? (
              <TokenOptimizerXRayPanel
                environmentId={environmentId}
                configMtimeMs={configMtimeMs}
                onConfigSaved={() => {
                  if (environmentId) {
                    void refreshControlPlane(environmentId);
                  }
                }}
              />
            ) : disabledXray || canInstallXray ? (
              <Button
                variant="outline"
                disabled={busy || !environmentId}
                onClick={() =>
                  void (disabledXray
                    ? handleTogglePlugin(disabledXray)
                    : handleInstallPlugin("official.context-xray"))
                }
              >
                {disabledXray
                  ? gt("Enable {name}", { name: "Context X-Ray" })
                  : gt("Install {name}", { name: "Context X-Ray" })}
              </Button>
            ) : (
              <p className="text-xs text-muted-foreground">
                {registryCatalog === undefined && !xrayPlugin && environmentId
                  ? gt("Loading…")
                  : xrayPlugin
                    ? gt(
                        "Context X-Ray is installed but unavailable. Check its status in Plugins & Egress Guard.",
                      )
                    : gt("No verified compatible release of Context X-Ray is available.")}
              </p>
            )
          ) : slotState.modalTab === "bots" ? (
            <BotsNapCatPanel
              plugins={plugins}
              onChangeEnabled={changePluginEnabled}
              environmentId={environmentId}
              configMtimeMs={configMtimeMs}
              onConfigSaved={() => {
                if (environmentId) {
                  void refreshControlPlane(environmentId);
                }
              }}
            />
          ) : slotState.modalTab === "sync" ? (
            <PortableConfigSyncPanel
              environmentId={environmentId}
              active={isVisible && slotState.modalTab === "sync"}
              onNavigateToProviders={() => {
                closeCoByteModal();
                window.location.hash = "";
                window.history.pushState({}, "", "/settings/providers");
                window.dispatchEvent(new PopStateEvent("popstate"));
              }}
              onImported={() => {
                if (environmentId) {
                  void refreshControlPlane(environmentId);
                }
              }}
            />
          ) : (
            <LegacyMigrationPanel
              environmentId={environmentId}
              active={isVisible && slotState.modalTab === "import"}
              mode="panel"
            />
          )}
        </div>
      </DialogPopup>
    </Dialog>
  );
}
