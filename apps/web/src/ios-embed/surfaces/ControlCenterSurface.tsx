/* oxlint-disable cobyte/no-untranslated-copy -- Standalone iOS WebCore embed bundle ships self-contained English copy without mutating desktop GT catalogs. */
import { useEffect, useState, type Dispatch, type SetStateAction } from "react";
import { Check, Clock, Cpu, Play, RefreshCw, Shield, Sliders, X } from "lucide-react";
import type { CobyteIosBridge } from "../bridge";
import type { WorkbenchPeekSummary } from "../components/PeekStrip";
import type { WorkbenchContextState } from "../protocol";
import {
  EmptyState,
  ErrorBanner,
  PillBadge,
  SectionTitle,
  SegmentedTabs,
  ToggleSwitch,
  TouchButton,
  type BadgeTone,
} from "../components/UiPrimitives";

interface ControlPlanePluginItem {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly status: "active" | "degraded" | "disabled";
  readonly enabled: boolean;
  readonly trust: string;
  readonly execution: string;
  readonly description?: string | undefined;
  readonly config: Readonly<Record<string, unknown>>;
}

interface HostApprovalItem {
  readonly requestId: string;
  readonly kind: string;
  readonly pluginId?: string | undefined;
  readonly riskLevel?: string | undefined;
  readonly reasons?: ReadonlyArray<string> | undefined;
  readonly summary?: string | undefined;
  readonly diffPreview?: string | undefined;
  readonly status: string;
  readonly expiresAt?: string | undefined;
}

interface ControlPlaneSnapshot {
  readonly activeRevision: number;
  readonly mtimeMs?: number | undefined;
  readonly plugins: ReadonlyArray<ControlPlanePluginItem>;
  readonly egressPolicy?:
    | {
        readonly mode?: string | undefined;
        readonly allowlist?: ReadonlyArray<string> | undefined;
        readonly denylist?: ReadonlyArray<string> | undefined;
      }
    | undefined;
  readonly approvals?: ReadonlyArray<HostApprovalItem> | undefined;
}

interface ScheduledTaskItem {
  readonly id: string;
  readonly title: string;
  readonly enabled: boolean;
  readonly nextRunAt?: string | null | undefined;
  readonly schedule?: { readonly type?: string | undefined } | undefined;
}

type ControlSection = "plugins" | "approvals" | "bots" | "egress" | "xray" | "tasks";

const SECRET_KEY_PATTERN = /(?:api[_-]?key|token|secret|password|private[_-]?key)/iu;

function containsPotentialPlaintextSecret(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(containsPotentialPlaintextSecret);
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (
      SECRET_KEY_PATTERN.test(key) &&
      typeof entry === "string" &&
      entry.trim().length > 0 &&
      !entry.startsWith("secret:") &&
      !entry.startsWith("$ref:")
    ) {
      return true;
    }
    if (containsPotentialPlaintextSecret(entry)) return true;
  }
  return false;
}

function pluginStatusTone(status: string): BadgeTone {
  if (status === "active") return "success";
  if (status === "degraded") return "warning";
  return "neutral";
}

