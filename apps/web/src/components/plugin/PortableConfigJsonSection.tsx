import { WS_METHODS, type ClientSettingsPatch, type EnvironmentId } from "@cobyte/contracts";
import { errorDisplayMessage } from "@cobyte/client-runtime/errors";
import {
  createEnvironmentRpcCommand,
  squashAtomCommandFailure,
} from "@cobyte/client-runtime/state/runtime";
import type {
  CreatedProviderStubSummary,
  LocalProviderSummary,
  MappedProviderSummary,
  PortableConfigBundle,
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
  ClipboardPasteIcon,
  DownloadIcon,
  FileJsonIcon,
  GitBranchIcon,
  Settings2Icon,
  ShieldCheckIcon,
  UploadIcon,
} from "lucide-react";
import { useRef, useState } from "react";

import { connectionAtomRuntime } from "../../connection/runtime";
import { useStableCallback } from "../../hooks/useStableCallback";
import { m } from "../../i18n/messages";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";

const CONTROL_PLANE_PLUGIN_ID = "builtin.control-plane";

const bundleSyncInvokeCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "cobyte:config-bundle:invoke",
  tag: WS_METHODS.pluginsInvoke,
});

export interface PortableConfigExportBundlePayload {
  readonly bundle: PortableConfigBundle;
  readonly suggestedFileName: string;
  readonly manifest: PortableSyncManifest;
  readonly secretAuditPassed: boolean;
  readonly strippedFieldCount: number;
}

export interface PortableConfigInspectCommonPayload {
  readonly manifest: PortableSyncManifest;
  readonly secretAuditPassed: boolean;
  readonly secretViolation?: string | undefined;
  readonly sourceProviders: ReadonlyArray<PortableProviderTemplate>;
  readonly localProviders: ReadonlyArray<LocalProviderSummary>;
  readonly suggestedMappings: ReadonlyArray<ProviderMappingSuggestion>;
  readonly sections: {
    readonly settings: boolean;
    readonly clientSettings?: boolean | undefined;
    readonly plugins: boolean;
    readonly keybindings: boolean;
    readonly themes: boolean;
  };
  readonly clientSettingsKeyCount?: number | undefined;
  readonly pluginsCount: number;
  readonly keybindingsCount: number;
  readonly themeFiles: ReadonlyArray<string>;
}

export interface PortableConfigApplyImportPayload {
  readonly source?: "file" | "inline" | "git-repo" | undefined;
  readonly appliedSections: ReadonlyArray<string>;
  readonly mappedProviders: ReadonlyArray<MappedProviderSummary>;
  readonly createdStubs: ReadonlyArray<CreatedProviderStubSummary>;
  readonly skippedProviders: ReadonlyArray<string>;
  readonly pluginsUpdated: ReadonlyArray<string>;
  readonly pluginsSkipped: ReadonlyArray<string>;
  readonly keybindingsApplied: number;
  readonly themesImported: ReadonlyArray<string>;
  readonly clientSettingsPatch?: Readonly<Record<string, unknown>> | undefined;
  readonly warnings: ReadonlyArray<string>;
  readonly importedAt: string;
}

export interface PortableConfigSectionSelection {
  readonly settings: boolean;
  readonly clientSettings: boolean;
  readonly plugins: boolean;
  readonly keybindings: boolean;
  readonly themes: boolean;
}

const CREATE_STUB_SELECT_VALUE = "__create_stub__";
const SKIP_SELECT_VALUE = "__skip__";

function selectValueForDecision(decision: ProviderMappingDecision): string {
  if (decision.mode === "map_existing") return `map:${decision.targetInstanceId}`;
  if (decision.mode === "create_stub") return CREATE_STUB_SELECT_VALUE;
  return SKIP_SELECT_VALUE;
}

function downloadJsonFile(fileName: string, content: string): void {
  if (typeof document === "undefined" || typeof URL === "undefined") return;
  const blob = new Blob([content], { type: "application/json;charset=utf-8" });
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(objectUrl);
}

async function loadClientSettingsSnapshot(): Promise<Record<string, unknown>> {
  const { getClientSettings } = await import("../../hooks/useSettings");
  return getClientSettings() as unknown as Record<string, unknown>;
}

