import { useEffect, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Cpu,
  Database,
  GitBranch,
  Globe,
  RefreshCw,
  Shield,
  Sliders,
} from "lucide-react";
import type { CobyteIosBridge } from "../bridge";
import {
  l10nError,
  l10nText,
  resolveEmbedText,
  resolveIosEmbedLocale,
  tr,
  type IosEmbedLocale,
  type LocalizedEmbedText,
} from "../i18n";
import type { WorkbenchContextState } from "../protocol";
import {
  ErrorBanner,
  PillBadge,
  SectionTitle,
  ToggleSwitch,
  TouchButton,
} from "../components/UiPrimitives";

type SettingsCategoryId =
  | "providers"
  | "runtime"
  | "collaboration"
  | "sourceControl"
  | "tunnel"
  | "storage";

interface ProviderSummary {
  readonly instanceId: string;
  readonly displayName?: string | undefined;
  readonly provider?: string | undefined;
  readonly enabled?: boolean | undefined;
  readonly models?: ReadonlyArray<{ readonly slug: string; readonly name: string }> | undefined;
}

interface RedactedSettingsPayload {
  readonly defaultRuntimeMode?: string | undefined;
  readonly defaultThreadEnvMode?: string | undefined;
  readonly newWorktreesStartFromOrigin?: boolean | undefined;
  readonly fastWorktreeCheckout?: boolean | undefined;
  readonly keepAwakeWhileAgentsWork?: boolean | undefined;
  readonly defaultCoordinatorRoleTemplateId?: string | undefined;
  readonly coordinatorReviewDefaults?:
    | {
        readonly planReview?: string | undefined;
        readonly deliveryReview?: string | undefined;
      }
    | undefined;
  readonly reviewGuidesEnabled?: boolean | undefined;
  readonly sourceControlWritingStyle?:
    | {
        readonly mode?: string | undefined;
        readonly followChangeRequestTemplates?: boolean | undefined;
      }
    | undefined;
  readonly pullRequestMergeMethod?: string | null | undefined;
  readonly removeAgentCreditsOnMerge?: boolean | undefined;
  readonly branchNamingMode?: string | undefined;
  readonly branchNamePrefix?: string | undefined;
  readonly enablePreviewTunnel?: boolean | undefined;
  readonly enableAgentBrowserAccess?: boolean | undefined;
  readonly requireConnectDeviceApproval?: boolean | undefined;
  readonly storageCleanup?:
    | {
        readonly worktreeAfterDays?: number | null | undefined;
        readonly worktreeSettledAfterDays?: number | null | undefined;
        readonly worktreeOnMerge?: boolean | undefined;
        readonly worktreeOnDelete?: boolean | undefined;
        readonly browserArtifactsAfterDays?: number | null | undefined;
        readonly logsAfterDays?: number | null | undefined;
      }
    | undefined;
  readonly usageHistoryRetentionDays?: number | "unlimited" | undefined;
  readonly providerInstances?:
    | Readonly<Record<string, Readonly<Record<string, unknown>>>>
    | undefined;
  readonly externalTunnel?: Readonly<Record<string, unknown>> | undefined;
}

function getCategories(locale: IosEmbedLocale): ReadonlyArray<{
  readonly id: SettingsCategoryId;
  readonly title: string;
  readonly subtitle: string;
}> {
  return [
    {
      id: "providers",
      title: tr(locale, "Providers & Custom Endpoints", "模型提供方与自定义端点"),
      subtitle: tr(
        locale,
        "Active instances, /v1/models endpoints, redacted credentials",
        "已启用实例、/v1/models 端点与脱敏凭据",
      ),
    },
    {
      id: "runtime",
      title: tr(locale, "Runtime & Worktrees", "运行时与工作树"),
      subtitle: tr(
        locale,
        "Default permission mode, worktree origin, wake lock",
        "默认权限模式、工作树起点与防休眠",
      ),
    },
    {
      id: "collaboration",
      title: tr(locale, "Collaboration & AI Review", "协作与 AI 审查"),
      subtitle: tr(
        locale,
        "Coordinator template and plan/delivery review defaults",
        "协调器模板及方案/交付审查默认策略",
      ),
    },
    {
      id: "sourceControl",
      title: tr(locale, "Source Control & Commits", "版本控制与提交"),
      subtitle: tr(
        locale,
        "Commit style, branch prefix, PR merge method",
        "提交规范、分支前缀与 PR 合并方式",
      ),
    },
    {
      id: "tunnel",
      title: tr(locale, "External Tunnel & Preview", "外部隧道与预览"),
      subtitle: tr(
        locale,
        "Loopback preview tunnel, browser access, device approval",
        "本地预览隧道、浏览器访问与设备审批",
      ),
    },
    {
      id: "storage",
      title: tr(locale, "Storage & Retention", "存储与保留策略"),
      subtitle: tr(
        locale,
        "Worktree cleanup, log retention, database telemetry",
        "工作树清理、日志保留与数据库占用",
      ),
    },
  ];
}