export function ControlCenterSurface({
  bridge,
  context,
  onUpdatePeek,
}: {
  readonly bridge: CobyteIosBridge;
  readonly context: WorkbenchContextState;
  readonly onUpdatePeek: Dispatch<SetStateAction<WorkbenchPeekSummary>>;
}) {
  const [section, setSection] = useState<ControlSection>("plugins");
  const [snapshot, setSnapshot] = useState<ControlPlaneSnapshot | null>(null);
  const [approvals, setApprovals] = useState<ReadonlyArray<HostApprovalItem>>([]);
  const [botsState, setBotsState] = useState<unknown>(null);
  const [egressStatus, setEgressStatus] = useState<unknown>(null);
  const [xrayState, setXrayState] = useState<unknown>(null);
  const [tasks, setTasks] = useState<ReadonlyArray<ScheduledTaskItem>>([]);

  const [expandedPluginId, setExpandedPluginId] = useState<string | null>(null);
  const [configDraft, setConfigDraft] = useState("");
  const [loading, setLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const syncMetrics = (
    nextSnap: ControlPlaneSnapshot | null,
    nextApprovals: ReadonlyArray<HostApprovalItem>,
  ) => {
    const activePluginsCount = (nextSnap?.plugins ?? []).filter((p) => p.enabled).length;
    const pendingApprovalsCount = nextApprovals.filter((a) => a.status === "pending").length;
    onUpdatePeek((prev) => ({
      ...prev,
      activePluginsCount,
      pendingApprovalsCount,
    }));
  };

  const refreshCore = async () => {
    setLoading(true);
    setError(null);
    try {
      const [planeRes, approvalsRes] = await Promise.all([
        bridge.rpcCall<ControlPlaneSnapshot>("plugins.list"),
        bridge.rpcCall<ReadonlyArray<HostApprovalItem>>("plugins.approvals.list").catch(() => null),
      ]);
      setSnapshot(planeRes);
      const nextApprovals = Array.isArray(approvalsRes)
        ? approvalsRes
        : (planeRes?.approvals ?? []);
      setApprovals(nextApprovals);
      syncMetrics(planeRes, nextApprovals);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const loadSubSection = async (target: ControlSection) => {
    setError(null);
    if (target === "bots") {
      try {
        const res = await bridge.rpcCall("plugins.invoke", {
          pluginId: "builtin.bots-core",
          method: "getState",
          payload: {},
        });
        setBotsState(res);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
      return;
    }
    if (target === "egress") {
      try {
        const res = await bridge.rpcCall("plugins.invoke", {
          pluginId: "builtin.egress-guard",
          method: "status",
          payload: {},
        });
        setEgressStatus(res);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
      return;
    }
    if (target === "xray") {
      try {
        const res = await bridge.rpcCall("plugins.invoke", {
          pluginId: "builtin.token-optimizer",
          method: context.threadId ? "threadSummary" : "status",
          payload: context.threadId ? { threadId: context.threadId } : {},
        });
        setXrayState(res);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
      return;
    }
    if (target === "tasks") {
      try {
        const res = await bridge.rpcCall<{
          readonly tasks?: ReadonlyArray<ScheduledTaskItem>;
        }>("scheduledTasks.list", context.projectId ? { projectId: context.projectId } : {});
        setTasks(Array.isArray(res?.tasks) ? res.tasks : Array.isArray(res) ? res : []);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    }
  };

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- Loads initial plugin control plane and approval queue from host gateway over the iOS bridge.
  useEffect(() => {
    if (!context.isOnline) return;
    let cancelled = false;
    void (async () => {
      try {
        const [planeRes, approvalsRes] = await Promise.all([
          bridge.rpcCall<ControlPlaneSnapshot>("plugins.list"),
          bridge
            .rpcCall<ReadonlyArray<HostApprovalItem>>("plugins.approvals.list")
            .catch(() => null),
        ]);
        if (cancelled) return;
        setSnapshot(planeRes);
        const nextApprovals = Array.isArray(approvalsRes)
          ? approvalsRes
          : (planeRes?.approvals ?? []);
        setApprovals(nextApprovals);
        onUpdatePeek((prev) => ({
          ...prev,
          activePluginsCount: (planeRes?.plugins ?? []).filter((p) => p.enabled).length,
          pendingApprovalsCount: nextApprovals.filter((a) => a.status === "pending").length,
        }));
        setError(null);
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [bridge, context.isOnline, onUpdatePeek]);

  const handleTogglePlugin = async (plugin: ControlPlanePluginItem, enabled: boolean) => {
    setBusyKey(`toggle:${plugin.id}`);
    setError(null);
    setNotice(null);
    try {
      await bridge.rpcCall("plugins.invoke", {
        pluginId: "builtin.control-plane",
        method: "setEnabled",
        payload: {
          pluginId: plugin.id,
          enabled,
          ...(snapshot?.mtimeMs !== undefined ? { expectedMtimeMs: snapshot.mtimeMs } : {}),
        },
      });
      setNotice(`${plugin.name} ${enabled ? "enabled" : "disabled"}.`);
      await refreshCore();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  const handlePatchConfig = async (plugin: ControlPlanePluginItem) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(configDraft);
    } catch {
      setError("Config patch must be valid JSON.");
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      setError("Config patch must be a JSON object.");
      return;
    }
    if (containsPotentialPlaintextSecret(parsed)) {
      setError("Plaintext secrets are forbidden in plugin config. Use secret references instead.");
      return;
    }
    setBusyKey(`patch:${plugin.id}`);
    setError(null);
    setNotice(null);
    try {
      await bridge.rpcCall("plugins.invoke", {
        pluginId: "builtin.control-plane",
        method: "patchConfig",
        payload: {
          pluginId: plugin.id,
          patch: parsed,
          ...(snapshot?.mtimeMs !== undefined ? { expectedMtimeMs: snapshot.mtimeMs } : {}),
        },
      });
      setNotice(`Patched config for ${plugin.name}.`);
      setExpandedPluginId(null);
      await refreshCore();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  const handleReloadPlugins = async () => {
    setBusyKey("reload");
    setError(null);
    setNotice(null);
    try {
      await bridge.rpcCall("plugins.reload");
      setNotice("Hot-reloaded plugins from plugins.yml.");
      await refreshCore();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  const handleApproval = async (requestId: string, decision: "approve" | "reject") => {
    setBusyKey(`approval:${requestId}`);
    setError(null);
    setNotice(null);
    try {
      await bridge.gatewayOp("host.approval.respond", { requestId, decision });
      setNotice(`Approval ${decision === "approve" ? "approved" : "rejected"}.`);
      await refreshCore();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  const handleTaskToggle = async (task: ScheduledTaskItem, enabled: boolean) => {
    setBusyKey(`task:${task.id}`);
    setError(null);
    try {
      await bridge.rpcCall("scheduledTasks.setEnabled", {
        scheduledTaskId: task.id,
        enabled,
      });
      setNotice(`${task.title} ${enabled ? "enabled" : "paused"}.`);
      await loadSubSection("tasks");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  const handleTaskRunNow = async (task: ScheduledTaskItem) => {
    setBusyKey(`task-run:${task.id}`);
    setError(null);
    try {
      await bridge.rpcCall("scheduledTasks.runNow", { taskId: task.id });
      setNotice(`Started scheduled task "${task.title}".`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  const pendingApprovals = approvals.filter((item) => item.status === "pending");
  const botChannelPlugins = (snapshot?.plugins ?? []).filter(
    (plugin) =>
      plugin.id.includes("channel-") || plugin.id.includes("bots") || plugin.id.includes("napcat"),
  );

  return (
    <div className="flex flex-col gap-3 p-3.5 pb-10">
      <div className="flex items-center justify-between gap-2">
        <SegmentedTabs
          items={[
            { id: "plugins", label: "Plugins", badge: snapshot?.plugins.length },
            { id: "approvals", label: "Approvals", badge: pendingApprovals.length },
            { id: "bots", label: "Bots" },
            { id: "egress", label: "Egress" },
            { id: "xray", label: "X-Ray" },
            { id: "tasks", label: "Tasks" },
          ]}
          active={section}
          onChange={(next) => {
            setSection(next);
            if (next !== "plugins" && next !== "approvals") {
              void loadSubSection(next);
            }
          }}
        />
        <TouchButton
          variant="secondary"
          ariaLabel="Refresh control center"
          disabled={loading}
          onClick={() => {
            void refreshCore();
            if (section !== "plugins" && section !== "approvals") {
              void loadSubSection(section);
            }
          }}
        >
          <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
        </TouchButton>
      </div>

      {error ? <ErrorBanner message={error} onRetry={() => void refreshCore()} /> : null}
      {notice ? (
        <div className="rounded-xl border border-success/30 bg-success/10 px-3 py-2 text-xs text-success">
          {notice}
        </div>
      ) : null}

      {section === "plugins" ? (
        <div className="flex flex-col gap-3">
          <div className="flex items-center justify-between rounded-2xl border border-border bg-card px-3.5 py-2.5">
            <div className="flex items-center gap-2">
              <Sliders className="h-4 w-4 text-primary" />
              <span className="text-xs font-medium text-foreground">
                Revision #{snapshot?.activeRevision ?? 0}
              </span>
            </div>
            <TouchButton
              variant="secondary"
              compact
              disabled={busyKey === "reload"}
              onClick={() => void handleReloadPlugins()}
            >
              Hot Reload
            </TouchButton>
          </div>

          {(snapshot?.plugins ?? []).length === 0 && !loading ? (
            <EmptyState
              title="No plugins loaded"
              detail="Host plugin runtime returned an empty list."
            />
          ) : (
            <div className="flex flex-col gap-2">
              {(snapshot?.plugins ?? []).map((plugin) => {
                const isExpanded = expandedPluginId === plugin.id;
                return (
                  <div
                    key={plugin.id}
                    className="flex flex-col gap-2.5 rounded-2xl border border-border bg-card p-3.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="truncate text-sm font-semibold text-foreground">
                            {plugin.name}
                          </span>
                          <PillBadge tone={pluginStatusTone(plugin.status)}>
                            {plugin.status}
                          </PillBadge>
                        </div>
                        <div className="truncate font-mono text-xs text-muted-foreground">
                          {plugin.id} v{plugin.version}
                        </div>
                      </div>
                      <ToggleSwitch
                        checked={plugin.enabled}
                        disabled={busyKey !== null}
                        label={`Toggle ${plugin.name}`}
                        onChange={(next) => void handleTogglePlugin(plugin, next)}
                      />
                    </div>

                    {plugin.description ? (
                      <div className="text-xs text-muted-foreground">{plugin.description}</div>
                    ) : null}

                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-1.5">
                        <PillBadge tone="neutral">{plugin.trust}</PillBadge>
                        <PillBadge tone="neutral">{plugin.execution}</PillBadge>
                      </div>
                      <TouchButton
                        variant="ghost"
                        compact
                        onClick={() => {
                          if (isExpanded) {
                            setExpandedPluginId(null);
                          } else {
                            setExpandedPluginId(plugin.id);
                            setConfigDraft(JSON.stringify(plugin.config ?? {}, null, 2));
                          }
                        }}
                      >
                        {isExpanded ? "Hide Config" : "Config"}
                      </TouchButton>
                    </div>

                    {isExpanded ? (
                      <div className="flex flex-col gap-2 border-t border-border pt-2.5">
                        <textarea
                          rows={5}
                          value={configDraft}
                          onChange={(event) => setConfigDraft(event.target.value)}
                          className="w-full rounded-xl border border-input bg-code p-2.5 font-mono text-xs text-foreground"
                        />
                        <TouchButton
                          variant="primary"
                          compact
                          disabled={busyKey !== null}
                          onClick={() => void handlePatchConfig(plugin)}
                        >
                          Apply Config Patch
                        </TouchButton>
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : null}

      {section === "approvals" ? (
        pendingApprovals.length === 0 ? (
          <EmptyState
            title="No pending approvals"
            detail="High-risk plugin or host actions with a 10-minute TTL appear here for review."
          />
        ) : (
          <div className="flex flex-col gap-2.5">
            {pendingApprovals.map((req) => (
              <div
                key={req.requestId}
                className="flex flex-col gap-2.5 rounded-2xl border border-warning/30 bg-card p-3.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-semibold text-foreground">
                    {req.summary || req.kind}
                  </span>
                  <PillBadge tone="warning">{req.riskLevel ?? "high-risk"}</PillBadge>
                </div>
                {req.reasons && req.reasons.length > 0 ? (
                  <div className="flex flex-col gap-1 text-xs text-muted-foreground">
                    {req.reasons.map((reason) => (
                      <div key={`${req.requestId}:${reason}`}>- {reason}</div>
                    ))}
                  </div>
                ) : null}
                {req.diffPreview ? (
                  <pre className="max-h-40 overflow-auto rounded-xl bg-code p-2.5 font-mono text-xs text-secondary-foreground">
                    {req.diffPreview}
                  </pre>
                ) : null}
                <div className="flex items-center gap-2">
                  <TouchButton
                    variant="primary"
                    disabled={busyKey !== null}
                    onClick={() => void handleApproval(req.requestId, "approve")}
                  >
                    <Check className="h-4 w-4" />
                    Approve
                  </TouchButton>
                  <TouchButton
                    variant="danger"
                    disabled={busyKey !== null}
                    onClick={() => void handleApproval(req.requestId, "reject")}
                  >
                    <X className="h-4 w-4" />
                    Reject
                  </TouchButton>
                </div>
              </div>
            ))}
          </div>
        )
      ) : null}

      {section === "bots" ? (
        <div className="flex flex-col gap-3">
          <SectionTitle title="Bot & IM Channels" />
          <div className="overflow-hidden rounded-2xl border border-border bg-card divide-y divide-border">
            {botChannelPlugins.map((plugin) => (
              <div
                key={plugin.id}
                className="flex min-h-12 items-center justify-between gap-2 px-3.5 py-2.5"
              >
                <div className="min-w-0">
                  <div className="truncate text-sm font-medium text-foreground">{plugin.name}</div>
                  <div className="truncate font-mono text-xs text-muted-foreground">
                    {plugin.id}
                  </div>
                </div>
                <PillBadge tone={pluginStatusTone(plugin.status)}>{plugin.status}</PillBadge>
              </div>
            ))}
          </div>
          {botsState ? (
            <pre className="max-h-60 overflow-auto rounded-2xl border border-border bg-code p-3 font-mono text-xs text-secondary-foreground">
              {JSON.stringify(botsState, null, 2)}
            </pre>
          ) : null}
        </div>
      ) : null}

      {section === "egress" ? (
        <div className="flex flex-col gap-3">
          <div className="flex items-center justify-between rounded-2xl border border-border bg-card p-3.5">
            <div className="flex items-center gap-2">
              <Shield className="h-4 w-4 text-primary" />
              <span className="text-sm font-semibold text-foreground">Egress Guard Policy</span>
            </div>
            <PillBadge tone="info">{snapshot?.egressPolicy?.mode ?? "strict"}</PillBadge>
          </div>
          <pre className="max-h-72 overflow-auto rounded-2xl border border-border bg-code p-3 font-mono text-xs text-secondary-foreground">
            {JSON.stringify(
              egressStatus ?? snapshot?.egressPolicy ?? { status: "active" },
              null,
              2,
            )}
          </pre>
        </div>
      ) : null}

      {section === "xray" ? (
        <div className="flex flex-col gap-3">
          <div className="flex items-center gap-2 rounded-2xl border border-border bg-card p-3.5">
            <Cpu className="h-4 w-4 text-primary" />
            <span className="text-sm font-semibold text-foreground">
              Token Optimizer & Context X-Ray
            </span>
          </div>
          {xrayState ? (
            <pre className="max-h-80 overflow-auto rounded-2xl border border-border bg-code p-3 font-mono text-xs text-secondary-foreground">
              {JSON.stringify(xrayState, null, 2)}
            </pre>
          ) : (
            <EmptyState
              title="No X-Ray telemetry yet"
              detail="Run an agent turn with Token Optimizer enabled to inspect cache and context budgets."
            />
          )}
        </div>
      ) : null}

      {section === "tasks" ? (
        tasks.length === 0 ? (
          <EmptyState
            title="No scheduled tasks"
            detail="Scheduled intervals, fixed-time runs, and webhooks configured on your host appear here."
          />
        ) : (
          <div className="flex flex-col gap-2">
            {tasks.map((task) => (
              <div
                key={task.id}
                className="flex flex-col gap-2 rounded-2xl border border-border bg-card p-3.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium text-foreground">{task.title}</div>
                    <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                      <Clock className="h-3 w-3" />
                      <span>{task.schedule?.type ?? "scheduled"}</span>
                      {task.nextRunAt ? <span>Next: {task.nextRunAt}</span> : null}
                    </div>
                  </div>
                  <ToggleSwitch
                    checked={task.enabled}
                    disabled={busyKey !== null}
                    label={`Toggle ${task.title}`}
                    onChange={(next) => void handleTaskToggle(task, next)}
                  />
                </div>
                <div className="flex justify-end">
                  <TouchButton
                    variant="secondary"
                    compact
                    disabled={busyKey !== null}
                    onClick={() => void handleTaskRunNow(task)}
                  >
                    <Play className="h-3.5 w-3.5" />
                    Run Now
                  </TouchButton>
                </div>
              </div>
            ))}
          </div>
        )
      ) : null}
    </div>
  );
}
