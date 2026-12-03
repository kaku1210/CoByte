import { WS_METHODS, type EnvironmentId } from "@cobyte/contracts";
import { errorDisplayMessage } from "@cobyte/client-runtime/errors";
import {
  createEnvironmentRpcCommand,
  squashAtomCommandFailure,
} from "@cobyte/client-runtime/state/runtime";
import type {
  CreatedProviderStubSummary,
  LocalProviderSummary,
  MappedProviderSummary,
  PortableProviderTemplate,
  PortableSyncManifest,
  ProviderMappingDecision,
  ProviderMappingSuggestion,
} from "@cobyte/shared/portableConfigSync";
import { AsyncResult } from "effect/reactivity";
import { T, useGT, Var } from "gt-react";
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  DownloadIcon,
  GitBranchIcon,
  RefreshCwIcon,
  Settings2Icon,
  ShieldCheckIcon,
  UploadIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { connectionAtomRuntime } from "../../connection/runtime";
import { useStableCallback } from "../../hooks/useStableCallback";
import { m } from "../../i18n/messages";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";

const CONTROL_PLANE_PLUGIN_ID = "builtin.control-plane";

const syncInvokeCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "cobyte:config-sync:invoke",
  tag: WS_METHODS.pluginsInvoke,
});

interface SyncStatusPayload {
  readonly config: {
    readonly repoDir: string;
    readonly remoteUrl: string;
    readonly branch: string;
    readonly lastExportAt?: string | undefined;
    readonly lastImportAt?: string | undefined;
  };
  readonly git: {
    readonly repoExists: boolean;
    readonly isGitRepo: boolean;
    readonly currentBranch: string | null;
    readonly configuredRemoteUrl: string | null;
    readonly headCommitSha: string | null;
    readonly headCommitSubject: string | null;
    readonly headCommitDate: string | null;
    readonly hasUncommittedChanges: boolean;
  };
  readonly hasSnapshot: boolean;
  readonly snapshotManifest: PortableSyncManifest | null;
}

interface ExportPreviewPayload {
  readonly manifest: PortableSyncManifest;
  readonly files: ReadonlyArray<string>;
  readonly secretAuditPassed: boolean;
  readonly strippedFieldCount: number;
  readonly providers: ReadonlyArray<PortableProviderTemplate>;
}

interface PushResultPayload {
  readonly repoDir: string;
  readonly branch: string;
  readonly committed: boolean;
  readonly commitSha: string | null;
  readonly pushed: boolean;
  readonly remoteUrl: string | null;
  readonly manifest: PortableSyncManifest;
  readonly filesWritten: ReadonlyArray<string>;
}

interface PullInspectPayload {
  readonly repoDir: string;
  readonly branch: string;
  readonly pulledFromRemote: boolean;
  readonly manifest: PortableSyncManifest;
  readonly secretAuditPassed: boolean;
  readonly secretViolation?: string | undefined;
  readonly sourceProviders: ReadonlyArray<PortableProviderTemplate>;
  readonly localProviders: ReadonlyArray<LocalProviderSummary>;
  readonly suggestedMappings: ReadonlyArray<ProviderMappingSuggestion>;
  readonly sections: {
    readonly settings: boolean;
    readonly plugins: boolean;
    readonly keybindings: boolean;
    readonly themes: boolean;
  };
  readonly pluginsCount: number;
  readonly keybindingsCount: number;
  readonly themeFiles: ReadonlyArray<string>;
}

interface ApplyImportResultPayload {
  readonly appliedSections: ReadonlyArray<string>;
  readonly mappedProviders: ReadonlyArray<MappedProviderSummary>;
  readonly createdStubs: ReadonlyArray<CreatedProviderStubSummary>;
  readonly skippedProviders: ReadonlyArray<string>;
  readonly pluginsUpdated: ReadonlyArray<string>;
  readonly pluginsSkipped: ReadonlyArray<string>;
  readonly keybindingsApplied: number;
  readonly themesImported: ReadonlyArray<string>;
  readonly warnings: ReadonlyArray<string>;
  readonly importedAt: string;
}

