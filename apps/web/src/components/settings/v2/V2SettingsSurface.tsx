// cobyte-idea-sync:cobyte-web-ui-v2
import {
  createEnvironmentRpcCommand,
  squashAtomCommandFailure,
} from "@cobyte/client-runtime/state/runtime";
import {
  createDockPanelDescriptor,
  findGroupContainingPanel,
  workspaceLayoutPresetLabel,
  type WorkspaceLayoutPresetId,
} from "@cobyte/client-runtime/state/workspace-layout";
import {
  WS_METHODS,
  type EnvironmentId,
  type ProviderInstanceId,
  type ScheduledTaskId,
} from "@cobyte/contracts";
import { resolveEventKeys } from "@cobyte/shared/keybindings";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { AsyncResult } from "effect/reactivity";
import { msg, useMessages } from "gt-react";
import {
  AlertTriangleIcon,
  ArrowLeftIcon,
  CheckIcon,
  Columns2Icon,
  RefreshCwIcon,
  RotateCcwIcon,
  SearchIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";

import { connectionAtomRuntime } from "~/connection/runtime";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useTheme } from "~/hooks/useTheme";
import { cn, normalizeSearchText } from "~/lib/utils";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { useEnvironments } from "~/state/environments";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  useV2Appearance,
  type V2AppearanceMode,
  type V2DarkMaterialId,
  type V2GlassTierPreference,
  type V2LightMaterialId,
} from "~/v2Appearance";
import { BotsNapCatPanel } from "../../plugin/BotsNapCatPanel";
import { LegacyMigrationPanel } from "../../plugin/LegacyMigrationPanel";
import {
  PluginManagementSections,
  type ControlPlanePluginListItem,
  type ControlPlaneRegistryCatalogView,
} from "../../plugin/PluginManagementSections";
import { setPendingApprovalCount, usePluginSlotState } from "../../plugin/PluginSlotStore";
// end-cobyte-idea-sync:cobyte-web-ui-v2
import { PluginSettingsSidebarGroup } from "../../plugin/PluginUiSlots"; // cobyte-seam-import:ui-slots-v01
// cobyte-idea-sync:cobyte-web-ui-v2
import { PortableConfigSyncPanel } from "../../plugin/PortableConfigSyncPanel";
import { RemoteControlPanel } from "../../plugin/RemoteControlPanel";
import { TokenOptimizerXRayPanel } from "../../plugin/TokenOptimizerXRayPanel";
import { isHostedByThisApp } from "../../sidebar/useUpdateEverything";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { Kbd } from "../../ui/kbd";
import { useWorkspaceLayoutStore } from "../../workspace/workspaceLayoutStore";
import { AppearanceSettingsPanel } from "../AppearanceSettingsPanel";
import { ArchivedThreadsPanel } from "../ArchivedThreadsPanel";
import { ConnectionsSettings } from "../ConnectionsSettings";
import { DiagnosticsSettingsPanel } from "../DiagnosticsSettings";
import { ExternalTunnelSettings } from "../ExternalTunnelSettings";
import { BrowserSettingsPanel } from "../IntegrationsSettings";
import { KeybindingsSettingsPanel } from "../KeybindingsSettings";
import { LabsSettingsPanel } from "../LabsSettingsPanel";
import { OpenSourceLicensesPanel } from "../OpenSourceLicenses";
import { ProjectsSettings } from "../ProjectsSettings";
import { ProviderSettingsPanel } from "../ProviderSettingsPanel";
import { ScheduledTasksSettings } from "../ScheduledTasksSettings";
import {
  AboutSettingsPanel,
  ChatSettingsPanel,
  DiffsSettingsPanel,
  GeneralSettingsPanel,
  MaintenanceSettingsPanel,
  ThreadsSettingsPanel,
  useSettingsRestore,
} from "../SettingsPanels";
import {
  SettingsScopeProvider,
  useOptionalSettingsScope,
  useSettingsScope,
} from "../SettingsScopeContext";
import { SnapShotSettings } from "../SnapShotSettings";
import { SourceControlSettingsPanel } from "../SourceControlSettings";
import { WorktreesSettingsPanel } from "../WorktreesSettings";
import { scrollToSettingsTarget } from "../settingsLayout";
import type { SettingsScopeSearch } from "../settingsScope";
import {
  revealSettingsSearchTarget,
  searchSettings,
  SETTINGS_SECTION_LABELS,
  type SettingsPath,
} from "../settingsSearch";
import { useAvailableSettingsSearchItems } from "../useAvailableSettingsSearchItems";
import { V2PrivacyAndFirewallSettings } from "./V2PrivacyAndFirewallSettings";

const V2_SETTINGS_CATEGORIES = [
  "general-workspace",
  "models-agents",
  "appearance-layout",
  "plugins-extensions",
  "bots-remote",
  "privacy-firewall",
  "storage-diagnostics",
] as const;

export type V2SettingsCategoryId = (typeof V2_SETTINGS_CATEGORIES)[number];

const V2_SETTINGS_CATEGORY_LABELS: Readonly<Record<V2SettingsCategoryId, string>> = {
  "general-workspace": msg("General & Workspace"),
  "models-agents": msg("Models & Agents"),
  "appearance-layout": msg("Appearance & Layout"),
  "plugins-extensions": msg("Plugins & Extensions"),
  "bots-remote": msg("Bots & Remote"),
  "privacy-firewall": msg("Privacy & Firewall"),
  "storage-diagnostics": msg("Storage, Diagnostics & Updates"),
};

export interface V2SettingsSurfaceProps {
  readonly activeCategory?: V2SettingsCategoryId | undefined;
  readonly activeAnchor?: string | null | undefined;
  readonly onCategoryChange?: ((category: V2SettingsCategoryId) => void) | undefined;
  readonly onAnchorChange?: ((anchor: string | null) => void) | undefined;
  readonly onClose?: (() => void) | undefined;
  readonly onToggleSideBySide?: (() => void) | undefined;
  readonly mode?: "sheet" | "split" | undefined;
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly providerInstanceId?: ProviderInstanceId | undefined;
  readonly scheduledTaskId?: ScheduledTaskId | undefined;
  readonly pluginSettingsSlot?: ReactNode | undefined;
  readonly className?: string | undefined;
}

const SETTINGS_DOCK_PANEL_ID = "settings";

const V2_LAYOUT_PRESET_IDS: readonly WorkspaceLayoutPresetId[] = [
  "underdir",
  "standard",
  "drawer",
  "focus",
  "pair",
  "wall",
];

const pluginsListCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "cobyte:v2-settings:plugins:list",
  tag: WS_METHODS.pluginsList,
});

const pluginsReloadCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "cobyte:v2-settings:plugins:reload",
  tag: WS_METHODS.pluginsReload,
});

const pluginsInvokeCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "cobyte:v2-settings:plugins:invoke",
  tag: WS_METHODS.pluginsInvoke,
});

interface ControlPlaneStatePayload {
  readonly pluginConfigPath?: string | undefined;
  readonly pluginsDir?: string | undefined;
  readonly mtimeMs?: number | undefined;
  readonly activeRevision?: number | undefined;
  readonly plugins?: ReadonlyArray<ControlPlanePluginListItem> | undefined;
  readonly lastConfigDiagnostic?:
    | {
        readonly filePath: string;
        readonly pluginId?: string | undefined;
        readonly message: string;
        readonly observedAt: string;
      }
    | undefined;
  readonly lastReloadDiagnostic?:
    | {
        readonly pluginId: string;
        readonly file: string;
        readonly line: number;
        readonly column: number;
        readonly message: string;
      }
    | undefined;
  readonly approvals?: ReadonlyArray<{ readonly status: string }> | undefined;
  readonly restartRequiredPlugins?: ReadonlyArray<string> | undefined;
  readonly pendingCleanupCount?: number | undefined;
}

interface ControlPlaneSnapshot {
  readonly environmentId: EnvironmentId;
  readonly activeRevision: number | null;
  readonly configMtimeMs: number | undefined;
  readonly pluginConfigPath: string;
  readonly pluginsDir: string;
  readonly plugins: ReadonlyArray<ControlPlanePluginListItem>;
  readonly registryCatalog: ControlPlaneRegistryCatalogView | null;
  readonly restartRequiredPlugins: ReadonlyArray<string>;
  readonly pendingCleanupCount: number;
  readonly configDiagnostic: ControlPlaneStatePayload["lastConfigDiagnostic"];
  readonly reloadDiagnostic: ControlPlaneStatePayload["lastReloadDiagnostic"];
}

interface V2UnifiedSearchEntry {
  readonly id: string;
  readonly title: string;
  readonly subtitle: string;
  readonly category: V2SettingsCategoryId;
  readonly anchor: string;
}

interface V2ExtraSearchDefinition {
  readonly id: string;
  readonly title: string;
  readonly category: V2SettingsCategoryId;
  readonly anchor: string;
  readonly searchTerms: string;
}