function formatRuntimeMode(
  mode: "approval-required" | "auto-accept-edits" | "auto" | "full-access",
  locale: IosEmbedLocale,
): string {
  switch (mode) {
    case "approval-required":
      return tr(locale, "approval-required", "需审批");
    case "auto-accept-edits":
      return tr(locale, "auto-accept-edits", "自动接受编辑");
    case "auto":
      return tr(locale, "auto", "自动");
    case "full-access":
      return tr(locale, "full-access", "完全访问");
  }
}

function formatThreadEnvMode(mode: "local" | "worktree", locale: IosEmbedLocale): string {
  return mode === "local" ? tr(locale, "local", "本地目录") : tr(locale, "worktree", "独立工作树");
}

function formatReviewMode(
  mode: "auto" | "off" | "single_turn" | "deep",
  locale: IosEmbedLocale,
): string {
  switch (mode) {
    case "auto":
      return tr(locale, "auto", "自动");
    case "off":
      return tr(locale, "off", "关闭");
    case "single_turn":
      return tr(locale, "single_turn", "单轮审查");
    case "deep":
      return tr(locale, "deep", "深度审查");
  }
}

function formatWritingStyle(
  style: "repo_conventions" | "conventional_commits" | "custom",
  locale: IosEmbedLocale,
): string {
  switch (style) {
    case "repo_conventions":
      return tr(locale, "repo_conventions", "遵循仓库约定");
    case "conventional_commits":
      return tr(locale, "conventional_commits", "Conventional Commits");
    case "custom":
      return tr(locale, "custom", "自定义");
  }
}

function formatMergeMethod(
  method: "merge" | "squash" | "rebase" | "fast-forward",
  locale: IosEmbedLocale,
): string {
  switch (method) {
    case "merge":
      return tr(locale, "merge", "合并提交");
    case "squash":
      return tr(locale, "squash", "压缩合并");
    case "rebase":
      return tr(locale, "rebase", "变基合并");
    case "fast-forward":
      return tr(locale, "fast-forward", "快进合并");
  }
}