const CREATE_STUB_SELECT_VALUE = "__create_stub__";
const SKIP_SELECT_VALUE = "__skip__";

function selectValueForDecision(decision: ProviderMappingDecision): string {
  if (decision.mode === "map_existing") return `map:${decision.targetInstanceId}`;
  if (decision.mode === "create_stub") return CREATE_STUB_SELECT_VALUE;
  return SKIP_SELECT_VALUE;
}

export function PortableConfigSyncPanel({
  environmentId,
  active,
  onNavigateToProviders,
  onImported,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly active: boolean;
  readonly onNavigateToProviders?: (() => void) | undefined;
  readonly onImported?: (() => void) | undefined;
}) {
  const gt = useGT();
  const invoke = useAtomCommand(syncInvokeCommand, { reportFailure: false });

  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [status, setStatus] = useState<SyncStatusPayload | null>(null);

  const [repoDir, setRepoDir] = useState("");
  const [remoteUrl, setRemoteUrl] = useState("");
  const [branch, setBranch] = useState("main");
  const [commitMessage, setCommitMessage] = useState("");
  const [pushRemote, setPushRemote] = useState(false);
  const [pullRemote, setPullRemote] = useState(false);

  const [exportPreview, setExportPreview] = useState<ExportPreviewPayload | null>(null);
  const [pushResult, setPushResult] = useState<PushResultPayload | null>(null);
  const [inspectResult, setInspectResult] = useState<PullInspectPayload | null>(null);
  const [importResult, setImportResult] = useState<ApplyImportResultPayload | null>(null);

  const [selectedSections, setSelectedSections] = useState({
    settings: true,
    plugins: true,
    keybindings: true,
    themes: true,
  });
  const [providerMappings, setProviderMappings] = useState<
    Readonly<Record<string, ProviderMappingDecision>>
  >({});

  const callSyncMethod = useStableCallback(
    async <T,>(method: string, payload: Record<string, unknown> = {}): Promise<T | null> => {
      if (!environmentId) return null;
      const result = await invoke({
        environmentId,
        input: {
          pluginId: CONTROL_PLANE_PLUGIN_ID,
          method,
          payload,
        },
      });
      if (AsyncResult.isFailure(result)) {
        setErrorText(errorDisplayMessage(squashAtomCommandFailure(result), m));
        return null;
      }
      return result.value.result as T;
    },
  );

  const loadStatus = useStableCallback(async () => {
    if (!environmentId) return;
    setBusy(true);
    setErrorText(null);
    try {
      const next = await callSyncMethod<SyncStatusPayload>("configSyncStatus");
      if (next) {
        setStatus(next);
        setRepoDir(next.config.repoDir);
        setRemoteUrl(next.config.remoteUrl);
        setBranch(next.config.branch);
        if (next.config.remoteUrl.length > 0) {
          setPushRemote(true);
          setPullRemote(true);
        }
      }
    } finally {
      setBusy(false);
    }
  });

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- Loads host Git sync repository status from RPC when the Git Sync tab becomes active.
  useEffect(() => {
    if (!active || !environmentId) return;
    void loadStatus();
  }, [active, environmentId, loadStatus]);

  const handleSaveConfig = async () => {
    setBusy(true);
    setErrorText(null);
    try {
      const next = await callSyncMethod<SyncStatusPayload>("configSyncConfigure", {
        repoDir,
        remoteUrl,
        branch,
      });
      if (next) {
        setStatus(next);
        setRepoDir(next.config.repoDir);
        setRemoteUrl(next.config.remoteUrl);
        setBranch(next.config.branch);
      }
    } finally {
      setBusy(false);
    }
  };

  const handlePreviewExport = async () => {
    setBusy(true);
    setErrorText(null);
    setPushResult(null);
    try {
      const preview = await callSyncMethod<ExportPreviewPayload>("configSyncPreviewExport");
      if (preview) {
        setExportPreview(preview);
      }
    } finally {
      setBusy(false);
    }
  };

  const handlePush = async () => {
    setBusy(true);
    setErrorText(null);
    try {
      const pushed = await callSyncMethod<PushResultPayload>("configSyncPush", {
        commitMessage: commitMessage.trim() || undefined,
        pushRemote,
      });
      if (pushed) {
        setPushResult(pushed);
        setCommitMessage("");
        const refreshed = await callSyncMethod<SyncStatusPayload>("configSyncStatus");
        if (refreshed) setStatus(refreshed);
      }
    } finally {
      setBusy(false);
    }
  };

  const handlePullInspect = async () => {
    setBusy(true);
    setErrorText(null);
    setImportResult(null);
    try {
      const inspected = await callSyncMethod<PullInspectPayload>("configSyncPullInspect", {
        pullRemote,
      });
      if (inspected) {
        setInspectResult(inspected);
        setSelectedSections({
          settings: inspected.sections.settings,
          plugins: inspected.sections.plugins,
          keybindings: inspected.sections.keybindings,
          themes: inspected.sections.themes,
        });
        const nextMappings: Record<string, ProviderMappingDecision> = {};
        for (const suggestion of inspected.suggestedMappings) {
          nextMappings[suggestion.sourceInstanceId] = suggestion.defaultDecision;
        }
        setProviderMappings(nextMappings);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleApplyImport = async () => {
    setBusy(true);
    setErrorText(null);
    try {
      const result = await callSyncMethod<ApplyImportResultPayload>("configSyncApplyImport", {
        sections: selectedSections,
        providerMappings,
      });
      if (result) {
        setImportResult(result);
        const refreshed = await callSyncMethod<SyncStatusPayload>("configSyncStatus");
        if (refreshed) setStatus(refreshed);
        onImported?.();
      }
    } finally {
      setBusy(false);
    }
  };

  const updateProviderDecision = (
    suggestion: ProviderMappingSuggestion,
    selectValue: string,
  ): void => {
    setProviderMappings((prev) => {
      if (selectValue === SKIP_SELECT_VALUE) {
        return { ...prev, [suggestion.sourceInstanceId]: { mode: "skip" } };
      }
      if (selectValue === CREATE_STUB_SELECT_VALUE) {
        const existing = prev[suggestion.sourceInstanceId];
        return {
          ...prev,
          [suggestion.sourceInstanceId]:
            existing?.mode === "create_stub"
              ? existing
              : {
                  mode: "create_stub",
                  targetInstanceId: suggestion.sourceInstanceId,
                  displayName: suggestion.displayName ?? suggestion.sourceInstanceId,
                },
        };
      }
      const targetInstanceId = selectValue.startsWith("map:")
        ? selectValue.slice("map:".length)
        : selectValue;
      return {
        ...prev,
        [suggestion.sourceInstanceId]: {
          mode: "map_existing",
          targetInstanceId,
          updateExternalCompaction: suggestion.hasExternalCompaction,
        },
      };
    });
  };

  return (
    <div data-testid="portable-config-sync-panel" className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-col gap-0.5">
          <div className="flex items-center gap-1.5 text-sm font-medium text-foreground">
            <GitBranchIcon className="size-4 text-primary" />
            <T>Portable Git Config Sync</T>
          </div>
          <p className="text-xs text-muted-foreground">
            <T>
              Sync coordinator templates, model profiles, compaction policies, plugins, keybindings,
              and themes via Git with zero plaintext secrets.
            </T>
          </p>
        </div>
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={busy || !environmentId}
          onClick={() => void loadStatus()}
        >
          <RefreshCwIcon className="size-3.5" />
          <T>Refresh</T>
        </Button>
      </div>

      {errorText ? (
        <div className="rounded-md border border-error/30 bg-error-surface px-3 py-2 text-xs text-error">
          {errorText}
        </div>
      ) : null}

      <section className="flex flex-col gap-3 rounded-lg border border-border bg-muted/20 p-3">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium text-foreground">
            <T>Sync Repository</T>
          </span>
          {status?.git.isGitRepo ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-success/15 px-2 py-0.5 font-mono text-2xs text-success">
              <ShieldCheckIcon className="size-3" />
              {status.git.headCommitSha ? status.git.headCommitSha.slice(0, 7) : gt("Initialized")}
            </span>
          ) : (
            <span className="rounded-full bg-muted px-2 py-0.5 text-2xs text-muted-foreground">
              <T>Not initialized</T>
            </span>
          )}
        </div>

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <label className="flex flex-col gap-1 text-xs">
            <span className="text-muted-foreground">
              <T>Local repository path</T>
            </span>
            <input
              type="text"
              aria-label={gt("Local repository path")}
              value={repoDir}
              onChange={(event) => setRepoDir(event.target.value)}
              className="rounded-md border border-input bg-background px-2.5 py-1.5 font-mono text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            />
          </label>
          <label className="flex flex-col gap-1 text-xs">
            <span className="text-muted-foreground">
              <T>Branch</T>
            </span>
            <input
              type="text"
              aria-label={gt("Branch")}
              value={branch}
              onChange={(event) => setBranch(event.target.value)}
              className="rounded-md border border-input bg-background px-2.5 py-1.5 font-mono text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            />
          </label>
        </div>

        <label className="flex flex-col gap-1 text-xs">
          <span className="text-muted-foreground">
            <T>Git remote URL (optional, SSH or credential helper only)</T>
          </span>
          <input
            type="text"
            aria-label={gt("Git remote URL")}
            placeholder="git@github.com:you/cobyte-config.git"
            value={remoteUrl}
            onChange={(event) => setRemoteUrl(event.target.value)}
            className="rounded-md border border-input bg-background px-2.5 py-1.5 font-mono text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
        </label>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-2xs text-muted-foreground">
            {status?.git.headCommitSubject ? (
              <T>
                Latest commit: <Var>{status.git.headCommitSubject}</Var>
              </T>
            ) : (
              <T>Credentials, API keys, OAuth tokens, and runtime databases are never exported.</T>
            )}
          </span>
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={busy || !environmentId}
            onClick={() => void handleSaveConfig()}
          >
            <T>Save Repository</T>
          </Button>
        </div>
      </section>

      <section className="flex flex-col gap-3 rounded-lg border border-border bg-muted/20 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-medium text-foreground">
            <T>Export &amp; Push</T>
          </span>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={busy || !environmentId}
              onClick={() => void handlePreviewExport()}
            >
              <ShieldCheckIcon className="size-3.5" />
              <T>Preview Export</T>
            </Button>
            <Button
              type="button"
              size="xs"
              disabled={busy || !environmentId}
              onClick={() => void handlePush()}
            >
              <UploadIcon className="size-3.5" />
              {pushRemote ? gt("Export & Push") : gt("Export & Commit")}
            </Button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3 text-xs">
          <label className="inline-flex items-center gap-1.5 text-muted-foreground">
            <input
              type="checkbox"
              checked={pushRemote}
              onChange={(event) => setPushRemote(event.target.checked)}
            />
            <T>Push to remote</T>
          </label>
          <input
            type="text"
            aria-label={gt("Commit message")}
            placeholder={gt("Optional commit message")}
            value={commitMessage}
            onChange={(event) => setCommitMessage(event.target.value)}
            className="min-w-48 flex-1 rounded-md border border-input bg-background px-2.5 py-1 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
        </div>

        {exportPreview ? (
          <div
            data-testid="config-sync-export-preview"
            className="flex flex-col gap-1.5 rounded-md border border-success/30 bg-success/10 p-2.5 text-xs"
          >
            <div className="flex items-center gap-1.5 font-medium text-success">
              <CheckCircle2Icon className="size-3.5" />
              <T>Zero-secret audit passed</T>
            </div>
            <div className="text-muted-foreground">
              <T>
                Providers: <Var>{exportPreview.manifest.summary.providersCount}</Var> · Templates:{" "}
                <Var>{exportPreview.manifest.summary.coordinatorTemplatesCount}</Var> · Profiles:{" "}
                <Var>{exportPreview.manifest.summary.coordinatorProfilesCount}</Var> · Plugins:{" "}
                <Var>{exportPreview.manifest.summary.pluginsCount}</Var> · Keybindings:{" "}
                <Var>{exportPreview.manifest.summary.keybindingsCount}</Var> · Themes:{" "}
                <Var>{exportPreview.manifest.summary.themesCount}</Var> · Stripped fields:{" "}
                <Var>{exportPreview.strippedFieldCount}</Var>
              </T>
            </div>
          </div>
        ) : null}

        {pushResult ? (
          <div className="rounded-md border border-border bg-background/80 p-2.5 text-xs text-foreground">
            {pushResult.pushed ? (
              <T>
                Exported <Var>{pushResult.filesWritten.length}</Var> file(s) on branch{" "}
                <Var>{pushResult.branch}</Var> (
                <Var>{pushResult.commitSha ? pushResult.commitSha.slice(0, 7) : "-"}</Var>) and
                pushed to remote.
              </T>
            ) : (
              <T>
                Exported <Var>{pushResult.filesWritten.length}</Var> file(s) on branch{" "}
                <Var>{pushResult.branch}</Var> (
                <Var>{pushResult.commitSha ? pushResult.commitSha.slice(0, 7) : "-"}</Var>) and
                saved locally.
              </T>
            )}
          </div>
        ) : null}
      </section>

      <section className="flex flex-col gap-3 rounded-lg border border-border bg-muted/20 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-medium text-foreground">
            <T>Pull &amp; Import with Provider Mapping</T>
          </span>
          <div className="flex flex-wrap items-center gap-3">
            <label className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
              <input
                type="checkbox"
                checked={pullRemote}
                onChange={(event) => setPullRemote(event.target.checked)}
              />
              <T>Pull from remote first</T>
            </label>
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={busy || !environmentId}
              onClick={() => void handlePullInspect()}
            >
              <DownloadIcon className="size-3.5" />
              <T>Pull &amp; Inspect</T>
            </Button>
          </div>
        </div>

        {inspectResult ? (
          <div data-testid="config-sync-inspect-result" className="flex flex-col gap-3">
            {!inspectResult.secretAuditPassed ? (
              <div className="flex items-start gap-2 rounded-md border border-error/40 bg-error-surface p-2.5 text-xs text-error">
                <AlertTriangleIcon className="mt-0.5 size-4 shrink-0" />
                <div>
                  <div className="font-medium">
                    <T>Import blocked by zero-secret gate</T>
                  </div>
                  <p>{inspectResult.secretViolation}</p>
                </div>
              </div>
            ) : (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-background/70 px-3 py-2 text-xs">
                  <span className="text-muted-foreground">
                    <T>
                      Snapshot from <Var>{inspectResult.manifest.sourceHost}</Var> ·{" "}
                      <Var>{inspectResult.manifest.exportedAt}</Var>
                    </T>
                  </span>
                  <span className="inline-flex items-center gap-1 font-medium text-success">
                    <ShieldCheckIcon className="size-3.5" />
                    <T>Zero-secret verified</T>
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-4 text-xs">
                  <label className="inline-flex items-center gap-1.5">
                    <input
                      type="checkbox"
                      checked={selectedSections.settings}
                      disabled={!inspectResult.sections.settings}
                      onChange={(event) =>
                        setSelectedSections((prev) => ({
                          ...prev,
                          settings: event.target.checked,
                        }))
                      }
                    />
                    <T>Settings &amp; Coordinator</T>
                  </label>
                  <label className="inline-flex items-center gap-1.5">
                    <input
                      type="checkbox"
                      checked={selectedSections.plugins}
                      disabled={!inspectResult.sections.plugins}
                      onChange={(event) =>
                        setSelectedSections((prev) => ({
                          ...prev,
                          plugins: event.target.checked,
                        }))
                      }
                    />
                    <T>
                      Plugins (<Var>{inspectResult.pluginsCount}</Var>)
                    </T>
                  </label>
                  <label className="inline-flex items-center gap-1.5">
                    <input
                      type="checkbox"
                      checked={selectedSections.keybindings}
                      disabled={!inspectResult.sections.keybindings}
                      onChange={(event) =>
                        setSelectedSections((prev) => ({
                          ...prev,
                          keybindings: event.target.checked,
                        }))
                      }
                    />
                    <T>
                      Keybindings (<Var>{inspectResult.keybindingsCount}</Var>)
                    </T>
                  </label>
                  <label className="inline-flex items-center gap-1.5">
                    <input
                      type="checkbox"
                      checked={selectedSections.themes}
                      disabled={!inspectResult.sections.themes}
                      onChange={(event) =>
                        setSelectedSections((prev) => ({
                          ...prev,
                          themes: event.target.checked,
                        }))
                      }
                    />
                    <T>
                      Themes (<Var>{inspectResult.themeFiles.length}</Var>)
                    </T>
                  </label>
                </div>

                {selectedSections.settings && inspectResult.suggestedMappings.length > 0 ? (
                  <div className="flex flex-col gap-2">
                    <div className="text-xs font-medium text-foreground">
                      <T>Provider Mapping</T>
                    </div>
                    <p className="text-2xs text-muted-foreground">
                      <T>
                        Map each exported provider to an existing local instance, or create a
                        disabled unconfigured stub to set up login / API keys locally after import.
                      </T>
                    </p>
                    <div className="flex flex-col gap-2">
                      {inspectResult.suggestedMappings.map((suggestion) => {
                        const decision =
                          providerMappings[suggestion.sourceInstanceId] ??
                          suggestion.defaultDecision;
                        const matchingLocals = inspectResult.localProviders.filter(
                          (local) => local.driver === suggestion.driver,
                        );
                        const otherLocals = inspectResult.localProviders.filter(
                          (local) => local.driver !== suggestion.driver,
                        );
                        return (
                          <div
                            key={suggestion.sourceInstanceId}
                            data-testid={`provider-mapping-row-${suggestion.sourceInstanceId}`}
                            className="flex flex-col gap-2 rounded-md border border-border bg-background/80 p-2.5 text-xs"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-mono font-medium text-foreground">
                                  {suggestion.sourceInstanceId}
                                </span>
                                <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">
                                  {suggestion.driver}
                                </span>
                                {suggestion.displayName ? (
                                  <span className="text-muted-foreground">
                                    {suggestion.displayName}
                                  </span>
                                ) : null}
                              </div>
                              <select
                                aria-label={gt("Target for {provider}", {
                                  provider: suggestion.sourceInstanceId,
                                })}
                                value={selectValueForDecision(decision)}
                                onChange={(event) =>
                                  updateProviderDecision(suggestion, event.target.value)
                                }
                                className="rounded-md border border-input bg-background px-2 py-1 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                              >
                                {matchingLocals.map((local) => (
                                  <option key={local.instanceId} value={`map:${local.instanceId}`}>
                                    {gt("Map to {target} ({driver})", {
                                      target: local.displayName
                                        ? `${local.displayName} [${local.instanceId}]`
                                        : local.instanceId,
                                      driver: local.driver,
                                    })}
                                  </option>
                                ))}
                                {otherLocals.map((local) => (
                                  <option key={local.instanceId} value={`map:${local.instanceId}`}>
                                    {gt("Map to {target} ({driver})", {
                                      target: local.displayName
                                        ? `${local.displayName} [${local.instanceId}]`
                                        : local.instanceId,
                                      driver: local.driver,
                                    })}
                                  </option>
                                ))}
                                <option value={CREATE_STUB_SELECT_VALUE}>
                                  {gt("Create new unconfigured provider stub")}
                                </option>
                                <option value={SKIP_SELECT_VALUE}>
                                  {gt("Skip this provider")}
                                </option>
                              </select>
                            </div>

                            {decision.mode === "create_stub" ? (
                              <div className="grid grid-cols-1 gap-2 rounded border border-border/60 bg-muted/30 p-2 sm:grid-cols-2">
                                <label className="flex flex-col gap-1 text-2xs">
                                  <span className="text-muted-foreground">
                                    <T>New local provider ID</T>
                                  </span>
                                  <input
                                    type="text"
                                    aria-label={gt("New local provider ID for {provider}", {
                                      provider: suggestion.sourceInstanceId,
                                    })}
                                    value={decision.targetInstanceId}
                                    onChange={(event) =>
                                      setProviderMappings((prev) => ({
                                        ...prev,
                                        [suggestion.sourceInstanceId]: {
                                          ...decision,
                                          targetInstanceId: event.target.value,
                                        },
                                      }))
                                    }
                                    className="rounded border border-input bg-background px-2 py-1 font-mono text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                                  />
                                </label>
                                <label className="flex flex-col gap-1 text-2xs">
                                  <span className="text-muted-foreground">
                                    <T>Display name</T>
                                  </span>
                                  <input
                                    type="text"
                                    aria-label={gt("Display name for {provider}", {
                                      provider: suggestion.sourceInstanceId,
                                    })}
                                    value={decision.displayName ?? ""}
                                    onChange={(event) =>
                                      setProviderMappings((prev) => ({
                                        ...prev,
                                        [suggestion.sourceInstanceId]: {
                                          ...decision,
                                          displayName: event.target.value,
                                        },
                                      }))
                                    }
                                    className="rounded border border-input bg-background px-2 py-1 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                                  />
                                </label>
                              </div>
                            ) : null}

                            <div className="text-2xs text-muted-foreground">
                              {suggestion.reason}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ) : null}

                <div className="flex justify-end">
                  <Button
                    type="button"
                    size="xs"
                    disabled={busy || !environmentId}
                    onClick={() => void handleApplyImport()}
                  >
                    <DownloadIcon className="size-3.5" />
                    <T>Apply Import</T>
                  </Button>
                </div>
              </>
            )}
          </div>
        ) : null}

        {importResult ? (
          <div
            data-testid="config-sync-import-result"
            className="flex flex-col gap-2 rounded-md border border-success/30 bg-success/10 p-3 text-xs"
          >
            <div className="flex items-center gap-1.5 font-medium text-success">
              <CheckCircle2Icon className="size-4" />
              <T>Portable config imported</T>
            </div>
            <div className="text-muted-foreground">
              <T>
                Sections: <Var>{importResult.appliedSections.join(", ") || "-"}</Var> · Mapped:{" "}
                <Var>{importResult.mappedProviders.length}</Var> · Created stubs:{" "}
                <Var>{importResult.createdStubs.length}</Var> · Skipped:{" "}
                <Var>{importResult.skippedProviders.length}</Var> · Plugins updated:{" "}
                <Var>{importResult.pluginsUpdated.length}</Var> · Keybindings:{" "}
                <Var>{importResult.keybindingsApplied}</Var> · Themes:{" "}
                <Var>{importResult.themesImported.length}</Var>
              </T>
            </div>

            {importResult.createdStubs.length > 0 ? (
              <div className="flex flex-col gap-2 rounded border border-warning/40 bg-warning/10 p-2.5">
                <div className="font-medium text-warning">
                  <T>New provider stubs require local login or API key setup</T>
                </div>
                <ul className="list-disc space-y-0.5 pl-4 text-2xs text-foreground">
                  {importResult.createdStubs.map((stub) => (
                    <li key={stub.targetInstanceId}>
                      <span className="font-mono">{stub.targetInstanceId}</span> ({stub.driver}):{" "}
                      {stub.displayName}
                    </li>
                  ))}
                </ul>
                {onNavigateToProviders ? (
                  <div>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={onNavigateToProviders}
                    >
                      <Settings2Icon className="size-3.5" />
                      <T>Open Provider Settings</T>
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : null}

            {importResult.warnings.length > 0 ? (
              <ul className="list-disc space-y-0.5 pl-4 text-2xs text-warning">
                {importResult.warnings.map((warning) => (
                  <li key={warning}>{warning}</li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}
      </section>
    </div>
  );
}