const COPY = {
  back: msg("Back"),
  settingsRegionLabel: msg("Settings"),
  settingsCategoriesLabel: msg("Settings categories"),
  settingsContentLabel: msg("Settings content"),
  searchPlaceholder: msg("Search all settings…"),
  searchAriaLabel: msg("Search settings across all categories"),
  clearSearch: msg("Clear search"),
  searchResultsLabel: msg("Settings search results"),
  noSettingsFound: msg("No matching settings"),
  sideBySideAppearance: msg("Side-by-Side Appearance"),
  environmentSelectorLabel: msg("Target environment"),
  localBadge: msg("Local"),
  remoteBadge: msg("Remote"),
  restoreDeviceDefaults: msg("Restore device defaults"),
  sectionGeneral: msg("General"),
  sectionChat: msg("Chat"),
  sectionProjects: msg("Projects"),
  sectionSourceControl: msg("Source Control & Issues"),
  sectionDiffs: msg("Diffs & Pull Requests"),
  sectionWorktrees: msg("Worktrees"),
  sectionKeybindings: msg("Keybindings"),
  sectionSnapShot: msg("SnapShots"),
  sectionArchived: msg("Archived Sessions"),
  sectionProviders: msg("Providers"),
  sectionThreads: msg("Threads & Collaboration"),
  sectionBrowser: msg("Browser & Integrations"),
  sectionScheduledTasks: msg("Scheduled Tasks"),
  sectionPlugins: msg("Plugins & Signed Catalog"),
  sectionContextXRay: msg("Context X-Ray & Token Watchdog"),
  sectionPluginSettingsSlot: msg("Plugin Extensions"),
  sectionBots: msg("Bots & IM Channels"),
  sectionConfigSync: msg("Portable Git Config Sync"),
  sectionRemoteControl: msg("Desktop Remote Control"),
  sectionConnections: msg("Environments & Connections"),
  sectionAccess: msg("Sharing & Access"),
  sectionTunnel: msg("External Tunnel"),
  sectionMaintenance: msg("Maintenance & Storage"),
  sectionDiagnostics: msg("Diagnostics"),
  sectionAbout: msg("About & Updates"),
  sectionOpenSourceLicenses: msg("Open Source Licenses"),
  sectionLabs: msg("Labs & Experimental"),
  sectionLegacyImport: msg("Legacy Workspace Importer"),
  providerReconnectHint: msg("Reconnect {label} to configure its providers."),
  providerConnectHint: msg("Connect an environment to configure its providers."),
  materialStudioTitle: msg("V2 Optical Material & Glass Tier Studio"),
  materialStudioDesc: msg(
    "Tune reading-paper materials, day/night mode, adaptive glass performance tiers, and workspace split presets live.",
  ),
  appearanceModeLabel: msg("Appearance mode"),
  appearanceModeSystem: msg("System"),
  appearanceModeLight: msg("Light"),
  appearanceModeDark: msg("Dark"),
  materialSwatchesLabel: msg("Optical materials"),
  materialDaylightIce: msg("Daylight Ice"),
  materialDaylightIceMeta: msg("Light · Crisp Paper"),
  materialObsidianAurora: msg("Obsidian Aurora"),
  materialObsidianAuroraMeta: msg("Default Dark · Deep Mica"),
  materialTitaniumObsidian: msg("Titanium Obsidian"),
  materialTitaniumObsidianMeta: msg("Dark · Cool Slate"),
  materialNebulaTranslucent: msg("Nebula Translucent"),
  materialNebulaTranslucentMeta: msg("Dark · Atmospheric Violet"),
  glassTierLabel: msg("Adaptive glass tier"),
  glassTierAuto: msg("Auto"),
  glassTierT2: msg("T2 Retina"),
  glassTierT1: msg("T1 Balanced"),
  glassTierT0: msg("T0 Solid Mica"),
  glassTierActive: msg("Active: {tier}"),
  layoutPresetsLabel: msg("Workspace layout presets"),
  activeRevision: msg("Active revision: {revision}"),
  refreshRegistry: msg("Refresh Registry"),
  hotReload: msg("Hot Reload"),
  hotReloadDiagnosticTitle: msg("Hot-Reload Diagnostic (Previous Valid State Kept)"),
  enableXRay: msg("Enable Context X-Ray"),
  installXRay: msg("Install Context X-Ray"),
  loading: msg("Loading…"),
  xrayUnavailable: msg(
    "Context X-Ray is installed but unavailable. Inspect its status in Plugins & Signed Catalog.",
  ),
  xrayNoRelease: msg("No verified compatible release of Context X-Ray is available."),
  noEnvironmentError: msg("No connected CoByte server environment."),
  loadRegistryError: msg("Failed to load CoByte plugin registry."),
  reloadPluginsError: msg("Plugin reload failed."),
  togglePluginError: msg("Failed to update plugin enabled state."),
  invalidJsonError: msg("Invalid JSON in plugin config editor."),
  configObjectError: msg("Plugin config must be a JSON object."),
  saveConfigError: msg("Failed to save plugin config (validation or concurrent edit conflict)."),
  installPluginError: msg("Failed to install plugin."),
  revertBundledError: msg("Failed to revert plugin to its bundled version."),
  uninstallPluginError: msg("Failed to uninstall plugin."),
  restartHint: msg("Restart the CoByte server or desktop app to apply pending plugin changes."),
} as const;

const V2_EXTRA_SEARCH_ITEMS: ReadonlyArray<V2ExtraSearchDefinition> = [
  {
    id: "v2-material-studio",
    title: msg("Optical Material & Glass Tier Studio"),
    category: "appearance-layout",
    anchor: "v2-material-studio",
    searchTerms:
      "daylight ice obsidian aurora titanium nebula translucent glass tier retina balanced mica optical material",
  },
  {
    id: "v2-layout-presets",
    title: msg("Workspace Layout Presets"),
    category: "appearance-layout",
    anchor: "layout-presets",
    searchTerms: "underdir standard drawer focus pair wall split dock layout presets",
  },
  {
    id: "v2-plugins-catalog",
    title: msg("Plugins & Signed Catalog"),
    category: "plugins-extensions",
    anchor: "plugins",
    searchTerms: "plugins extensions hot reload registry ed25519 bundled install uninstall",
  },
  {
    id: "v2-context-xray",
    title: msg("Context X-Ray & Token Watchdog"),
    category: "plugins-extensions",
    anchor: "context-xray",
    searchTerms: "xray token optimizer cache guard watchdog stall metrics context",
  },
  {
    id: "v2-bots-channels",
    title: msg("Bots & IM Channels (NapCatQQ)"),
    category: "bots-remote",
    anchor: "bots",
    searchTerms: "bots napcat qq telegram discord feishu wecom dingtalk soul memory decision gates",
  },
  {
    id: "v2-config-sync",
    title: msg("Portable Git Config Sync"),
    category: "bots-remote",
    anchor: "config-sync",
    searchTerms: "git portable config sync push pull export import backup",
  },
  {
    id: "v2-remote-control",
    title: msg("Desktop Remote Control & Relay Gateway"),
    category: "bots-remote",
    anchor: "remote-control",
    searchTerms: "remote control relay gateway qr pairing mobile apns",
  },
  {
    id: "v2-zero-telemetry",
    title: msg("Zero-Telemetry Guarantee"),
    category: "privacy-firewall",
    anchor: "privacy",
    searchTerms: "privacy zero telemetry analytics crash sdk locked isolation",
  },
  {
    id: "v2-egress-firewall",
    title: msg("Egress Guard L1 Firewall & EgressProof"),
    category: "privacy-firewall",
    anchor: "firewall",
    searchTerms: "firewall egress guard proof outbound network block whitelist",
  },
  {
    id: "v2-approval-queue",
    title: msg("Privileged Control-Plane Approvals"),
    category: "privacy-firewall",
    anchor: "approvals",
    searchTerms: "approvals ttl privileged approve reject control plane relay security",
  },
  {
    id: "v2-audit-log",
    title: msg("Tamper-Evident Hash-Chained Audit Log"),
    category: "privacy-firewall",
    anchor: "audit-log",
    searchTerms: "audit log hash chain tamper evident security history",
  },
  {
    id: "v2-legacy-import",
    title: msg("Legacy Workspace Importer"),
    category: "storage-diagnostics",
    anchor: "legacy-import",
    searchTerms: "import migrate legacy t3 bytedock workspace copy",
  },
  {
    id: "v2-open-source-licenses",
    title: msg("Open Source Licenses"),
    category: "storage-diagnostics",
    anchor: "open-source-licenses",
    searchTerms: "open source licenses attributions legal third party",
  },
];

const LIGHT_MATERIAL_SWATCHES: ReadonlyArray<{
  readonly id: V2LightMaterialId;
  readonly label: string;
  readonly meta: string;
  readonly gradient: string;
  readonly paper: string;
}> = [
  {
    id: "daylight-ice",
    label: COPY.materialDaylightIce,
    meta: COPY.materialDaylightIceMeta,
    gradient: "linear-gradient(138deg, #ffe2cf 0%, #ffd8ec 34%, #d0e6ff 68%, #c9f7ea 100%)",
    paper: "#ffffff",
  },
];

