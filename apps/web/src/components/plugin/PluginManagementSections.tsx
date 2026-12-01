import { T, useGT, Var } from "gt-react";
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  PackageIcon,
  RotateCcwIcon,
  ShieldCheckIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
} from "lucide-react";
import { useState } from "react";

import { Button } from "../ui/button";

export interface ControlPlanePluginListItem {
  readonly transportPluginId?: string;
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly revision: number;
  readonly execution: string;
  readonly trust: string;
  readonly status: "active" | "degraded" | "disabled";
  readonly enabled?: boolean;
  readonly approved?: boolean;
  readonly config?: Readonly<Record<string, unknown>>;
  readonly bundled?: boolean;
  readonly overridden?: boolean;
  readonly bundledVersion?: string;
  readonly activeVersion?: string;
  readonly runtimeKind?: string;
  readonly entryMode?: string;
  readonly description?: string;
  readonly diskSizeBytes?: number;
  readonly restartRequired?: boolean;
}

export interface ControlPlaneRegistryCatalogItemView {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly minApiVersion: string;
  readonly description?: string;
  readonly runtimeKind?: string;
  readonly trust?: string;
  readonly signatureVerified: boolean;
  readonly compatible: boolean;
  readonly incompatibleReason?: string;
  readonly platformLabel: string;
  readonly downloadSizeBytes?: number;
  readonly installed: boolean;
  readonly installedVersion?: string;
  readonly updateAvailable: boolean;
  readonly permissions?: {
    readonly networkHosts?: ReadonlyArray<string>;
    readonly rpcScopes?: ReadonlyArray<string>;
    readonly storage?: string;
  };
}

export interface ControlPlaneRegistryCatalogView {
  readonly hostPlatform: string;
  readonly signatureVerified: boolean;
  readonly keyId?: string;
  readonly generatedAt?: string;
  readonly entries: ReadonlyArray<ControlPlaneRegistryCatalogItemView>;
}

export interface PluginManagementSectionsProps {
  readonly plugins: ReadonlyArray<ControlPlanePluginListItem>;
  readonly registryCatalog: ControlPlaneRegistryCatalogView | null;
  readonly restartRequiredPlugins: ReadonlyArray<string>;
  readonly pendingCleanupCount: number;
  readonly busy: boolean;
  readonly editingPluginId: string | null;
  readonly configDraft: string;
  readonly onConfigDraftChange: (next: string) => void;
  readonly onCancelEditConfig: () => void;
  readonly onSaveConfig: (pluginId: string) => void;
  readonly onTogglePlugin: (plugin: ControlPlanePluginListItem) => void;
  readonly onOpenConfigEditor: (plugin: ControlPlanePluginListItem) => void;
  readonly onInstallPlugin: (pluginId: string) => void;
  readonly onRevertBundled: (pluginId: string) => void;
  readonly onUninstallPlugin: (pluginId: string, deleteData: boolean) => void;
  readonly onRestartApp: () => void;
}

