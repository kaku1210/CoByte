import { WS_METHODS, type EnvironmentId } from "@cobyte/contracts";
import { errorDisplayMessage } from "@cobyte/client-runtime/errors";
import {
  createEnvironmentRpcCommand,
  squashAtomCommandFailure,
} from "@cobyte/client-runtime/state/runtime";
import type {
  PortableProviderTemplate,
  PortableSyncManifest,
  ProviderMappingDecision,
} from "@cobyte/shared/portableConfigSync";
import { AsyncResult } from "effect/reactivity";
import { T, useGT, Var } from "gt-react";
import {
  CheckCircle2Icon,
  DownloadIcon,
  GitBranchIcon,
  RefreshCwIcon,
  ShieldCheckIcon,
  UploadIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { connectionAtomRuntime } from "../../connection/runtime";
import { useStableCallback } from "../../hooks/useStableCallback";
import { m } from "../../i18n/messages";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  PortableConfigImportResultBanner,
  PortableConfigImportReview,
  PortableConfigJsonSection,
  type PortableConfigApplyImportPayload,
  type PortableConfigInspectCommonPayload,
  type PortableConfigSectionSelection,
} from "./PortableConfigJsonSection";

const CONTROL_PLANE_PLUGIN_ID = "builtin.control-plane";

const syncInvokeCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "cobyte:config-sync:invoke",
  tag: WS_METHODS.pluginsInvoke,
});

async function runWithFinally<T>(run: () => Promise<T>, cleanup: () => void): Promise<T> {
  try {
    return await run();
  } finally {
    cleanup();
  }
}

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

interface PullInspectPayload extends PortableConfigInspectCommonPayload {
  readonly repoDir: string;
  readonly branch: string;
  readonly pulledFromRemote: boolean;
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
  const [importResult, setImportResult] = useState<PortableConfigApplyImportPayload | null>(null);

  const [selectedSections, setSelectedSections] = useState<PortableConfigSectionSelection>({
    settings: true,
    clientSettings: false,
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
    await runWithFinally(
      async () => {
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
      },
      () => setBusy(false),
    );
  });

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- Loads host Git sync repository status from RPC when the Config Sync tab becomes active.
  useEffect(() => {
    if (!active || !environmentId) return;
    void loadStatus();
  }, [active, environmentId, loadStatus]);

  const handleSaveConfig = async () => {
    setBusy(true);
    setErrorText(null);
    await runWithFinally(
      async () => {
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
      },
      () => setBusy(false),
    );
  };

  const handlePreviewExport = async () => {
    setBusy(true);
    setErrorText(null);
    setPushResult(null);
    await runWithFinally(
      async () => {
        const preview = await callSyncMethod<ExportPreviewPayload>("configSyncPreviewExport");
        if (preview) {
          setExportPreview(preview);
        }
      },
      () => setBusy(false),
    );
  };

  const handlePush = async () => {
    setBusy(true);
    setErrorText(null);
    await runWithFinally(
      async () => {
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
      },
      () => setBusy(false),
    );
  };

  const handlePullInspect = async () => {
    setBusy(true);
    setErrorText(null);
    setImportResult(null);
    await runWithFinally(
      async () => {
        const inspected = await callSyncMethod<PullInspectPayload>("configSyncPullInspect", {
          pullRemote,
        });
        if (inspected) {
          setInspectResult(inspected);
          setSelectedSections({
            settings: inspected.sections.settings,
            clientSettings: false,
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
      },
      () => setBusy(false),
    );
  };

  const handleApplyImport = async () => {
    setBusy(true);
    setErrorText(null);
    await runWithFinally(
      async () => {
        const result = await callSyncMethod<PortableConfigApplyImportPayload>(
          "configSyncApplyImport",
          {
            sections: {
              settings: selectedSections.settings,
              plugins: selectedSections.plugins,
              keybindings: selectedSections.keybindings,
              themes: selectedSections.themes,
            },
            providerMappings,
          },
        );
        if (result) {
          setImportResult(result);
          const refreshed = await callSyncMethod<SyncStatusPayload>("configSyncStatus");
          if (refreshed) setStatus(refreshed);
          onImported?.();
        }
      },
      () => setBusy(false),
    );
  };

  return (
    <div data-testid="portable-config-sync-panel" className="flex flex-col gap-4">
      <PortableConfigJsonSection
        environmentId={environmentId}
        onNavigateToProviders={onNavigateToProviders}
        onImported={onImported}
      />

      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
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
          <PortableConfigImportReview
            inspectResult={inspectResult}
            selectedSections={selectedSections}
            onChangeSections={setSelectedSections}
            providerMappings={providerMappings}
            onChangeProviderMappings={setProviderMappings}
            busy={busy}
            disabled={!environmentId}
            onApply={() => void handleApplyImport()}
            testIdPrefix="config-sync"
          />
        ) : null}

        {importResult ? (
          <PortableConfigImportResultBanner
            importResult={importResult}
            onNavigateToProviders={onNavigateToProviders}
            testIdPrefix="config-sync"
          />
        ) : null}
      </section>
    </div>
  );
}