const DARK_MATERIAL_SWATCHES: ReadonlyArray<{
  readonly id: V2DarkMaterialId;
  readonly label: string;
  readonly meta: string;
  readonly gradient: string;
  readonly paper: string;
}> = [
  {
    id: "obsidian-aurora",
    label: COPY.materialObsidianAurora,
    meta: COPY.materialObsidianAuroraMeta,
    gradient: "linear-gradient(148deg, #0a0f1d 0%, #0d1528 34%, #0a1a24 68%, #140f2e 100%)",
    paper: "#10141e",
  },
  {
    id: "titanium-obsidian",
    label: COPY.materialTitaniumObsidian,
    meta: COPY.materialTitaniumObsidianMeta,
    gradient: "linear-gradient(145deg, #0d1016 0%, #151a24 50%, #1a2130 100%)",
    paper: "#141821",
  },
  {
    id: "nebula-translucent",
    label: COPY.materialNebulaTranslucent,
    meta: COPY.materialNebulaTranslucentMeta,
    gradient: "linear-gradient(142deg, #120c24 0%, #1c1238 42%, #0f1d35 100%)",
    paper: "#151226",
  },
];

const GLASS_TIER_OPTIONS: ReadonlyArray<{
  readonly id: V2GlassTierPreference;
  readonly label: string;
}> = [
  { id: "auto", label: COPY.glassTierAuto },
  { id: "t2", label: COPY.glassTierT2 },
  { id: "t1", label: COPY.glassTierT1 },
  { id: "t0", label: COPY.glassTierT0 },
];

function mapSettingsPathToV2Category(path: SettingsPath): V2SettingsCategoryId {
  switch (path) {
    case "/settings/general":
    case "/settings/chat":
    case "/settings/projects":
    case "/settings/source-control":
    case "/settings/diffs":
    case "/settings/worktrees":
    case "/settings/keybindings":
    case "/settings/snap-shot":
    case "/settings/archived":
      return "general-workspace";
    case "/settings/providers":
    case "/settings/threads":
    case "/settings/browser":
    case "/settings/scheduled-tasks":
      return "models-agents";
    case "/settings/appearance":
      return "appearance-layout";
    case "/settings/connections":
    case "/settings/access":
    case "/settings/tunnel":
      return "bots-remote";
    case "/settings/maintenance":
    case "/settings/diagnostics":
    case "/settings/about":
    case "/settings/labs":
      return "storage-diagnostics";
  }
}

function RestoreDeviceDefaultsAction({ onRestored }: { readonly onRestored: () => void }) {
  const m = useMessages();
  const { changedSettingLabels, restoreDefaults } = useSettingsRestore(onRestored);
  return (
    <Button
      type="button"
      size="xs"
      variant="ghost"
      disabled={changedSettingLabels.length === 0}
      onClick={() => void restoreDefaults()}
    >
      <RotateCcwIcon className="size-3.5" />
      <span>{m(COPY.restoreDeviceDefaults)}</span>
    </Button>
  );
}

function V2SectionBlock({
  id,
  sectionKey,
  title,
  action,
  aliasAnchor,
  children,
}: {
  readonly id?: string | undefined;
  readonly sectionKey: string;
  readonly title: string;
  readonly action?: ReactNode | undefined;
  readonly aliasAnchor?: string | undefined;
  readonly children: ReactNode;
}) {
  return (
    <section
      id={id}
      data-v2-settings-section={sectionKey}
      className="flex flex-col gap-2 border-b border-border/50 pb-6 last:border-b-0 last:pb-0"
    >
      {aliasAnchor ? <span id={aliasAnchor} className="sr-only" aria-hidden /> : null}
      <div className="flex flex-wrap items-center justify-between gap-2 px-5 pt-2 sm:px-6">
        <h2 className="text-xs font-semibold tracking-wide text-(--ink-2) uppercase">{title}</h2>
        {action ? <div className="flex items-center gap-1.5">{action}</div> : null}
      </div>
      {children}
    </section>
  );
}

