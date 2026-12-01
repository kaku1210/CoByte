import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it } from "vite-plus/test";
import { GTProvider, initializeGT } from "gt-react";

import {
  partitionControlPlanePlugins,
  PluginManagementSections,
  type ControlPlanePluginListItem,
  type ControlPlaneRegistryCatalogView,
} from "./PluginManagementSections";

beforeAll(() => {
  initializeGT({
    defaultLocale: "en",
    locales: ["en"],
    loadTranslations: async () => ({}),
  });
});

const SAMPLE_PLUGINS: ReadonlyArray<ControlPlanePluginListItem> = [
  {
    id: "official.scm-github",
    name: "GitHub Integration",
    version: "1.1.0",
    bundledVersion: "1.0.0",
    revision: 4,
    execution: "trusted-worker",
    trust: "builtin",
    status: "active",
    enabled: true,
    bundled: true,
    overridden: true,
    runtimeKind: "pure-js",
  },
  {
    id: "official.preview",
    name: "Built-in Browser Preview",
    version: "1.0.0",
    revision: 4,
    execution: "trusted-worker",
    trust: "builtin",
    status: "active",
    enabled: true,
    bundled: true,
    overridden: false,
    runtimeKind: "desktop-main",
    restartRequired: true,
  },
  {
    id: "builtin.egress-guard",
    name: "CoByte Egress Guard",
    version: "0.1.0",
    revision: 4,
    execution: "trusted-worker",
    trust: "builtin",
    status: "active",
    enabled: true,
  },
  {
    id: "community.cursor-provider",
    name: "Cursor Provider Plugin",
    version: "2.0.0",
    revision: 4,
    execution: "trusted-worker",
    trust: "community",
    status: "active",
    enabled: true,
    bundled: false,
    runtimeKind: "child-process-native",
    diskSizeBytes: 512_000,
  },
];

const SAMPLE_CATALOG: ControlPlaneRegistryCatalogView = {
  hostPlatform: "win32-x64",
  signatureVerified: true,
  keyId: "cobyte-official-2026",
  entries: [
    {
      id: "official.provider-cursor",
      name: "Cursor CLI Provider",
      version: "1.0.0",
      minApiVersion: "1.0.0",
      description: "On-demand Cursor CLI integration",
      runtimeKind: "pure-js",
      signatureVerified: true,
      compatible: true,
      platformLabel: "noarch",
      downloadSizeBytes: 120_000,
      installed: false,
      updateAvailable: false,
      permissions: { networkHosts: ["api.cursor.sh"] },
    },
  ],
};

describe("PluginManagementSections (Wave 2c)", () => {
  it("partitions bundled official plugins, core builtins, and installed on-demand plugins accurately", () => {
    const groups = partitionControlPlanePlugins(SAMPLE_PLUGINS);
    expect(groups.bundled.map((p) => p.id)).toEqual(["official.scm-github", "official.preview"]);
    expect(groups.coreBuiltins.map((p) => p.id)).toEqual(["builtin.egress-guard"]);
    expect(groups.installed.map((p) => p.id)).toEqual(["community.cursor-provider"]);
  });

  it("renders all 3 sections, Overridden/Revert controls, Restart Required banner, and Ed25519 verified catalog", () => {
    const html = renderToStaticMarkup(
      <GTProvider locale="en" translations={{}}>
        <PluginManagementSections
          plugins={SAMPLE_PLUGINS}
          registryCatalog={SAMPLE_CATALOG}
          restartRequiredPlugins={["official.preview"]}
          pendingCleanupCount={0}
          busy={false}
          editingPluginId={null}
          configDraft="{}"
          onConfigDraftChange={() => {}}
          onCancelEditConfig={() => {}}
          onSaveConfig={() => {}}
          onTogglePlugin={() => {}}
          onOpenConfigEditor={() => {}}
          onInstallPlugin={() => undefined}
          onRevertBundled={() => {}}
          onUninstallPlugin={() => {}}
          onRestartApp={() => {}}
        />
      </GTProvider>,
    );

    expect(html).toContain('data-cobyte-restart-banner="true"');
    expect(html).toContain("Restart CoByte");
    expect(html).toContain('data-cobyte-plugins-section="bundled"');
    expect(html).toContain('data-cobyte-plugins-section="installed"');
    expect(html).toContain('data-cobyte-plugins-section="registry"');
    expect(html).toContain('data-cobyte-plugin-overridden="official.scm-github"');
    expect(html).toContain("Revert to bundled");
    expect(html).toContain("Uninstall");
    expect(html).toContain("Ed25519 verified");
    expect(html).toContain('data-cobyte-catalog-item="official.provider-cursor"');
  });
});
