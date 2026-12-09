/* oxlint-disable cobyte/no-untranslated-copy -- Standalone iOS WebCore embed bundle ships self-contained English copy without mutating desktop GT catalogs. */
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

const CATEGORIES: ReadonlyArray<{
  readonly id: SettingsCategoryId;
  readonly title: string;
  readonly subtitle: string;
}> = [
  {
    id: "providers",
    title: "Providers & Custom Endpoints",
    subtitle: "Active instances, /v1/models endpoints, redacted credentials",
  },
  {
    id: "runtime",
    title: "Runtime & Worktrees",
    subtitle: "Default permission mode, worktree origin, wake lock",
  },
  {
    id: "collaboration",
    title: "Collaboration & AI Review",
    subtitle: "Coordinator template and plan/delivery review defaults",
  },
  {
    id: "sourceControl",
    title: "Source Control & Commits",
    subtitle: "Commit style, branch prefix, PR merge method",
  },
  {
    id: "tunnel",
    title: "External Tunnel & Preview",
    subtitle: "Loopback preview tunnel, browser access, device approval",
  },
  {
    id: "storage",
    title: "Storage & Retention",
    subtitle: "Worktree cleanup, log retention, database telemetry",
  },
];

export function ServerSettingsSurface({
  bridge,
  context,
}: {
  readonly bridge: CobyteIosBridge;
  readonly context: WorkbenchContextState;
}) {
  const [category, setCategory] = useState<SettingsCategoryId | null>(null);
  const [settings, setSettings] = useState<RedactedSettingsPayload | null>(null);
  const [providers, setProviders] = useState<ReadonlyArray<ProviderSummary>>([]);
  const [dbStorage, setDbStorage] = useState<unknown>(null);
  const [tunnelStatus, setTunnelStatus] = useState<unknown>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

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
      setError(err instanceof Error ? err.message : String(err));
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
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [bridge, context.isOnline]);

  const patchSettings = async (patch: Record<string, unknown>, label: string) => {
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await bridge.rpcCall<RedactedSettingsPayload>("server.updateSettings", patch);
      setSettings(updated);
      setNotice(`Saved ${label}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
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
          <SectionTitle title="Host Configuration" />
          <TouchButton
            variant="secondary"
            compact
            disabled={loading}
            onClick={() => void loadSettings()}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            Refresh
          </TouchButton>
        </div>

        {error ? <ErrorBanner message={error} onRetry={() => void loadSettings()} /> : null}

        <div className="overflow-hidden rounded-2xl border border-border bg-card divide-y divide-border">
          {CATEGORIES.map((item) => (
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
          Secrets are always redacted on read and never written as plaintext here. Use native secret
          cards whenever a provider requests credentials.
        </div>
      </div>
    );
  }

  const activeCategory = CATEGORIES.find((entry) => entry.id === category);
  const current = settings ?? {};

  return (
    <div className="flex flex-col gap-3 p-3.5 pb-10">
      <div className="flex items-center justify-between gap-2">
        <TouchButton variant="ghost" compact onClick={() => setCategory(null)}>
          <ChevronLeft className="h-4 w-4" />
          Settings
        </TouchButton>
        <span className="truncate text-sm font-semibold text-foreground">
          {activeCategory?.title}
        </span>
        <div className="w-12" />
      </div>

      {error ? <ErrorBanner message={error} onRetry={() => void loadSettings()} /> : null}
      {notice ? (
        <div className="rounded-xl border border-success/30 bg-success/10 px-3 py-2 text-xs text-success">
          {notice}
        </div>
      ) : null}

      {category === "providers" ? (
        <div className="flex flex-col gap-3">
          <div className="rounded-2xl border border-info/30 bg-info/15 p-3 text-xs text-info">
            API keys and tokens remain redacted on the host. Manage credentials through native
            secret prompts.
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
                return (
                  <div key={provider.instanceId} className="flex flex-col gap-1.5 px-3.5 py-3">
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="truncate text-sm font-medium text-foreground">
                          {provider.displayName ?? provider.instanceId}
                        </div>
                        <div className="truncate font-mono text-xs text-muted-foreground">
                          {provider.instanceId} ({provider.models?.length ?? 0} models)
                        </div>
                      </div>
                      <PillBadge tone={provider.enabled ? "success" : "neutral"}>
                        {provider.enabled ? "Enabled" : "Disabled"}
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
                No provider instances reported yet.
              </div>
            )}
          </div>
        </div>
      ) : null}

      {category === "runtime" ? (
        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-2 rounded-2xl border border-border bg-card p-3.5">
            <SectionTitle title="Default Runtime Mode" />
            <div className="flex flex-wrap gap-1.5">
              {(["approval-required", "auto-accept-edits", "auto", "full-access"] as const).map(
                (mode) => (
                  <TouchButton
                    key={mode}
                    variant={current.defaultRuntimeMode === mode ? "primary" : "secondary"}
                    compact
                    disabled={saving}
                    onClick={() =>
                      void patchSettings({ defaultRuntimeMode: mode }, "default runtime mode")
                    }
                  >
                    {mode}
                  </TouchButton>
                ),
              )}
            </div>
          </div>

          <div className="flex flex-col gap-2 rounded-2xl border border-border bg-card p-3.5">
            <SectionTitle title="Default Thread Workspace" />
            <div className="flex gap-2">
              {(["local", "worktree"] as const).map((envMode) => (
                <TouchButton
                  key={envMode}
                  variant={current.defaultThreadEnvMode === envMode ? "primary" : "secondary"}
                  compact
                  disabled={saving}
                  onClick={() =>
                    void patchSettings({ defaultThreadEnvMode: envMode }, "default workspace mode")
                  }
                >
                  {envMode}
                </TouchButton>
              ))}
            </div>
          </div>

          <div className="overflow-hidden rounded-2xl border border-border bg-card divide-y divide-border">
            <div className="flex min-h-14 items-center justify-between gap-3 px-3.5 py-2.5">
              <div>
                <div className="text-sm font-medium text-foreground">
                  Start worktrees from origin
                </div>
                <div className="text-xs text-muted-foreground">
                  Fetch remote ref before branching a new worktree
                </div>
              </div>
              <ToggleSwitch
                checked={current.newWorktreesStartFromOrigin === true}
                disabled={saving}
                label="Start worktrees from origin"
                onChange={(next) =>
                  void patchSettings(
                    { newWorktreesStartFromOrigin: next },
                    "worktree origin policy",
                  )
                }
              />
            </div>

            <div className="flex min-h-14 items-center justify-between gap-3 px-3.5 py-2.5">
              <div>
                <div className="text-sm font-medium text-foreground">Keep host awake</div>
                <div className="text-xs text-muted-foreground">
                  Prevent idle sleep while agent turns are active
                </div>
              </div>
              <ToggleSwitch
                checked={current.keepAwakeWhileAgentsWork !== false}
                disabled={saving}
                label="Keep host awake"
                onChange={(next) =>
                  void patchSettings({ keepAwakeWhileAgentsWork: next }, "host wake lock")
                }
              />
            </div>
          </div>
        </div>
      ) : null}

      {category === "collaboration" ? (
        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-2 rounded-2xl border border-border bg-card p-3.5">
            <SectionTitle title="Plan Review Default" />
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
                      "plan review default",
                    )
                  }
                >
                  {mode}
                </TouchButton>
              ))}
            </div>
          </div>

          <div className="flex flex-col gap-2 rounded-2xl border border-border bg-card p-3.5">
            <SectionTitle title="Delivery Review Default" />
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
                      "delivery review default",
                    )
                  }
                >
                  {mode}
                </TouchButton>
              ))}
            </div>
          </div>

          <div className="flex min-h-14 items-center justify-between gap-3 rounded-2xl border border-border bg-card px-3.5 py-2.5">
            <div>
              <div className="text-sm font-medium text-foreground">PR Review Guides</div>
              <div className="text-xs text-muted-foreground">
                Generate guided tours for pull requests
              </div>
            </div>
            <ToggleSwitch
              checked={current.reviewGuidesEnabled === true}
              disabled={saving}
              label="PR Review Guides"
              onChange={(next) =>
                void patchSettings({ reviewGuidesEnabled: next }, "PR review guides")
              }
            />
          </div>
        </div>
      ) : null}

      {category === "sourceControl" ? (
        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-2 rounded-2xl border border-border bg-card p-3.5">
            <SectionTitle title="Commit Writing Style" />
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
                      "commit writing style",
                    )
                  }
                >
                  {style}
                </TouchButton>
              ))}
            </div>
          </div>

          <div className="flex flex-col gap-2 rounded-2xl border border-border bg-card p-3.5">
            <SectionTitle title="Pull Request Merge Method" />
            <div className="flex flex-wrap gap-1.5">
              {(["merge", "squash", "rebase", "fast-forward"] as const).map((method) => (
                <TouchButton
                  key={method}
                  variant={current.pullRequestMergeMethod === method ? "primary" : "secondary"}
                  compact
                  disabled={saving}
                  onClick={() =>
                    void patchSettings({ pullRequestMergeMethod: method }, "PR merge method")
                  }
                >
                  {method}
                </TouchButton>
              ))}
            </div>
          </div>

          <div className="flex min-h-14 items-center justify-between gap-3 rounded-2xl border border-border bg-card px-3.5 py-2.5">
            <div>
              <div className="text-sm font-medium text-foreground">
                Remove agent credits on merge
              </div>
              <div className="text-xs text-muted-foreground">
                Strip co-author trailers when squashing or merging
              </div>
            </div>
            <ToggleSwitch
              checked={current.removeAgentCreditsOnMerge === true}
              disabled={saving}
              label="Remove agent credits on merge"
              onChange={(next) =>
                void patchSettings({ removeAgentCreditsOnMerge: next }, "agent credits policy")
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
                <div className="text-sm font-medium text-foreground">Preview Loopback Tunnel</div>
                <div className="text-xs text-muted-foreground">
                  Allow paired clients to preview localhost ports
                </div>
              </div>
              <ToggleSwitch
                checked={current.enablePreviewTunnel !== false}
                disabled={saving}
                label="Preview Loopback Tunnel"
                onChange={(next) =>
                  void patchSettings({ enablePreviewTunnel: next }, "preview tunnel")
                }
              />
            </div>

            <div className="flex min-h-14 items-center justify-between gap-3 px-3.5 py-2.5">
              <div>
                <div className="text-sm font-medium text-foreground">Agent Browser Access</div>
                <div className="text-xs text-muted-foreground">
                  Allow coding agents to inspect preview tabs
                </div>
              </div>
              <ToggleSwitch
                checked={current.enableAgentBrowserAccess !== false}
                disabled={saving}
                label="Agent Browser Access"
                onChange={(next) =>
                  void patchSettings({ enableAgentBrowserAccess: next }, "agent browser access")
                }
              />
            </div>

            <div className="flex min-h-14 items-center justify-between gap-3 px-3.5 py-2.5">
              <div>
                <div className="text-sm font-medium text-foreground">Require device approval</div>
                <div className="text-xs text-muted-foreground">
                  New CoByte Connect keys wait for host approval
                </div>
              </div>
              <ToggleSwitch
                checked={current.requireConnectDeviceApproval === true}
                disabled={saving}
                label="Require device approval"
                onChange={(next) =>
                  void patchSettings({ requireConnectDeviceApproval: next }, "device approval gate")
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
                  Clean worktree on PR merge
                </div>
                <div className="text-xs text-muted-foreground">
                  Automatically remove merged thread worktrees
                </div>
              </div>
              <ToggleSwitch
                checked={current.storageCleanup?.worktreeOnMerge === true}
                disabled={saving}
                label="Clean worktree on PR merge"
                onChange={(next) =>
                  void patchSettings(
                    {
                      storageCleanup: {
                        ...current.storageCleanup,
                        worktreeOnMerge: next,
                      },
                    },
                    "worktree merge cleanup",
                  )
                }
              />
            </div>

            <div className="flex min-h-14 items-center justify-between gap-3 px-3.5 py-2.5">
              <div>
                <div className="text-sm font-medium text-foreground">
                  Clean worktree on thread delete
                </div>
                <div className="text-xs text-muted-foreground">
                  Reclaim disk space when deleting a worktree thread
                </div>
              </div>
              <ToggleSwitch
                checked={current.storageCleanup?.worktreeOnDelete === true}
                disabled={saving}
                label="Clean worktree on thread delete"
                onChange={(next) =>
                  void patchSettings(
                    {
                      storageCleanup: {
                        ...current.storageCleanup,
                        worktreeOnDelete: next,
                      },
                    },
                    "worktree delete cleanup",
                  )
                }
              />
            </div>

            <div className="flex min-h-12 items-center justify-between px-3.5 py-2.5 text-xs">
              <span className="text-muted-foreground">Usage History Retention</span>
              <PillBadge tone="neutral">
                {String(current.usageHistoryRetentionDays ?? 92)} days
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