function V2MaterialAndLayoutStudioCard() {
  const m = useMessages();
  const { settings, activeMaterial, glassTier, setAppearance } = useV2Appearance();
  const { setAppearanceMode: setV1AppearanceMode } = useTheme();
  const applyPreset = useWorkspaceLayoutStore((state) => state.applyPreset);

  const handleModeChange = (mode: V2AppearanceMode) => {
    setAppearance({ appearanceMode: mode });
    setV1AppearanceMode(mode);
  };

  const handleSelectLightMaterial = (material: V2LightMaterialId) => {
    if (settings.appearanceMode === "dark") {
      setAppearance({ appearanceMode: "light", lightMaterial: material });
      setV1AppearanceMode("light");
      return;
    }
    setAppearance({ lightMaterial: material });
  };

  const handleSelectDarkMaterial = (material: V2DarkMaterialId) => {
    if (settings.appearanceMode === "light") {
      setAppearance({ appearanceMode: "dark", darkMaterial: material });
      setV1AppearanceMode("dark");
      return;
    }
    setAppearance({ darkMaterial: material });
  };

  return (
    <section
      id="v2-material-studio"
      data-v2-material-studio="true"
      className="mx-5 mt-2 flex flex-col gap-4 rounded-xl border border-border/70 bg-(--v2-pg-bg-1) p-4 sm:mx-6"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex flex-col gap-0.5">
          <h2 className="text-sm font-semibold text-(--ink)">{m(COPY.materialStudioTitle)}</h2>
          <p className="text-xs text-(--ink-2)">{m(COPY.materialStudioDesc)}</p>
        </div>
        <Badge variant="outline" size="sm">
          {m(COPY.glassTierActive, { tier: glassTier.toUpperCase() })}
        </Badge>
      </div>

      {/* Appearance Mode: System | Light | Dark */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-medium text-(--ink-2)">{m(COPY.appearanceModeLabel)}</span>
        <div
          role="radiogroup"
          aria-label={m(COPY.appearanceModeLabel)}
          className="inline-flex items-center gap-1 rounded-lg bg-(--tab-strip-bg) p-0.5"
        >
          {(
            [
              ["system", COPY.appearanceModeSystem],
              ["light", COPY.appearanceModeLight],
              ["dark", COPY.appearanceModeDark],
            ] as const
          ).map(([mode, label]) => {
            const active = settings.appearanceMode === mode;
            return (
              <button
                key={mode}
                type="button"
                role="radio"
                aria-checked={active}
                data-v2-appearance-mode={mode}
                onClick={() => handleModeChange(mode)}
                className={cn(
                  "rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
                  active
                    ? "bg-(--pill-on) text-(--pill-on-ink) shadow-(--pill-on-glow)"
                    : "text-(--tab-off) hover:text-(--ink)",
                )}
              >
                {m(label)}
              </button>
            );
          })}
        </div>
      </div>

      {/* 1 Light + 3 Dark Material Swatches */}
      <div className="flex flex-col gap-2">
        <span className="text-xs font-medium text-(--ink-2)">{m(COPY.materialSwatchesLabel)}</span>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {LIGHT_MATERIAL_SWATCHES.map((swatch) => {
            const selected = activeMaterial === swatch.id || settings.lightMaterial === swatch.id;
            const isActiveNow = activeMaterial === swatch.id;
            return (
              <button
                key={swatch.id}
                type="button"
                data-v2-material-swatch={swatch.id}
                aria-pressed={isActiveNow}
                onClick={() => handleSelectLightMaterial(swatch.id)}
                className={cn(
                  "flex items-center gap-3 rounded-lg border p-2.5 text-left transition-colors",
                  isActiveNow
                    ? "border-(--accent) bg-(--accent-soft)"
                    : selected
                      ? "border-border bg-(--v2-pg-bg)"
                      : "border-border/60 bg-(--v2-pg-bg) hover:bg-(--row-hover)",
                )}
              >
                <span
                  aria-hidden
                  className="relative flex size-9 shrink-0 items-center justify-center rounded-md border border-black/10"
                  style={{ background: swatch.gradient }}
                >
                  <span
                    className="size-4 rounded-sm shadow-xs"
                    style={{ background: swatch.paper }}
                  />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-xs font-medium text-(--ink)">
                    {m(swatch.label)}
                  </span>
                  <span className="block truncate text-2xs text-(--ink-2)">{m(swatch.meta)}</span>
                </span>
                {isActiveNow ? <CheckIcon className="size-3.5 shrink-0 text-(--accent)" /> : null}
              </button>
            );
          })}
          {DARK_MATERIAL_SWATCHES.map((swatch) => {
            const selected = settings.darkMaterial === swatch.id;
            const isActiveNow = activeMaterial === swatch.id;
            return (
              <button
                key={swatch.id}
                type="button"
                data-v2-material-swatch={swatch.id}
                aria-pressed={isActiveNow}
                onClick={() => handleSelectDarkMaterial(swatch.id)}
                className={cn(
                  "flex items-center gap-3 rounded-lg border p-2.5 text-left transition-colors",
                  isActiveNow
                    ? "border-(--accent) bg-(--accent-soft)"
                    : selected
                      ? "border-border bg-(--v2-pg-bg)"
                      : "border-border/60 bg-(--v2-pg-bg) hover:bg-(--row-hover)",
                )}
              >
                <span
                  aria-hidden
                  className="relative flex size-9 shrink-0 items-center justify-center rounded-md border border-white/15"
                  style={{ background: swatch.gradient }}
                >
                  <span
                    className="size-4 rounded-sm border border-white/15 shadow-xs"
                    style={{ background: swatch.paper }}
                  />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-xs font-medium text-(--ink)">
                    {m(swatch.label)}
                  </span>
                  <span className="block truncate text-2xs text-(--ink-2)">{m(swatch.meta)}</span>
                </span>
                {isActiveNow ? <CheckIcon className="size-3.5 shrink-0 text-(--accent)" /> : null}
              </button>
            );
          })}
        </div>
      </div>

      {/* Adaptive Glass Tier */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-medium text-(--ink-2)">{m(COPY.glassTierLabel)}</span>
        <div
          role="radiogroup"
          aria-label={m(COPY.glassTierLabel)}
          className="inline-flex flex-wrap items-center gap-1 rounded-lg bg-(--tab-strip-bg) p-0.5"
        >
          {GLASS_TIER_OPTIONS.map((option) => {
            const active = settings.glassTierPreference === option.id;
            return (
              <button
                key={option.id}
                type="button"
                role="radio"
                aria-checked={active}
                data-v2-glass-tier-option={option.id}
                onClick={() => setAppearance({ glassTierPreference: option.id })}
                className={cn(
                  "rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
                  active
                    ? "bg-(--pill-on) text-(--pill-on-ink) shadow-(--pill-on-glow)"
                    : "text-(--tab-off) hover:text-(--ink)",
                )}
              >
                {m(option.label)}
              </button>
            );
          })}
        </div>
      </div>

      {/* Quick 6-Preset Workspace Layout Launcher */}
      <div id="layout-presets" className="flex flex-col gap-2 border-t border-border/50 pt-3">
        <span className="text-xs font-medium text-(--ink-2)">{m(COPY.layoutPresetsLabel)}</span>
        <div className="flex flex-wrap gap-1.5">
          {V2_LAYOUT_PRESET_IDS.map((presetId) => (
            <Button
              key={presetId}
              type="button"
              size="xs"
              variant="outline"
              onClick={() => applyPreset(presetId)}
            >
              {workspaceLayoutPresetLabel(presetId, m)}
            </Button>
          ))}
        </div>
      </div>
    </section>
  );
}

function ScopedProvidersWrapper({
  overrideEnvironmentId,
  providerInstanceId,
}: {
  readonly overrideEnvironmentId?: EnvironmentId | null | undefined;
  readonly providerInstanceId?: ProviderInstanceId | undefined;
}) {
  const m = useMessages();
  const { environment, scope } = useSettingsScope();
  const resolvedEnvironmentId = overrideEnvironmentId ?? environment?.environmentId;

  if (!resolvedEnvironmentId) {
    return (
      <p className="px-6 py-4 text-xs text-(--ink-2)">
        {scope.kind === "environment"
          ? m(COPY.providerReconnectHint, { label: scope.label })
          : m(COPY.providerConnectHint)}
      </p>
    );
  }

  return (
    <ProviderSettingsPanel
      environmentId={resolvedEnvironmentId}
      {...(providerInstanceId ? { instanceId: providerInstanceId } : {})}
      projectIds={
        scope.kind === "project" || scope.kind === "checkout"
          ? scope.members
              .filter((member) => member.environmentId === resolvedEnvironmentId)
              .map((member) => member.id)
          : []
      }
      scoped
    />
  );
}

function useV2ControlPlaneController({
  environmentId,
  isRemoteSelected,
  active,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly isRemoteSelected: boolean;
  readonly active: boolean;
}) {
  const m = useMessages();
  const slotState = usePluginSlotState();
  const runList = useAtomCommand(pluginsListCommand);
  const runReload = useAtomCommand(pluginsReloadCommand);
  const runInvoke = useAtomCommand(pluginsInvokeCommand);

  const refreshSeqRef = useRef(0);
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<ControlPlaneSnapshot | null>(null);
  const [editingPluginId, setEditingPluginId] = useState<string | null>(null);
  const [configDraft, setConfigDraft] = useState<string>("{}");

  const activeSnapshot =
    environmentId !== null && snapshot?.environmentId === environmentId ? snapshot : null;

  const refreshControlPlane = useStableCallback(
    async (
      envId: EnvironmentId,
      statePayload: Record<string, unknown> = {},
      reportError = true,
    ) => {
      const seq = ++refreshSeqRef.current;
      let nextActiveRevision: number | null = null;
      let nextConfigMtimeMs: number | undefined = undefined;
      let nextPluginConfigPath = "";
      let nextPluginsDir = "";
      let nextPlugins: ReadonlyArray<ControlPlanePluginListItem> = [];
      let nextRestartRequiredPlugins: ReadonlyArray<string> = [];
      let nextPendingCleanupCount = 0;
      let nextConfigDiagnostic: ControlPlaneStatePayload["lastConfigDiagnostic"] = undefined;
      let nextReloadDiagnostic: ControlPlaneStatePayload["lastReloadDiagnostic"] = undefined;
      let nextPendingCount = 0;

      const cpRes = await runInvoke({
        environmentId: envId,
        input: { pluginId: "builtin.control-plane", method: "getState", payload: statePayload },
      });
      if (refreshSeqRef.current !== seq) return;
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
        nextPendingCount = (payload.approvals ?? []).filter((a) => a.status === "pending").length;
      } else {
        const listRes = await runList({ environmentId: envId, input: {} });
        if (refreshSeqRef.current !== seq) return;
        if (AsyncResult.isSuccess(listRes)) {
          nextActiveRevision = listRes.value.activeRevision;
          nextPlugins = listRes.value.plugins as ReadonlyArray<ControlPlanePluginListItem>;
        } else if (reportError) {
          setErrorText(m(COPY.loadRegistryError));
        }
      }

      const catalogRes = await runInvoke({
        environmentId: envId,
        input: { pluginId: "builtin.control-plane", method: "getRegistryCatalog", payload: {} },
      });
      if (refreshSeqRef.current !== seq) return;
      const nextRegistryCatalog =
        AsyncResult.isSuccess(catalogRes) &&
        catalogRes.value.result &&
        typeof catalogRes.value.result === "object" &&
        Array.isArray((catalogRes.value.result as { entries?: unknown }).entries)
          ? (catalogRes.value.result as ControlPlaneRegistryCatalogView)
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
        configDiagnostic: nextConfigDiagnostic,
        reloadDiagnostic: nextReloadDiagnostic,
      });
      setPendingApprovalCount(nextPendingCount, envId);
    },
  );

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- fetches live control-plane plugin & catalog state when Plugins or Bots categories are active
  useEffect(() => {
    if (!active || !environmentId) return;
    void refreshControlPlane(
      environmentId,
      { rev: slotState.configRevision, approvalsRev: slotState.approvalsRevision },
      false,
    );
    return () => {
      refreshSeqRef.current += 1;
    };
  }, [
    active,
    environmentId,
    refreshControlPlane,
    slotState.configRevision,
    slotState.approvalsRevision,
  ]);

  const requireEnvId = (): EnvironmentId | null => {
    if (!environmentId) {
      setErrorText(m(COPY.noEnvironmentError));
      return null;
    }
    return environmentId;
  };

  const handleRefreshRegistry = async () => {
    const envId = requireEnvId();
    if (!envId) return;
    setBusy(true);
    setErrorText(null);
    await refreshControlPlane(envId, {}, true);
    setBusy(false);
  };

  const handleHotReload = async () => {
    const envId = requireEnvId();
    if (!envId) return;
    setBusy(true);
    setErrorText(null);
    const res = await runReload({ environmentId: envId, input: {} });
    if (AsyncResult.isSuccess(res)) {
      await refreshControlPlane(envId, {}, false);
    } else {
      setErrorText(m(COPY.reloadPluginsError));
    }
    setBusy(false);
  };

  const changePluginEnabled = async (
    pluginId: string,
    enabled: boolean,
    transportPluginId?: string,
  ) => {
    const envId = requireEnvId();
    if (!envId) throw new Error(m(COPY.noEnvironmentError));
    const invoke = async (
      method: string,
      payload: { pluginId?: string; enabled?: boolean; expectedMtimeMs?: number },
    ) => {
      const response = await runInvoke({
        environmentId: envId,
        input: { pluginId: "builtin.control-plane", method, payload },
      });
      if (AsyncResult.isFailure(response)) throw squashAtomCommandFailure(response);
      if (!AsyncResult.isSuccess(response)) throw new Error(m(COPY.togglePluginError));
      return response.value.result;
    };
    let expectedMtimeMs = activeSnapshot?.configMtimeMs;
    const plugins = activeSnapshot?.plugins ?? [];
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

  const handleTogglePlugin = async (plugin: ControlPlanePluginListItem) => {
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
    await refreshControlPlane(environmentId, {}, false);
    setBusy(false);
  };

  const handleOpenConfigEditor = (plugin: ControlPlanePluginListItem) => {
    if (editingPluginId === plugin.id) {
      setEditingPluginId(null);
      return;
    }
    setEditingPluginId(plugin.id);
    setConfigDraft(JSON.stringify(plugin.config ?? {}, null, 2));
  };

  const handleSaveConfig = async (pluginId: string) => {
    const envId = requireEnvId();
    if (!envId) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(configDraft);
    } catch {
      setErrorText(m(COPY.invalidJsonError));
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      setErrorText(m(COPY.configObjectError));
      return;
    }
    setBusy(true);
    setErrorText(null);
    const configMtimeMs = activeSnapshot?.configMtimeMs;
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
      setErrorText(m(COPY.saveConfigError));
    }
    await refreshControlPlane(envId, {}, false);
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
      setErrorText(m(COPY.installPluginError));
    }
    await refreshControlPlane(envId, {}, false);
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
      setErrorText(m(COPY.revertBundledError));
    }
    await refreshControlPlane(envId, {}, false);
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
      setErrorText(m(COPY.uninstallPluginError));
    }
    await refreshControlPlane(envId, {}, false);
    setBusy(false);
  };

  const handleRestartApp = () => {
    if (!isRemoteSelected && window.desktopBridge?.relaunchApp) {
      void window.desktopBridge.relaunchApp("plugin-restart-required");
      return;
    }
    setErrorText(m(COPY.restartHint));
  };

  return {
    activeSnapshot,
    busy,
    errorText,
    editingPluginId,
    configDraft,
    setConfigDraft,
    setEditingPluginId,
    refreshControlPlane,
    handleRefreshRegistry,
    handleHotReload,
    changePluginEnabled,
    handleTogglePlugin,
    handleOpenConfigEditor,
    handleSaveConfig,
    handleInstallPlugin,
    handleRevertBundled,
    handleUninstallPlugin,
    handleRestartApp,
  };
}