export function ServerSettingsSurface({
  bridge,
  context,
}: {
  readonly bridge: CobyteIosBridge;
  readonly context: WorkbenchContextState;
}) {
  const locale = resolveIosEmbedLocale(context.locale);
  const categories = getCategories(locale);
  const [category, setCategory] = useState<SettingsCategoryId | null>(null);
  const [settings, setSettings] = useState<RedactedSettingsPayload | null>(null);
  const [providers, setProviders] = useState<ReadonlyArray<ProviderSummary>>([]);
  const [dbStorage, setDbStorage] = useState<unknown>(null);
  const [tunnelStatus, setTunnelStatus] = useState<unknown>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<LocalizedEmbedText | string | null>(null);
  const [notice, setNotice] = useState<LocalizedEmbedText | string | null>(null);

  const loadSettings = async () => {
    setLoading(true);
    setError(null);
    try {
      const [settingsRes, configRes] = await Promise.all([
        bridge.rpcCall<RedactedSettingsPayload>("server.getSettings"),
        bridge
          .rpcCall<{ readonly providers?: ReadonlyArray<ProviderSummary> }>("server.getConfig")
          .catch(() => null),
      ]);
      setSettings(settingsRes);
      if (configRes?.providers) {
        setProviders(configRes.providers);
      }
    } catch (err) {
      setError(l10nError(err));
    } finally {
      setLoading(false);
    }
  };

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- Fetches redacted ServerSettings and provider catalog over the iOS native bridge on connect.
  useEffect(() => {
    if (!context.isOnline) return;
    let cancelled = false;
    void (async () => {
      try {
        const [settingsRes, configRes] = await Promise.all([
          bridge.rpcCall<RedactedSettingsPayload>("server.getSettings"),
          bridge
            .rpcCall<{ readonly providers?: ReadonlyArray<ProviderSummary> }>("server.getConfig")
            .catch(() => null),
        ]);
        if (cancelled) return;
        setSettings(settingsRes);
        if (configRes?.providers) setProviders(configRes.providers);
        setError(null);
      } catch (err) {
        if (!cancelled) setError(l10nError(err));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [bridge, context.isOnline]);

  const patchSettings = async (patch: Record<string, unknown>, label: LocalizedEmbedText) => {
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await bridge.rpcCall<RedactedSettingsPayload>("server.updateSettings", patch);
      setSettings(updated);
      setNotice(l10nText(`Saved ${label.en}.`, `已保存${label.zh}。`));
    } catch (err) {
      setError(l10nError(err));
    } finally {
      setSaving(false);
    }
  };

  const openCategory = (next: SettingsCategoryId) => {
    setCategory(next);
    setNotice(null);
    if (next === "storage") {
      void bridge
        .rpcCall("server.getDatabaseStorage")
        .then((res) => setDbStorage(res))
        .catch(() => null);
    }
    if (next === "tunnel") {
      void bridge
        .rpcCall("server.externalTunnel.getStatus")
        .then((res) => setTunnelStatus(res))
        .catch(() => null);
    }
  };

  const renderCategoryIcon = (id: SettingsCategoryId) => {
    switch (id) {
      case "providers":
        return <Cpu className="h-4 w-4 text-primary" />;
      case "runtime":
        return <Sliders className="h-4 w-4 text-primary" />;
      case "collaboration":
        return <Shield className="h-4 w-4 text-primary" />;
      case "sourceControl":
        return <GitBranch className="h-4 w-4 text-primary" />;
      case "tunnel":
        return <Globe className="h-4 w-4 text-primary" />;
      case "storage":
        return <Database className="h-4 w-4 text-primary" />;
    }
  };

  if (!category) {
    return (
      <div className="flex flex-col gap-3 p-3.5 pb-10">
        <div className="flex items-center justify-between px-1">
          <SectionTitle title={tr(locale, "Host Configuration", "主机配置")} />
          <TouchButton
            variant="secondary"
            compact
            disabled={loading}
            onClick={() => void loadSettings()}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            {tr(locale, "Refresh", "刷新")}
          </TouchButton>
        </div>

        {error ? (
          <ErrorBanner locale={locale} message={error} onRetry={() => void loadSettings()} />
        ) : null}

        <div className="overflow-hidden rounded-2xl border border-border bg-card divide-y divide-border">
          {categories.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => openCategory(item.id)}
              className="flex min-h-14 w-full items-center justify-between gap-3 px-3.5 py-3 text-left active:bg-secondary"
            >
              <div className="flex min-w-0 items-center gap-3">
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-secondary">
                  {renderCategoryIcon(item.id)}
                </span>
                <div className="min-w-0">
                  <div className="truncate text-sm font-medium text-foreground">{item.title}</div>
                  <div className="truncate text-xs text-muted-foreground">{item.subtitle}</div>
                </div>
              </div>
              <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />
            </button>
          ))}
        </div>

        <div className="rounded-2xl border border-border bg-card p-3.5 text-xs text-muted-foreground">
          {tr(
            locale,
            "Secrets are always redacted on read and never written as plaintext here. Use native secret cards whenever a provider requests credentials.",
            "所有密钥在读取时均已脱敏，且不会在此以明文写入。提供方需要凭据时请使用原生密钥卡片提交。",
          )}
        </div>
      </div>
    );
  }

  const activeCategory = categories.find((entry) => entry.id === category);
  const current = settings ?? {};

  return (
    <div className="flex flex-col gap-3 p-3.5 pb-10">
      <div className="flex items-center justify-between gap-2">
        <TouchButton variant="ghost" compact onClick={() => setCategory(null)}>
          <ChevronLeft className="h-4 w-4" />
          {tr(locale, "Settings", "设置")}
        </TouchButton>
        <span className="truncate text-sm font-semibold text-foreground">
          {activeCategory?.title}
        </span>
        <div className="w-12" />
      </div>

      {error ? (
        <ErrorBanner locale={locale} message={error} onRetry={() => void loadSettings()} />
      ) : null}
      {notice ? (
        <div className="rounded-xl border border-success/30 bg-success/10 px-3 py-2 text-xs text-success">
          {resolveEmbedText(locale, notice)}
        </div>
      ) : null}

      {category === "providers" ? (
        <div className="flex flex-col gap-3">
          <div className="rounded-2xl border border-info/30 bg-info/15 p-3 text-xs text-info">
            {tr(
              locale,
              "API keys and tokens remain redacted on the host. Manage credentials through native secret prompts.",
              "API 密钥与令牌在主机端保持脱敏，请通过原生密钥弹窗管理凭据。",
            )}
          </div>
          <div className="overflow-hidden rounded-2xl border border-border bg-card divide-y divide-border">
            {providers.length > 0 ? (
              providers.map((provider) => {
                const inst = current.providerInstances?.[provider.instanceId];
                const baseUrl =
                  typeof inst?.baseUrl === "string"
                    ? inst.baseUrl
                    : typeof inst?.apiBaseUrl === "string"
                      ? inst.apiBaseUrl
                      : undefined;
                const modelCount = provider.models?.length ?? 0;
                return (
                  <div key={provider.instanceId} className="flex flex-col gap-1.5 px-3.5 py-3">
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="truncate text-sm font-medium text-foreground">
                          {provider.displayName ?? provider.instanceId}
                        </div>
                        <div className="truncate font-mono text-xs text-muted-foreground">
                          {tr(
                            locale,
                            `${provider.instanceId} (${modelCount} models)`,
                            `${provider.instanceId}（${modelCount} 个模型）`,
                          )}
                        </div>
                      </div>
                      <PillBadge tone={provider.enabled ? "success" : "neutral"}>
                        {provider.enabled
                          ? tr(locale, "Enabled", "已启用")
                          : tr(locale, "Disabled", "已停用")}
                      </PillBadge>
                    </div>
                    {baseUrl ? (
                      <div className="truncate font-mono text-xs text-info">{baseUrl}</div>
                    ) : null}
                  </div>
                );
              })
            ) : (
              <div className="px-3.5 py-4 text-xs text-muted-foreground">
                {tr(
                  locale,
                  "No provider instances reported yet.",
                  "主机暂未上报任何模型提供方实例。",
                )}
              </div>
            )}
          </div>
        </div>
      ) : null}

      {category === "runtime" ? (
        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-2 rounded-2xl border border-border bg-card p-3.5">
            <SectionTitle title={tr(locale, "Default Runtime Mode", "默认运行模式")} />
            <div className="flex flex-wrap gap-1.5">
              {(["approval-required", "auto-accept-edits", "auto", "full-access"] as const).map(
                (mode) => (
                  <TouchButton
                    key={mode}
                    variant={current.defaultRuntimeMode === mode ? "primary" : "secondary"}
                    compact
                    disabled={saving}
                    onClick={() =>
                      void patchSettings(
                        { defaultRuntimeMode: mode },
                        l10nText("default runtime mode", "默认运行模式"),
                      )
                    }
                  >
                    {formatRuntimeMode(mode, locale)}
                  </TouchButton>
                ),
              )}
            </div>
          </div>

          <div className="flex flex-col gap-2 rounded-2xl border border-border bg-card p-3.5">
            <SectionTitle title={tr(locale, "Default Thread Workspace", "默认会话工作区")} />
            <div className="flex gap-2">
              {(["local", "worktree"] as const).map((envMode) => (
                <TouchButton
                  key={envMode}
                  variant={current.defaultThreadEnvMode === envMode ? "primary" : "secondary"}
                  compact
                  disabled={saving}
                  onClick={() =>
                    void patchSettings(
                      { defaultThreadEnvMode: envMode },
                      l10nText("default workspace mode", "默认工作区模式"),
                    )
                  }
                >
                  {formatThreadEnvMode(envMode, locale)}
                </TouchButton>
              ))}
            </div>
          </div>

          <div className="overflow-hidden rounded-2xl border border-border bg-card divide-y divide-border">
            <div className="flex min-h-14 items-center justify-between gap-3 px-3.5 py-2.5">
              <div>
                <div className="text-sm font-medium text-foreground">
                  {tr(locale, "Start worktrees from origin", "从远端起点创建工作树")}
                </div>
                <div className="text-xs text-muted-foreground">
                  {tr(
                    locale,
                    "Fetch remote ref before branching a new worktree",
                    "创建新工作树前先拉取远端引用",
                  )}
                </div>
              </div>
              <ToggleSwitch
                checked={current.newWorktreesStartFromOrigin === true}
                disabled={saving}
                label={tr(locale, "Start worktrees from origin", "从远端起点创建工作树")}
                onChange={(next) =>
                  void patchSettings(
                    { newWorktreesStartFromOrigin: next },
                    l10nText("worktree origin policy", "工作树起点策略"),
                  )
                }
              />
            </div>

            <div className="flex min-h-14 items-center justify-between gap-3 px-3.5 py-2.5">
              <div>
                <div className="text-sm font-medium text-foreground">
                  {tr(locale, "Keep host awake", "保持主机唤醒")}
                </div>
                <div className="text-xs text-muted-foreground">
                  {tr(
                    locale,
                    "Prevent idle sleep while agent turns are active",
                    "代理执行任务期间阻止主机空闲休眠",
                  )}
                </div>
              </div>
              <ToggleSwitch
                checked={current.keepAwakeWhileAgentsWork !== false}
                disabled={saving}
                label={tr(locale, "Keep host awake", "保持主机唤醒")}
                onChange={(next) =>
                  void patchSettings(
                    { keepAwakeWhileAgentsWork: next },
                    l10nText("host wake lock", "主机防休眠"),
                  )
                }
              />
            </div>
          </div>
        </div>
      ) : null}

      {category === "collaboration" ? (
        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-2 rounded-2xl border border-border bg-card p-3.5">
            <SectionTitle title={tr(locale, "Plan Review Default", "默认方案审查")} />
            <div className="flex flex-wrap gap-1.5">
              {(["auto", "off", "single_turn", "deep"] as const).map((mode) => (
                <TouchButton
                  key={mode}
                  variant={
                    current.coordinatorReviewDefaults?.planReview === mode ? "primary" : "secondary"
                  }
                  compact
                  disabled={saving}
                  onClick={() =>
                    void patchSettings(
                      {
                        coordinatorReviewDefaults: {
                          ...current.coordinatorReviewDefaults,
                          planReview: mode,
                        },
                      },
                      l10nText("plan review default", "默认方案审查"),
                    )
                  }
                >
                  {formatReviewMode(mode, locale)}
                </TouchButton>
              ))}
            </div>
          </div>

          <div className="flex flex-col gap-2 rounded-2xl border border-border bg-card p-3.5">
            <SectionTitle title={tr(locale, "Delivery Review Default", "默认交付审查")} />
            <div className="flex flex-wrap gap-1.5">
              {(["auto", "off", "single_turn", "deep"] as const).map((mode) => (
                <TouchButton
                  key={mode}
                  variant={
                    current.coordinatorReviewDefaults?.deliveryReview === mode
                      ? "primary"
                      : "secondary"
                  }
                  compact
                  disabled={saving}
                  onClick={() =>
                    void patchSettings(
                      {
                        coordinatorReviewDefaults: {
                          ...current.coordinatorReviewDefaults,
                          deliveryReview: mode,
                        },
                      },
                      l10nText("delivery review default", "默认交付审查"),
                    )
                  }
                >
                  {formatReviewMode(mode, locale)}
                </TouchButton>
              ))}
            </div>
          </div>

          <div className="flex min-h-14 items-center justify-between gap-3 rounded-2xl border border-border bg-card px-3.5 py-2.5">
            <div>
              <div className="text-sm font-medium text-foreground">
                {tr(locale, "PR Review Guides", "PR 审查导览")}
              </div>
              <div className="text-xs text-muted-foreground">
                {tr(
                  locale,
                  "Generate guided tours for pull requests",
                  "为 PR 自动生成代码审查导览",
                )}
              </div>
            </div>
            <ToggleSwitch
              checked={current.reviewGuidesEnabled === true}
              disabled={saving}
              label={tr(locale, "PR Review Guides", "PR 审查导览")}
              onChange={(next) =>
                void patchSettings(
                  { reviewGuidesEnabled: next },
                  l10nText("PR review guides", "PR 审查导览"),
                )
              }
            />
          </div>
        </div>
      ) : null}

      {category === "sourceControl" ? (
        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-2 rounded-2xl border border-border bg-card p-3.5">
            <SectionTitle title={tr(locale, "Commit Writing Style", "提交信息风格")} />
            <div className="flex flex-wrap gap-1.5">
              {(["repo_conventions", "conventional_commits", "custom"] as const).map((style) => (
                <TouchButton
                  key={style}
                  variant={
                    current.sourceControlWritingStyle?.mode === style ? "primary" : "secondary"
                  }
                  compact
                  disabled={saving}
                  onClick={() =>
                    void patchSettings(
                      {
                        sourceControlWritingStyle: {
                          ...current.sourceControlWritingStyle,
                          mode: style,
                        },
                      },
                      l10nText("commit writing style", "提交信息风格"),
                    )
                  }
                >
                  {formatWritingStyle(style, locale)}
                </TouchButton>
              ))}
            </div>
          </div>

          <div className="flex flex-col gap-2 rounded-2xl border border-border bg-card p-3.5">
            <SectionTitle title={tr(locale, "Pull Request Merge Method", "PR 合并方式")} />
            <div className="flex flex-wrap gap-1.5">
              {(["merge", "squash", "rebase", "fast-forward"] as const).map((method) => (
                <TouchButton
                  key={method}
                  variant={current.pullRequestMergeMethod === method ? "primary" : "secondary"}
                  compact
                  disabled={saving}
                  onClick={() =>
                    void patchSettings(
                      { pullRequestMergeMethod: method },
                      l10nText("PR merge method", "PR 合并方式"),
                    )
                  }
                >
                  {formatMergeMethod(method, locale)}
                </TouchButton>
              ))}
            </div>
          </div>

          <div className="flex min-h-14 items-center justify-between gap-3 rounded-2xl border border-border bg-card px-3.5 py-2.5">
            <div>
              <div className="text-sm font-medium text-foreground">
                {tr(locale, "Remove agent credits on merge", "合并时移除代理署名")}
              </div>
              <div className="text-xs text-muted-foreground">
                {tr(
                  locale,
                  "Strip co-author trailers when squashing or merging",
                  "压缩或合并提交时移除 Co-authored-by 尾注",
                )}
              </div>
            </div>
            <ToggleSwitch
              checked={current.removeAgentCreditsOnMerge === true}
              disabled={saving}
              label={tr(locale, "Remove agent credits on merge", "合并时移除代理署名")}
              onChange={(next) =>
                void patchSettings(
                  { removeAgentCreditsOnMerge: next },
                  l10nText("agent credits policy", "代理署名策略"),
                )
              }
            />
          </div>
        </div>
      ) : null}

      {category === "tunnel" ? (
        <div className="flex flex-col gap-3">
          <div className="overflow-hidden rounded-2xl border border-border bg-card divide-y divide-border">
            <div className="flex min-h-14 items-center justify-between gap-3 px-3.5 py-2.5">
              <div>
                <div className="text-sm font-medium text-foreground">
                  {tr(locale, "Preview Loopback Tunnel", "本地回环预览隧道")}
                </div>
                <div className="text-xs text-muted-foreground">
                  {tr(
                    locale,
                    "Allow paired clients to preview localhost ports",
                    "允许已配对客户端预览主机 localhost 端口",
                  )}
                </div>
              </div>
              <ToggleSwitch
                checked={current.enablePreviewTunnel !== false}
                disabled={saving}
                label={tr(locale, "Preview Loopback Tunnel", "本地回环预览隧道")}
                onChange={(next) =>
                  void patchSettings(
                    { enablePreviewTunnel: next },
                    l10nText("preview tunnel", "本地预览隧道"),
                  )
                }
              />
            </div>

            <div className="flex min-h-14 items-center justify-between gap-3 px-3.5 py-2.5">
              <div>
                <div className="text-sm font-medium text-foreground">
                  {tr(locale, "Agent Browser Access", "代理浏览器访问")}
                </div>
                <div className="text-xs text-muted-foreground">
                  {tr(
                    locale,
                    "Allow coding agents to inspect preview tabs",
                    "允许编程代理检查预览标签页",
                  )}
                </div>
              </div>
              <ToggleSwitch
                checked={current.enableAgentBrowserAccess !== false}
                disabled={saving}
                label={tr(locale, "Agent Browser Access", "代理浏览器访问")}
                onChange={(next) =>
                  void patchSettings(
                    { enableAgentBrowserAccess: next },
                    l10nText("agent browser access", "代理浏览器访问"),
                  )
                }
              />
            </div>

            <div className="flex min-h-14 items-center justify-between gap-3 px-3.5 py-2.5">
              <div>
                <div className="text-sm font-medium text-foreground">
                  {tr(locale, "Require device approval", "需要新设备审批")}
                </div>
                <div className="text-xs text-muted-foreground">
                  {tr(
                    locale,
                    "New CoByte Connect keys wait for host approval",
                    "新的 CoByte Connect 密钥需经主机确认",
                  )}
                </div>
              </div>
              <ToggleSwitch
                checked={current.requireConnectDeviceApproval === true}
                disabled={saving}
                label={tr(locale, "Require device approval", "需要新设备审批")}
                onChange={(next) =>
                  void patchSettings(
                    { requireConnectDeviceApproval: next },
                    l10nText("device approval gate", "设备审批开关"),
                  )
                }
              />
            </div>
          </div>

          {tunnelStatus ? (
            <pre className="max-h-52 overflow-auto rounded-2xl border border-border bg-code p-3 font-mono text-xs text-secondary-foreground">
              {JSON.stringify(tunnelStatus, null, 2)}
            </pre>
          ) : null}
        </div>
      ) : null}

      {category === "storage" ? (
        <div className="flex flex-col gap-3">
          <div className="overflow-hidden rounded-2xl border border-border bg-card divide-y divide-border">
            <div className="flex min-h-14 items-center justify-between gap-3 px-3.5 py-2.5">
              <div>
                <div className="text-sm font-medium text-foreground">
                  {tr(locale, "Clean worktree on PR merge", "PR 合并后清理工作树")}
                </div>
                <div className="text-xs text-muted-foreground">
                  {tr(
                    locale,
                    "Automatically remove merged thread worktrees",
                    "自动移除已合并会话对应的工作树",
                  )}
                </div>
              </div>
              <ToggleSwitch
                checked={current.storageCleanup?.worktreeOnMerge === true}
                disabled={saving}
                label={tr(locale, "Clean worktree on PR merge", "PR 合并后清理工作树")}
                onChange={(next) =>
                  void patchSettings(
                    {
                      storageCleanup: {
                        ...current.storageCleanup,
                        worktreeOnMerge: next,
                      },
                    },
                    l10nText("worktree merge cleanup", "PR 合并后清理工作树"),
                  )
                }
              />
            </div>

            <div className="flex min-h-14 items-center justify-between gap-3 px-3.5 py-2.5">
              <div>
                <div className="text-sm font-medium text-foreground">
                  {tr(locale, "Clean worktree on thread delete", "删除会话时清理工作树")}
                </div>
                <div className="text-xs text-muted-foreground">
                  {tr(
                    locale,
                    "Reclaim disk space when deleting a worktree thread",
                    "删除工作树会话时回收磁盘空间",
                  )}
                </div>
              </div>
              <ToggleSwitch
                checked={current.storageCleanup?.worktreeOnDelete === true}
                disabled={saving}
                label={tr(locale, "Clean worktree on thread delete", "删除会话时清理工作树")}
                onChange={(next) =>
                  void patchSettings(
                    {
                      storageCleanup: {
                        ...current.storageCleanup,
                        worktreeOnDelete: next,
                      },
                    },
                    l10nText("worktree delete cleanup", "删除会话时清理工作树"),
                  )
                }
              />
            </div>

            <div className="flex min-h-12 items-center justify-between px-3.5 py-2.5 text-xs">
              <span className="text-muted-foreground">
                {tr(locale, "Usage History Retention", "用量历史保留时长")}
              </span>
              <PillBadge tone="neutral">
                {current.usageHistoryRetentionDays === "unlimited"
                  ? tr(locale, "Unlimited", "无限制")
                  : tr(
                      locale,
                      `${String(current.usageHistoryRetentionDays ?? 92)} days`,
                      `${String(current.usageHistoryRetentionDays ?? 92)} 天`,
                    )}
              </PillBadge>
            </div>
          </div>

          {dbStorage ? (
            <pre className="max-h-52 overflow-auto rounded-2xl border border-border bg-code p-3 font-mono text-xs text-secondary-foreground">
              {JSON.stringify(dbStorage, null, 2)}
            </pre>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