function formatByteSize(bytes: number | undefined): string | null {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function partitionControlPlanePlugins(plugins: ReadonlyArray<ControlPlanePluginListItem>): {
  readonly bundled: ReadonlyArray<ControlPlanePluginListItem>;
  readonly coreBuiltins: ReadonlyArray<ControlPlanePluginListItem>;
  readonly installed: ReadonlyArray<ControlPlanePluginListItem>;
} {
  const bundled: Array<ControlPlanePluginListItem> = [];
  const coreBuiltins: Array<ControlPlanePluginListItem> = [];
  const installed: Array<ControlPlanePluginListItem> = [];
  for (const plugin of plugins) {
    if (plugin.bundled === true) {
      bundled.push(plugin);
    } else if (plugin.trust === "builtin") {
      coreBuiltins.push(plugin);
    } else {
      installed.push(plugin);
    }
  }
  return { bundled, coreBuiltins, installed };
}

export function PluginManagementSections({
  plugins,
  registryCatalog,
  restartRequiredPlugins,
  pendingCleanupCount,
  busy,
  editingPluginId,
  configDraft,
  onConfigDraftChange,
  onCancelEditConfig,
  onSaveConfig,
  onTogglePlugin,
  onOpenConfigEditor,
  onInstallPlugin,
  onRevertBundled,
  onUninstallPlugin,
  onRestartApp,
}: PluginManagementSectionsProps) {
  const gt = useGT();
  const [confirmUninstallId, setConfirmUninstallId] = useState<string | null>(null);
  const [deleteDataOnUninstall, setDeleteDataOnUninstall] = useState(false);

  const { bundled, coreBuiltins, installed } = partitionControlPlanePlugins(plugins);
  const needsRestart = restartRequiredPlugins.length > 0 || pendingCleanupCount > 0;

  const renderPluginCard = (plugin: ControlPlanePluginListItem, allowUninstall: boolean) => {
    const isEnabled = plugin.enabled ?? plugin.status === "active";
    const isEditing = editingPluginId === plugin.id;
    const isConfirmingUninstall = confirmUninstallId === plugin.id;
    const diskSize = formatByteSize(plugin.diskSizeBytes);

    return (
      <div
        key={plugin.id}
        data-cobyte-plugin-card={plugin.id}
        className="flex flex-col gap-2 rounded-md border border-border bg-background/60 p-2.5 text-xs"
      >
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className="truncate font-medium text-foreground">{plugin.name}</span>
            <span className="font-mono text-2xs text-muted-foreground">
              {`${plugin.id} · v${plugin.version}`}
              {diskSize ? ` · ${diskSize}` : ""}
            </span>
          </div>
          <div className="flex shrink-0 flex-wrap items-center justify-end gap-1">
            {plugin.overridden ? (
              <span
                data-cobyte-plugin-overridden={plugin.id}
                className="rounded bg-primary/15 px-1.5 py-0.5 font-mono text-3xs text-primary"
              >
                <T>Overridden</T>
              </span>
            ) : null}
            {plugin.restartRequired ? (
              <span className="rounded bg-warning/15 px-1.5 py-0.5 font-mono text-3xs text-warning">
                <T>Restart needed</T>
              </span>
            ) : null}
            {plugin.runtimeKind ? (
              <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-3xs text-muted-foreground">
                {plugin.runtimeKind}
              </span>
            ) : null}
            <span
              className={
                plugin.status === "active"
                  ? "rounded bg-success/15 px-1.5 py-0.5 font-mono text-3xs text-success"
                  : plugin.status === "degraded"
                    ? "rounded bg-warning/15 px-1.5 py-0.5 font-mono text-3xs text-warning"
                    : "rounded bg-muted px-1.5 py-0.5 font-mono text-3xs text-muted-foreground"
              }
            >
              {plugin.status}
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              variant={isEnabled ? "outline" : "default"}
              disabled={busy}
              onClick={() => onTogglePlugin(plugin)}
            >
              {isEnabled
                ? gt("Disable")
                : plugin.transportPluginId &&
                    !plugins.some((p) => p.id === plugin.transportPluginId)
                  ? gt("Install and enable")
                  : gt("Enable")}
            </Button>
            {plugin.bundled && plugin.overridden ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={busy}
                onClick={() => onRevertBundled(plugin.id)}
              >
                <RotateCcwIcon className="size-3" />
                <T>Revert to bundled</T>
              </Button>
            ) : null}
          </div>

          <div className="flex items-center gap-1">
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={busy}
              onClick={() => onOpenConfigEditor(plugin)}
            >
              <SlidersHorizontalIcon className="size-3" />
              <T>Config</T>
            </Button>
            {allowUninstall ? (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={busy}
                onClick={() => {
                  if (isConfirmingUninstall) {
                    setConfirmUninstallId(null);
                  } else {
                    setConfirmUninstallId(plugin.id);
                    setDeleteDataOnUninstall(false);
                  }
                }}
              >
                <Trash2Icon className="size-3 text-error" />
                <T>Uninstall</T>
              </Button>
            ) : null}
          </div>
        </div>

        {isConfirmingUninstall ? (
          <div
            data-cobyte-uninstall-confirm={plugin.id}
            className="flex flex-col gap-2 rounded border border-error/30 bg-error-surface/30 p-2"
          >
            <label className="flex items-center gap-1.5 text-2xs text-foreground">
              <input
                type="checkbox"
                checked={deleteDataOnUninstall}
                onChange={(e) => setDeleteDataOnUninstall(e.currentTarget.checked)}
              />
              <T>Also delete plugin data</T>
            </label>
            <div className="flex justify-end gap-1.5">
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => setConfirmUninstallId(null)}
              >
                <T>Cancel</T>
              </Button>
              <Button
                type="button"
                size="xs"
                variant="destructive"
                disabled={busy}
                onClick={() => {
                  onUninstallPlugin(plugin.id, deleteDataOnUninstall);
                  setConfirmUninstallId(null);
                }}
              >
                <T>Confirm Uninstall</T>
              </Button>
            </div>
          </div>
        ) : null}

        {isEditing ? (
          <div className="flex flex-col gap-1.5 border-t border-border pt-2">
            <textarea
              value={configDraft}
              onChange={(e) => onConfigDraftChange(e.currentTarget.value)}
              rows={5}
              aria-label={gt("Plugin JSON configuration")}
              className="w-full rounded border border-border bg-background p-2 font-mono text-3xs text-foreground"
            />
            <div className="flex justify-end gap-1.5">
              <Button type="button" size="xs" variant="ghost" onClick={onCancelEditConfig}>
                <T>Cancel</T>
              </Button>
              <Button
                type="button"
                size="xs"
                variant="default"
                disabled={busy}
                onClick={() => onSaveConfig(plugin.id)}
              >
                <T>Save &amp; Hot Reload</T>
              </Button>
            </div>
          </div>
        ) : null}
      </div>
    );
  };

  return (
    <div className="flex flex-col gap-4">
      {needsRestart ? (
        <section
          data-cobyte-restart-banner="true"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/40 bg-warning/10 p-3 text-xs"
        >
          <div className="flex flex-col gap-0.5">
            <div className="flex items-center gap-1.5 font-medium text-warning">
              <AlertTriangleIcon className="size-3.5" />
              <T>Restart required to finish plugin changes</T>
            </div>
            <span className="text-2xs text-muted-foreground">
              {restartRequiredPlugins.length > 0 ? (
                <T>
                  Updated desktop plugins: <Var>{restartRequiredPlugins.join(", ")}</Var>
                </T>
              ) : (
                <T>
                  Deferred Windows file cleanups pending: <Var>{pendingCleanupCount}</Var>
                </T>
              )}
            </span>
          </div>
          <Button type="button" size="xs" variant="default" disabled={busy} onClick={onRestartApp}>
            <T>Restart CoByte</T>
          </Button>
        </section>
      ) : null}

      <section data-cobyte-plugins-section="bundled" className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium text-foreground">
            <T>Bundled · Default On</T>
          </span>
          <span className="font-mono text-2xs text-muted-foreground">
            {bundled.length + coreBuiltins.length}
          </span>
        </div>
        {bundled.length === 0 && coreBuiltins.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            <T>Click Refresh Registry to inspect live plugins from the CoByte server.</T>
          </p>
        ) : (
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {bundled.map((plugin) => renderPluginCard(plugin, false))}
            {coreBuiltins.map((plugin) => renderPluginCard(plugin, false))}
          </div>
        )}
      </section>

      <section data-cobyte-plugins-section="installed" className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium text-foreground">
            <T>Installed On-Demand</T>
          </span>
          <span className="font-mono text-2xs text-muted-foreground">{installed.length}</span>
        </div>
        {installed.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            <T>No additional on-demand plugins installed yet.</T>
          </p>
        ) : (
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {installed.map((plugin) => renderPluginCard(plugin, true))}
          </div>
        )}
      </section>

      <section data-cobyte-plugins-section="registry" className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
            <PackageIcon className="size-3.5 text-muted-foreground" />
            <T>Registry Catalog</T>
          </div>
          {registryCatalog ? (
            <div className="flex items-center gap-1.5 font-mono text-2xs text-muted-foreground">
              <span>{registryCatalog.hostPlatform}</span>
              {registryCatalog.signatureVerified ? (
                <span className="inline-flex items-center gap-1 rounded bg-success/15 px-1.5 py-0.5 text-3xs text-success">
                  <ShieldCheckIcon className="size-3" />
                  <T>Ed25519 verified</T>
                </span>
              ) : null}
            </div>
          ) : null}
        </div>
        {!registryCatalog ||
        !Array.isArray(registryCatalog.entries) ||
        registryCatalog.entries.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            <T>
              No remote plugin catalog entries configured. Signed prebuilt plugins will appear here
              when a registry feed is connected.
            </T>
          </p>
        ) : (
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {registryCatalog.entries.map((entry) => {
              const sizeLabel = formatByteSize(entry.downloadSizeBytes);
              return (
                <div
                  key={entry.id}
                  data-cobyte-catalog-item={entry.id}
                  className="flex flex-col gap-1.5 rounded-md border border-border bg-background/50 p-2.5 text-xs"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex min-w-0 flex-col">
                      <span className="truncate font-medium text-foreground">{entry.name}</span>
                      <span className="font-mono text-2xs text-muted-foreground">
                        {`${entry.id} · v${entry.version} · ${entry.platformLabel}`}
                        {sizeLabel ? ` · ${sizeLabel}` : ""}
                      </span>
                    </div>
                    {entry.installed ? (
                      <span className="inline-flex shrink-0 items-center gap-1 rounded bg-success/15 px-1.5 py-0.5 font-mono text-3xs text-success">
                        <CheckCircle2Icon className="size-3" />
                        <T>Installed</T>
                      </span>
                    ) : !entry.compatible ? (
                      <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-3xs text-muted-foreground">
                        <T>Incompatible</T>
                      </span>
                    ) : null}
                  </div>
                  {entry.signatureVerified &&
                  entry.compatible &&
                  (!entry.installed || entry.updateAvailable) ? (
                    <Button
                      disabled={busy}
                      size="xs"
                      variant="outline"
                      onClick={() => onInstallPlugin(entry.id)}
                    >
                      <T>Install</T>
                    </Button>
                  ) : null}
                  {entry.description ? (
                    <p className="text-2xs text-muted-foreground">{entry.description}</p>
                  ) : null}
                  {entry.incompatibleReason ? (
                    <p className="text-2xs text-warning">{entry.incompatibleReason}</p>
                  ) : null}
                  {entry.permissions?.networkHosts && entry.permissions.networkHosts.length > 0 ? (
                    <div className="font-mono text-3xs text-muted-foreground">
                      <T>
                        Network: <Var>{entry.permissions.networkHosts.join(", ")}</Var>
                      </T>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