async function persistClientSettingsPatchLazy(patch: ClientSettingsPatch): Promise<void> {
  const { persistClientSettingsPatch } = await import("../../hooks/useSettings");
  persistClientSettingsPatch(patch);
}

async function runWithFinally<T>(run: () => Promise<T>, cleanup: () => void): Promise<T> {
  try {
    return await run();
  } finally {
    cleanup();
  }
}

export function PortableConfigImportReview({
  inspectResult,
  selectedSections,
  onChangeSections,
  providerMappings,
  onChangeProviderMappings,
  busy,
  disabled,
  onApply,
  testIdPrefix,
}: {
  readonly inspectResult: PortableConfigInspectCommonPayload;
  readonly selectedSections: PortableConfigSectionSelection;
  readonly onChangeSections: (next: PortableConfigSectionSelection) => void;
  readonly providerMappings: Readonly<Record<string, ProviderMappingDecision>>;
  readonly onChangeProviderMappings: (
    updater: (
      prev: Readonly<Record<string, ProviderMappingDecision>>,
    ) => Readonly<Record<string, ProviderMappingDecision>>,
  ) => void;
  readonly busy: boolean;
  readonly disabled: boolean;
  readonly onApply: () => void;
  readonly testIdPrefix: string;
}) {
  const gt = useGT();

  const updateProviderDecision = (
    suggestion: ProviderMappingSuggestion,
    selectValue: string,
  ): void => {
    onChangeProviderMappings((prev) => {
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
    <div data-testid={`${testIdPrefix}-inspect-result`} className="flex flex-col gap-3">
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
                  onChangeSections({
                    ...selectedSections,
                    settings: event.target.checked,
                  })
                }
              />
              <T>Settings &amp; Coordinator</T>
            </label>
            {inspectResult.sections.clientSettings ? (
              <label className="inline-flex items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={selectedSections.clientSettings}
                  onChange={(event) =>
                    onChangeSections({
                      ...selectedSections,
                      clientSettings: event.target.checked,
                    })
                  }
                />
                <T>
                  Client UI (<Var>{inspectResult.clientSettingsKeyCount ?? 0}</Var>)
                </T>
              </label>
            ) : null}
            <label className="inline-flex items-center gap-1.5">
              <input
                type="checkbox"
                checked={selectedSections.plugins}
                disabled={!inspectResult.sections.plugins}
                onChange={(event) =>
                  onChangeSections({
                    ...selectedSections,
                    plugins: event.target.checked,
                  })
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
                  onChangeSections({
                    ...selectedSections,
                    keybindings: event.target.checked,
                  })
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
                  onChangeSections({
                    ...selectedSections,
                    themes: event.target.checked,
                  })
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
                  Map each exported provider to an existing local instance, or create a disabled
                  unconfigured stub to set up login / API keys locally after import.
                </T>
              </p>
              <div className="flex flex-col gap-2">
                {inspectResult.suggestedMappings.map((suggestion) => {
                  const decision =
                    providerMappings[suggestion.sourceInstanceId] ?? suggestion.defaultDecision;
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
                            <span className="text-muted-foreground">{suggestion.displayName}</span>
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
                          <option value={SKIP_SELECT_VALUE}>{gt("Skip this provider")}</option>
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
                                onChangeProviderMappings((prev) => ({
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
                                onChangeProviderMappings((prev) => ({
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

                      <div className="text-2xs text-muted-foreground">{suggestion.reason}</div>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}

          <div className="flex justify-end">
            <Button type="button" size="xs" disabled={busy || disabled} onClick={onApply}>
              <DownloadIcon className="size-3.5" />
              <T>Apply Import</T>
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

export function PortableConfigImportResultBanner({
  importResult,
  onNavigateToProviders,
  testIdPrefix,
}: {
  readonly importResult: PortableConfigApplyImportPayload;
  readonly onNavigateToProviders?: (() => void) | undefined;
  readonly testIdPrefix: string;
}) {
  return (
    <div
      data-testid={`${testIdPrefix}-import-result`}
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
              <Button type="button" size="xs" variant="outline" onClick={onNavigateToProviders}>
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
  );
}

export function PortableConfigJsonSection({
  environmentId,
  onNavigateToProviders,
  onOpenGitSync,
  onImported,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly onNavigateToProviders?: (() => void) | undefined;
  readonly onOpenGitSync?: (() => void) | undefined;
  readonly onImported?: (() => void) | undefined;
}) {
  const gt = useGT();
  const invoke = useAtomCommand(bundleSyncInvokeCommand, { reportFailure: false });
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [exportInfo, setExportInfo] = useState<{
    readonly fileName: string;
    readonly manifest: PortableSyncManifest;
    readonly strippedFieldCount: number;
  } | null>(null);

  const [pasteOpen, setPasteOpen] = useState(false);
  const [pastedJson, setPastedJson] = useState("");
  const [loadedBundleJson, setLoadedBundleJson] = useState<string | null>(null);
  const [loadedFileName, setLoadedFileName] = useState<string | null>(null);
  const [inspectResult, setInspectResult] = useState<PortableConfigInspectCommonPayload | null>(
    null,
  );
  const [importResult, setImportResult] = useState<PortableConfigApplyImportPayload | null>(null);
  const [selectedSections, setSelectedSections] = useState<PortableConfigSectionSelection>({
    settings: true,
    clientSettings: true,
    plugins: true,
    keybindings: true,
    themes: true,
  });
  const [providerMappings, setProviderMappings] = useState<
    Readonly<Record<string, ProviderMappingDecision>>
  >({});

  const callControlMethod = useStableCallback(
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

  const handleExportJson = async () => {
    setBusy(true);
    setErrorText(null);
    await runWithFinally(
      async () => {
        const clientSettings = await loadClientSettingsSnapshot();
        const exported = await callControlMethod<PortableConfigExportBundlePayload>(
          "configSyncExportBundle",
          { clientSettings },
        );
        if (exported) {
          const serialized = `${JSON.stringify(exported.bundle, null, 2)}\n`;
          downloadJsonFile(exported.suggestedFileName, serialized);
          setExportInfo({
            fileName: exported.suggestedFileName,
            manifest: exported.manifest,
            strippedFieldCount: exported.strippedFieldCount,
          });
        }
      },
      () => setBusy(false),
    );
  };

  const inspectBundleText = async (jsonText: string, fileName: string | null) => {
    const trimmed = jsonText.trim();
    if (!trimmed) {
      setErrorText(gt("Paste or select a valid CoByte configuration JSON file."));
      return;
    }
    setBusy(true);
    setErrorText(null);
    setImportResult(null);
    await runWithFinally(
      async () => {
        const inspected = await callControlMethod<PortableConfigInspectCommonPayload>(
          "configSyncInspectBundle",
          { bundleJson: trimmed },
        );
        if (inspected) {
          setLoadedBundleJson(trimmed);
          setLoadedFileName(fileName);
          setInspectResult(inspected);
          setSelectedSections({
            settings: inspected.sections.settings,
            clientSettings: inspected.sections.clientSettings === true,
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

  const handleFileChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    try {
      const text = await file.text();
      setPasteOpen(false);
      await inspectBundleText(text, file.name);
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : String(err));
    }
  };

  const handleApplyJsonImport = async () => {
    if (!loadedBundleJson) return;
    setBusy(true);
    setErrorText(null);
    await runWithFinally(
      async () => {
        const applied = await callControlMethod<PortableConfigApplyImportPayload>(
          "configSyncApplyImport",
          {
            bundleJson: loadedBundleJson,
            sections: selectedSections,
            providerMappings,
          },
        );
        if (applied) {
          if (selectedSections.clientSettings && applied.clientSettingsPatch) {
            await persistClientSettingsPatchLazy(
              applied.clientSettingsPatch as ClientSettingsPatch,
            );
          }
          setImportResult(applied);
          onImported?.();
        }
      },
      () => setBusy(false),
    );
  };

  return (
    <section
      data-testid="portable-config-json-section"
      className="flex flex-col gap-3 rounded-lg border border-border bg-muted/20 p-3"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex flex-col gap-0.5">
          <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
            <FileJsonIcon className="size-4 text-primary" />
            <T>Single-File JSON Export &amp; Import</T>
          </div>
          <p className="text-2xs text-muted-foreground">
            <T>
              Export or import a single secret-free JSON file with providers, coordinator templates,
              plugins, keybindings, themes, and UI preferences.
            </T>
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="xs"
            disabled={busy || !environmentId}
            onClick={() => void handleExportJson()}
          >
            <UploadIcon className="size-3.5" />
            <T>Export JSON</T>
          </Button>
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={busy || !environmentId}
            onClick={() => fileInputRef.current?.click()}
          >
            <DownloadIcon className="size-3.5" />
            <T>Import JSON File</T>
          </Button>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={busy || !environmentId}
            onClick={() => setPasteOpen((prev) => !prev)}
          >
            <ClipboardPasteIcon className="size-3.5" />
            <T>Paste JSON</T>
          </Button>
          {onOpenGitSync ? (
            <Button type="button" size="xs" variant="ghost" onClick={onOpenGitSync}>
              <GitBranchIcon className="size-3.5" />
              <T>Git Sync</T>
            </Button>
          ) : null}
        </div>
      </div>

      <input
        ref={fileInputRef}
        type="file"
        accept=".json,application/json"
        data-testid="portable-config-json-file-input"
        className="hidden"
        onChange={(event) => void handleFileChange(event)}
      />

      <p className="text-2xs text-muted-foreground">
        <T>
          You can also drop a CoByte config JSON file into chat and ask the AI to inspect and import
          it with your provider mappings.
        </T>
      </p>

      {errorText ? (
        <div className="rounded-md border border-error/30 bg-error-surface px-3 py-2 text-xs text-error">
          {errorText}
        </div>
      ) : null}

      {exportInfo ? (
        <div
          data-testid="portable-config-json-export-result"
          className="flex flex-col gap-1 rounded-md border border-success/30 bg-success/10 p-2.5 text-xs"
        >
          <div className="flex items-center gap-1.5 font-medium text-success">
            <CheckCircle2Icon className="size-3.5" />
            <T>
              Exported <Var>{exportInfo.fileName}</Var> (zero-secret audit passed)
            </T>
          </div>
          <div className="text-muted-foreground">
            <T>
              Providers: <Var>{exportInfo.manifest.summary.providersCount}</Var> · Templates:{" "}
              <Var>{exportInfo.manifest.summary.coordinatorTemplatesCount}</Var> · Profiles:{" "}
              <Var>{exportInfo.manifest.summary.coordinatorProfilesCount}</Var> · Plugins:{" "}
              <Var>{exportInfo.manifest.summary.pluginsCount}</Var> · Keybindings:{" "}
              <Var>{exportInfo.manifest.summary.keybindingsCount}</Var> · Client UI:{" "}
              <Var>{exportInfo.manifest.summary.clientSettingsCount ?? 0}</Var> · Stripped fields:{" "}
              <Var>{exportInfo.strippedFieldCount}</Var>
            </T>
          </div>
        </div>
      ) : null}

      {pasteOpen ? (
        <div className="flex flex-col gap-2 rounded-md border border-border bg-background/70 p-2.5">
          <textarea
            aria-label={gt("Paste portable configuration JSON")}
            rows={5}
            value={pastedJson}
            onChange={(event) => setPastedJson(event.target.value)}
            placeholder={gt("Paste portable configuration JSON")}
            className="w-full rounded-md border border-input bg-background p-2 font-mono text-2xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={busy || !environmentId || pastedJson.trim().length === 0}
              onClick={() => void inspectBundleText(pastedJson, null)}
            >
              <ShieldCheckIcon className="size-3.5" />
              <T>Inspect JSON</T>
            </Button>
          </div>
        </div>
      ) : null}

      {loadedFileName && inspectResult ? (
        <div className="text-2xs text-muted-foreground">
          <T>
            Loaded file: <Var>{loadedFileName}</Var>
          </T>
        </div>
      ) : null}

      {inspectResult ? (
        <PortableConfigImportReview
          inspectResult={inspectResult}
          selectedSections={selectedSections}
          onChangeSections={setSelectedSections}
          providerMappings={providerMappings}
          onChangeProviderMappings={setProviderMappings}
          busy={busy}
          disabled={!environmentId}
          onApply={() => void handleApplyJsonImport()}
          testIdPrefix="config-json"
        />
      ) : null}

      {importResult ? (
        <PortableConfigImportResultBanner
          importResult={importResult}
          onNavigateToProviders={onNavigateToProviders}
          testIdPrefix="config-json"
        />
      ) : null}
    </section>
  );
}
