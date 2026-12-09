/* oxlint-disable cobyte/no-untranslated-copy -- Standalone iOS WebCore embed bundle ships self-contained en/zh-Hans localization without mutating desktop GT catalogs. */
import { useEffect, useState, type Dispatch, type SetStateAction } from "react";
import { Check, Clock, Cpu, Play, RefreshCw, Shield, Sliders, X } from "lucide-react";
import type { CobyteIosBridge } from "../bridge";
import type { WorkbenchPeekSummary } from "../components/PeekStrip";
import { resolveIosEmbedLocale, tr, type IosEmbedLocale } from "../i18n";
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

function formatPluginStatus(status: string, locale: IosEmbedLocale): string {
  switch (status) {
    case "active":
      return tr(locale, "active", "运行中");
    case "degraded":
      return tr(locale, "degraded", "降级");
    case "disabled":
      return tr(locale, "disabled", "已停用");
    default:
      return status;
  }
}

function formatPluginTrust(trust: string, locale: IosEmbedLocale): string {
  switch (trust) {
    case "builtin":
      return tr(locale, "builtin", "内置");
    case "official":
      return tr(locale, "official", "官方");
    case "local":
      return tr(locale, "local", "本地");
    case "community":
      return tr(locale, "community", "社区");
    default:
      return trust;
  }
}

function formatPluginExecution(execution: string, locale: IosEmbedLocale): string {
  switch (execution) {
    case "in-process":
      return tr(locale, "in-process", "进程内");
    case "worker":
      return tr(locale, "worker", "独立进程");
    default:
      return execution;
  }
}

function formatRiskLevel(risk: string | undefined, locale: IosEmbedLocale): string {
  switch (risk) {
    case "high-risk":
    case "high":
    case undefined:
      return tr(locale, risk ?? "high-risk", "高风险");
    case "medium":
      return tr(locale, "medium", "中风险");
    case "low":
      return tr(locale, "low", "低风险");
    default:
      return risk;
  }
}

function formatEgressMode(mode: string | undefined, locale: IosEmbedLocale): string {
  switch (mode) {
    case "strict":
    case undefined:
      return tr(locale, "strict", "严格");
    case "permissive":
      return tr(locale, "permissive", "宽松");
    case "audit":
      return tr(locale, "audit", "审计");
    case "off":
      return tr(locale, "off", "关闭");
    default:
      return mode;
  }
}