function V2SettingsSurfaceInner({
  activeCategory: controlledCategory,
  activeAnchor: controlledAnchor,
  onCategoryChange,
  onAnchorChange,
  onClose,
  onToggleSideBySide,
  mode = "sheet",
  environmentId: controlledEnvironmentId,
  providerInstanceId,
  scheduledTaskId,
  pluginSettingsSlot,
  className,
}: V2SettingsSurfaceProps) {
  const m = useMessages();
  const navigate = useNavigate();
  const slotState = usePluginSlotState();
  const primaryEnvironmentId = useAtomValue(primaryEnvironmentIdAtom);
  const { environments } = useEnvironments();
  const settingsScope = useSettingsScope();

  const [internalCategory, setInternalCategory] =
    useState<V2SettingsCategoryId>("general-workspace");
  const [internalAnchor, setInternalAnchor] = useState<string | null>(null);
  const [restoreSignal, setRestoreSignal] = useState(0);
  const [selectedEnvOverride, setSelectedEnvOverride] = useState<EnvironmentId | null>(null);

  const activeCategory = controlledCategory ?? internalCategory;
  const activeAnchor = controlledAnchor !== undefined ? controlledAnchor : internalAnchor;

  const connectedEnvironments = environments.filter((env) => env.connection.phase === "connected");
  const resolvedEnvironmentId: EnvironmentId | null =
    selectedEnvOverride ??
    controlledEnvironmentId ??
    settingsScope.environment?.environmentId ??
    primaryEnvironmentId ??
    connectedEnvironments[0]?.environmentId ??
    null;

  const selectedEnvironment = environments.find(
    (env) => env.environmentId === resolvedEnvironmentId,
  );
  const isRemoteSelected =
    selectedEnvironment !== undefined && !isHostedByThisApp(selectedEnvironment);

  const layout = useWorkspaceLayoutStore((state) => state.layout);
  const dockPanelToRootPerimeter = useWorkspaceLayoutStore(
    (state) => state.dockPanelToRootPerimeter,
  );
  const closePanel = useWorkspaceLayoutStore((state) => state.closePanel);

  const isSplitPaneOpen =
    findGroupContainingPanel(layout.root, SETTINGS_DOCK_PANEL_ID) !== null ||
    layout.floats.some((group) =>
      group.tabs.some((panel) => panel.id === SETTINGS_DOCK_PANEL_ID || panel.kind === "settings"),
    );
  const isSideBySideActive = mode === "split" || isSplitPaneOpen;

  const selectCategory = useStableCallback(
    (nextCategory: V2SettingsCategoryId, nextAnchor: string | null = null) => {
      if (controlledCategory === undefined) {
        setInternalCategory(nextCategory);
      }
      if (controlledAnchor === undefined) {
        setInternalAnchor(nextAnchor);
      }
      onCategoryChange?.(nextCategory);
      onAnchorChange?.(nextAnchor);
    },
  );

  const handleBack = useStableCallback(() => {
    if (mode === "split") {
      if (onClose) {
        onClose();
      } else {
        closePanel(SETTINGS_DOCK_PANEL_ID);
      }
      return;
    }
    if (onClose) {
      onClose();
      return;
    }
    void navigate({ to: "/" });
  });

  const handleToggleSideBySide = useStableCallback(() => {
    if (onToggleSideBySide) {
      onToggleSideBySide();
      return;
    }
    if (mode === "split") {
      closePanel(SETTINGS_DOCK_PANEL_ID);
      return;
    }
    if (!isSplitPaneOpen) {
      dockPanelToRootPerimeter(
        SETTINGS_DOCK_PANEL_ID,
        "right",
        42,
        createDockPanelDescriptor({ id: SETTINGS_DOCK_PANEL_ID, kind: "settings" }),
      );
    }
    if (onClose) {
      onClose();
    } else {
      void navigate({ to: "/" });
    }
  });

  // Fuzzy cross-category search state.
  const searchInputRef = useRef<HTMLInputElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [activeResultIndex, setActiveResultIndex] = useState(0);
  const availableLegacySearchItems = useAvailableSettingsSearchItems();

  const searchResults: ReadonlyArray<V2UnifiedSearchEntry> = (() => {
    const trimmed = searchQuery.trim();
    if (!trimmed) return [];
    const normalized = normalizeSearchText(trimmed);
    const tokens = normalized.split(" ");

    const legacyHits: V2UnifiedSearchEntry[] = searchSettings(
      trimmed,
      availableLegacySearchItems,
      m,
    ).map((item) => ({
      id: `legacy:${item.id}`,
      title: m(item.title),
      subtitle: m(SETTINGS_SECTION_LABELS[item.to]),
      category: mapSettingsPathToV2Category(item.to),
      anchor: item.targetId ?? item.id,
    }));

    const extraHits: V2UnifiedSearchEntry[] = V2_EXTRA_SEARCH_ITEMS.filter((entry) => {
      const translatedTitle = normalizeSearchText(m(entry.title));
      const categoryLabel = normalizeSearchText(m(V2_SETTINGS_CATEGORY_LABELS[entry.category]));
      const haystack = `${translatedTitle} ${categoryLabel} ${normalizeSearchText(entry.searchTerms)}`;
      return tokens.every((token) => haystack.includes(token));
    }).map((entry) => ({
      id: `v2:${entry.id}`,
      title: m(entry.title),
      subtitle: m(V2_SETTINGS_CATEGORY_LABELS[entry.category]),
      category: entry.category,
      anchor: entry.anchor,
    }));

    return [...extraHits, ...legacyHits].slice(0, 24);
  })();

  const clampedResultIndex =
    searchResults.length > 0 ? Math.min(activeResultIndex, searchResults.length - 1) : 0;

  const scrollToAnchor = useStableCallback(
    (rawAnchor: string | null, _category?: V2SettingsCategoryId) => {
      if (!rawAnchor) {
        scrollContainerRef.current?.scrollTo({ top: 0, behavior: "smooth" });
        return;
      }
      const cleanId = rawAnchor.replace(/^#/, "").trim();
      if (!cleanId) return;
      revealSettingsSearchTarget(cleanId);
      window.requestAnimationFrame(() => {
        if (scrollToSettingsTarget(cleanId)) return;
        const target = document.getElementById(cleanId);
        target?.scrollIntoView({ behavior: "smooth", block: "start" });
      });
    },
  );

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- scrolls the paper content sheet smoothly to the active anchor when category or anchor changes
  useEffect(() => {
    scrollToAnchor(activeAnchor, activeCategory);
  }, [activeCategory, activeAnchor, scrollToAnchor]);

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- keyboard shortcuts: Esc returns/closes, / or Cmd+F focuses cross-category search
  useEffect(() => {
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      const target = event.target;
      const inModalOrCapture =
        target instanceof HTMLElement &&
        target.closest(
          '[role="dialog"], [aria-modal="true"], [data-slot$="popup"], [data-keybinding-capture]',
        ) !== null;
      if (inModalOrCapture) return;

      if (event.key === "Escape") {
        if (searchQuery.trim().length > 0) {
          event.preventDefault();
          setSearchQuery("");
          setSearchOpen(false);
          return;
        }
        event.preventDefault();
        handleBack();
        return;
      }

      const eventKeys = resolveEventKeys(event);
      const isFind =
        eventKeys.has("f") && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey;
      const isSlash =
        eventKeys.has("/") &&
        (event.key === "/" || !event.shiftKey) &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey;
      if (!isFind && !isSlash) return;

      if (
        isSlash &&
        target instanceof HTMLElement &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)
      ) {
        return;
      }

      event.preventDefault();
      setSearchOpen(true);
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [handleBack, searchQuery]);

  const handleSelectSearchEntry = (entry: V2UnifiedSearchEntry) => {
    setSearchQuery("");
    setSearchOpen(false);
    setActiveResultIndex(0);
    if (entry.category === activeCategory) {
      if (controlledAnchor === undefined) {
        setInternalAnchor(entry.anchor);
      }
      onAnchorChange?.(entry.anchor);
      scrollToAnchor(entry.anchor);
      return;
    }
    selectCategory(entry.category, entry.anchor);
  };

  const handleSearchInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      if (searchQuery.length > 0) {
        event.preventDefault();
        event.stopPropagation();
        setSearchQuery("");
        setSearchOpen(false);
      }
      return;
    }
    if (searchResults.length === 0) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveResultIndex((clampedResultIndex + 1) % searchResults.length);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveResultIndex((clampedResultIndex - 1 + searchResults.length) % searchResults.length);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const selected = searchResults[clampedResultIndex];
      if (selected) handleSelectSearchEntry(selected);
    }
  };

  const controlPlaneActive =
    activeCategory === "plugins-extensions" || activeCategory === "bots-remote";
  const controlPlane = useV2ControlPlaneController({
    environmentId: resolvedEnvironmentId,
    isRemoteSelected,
    active: controlPlaneActive,
  });

  const plugins = controlPlane.activeSnapshot?.plugins ?? [];
  const registryCatalog = controlPlane.activeSnapshot
    ? controlPlane.activeSnapshot.registryCatalog
    : undefined;
  const xrayPlugin = plugins.find((item) => item.id === "official.context-xray");
  const disabledXray =
    xrayPlugin?.trust === "builtin" && xrayPlugin.status === "disabled" ? xrayPlugin : undefined;
  const xrayRelease = registryCatalog?.entries.find(
    (entry) => entry.id === "official.context-xray",
  );
  const canInstallXray =
    controlPlane.activeSnapshot !== null &&
    registryCatalog?.signatureVerified &&
    xrayRelease?.signatureVerified &&
    xrayRelease.compatible &&
    ((!xrayPlugin && !xrayRelease.installed) || xrayRelease.updateAvailable);

  const totalPendingApprovals =
    slotState.pendingApprovalCount + slotState.relayPendingApprovals.length;

  const navArea = workspaceAreaProps("settings-nav", 0, m(COPY.settingsCategoriesLabel));
  const contentArea = workspaceAreaProps("settings", 1, m(COPY.settingsContentLabel));
  const isSearching = searchQuery.trim().length > 0;

  return (
    <div
      data-v2-settings-surface="true"
      data-v2-settings-mode={mode}
      data-v2-active-category={activeCategory}
      role="region"
      aria-label={m(COPY.settingsRegionLabel)}
      className={cn(
        "flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-(--v2-pg-bg) text-(--ink)",
        className,
      )}
    >
      {/* 40px Trough-Free Top Bar */}
      <header
        data-v2-settings-topbar="true"
        className="flex h-10 shrink-0 items-center gap-2 border-b border-border/50 px-3"
      >
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            data-v2-settings-back="true"
            onClick={handleBack}
            className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs font-medium text-(--ink-2) transition-colors hover:bg-(--row-hover) hover:text-(--ink)"
          >
            <ArrowLeftIcon className="size-3.5" />
            <span>{m(COPY.back)}</span>
            <Kbd>Esc</Kbd>
          </button>
        </div>

        {/* Center Cross-Category Fuzzy Search Pill */}
        <div className="relative mx-auto flex min-w-0 max-w-md flex-1 items-center">
          <div className="flex h-7 w-full items-center gap-1.5 rounded-full bg-(--pill-glass) px-2.5 text-xs shadow-(--aux-line) focus-within:ring-1 focus-within:ring-inset focus-within:ring-(--accent)">
            <SearchIcon className="size-3.5 shrink-0 text-(--ink-3)" />
            <input
              ref={searchInputRef}
              type="text"
              value={searchQuery}
              onChange={(event) => {
                setSearchQuery(event.currentTarget.value);
                setSearchOpen(true);
                setActiveResultIndex(0);
              }}
              onFocus={() => setSearchOpen(true)}
              onBlur={() => {
                window.setTimeout(() => setSearchOpen(false), 120);
              }}
              onKeyDown={handleSearchInputKeyDown}
              placeholder={m(COPY.searchPlaceholder)}
              aria-label={m(COPY.searchAriaLabel)}
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={searchOpen && isSearching}
              aria-controls={searchOpen && isSearching ? "v2-settings-search-listbox" : undefined}
              className="min-w-0 flex-1 bg-transparent text-xs text-(--ink) outline-none placeholder:text-(--ink-3)"
            />
            {isSearching ? (
              <button
                type="button"
                aria-label={m(COPY.clearSearch)}
                onClick={() => {
                  setSearchQuery("");
                  searchInputRef.current?.focus();
                }}
                className="rounded p-0.5 text-(--ink-3) hover:bg-(--row-hover) hover:text-(--ink)"
              >
                <XIcon className="size-3" />
              </button>
            ) : (
              <Kbd>/</Kbd>
            )}
          </div>

          {searchOpen && isSearching ? (
            <div
              id="v2-settings-search-listbox"
              role="listbox"
              aria-label={m(COPY.searchResultsLabel)}
              className="absolute inset-x-0 top-[calc(100%+6px)] z-50 max-h-80 overflow-y-auto rounded-xl border border-border/70 bg-(--glass-bg) p-1.5 shadow-(--glass-glow) backdrop-blur-xl"
            >
              {searchResults.length === 0 ? (
                <p role="status" className="px-3 py-4 text-center text-xs text-(--ink-3)">
                  {m(COPY.noSettingsFound)}
                </p>
              ) : (
                searchResults.map((entry, index) => {
                  const isActiveResult = index === clampedResultIndex;
                  return (
                    <button
                      key={entry.id}
                      type="button"
                      role="option"
                      aria-selected={isActiveResult}
                      onMouseDown={(event) => event.preventDefault()}
                      onMouseEnter={() => setActiveResultIndex(index)}
                      onClick={() => handleSelectSearchEntry(entry)}
                      className={cn(
                        "flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors",
                        isActiveResult
                          ? "bg-(--accent-soft) text-(--ink)"
                          : "text-(--ink-2) hover:bg-(--row-hover) hover:text-(--ink)",
                      )}
                    >
                      <span className="truncate font-medium text-(--ink)">{entry.title}</span>
                      <span className="shrink-0 truncate text-2xs text-(--ink-3)">
                        {entry.subtitle}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          ) : null}
        </div>

        {/* Right Controls: Environment Selector + Side-by-Side Appearance Toggle */}
        <div className="flex shrink-0 items-center gap-1.5">
          {connectedEnvironments.length > 1 ? (
            <select
              aria-label={m(COPY.environmentSelectorLabel)}
              value={resolvedEnvironmentId ?? ""}
              onChange={(event) => {
                const nextId = event.currentTarget.value as EnvironmentId;
                setSelectedEnvOverride(nextId || null);
              }}
              className="h-7 max-w-40 rounded-md border border-border/60 bg-(--v2-pg-bg-1) px-2 text-2xs font-medium text-(--ink) outline-none focus:ring-1 focus:ring-inset focus:ring-(--accent)"
            >
              {connectedEnvironments.map((env) => (
                <option key={env.environmentId} value={env.environmentId}>
                  {`${env.label || env.environmentId} (${
                    isHostedByThisApp(env) ? m(COPY.localBadge) : m(COPY.remoteBadge)
                  })`}
                </option>
              ))}
            </select>
          ) : null}

          <button
            type="button"
            data-v2-side-by-side-toggle="true"
            aria-pressed={isSideBySideActive}
            onClick={handleToggleSideBySide}
            className={cn(
              "inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors",
              isSideBySideActive
                ? "bg-(--accent-soft) text-(--accent)"
                : "text-(--ink-2) hover:bg-(--row-hover) hover:text-(--ink)",
            )}
          >
            <Columns2Icon className="size-3.5" />
            <span className="hidden sm:inline">{m(COPY.sideBySideAppearance)}</span>
          </button>
        </div>
      </header>

      {/* Main Body: Left 190px Pure-Text 7-Category Rail + Right Scrollable Paper Sheet */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col md:flex-row">
        <nav
          {...navArea}
          role="navigation"
          aria-label={m(COPY.settingsCategoriesLabel)}
          data-v2-settings-rail="true"
          className={cn(
            "shrink-0 bg-(--v2-pg-bg-1) p-2",
            mode === "split"
              ? "flex gap-1 overflow-x-auto border-b border-border/50"
              : "flex gap-1 overflow-x-auto border-b border-border/50 md:w-[190px] md:flex-col md:overflow-x-visible md:overflow-y-auto md:border-r md:border-b-0 md:px-2.5 md:py-3",
          )}
        >
          {V2_SETTINGS_CATEGORIES.map((categoryId) => {
            const isActive = activeCategory === categoryId;
            const showApprovalDot = categoryId === "privacy-firewall" && totalPendingApprovals > 0;
            return (
              <button
                key={categoryId}
                type="button"
                data-v2-settings-nav={categoryId}
                aria-current={isActive ? "page" : undefined}
                onClick={() => selectCategory(categoryId, null)}
                className={cn(
                  "flex shrink-0 items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors",
                  isActive
                    ? "bg-(--accent-soft) font-semibold text-(--ink)"
                    : "font-medium text-(--ink-2) hover:bg-(--row-hover) hover:text-(--ink)",
                )}
              >
                <span className="truncate">{m(V2_SETTINGS_CATEGORY_LABELS[categoryId])}</span>
                {showApprovalDot ? (
                  <span
                    data-v2-approval-dot="true"
                    data-v2-approval-count={totalPendingApprovals}
                    className="inline-flex shrink-0 items-center gap-1 rounded-full bg-warning/20 px-1.5 py-0.5 font-mono text-3xs font-medium text-warning"
                  >
                    <span className="size-1.5 rounded-full bg-(--warn)" aria-hidden />
                    {totalPendingApprovals}
                  </span>
                ) : null}
              </button>
            );
          })}
        </nav>

        {/* Scrollable Paper Content */}
        <div
          ref={scrollContainerRef}
          {...contentArea}
          data-v2-settings-content="true"
          className="scrollbar-gutter-both min-h-0 min-w-0 flex-1 overflow-y-auto bg-(--v2-pg-bg) [&_[data-settings-page-scroll]]:flex-none [&_[data-settings-page-scroll]]:overflow-visible"
        >
          <div
            key={`${activeCategory}:${resolvedEnvironmentId ?? "none"}:${restoreSignal}`}
            className="mx-auto flex w-full max-w-4xl flex-col gap-6 pt-3 pb-16"
          >
            {/* Category 1: General & Workspace */}
            {activeCategory === "general-workspace" ? (
              <>
                <V2SectionBlock
                  id="general"
                  sectionKey="general"
                  title={m(COPY.sectionGeneral)}
                  action={
                    <RestoreDeviceDefaultsAction
                      onRestored={() => setRestoreSignal((value) => value + 1)}
                    />
                  }
                >
                  <GeneralSettingsPanel />
                </V2SectionBlock>

                <V2SectionBlock id="chat" sectionKey="chat" title={m(COPY.sectionChat)}>
                  <ChatSettingsPanel />
                </V2SectionBlock>

                <V2SectionBlock id="projects" sectionKey="projects" title={m(COPY.sectionProjects)}>
                  <ProjectsSettings />
                </V2SectionBlock>

                <V2SectionBlock
                  id="source-control"
                  sectionKey="source-control"
                  title={m(COPY.sectionSourceControl)}
                >
                  <SourceControlSettingsPanel />
                </V2SectionBlock>

                <V2SectionBlock sectionKey="diffs" title={m(COPY.sectionDiffs)}>
                  <DiffsSettingsPanel />
                </V2SectionBlock>

                <V2SectionBlock
                  id="worktrees"
                  sectionKey="worktrees"
                  title={m(COPY.sectionWorktrees)}
                >
                  <WorktreesSettingsPanel />
                </V2SectionBlock>

                <V2SectionBlock
                  id="keybindings"
                  sectionKey="keybindings"
                  title={m(COPY.sectionKeybindings)}
                >
                  <KeybindingsSettingsPanel />
                </V2SectionBlock>

                <V2SectionBlock sectionKey="snap-shot" title={m(COPY.sectionSnapShot)}>
                  <SnapShotSettings />
                </V2SectionBlock>

                <V2SectionBlock id="archived" sectionKey="archived" title={m(COPY.sectionArchived)}>
                  <ArchivedThreadsPanel />
                </V2SectionBlock>
              </>
            ) : null}

            {/* Category 2: Models & Agents */}
            {activeCategory === "models-agents" ? (
              <>
                <V2SectionBlock
                  id="providers"
                  sectionKey="providers"
                  title={m(COPY.sectionProviders)}
                >
                  <ScopedProvidersWrapper
                    overrideEnvironmentId={resolvedEnvironmentId}
                    providerInstanceId={providerInstanceId}
                  />
                </V2SectionBlock>

                <V2SectionBlock id="threads" sectionKey="threads" title={m(COPY.sectionThreads)}>
                  <ThreadsSettingsPanel />
                </V2SectionBlock>

                <V2SectionBlock
                  sectionKey="browser"
                  aliasAnchor="integrations"
                  title={m(COPY.sectionBrowser)}
                >
                  <BrowserSettingsPanel />
                </V2SectionBlock>

                <V2SectionBlock
                  id="scheduled-tasks"
                  sectionKey="scheduled-tasks"
                  title={m(COPY.sectionScheduledTasks)}
                >
                  <ScheduledTasksSettings
                    {...(resolvedEnvironmentId ? { environmentId: resolvedEnvironmentId } : {})}
                    {...(scheduledTaskId ? { taskId: scheduledTaskId } : {})}
                  />
                </V2SectionBlock>
              </>
            ) : null}

            {/* Category 3: Appearance & Layout */}
            {activeCategory === "appearance-layout" ? (
              <>
                <V2MaterialAndLayoutStudioCard />
                <div data-v2-settings-section="appearance">
                  <AppearanceSettingsPanel />
                </div>
              </>
            ) : null}

            {/* Category 4: Plugins & Extensions */}
            {activeCategory === "plugins-extensions" ? (
              <div className="flex flex-col gap-6 px-5 pt-2 sm:px-6">
                {controlPlane.errorText ? (
                  <div
                    role="alert"
                    className="rounded-lg border border-error/30 bg-error-surface px-3 py-2 text-xs text-error"
                  >
                    {controlPlane.errorText}
                  </div>
                ) : null}

                <section id="plugins" className="flex flex-col gap-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="flex flex-col gap-0.5">
                      <h2 className="text-sm font-semibold text-(--ink)">
                        {m(COPY.sectionPlugins)}
                      </h2>
                      <span className="text-xs text-(--ink-2)">
                        {m(COPY.activeRevision, {
                          revision: String(controlPlane.activeSnapshot?.activeRevision ?? "-"),
                        })}
                      </span>
                      {controlPlane.activeSnapshot?.pluginConfigPath ? (
                        <span className="font-mono text-2xs text-(--ink-3)">
                          {controlPlane.activeSnapshot.pluginConfigPath}
                        </span>
                      ) : null}
                      {controlPlane.activeSnapshot?.pluginsDir ? (
                        <span className="font-mono text-2xs text-(--ink-3)">
                          {controlPlane.activeSnapshot.pluginsDir}
                        </span>
                      ) : null}
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={controlPlane.busy || !resolvedEnvironmentId}
                        onClick={() => void controlPlane.handleRefreshRegistry()}
                      >
                        <RefreshCwIcon className="size-3.5" />
                        {m(COPY.refreshRegistry)}
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="default"
                        disabled={controlPlane.busy || !resolvedEnvironmentId}
                        onClick={() => void controlPlane.handleHotReload()}
                      >
                        {m(COPY.hotReload)}
                      </Button>
                    </div>
                  </div>

                  {controlPlane.activeSnapshot?.configDiagnostic ||
                  controlPlane.activeSnapshot?.reloadDiagnostic ? (
                    <div className="flex flex-col gap-1.5 rounded-lg border border-warning/40 bg-warning/10 p-3 text-xs">
                      <div className="flex items-center gap-1.5 font-medium text-warning">
                        <AlertTriangleIcon className="size-3.5" />
                        {m(COPY.hotReloadDiagnosticTitle)}
                      </div>
                      {controlPlane.activeSnapshot.configDiagnostic ? (
                        <div className="font-mono text-2xs text-(--ink)">
                          {`${controlPlane.activeSnapshot.configDiagnostic.pluginId ?? "plugins.yml"}: ${controlPlane.activeSnapshot.configDiagnostic.message}`}
                        </div>
                      ) : null}
                      {controlPlane.activeSnapshot.reloadDiagnostic ? (
                        <div className="font-mono text-2xs text-(--ink)">
                          {`${controlPlane.activeSnapshot.reloadDiagnostic.pluginId} (${controlPlane.activeSnapshot.reloadDiagnostic.file}:${controlPlane.activeSnapshot.reloadDiagnostic.line}:${controlPlane.activeSnapshot.reloadDiagnostic.column}): ${controlPlane.activeSnapshot.reloadDiagnostic.message}`}
                        </div>
                      ) : null}
                    </div>
                  ) : null}

                  <PluginManagementSections
                    plugins={plugins}
                    registryCatalog={registryCatalog ?? null}
                    restartRequiredPlugins={
                      controlPlane.activeSnapshot?.restartRequiredPlugins ?? []
                    }
                    pendingCleanupCount={controlPlane.activeSnapshot?.pendingCleanupCount ?? 0}
                    busy={controlPlane.busy}
                    editingPluginId={controlPlane.editingPluginId}
                    configDraft={controlPlane.configDraft}
                    onConfigDraftChange={controlPlane.setConfigDraft}
                    onCancelEditConfig={() => controlPlane.setEditingPluginId(null)}
                    onSaveConfig={(pluginId) => void controlPlane.handleSaveConfig(pluginId)}
                    onTogglePlugin={(plugin) => void controlPlane.handleTogglePlugin(plugin)}
                    onOpenConfigEditor={controlPlane.handleOpenConfigEditor}
                    onInstallPlugin={(pluginId) => void controlPlane.handleInstallPlugin(pluginId)}
                    onRevertBundled={(pluginId) => void controlPlane.handleRevertBundled(pluginId)}
                    onUninstallPlugin={(pluginId, deleteData) =>
                      void controlPlane.handleUninstallPlugin(pluginId, deleteData)
                    }
                    onRestartApp={controlPlane.handleRestartApp}
                  />
                </section>

                <section
                  id="context-xray"
                  className="flex flex-col gap-3 border-t border-border/50 pt-6"
                >
                  <h2 className="text-sm font-semibold text-(--ink)">
                    {m(COPY.sectionContextXRay)}
                  </h2>
                  {xrayPlugin?.trust === "builtin" && xrayPlugin.status === "active" ? (
                    <TokenOptimizerXRayPanel
                      environmentId={resolvedEnvironmentId}
                      configMtimeMs={controlPlane.activeSnapshot?.configMtimeMs}
                      onConfigSaved={() => {
                        if (resolvedEnvironmentId) {
                          void controlPlane.refreshControlPlane(resolvedEnvironmentId, {}, false);
                        }
                      }}
                    />
                  ) : disabledXray || canInstallXray ? (
                    <div>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={controlPlane.busy || !resolvedEnvironmentId}
                        onClick={() =>
                          void (disabledXray
                            ? controlPlane.handleTogglePlugin(disabledXray)
                            : controlPlane.handleInstallPlugin("official.context-xray"))
                        }
                      >
                        {disabledXray ? m(COPY.enableXRay) : m(COPY.installXRay)}
                      </Button>
                    </div>
                  ) : (
                    <p className="text-xs text-(--ink-2)">
                      {registryCatalog === undefined && !xrayPlugin && resolvedEnvironmentId
                        ? m(COPY.loading)
                        : xrayPlugin
                          ? m(COPY.xrayUnavailable)
                          : m(COPY.xrayNoRelease)}
                    </p>
                  )}
                </section>

                <section
                  data-v2-plugin-settings-slot="true"
                  className="flex flex-col gap-2 border-t border-border/50 pt-6"
                >
                  <h2 className="text-xs font-semibold tracking-wide text-(--ink-2) uppercase">
                    {m(COPY.sectionPluginSettingsSlot)}
                  </h2>
                  {/* end-cobyte-idea-sync:cobyte-web-ui-v2 */}
                  {/* cobyte-seam:ui-slots-v01 */}
                  {pluginSettingsSlot ?? <PluginSettingsSidebarGroup compactSearchOpen />}
                  {/* end-cobyte-seam:ui-slots-v01 */}
                  {/* cobyte-idea-sync:cobyte-web-ui-v2 */}
                </section>
              </div>
            ) : null}

            {/* Category 5: Bots & Remote */}
            {activeCategory === "bots-remote" ? (
              <>
                <V2SectionBlock id="bots" sectionKey="bots" title={m(COPY.sectionBots)}>
                  <div className="px-5 sm:px-6">
                    <BotsNapCatPanel
                      plugins={plugins}
                      onChangeEnabled={controlPlane.changePluginEnabled}
                      environmentId={resolvedEnvironmentId}
                      configMtimeMs={controlPlane.activeSnapshot?.configMtimeMs}
                      onConfigSaved={() => {
                        if (resolvedEnvironmentId) {
                          void controlPlane.refreshControlPlane(resolvedEnvironmentId, {}, false);
                        }
                      }}
                    />
                  </div>
                </V2SectionBlock>

                <V2SectionBlock
                  id="config-sync"
                  sectionKey="config-sync"
                  title={m(COPY.sectionConfigSync)}
                >
                  <div className="px-5 sm:px-6">
                    <PortableConfigSyncPanel
                      environmentId={resolvedEnvironmentId}
                      active={activeCategory === "bots-remote"}
                      onNavigateToProviders={() => selectCategory("models-agents", "providers")}
                      onImported={() => {
                        if (resolvedEnvironmentId) {
                          void controlPlane.refreshControlPlane(resolvedEnvironmentId, {}, false);
                        }
                      }}
                    />
                  </div>
                </V2SectionBlock>

                {typeof window !== "undefined" && window.desktopBridge ? (
                  <V2SectionBlock
                    id="remote-control"
                    sectionKey="remote-control"
                    title={m(COPY.sectionRemoteControl)}
                  >
                    <div className="px-5 sm:px-6">
                      <RemoteControlPanel />
                    </div>
                  </V2SectionBlock>
                ) : null}

                <V2SectionBlock
                  id="connections"
                  sectionKey="connections"
                  title={m(COPY.sectionConnections)}
                >
                  <ConnectionsSettings view="environments" />
                </V2SectionBlock>

                <V2SectionBlock id="access" sectionKey="access" title={m(COPY.sectionAccess)}>
                  <ConnectionsSettings view="access" />
                </V2SectionBlock>

                <V2SectionBlock id="tunnel" sectionKey="tunnel" title={m(COPY.sectionTunnel)}>
                  <ExternalTunnelSettings />
                </V2SectionBlock>
              </>
            ) : null}

            {/* Category 6: Privacy & Firewall */}
            {activeCategory === "privacy-firewall" ? (
              <div className="px-5 pt-2 sm:px-6">
                <V2PrivacyAndFirewallSettings
                  environmentId={resolvedEnvironmentId}
                  environmentLabel={selectedEnvironment?.label}
                />
              </div>
            ) : null}

            {/* Category 7: Storage, Diagnostics & Updates */}
            {activeCategory === "storage-diagnostics" ? (
              <>
                <V2SectionBlock
                  id="maintenance"
                  aliasAnchor="storage"
                  sectionKey="maintenance"
                  title={m(COPY.sectionMaintenance)}
                >
                  <MaintenanceSettingsPanel />
                </V2SectionBlock>

                <V2SectionBlock
                  id="diagnostics"
                  sectionKey="diagnostics"
                  title={m(COPY.sectionDiagnostics)}
                >
                  <DiagnosticsSettingsPanel />
                </V2SectionBlock>

                <V2SectionBlock sectionKey="about" title={m(COPY.sectionAbout)}>
                  <AboutSettingsPanel />
                </V2SectionBlock>

                <V2SectionBlock
                  id="open-source-licenses"
                  sectionKey="open-source-licenses"
                  title={m(COPY.sectionOpenSourceLicenses)}
                >
                  <OpenSourceLicensesPanel />
                </V2SectionBlock>

                <V2SectionBlock id="labs" sectionKey="labs" title={m(COPY.sectionLabs)}>
                  <LabsSettingsPanel />
                </V2SectionBlock>

                <V2SectionBlock
                  id="legacy-import"
                  sectionKey="legacy-import"
                  title={m(COPY.sectionLegacyImport)}
                >
                  <div className="px-5 sm:px-6">
                    <LegacyMigrationPanel
                      environmentId={resolvedEnvironmentId}
                      active={activeCategory === "storage-diagnostics"}
                      mode="panel"
                    />
                  </div>
                </V2SectionBlock>
              </>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * Block 7 In-Place 7-Category Paper Settings Surface.
 * Automatically supplies a fallback `SettingsScopeProvider` when mounted outside
 * `/settings/*` (for example inside the `settings` equal-citizen split pane).
 */
export function V2SettingsSurface(props: V2SettingsSurfaceProps) {
  const existingScope = useOptionalSettingsScope();
  const [fallbackSearch, setFallbackSearch] = useState<SettingsScopeSearch>({});

  if (existingScope !== null) {
    return <V2SettingsSurfaceInner {...props} />;
  }

  return (
    <SettingsScopeProvider search={fallbackSearch} onChange={setFallbackSearch}>
      <V2SettingsSurfaceInner {...props} />
    </SettingsScopeProvider>
  );
}
// end-cobyte-idea-sync:cobyte-web-ui-v2