function formatScheduleType(type: string | undefined, locale: IosEmbedLocale): string {
  switch (type) {
    case "interval":
      return tr(locale, "interval", "定时轮询");
    case "fixed_time":
      return tr(locale, "fixed_time", "固定时间");
    case "once":
      return tr(locale, "once", "单次任务");
    case "webhook":
      return tr(locale, "webhook", "Webhook");
    case undefined:
      return tr(locale, "scheduled", "计划任务");
    default:
      return type;
  }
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
  const locale = resolveIosEmbedLocale(context.locale);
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
      setNotice(
        tr(
          locale,
          `${plugin.name} ${enabled ? "enabled" : "disabled"}.`,
          `已${enabled ? "启用" : "停用"} ${plugin.name}。`,
        ),
      );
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
      setError(tr(locale, "Config patch must be valid JSON.", "配置补丁必须是有效的 JSON。"));
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      setError(tr(locale, "Config patch must be a JSON object.", "配置补丁必须是 JSON 对象。"));
      return;
    }
    if (containsPotentialPlaintextSecret(parsed)) {
      setError(
        tr(
          locale,
          "Plaintext secrets are forbidden in plugin config. Use secret references instead.",
          "插件配置禁止明文密钥，请改用密钥引用。",
        ),
      );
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
      setNotice(tr(locale, `Patched config for ${plugin.name}.`, `已更新 ${plugin.name} 的配置。`));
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
      setNotice(
        tr(locale, "Hot-reloaded plugins from plugins.yml.", "已从 plugins.yml 热重载插件。"),
      );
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
      setNotice(
        tr(
          locale,
          `Approval ${decision === "approve" ? "approved" : "rejected"}.`,
          `审批请求已${decision === "approve" ? "批准" : "拒绝"}。`,
        ),
      );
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
      setNotice(
        tr(
          locale,
          `${task.title} ${enabled ? "enabled" : "paused"}.`,
          `已${enabled ? "启用" : "暂停"}任务“${task.title}”。`,
        ),
      );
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
      setNotice(
        tr(
          locale,
          `Started scheduled task "${task.title}".`,
          `已立即启动计划任务“${task.title}”。`,
        ),
      );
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
            {
              id: "plugins",
              label: tr(locale, "Plugins", "插件"),
              badge: snapshot?.plugins.length,
            },
            {
              id: "approvals",
              label: tr(locale, "Approvals", "审批"),
              badge: pendingApprovals.length,
            },
            { id: "bots", label: tr(locale, "Bots", "机器人") },
            { id: "egress", label: tr(locale, "Egress", "出站防护") },
            { id: "xray", label: "X-Ray" },
            { id: "tasks", label: tr(locale, "Tasks", "任务") },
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
          ariaLabel={tr(locale, "Refresh control center", "刷新控制中心")}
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

      {error ? (
        <ErrorBanner locale={locale} message={error} onRetry={() => void refreshCore()} />
      ) : null}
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
                {tr(
                  locale,
                  `Revision #${snapshot?.activeRevision ?? 0}`,
                  `版本 #${snapshot?.activeRevision ?? 0}`,
                )}
              </span>
            </div>
            <TouchButton
              variant="secondary"
              compact
              disabled={busyKey === "reload"}
              onClick={() => void handleReloadPlugins()}
            >
              {tr(locale, "Hot Reload", "热重载")}
            </TouchButton>
          </div>

          {(snapshot?.plugins ?? []).length === 0 && !loading ? (
            <EmptyState
              title={tr(locale, "No plugins loaded", "未加载插件")}
              detail={tr(
                locale,
                "Host plugin runtime returned an empty list.",
                "主机插件运行时返回了空列表。",
              )}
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
                            {formatPluginStatus(plugin.status, locale)}
                          </PillBadge>
                        </div>
                        <div className="truncate font-mono text-xs text-muted-foreground">
                          {plugin.id} v{plugin.version}
                        </div>
                      </div>
                      <ToggleSwitch
                        checked={plugin.enabled}
                        disabled={busyKey !== null}
                        label={tr(locale, `Toggle ${plugin.name}`, `切换 ${plugin.name}`)}
                        onChange={(next) => void handleTogglePlugin(plugin, next)}
                      />
                    </div>

                    {plugin.description ? (
                      <div className="text-xs text-muted-foreground">{plugin.description}</div>
                    ) : null}

                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-1.5">
                        <PillBadge tone="neutral">
                          {formatPluginTrust(plugin.trust, locale)}
                        </PillBadge>
                        <PillBadge tone="neutral">
                          {formatPluginExecution(plugin.execution, locale)}
                        </PillBadge>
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
                        {isExpanded
                          ? tr(locale, "Hide Config", "收起配置")
                          : tr(locale, "Config", "配置")}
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
                          {tr(locale, "Apply Config Patch", "应用配置补丁")}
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
            title={tr(locale, "No pending approvals", "暂无待审批项")}
            detail={tr(
              locale,
              "High-risk plugin or host actions with a 10-minute TTL appear here for review.",
              "10 分钟有效期内的高风险插件或主机操作会显示在此处等待审批。",
            )}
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
                  <PillBadge tone="warning">{formatRiskLevel(req.riskLevel, locale)}</PillBadge>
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
                    {tr(locale, "Approve", "批准")}
                  </TouchButton>
                  <TouchButton
                    variant="danger"
                    disabled={busyKey !== null}
                    onClick={() => void handleApproval(req.requestId, "reject")}
                  >
                    <X className="h-4 w-4" />
                    {tr(locale, "Reject", "拒绝")}
                  </TouchButton>
                </div>
              </div>
            ))}
          </div>
        )
      ) : null}

      {section === "bots" ? (
        <div className="flex flex-col gap-3">
          <SectionTitle title={tr(locale, "Bot & IM Channels", "机器人与即时通讯通道")} />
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
                <PillBadge tone={pluginStatusTone(plugin.status)}>
                  {formatPluginStatus(plugin.status, locale)}
                </PillBadge>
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
              <span className="text-sm font-semibold text-foreground">
                {tr(locale, "Egress Guard Policy", "出站防护策略")}
              </span>
            </div>
            <PillBadge tone="info">
              {formatEgressMode(snapshot?.egressPolicy?.mode, locale)}
            </PillBadge>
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
              {tr(locale, "Token Optimizer & Context X-Ray", "Token 优化与上下文 X-Ray")}
            </span>
          </div>
          {xrayState ? (
            <pre className="max-h-80 overflow-auto rounded-2xl border border-border bg-code p-3 font-mono text-xs text-secondary-foreground">
              {JSON.stringify(xrayState, null, 2)}
            </pre>
          ) : (
            <EmptyState
              title={tr(locale, "No X-Ray telemetry yet", "暂无 X-Ray 诊断数据")}
              detail={tr(
                locale,
                "Run an agent turn with Token Optimizer enabled to inspect cache and context budgets.",
                "在启用 Token 优化器后执行一轮对话，即可在此查看缓存与上下文预算分析。",
              )}
            />
          )}
        </div>
      ) : null}

      {section === "tasks" ? (
        tasks.length === 0 ? (
          <EmptyState
            title={tr(locale, "No scheduled tasks", "暂无计划任务")}
            detail={tr(
              locale,
              "Scheduled intervals, fixed-time runs, and webhooks configured on your host appear here.",
              "主机上配置的定时轮询、固定时间任务与 Webhook 会显示在此处。",
            )}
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
                      <span>{formatScheduleType(task.schedule?.type, locale)}</span>
                      {task.nextRunAt ? (
                        <span>
                          {tr(locale, `Next: ${task.nextRunAt}`, `下次执行：${task.nextRunAt}`)}
                        </span>
                      ) : null}
                    </div>
                  </div>
                  <ToggleSwitch
                    checked={task.enabled}
                    disabled={busyKey !== null}
                    label={tr(locale, `Toggle ${task.title}`, `切换 ${task.title}`)}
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
                    {tr(locale, "Run Now", "立即执行")}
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
