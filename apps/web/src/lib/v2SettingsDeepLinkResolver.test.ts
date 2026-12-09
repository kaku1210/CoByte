import { describe, expect, it } from "vite-plus/test";

import {
  formatV2SettingsDeepLinkUrl,
  isV2SettingsCategoryId,
  normalizeV2SettingsSearch,
  resolveV2ControlCenterTabTarget,
  resolveV2SettingsDeepLink,
  V2_SETTINGS_CATEGORIES,
  V2_SETTINGS_CATEGORY_IDS,
  V2_SETTINGS_CATEGORY_LABELS,
  type V2ControlCenterTab,
  type V2SettingsCategoryId,
} from "./v2SettingsDeepLinkResolver";

describe("v2SettingsDeepLinkResolver", () => {
  it("exposes the 7 canonical Block 7 settings categories in exact order", () => {
    expect(V2_SETTINGS_CATEGORY_IDS).toEqual([
      "general-workspace",
      "models-agents",
      "appearance-layout",
      "plugins-extensions",
      "bots-remote",
      "privacy-firewall",
      "storage-diagnostics",
    ]);
    expect(V2_SETTINGS_CATEGORIES.map((c) => [c.id, c.label])).toEqual([
      ["general-workspace", "General & Workspace"],
      ["models-agents", "Models & Agents"],
      ["appearance-layout", "Appearance & Layout"],
      ["plugins-extensions", "Plugins & Extensions"],
      ["bots-remote", "Bots & Remote"],
      ["privacy-firewall", "Privacy & Firewall"],
      ["storage-diagnostics", "Storage, Diagnostics & Updates"],
    ]);
    for (const id of V2_SETTINGS_CATEGORY_IDS) {
      expect(isV2SettingsCategoryId(id)).toBe(true);
      expect(V2_SETTINGS_CATEGORY_LABELS[id]).toBeTruthy();
    }
    expect(isV2SettingsCategoryId("unknown-category")).toBe(false);
  });

  it("deterministically maps all 25 legacy /settings/<subroute> paths plus root /settings", () => {
    const cases: ReadonlyArray<{
      readonly pathname: string;
      readonly category: V2SettingsCategoryId;
      readonly section: string;
      readonly canonicalLegacyPath: string;
      readonly isAlias?: boolean;
    }> = [
      // Root + Category 1 (General & Workspace) — 9 legacy sub-routes + root
      {
        pathname: "/settings",
        category: "general-workspace",
        section: "general",
        canonicalLegacyPath: "/settings/general",
      },
      {
        pathname: "/settings/general",
        category: "general-workspace",
        section: "general",
        canonicalLegacyPath: "/settings/general",
      },
      {
        pathname: "/settings/chat",
        category: "general-workspace",
        section: "chat",
        canonicalLegacyPath: "/settings/chat",
      },
      {
        pathname: "/settings/projects",
        category: "general-workspace",
        section: "projects",
        canonicalLegacyPath: "/settings/projects",
      },
      {
        pathname: "/settings/source-control",
        category: "general-workspace",
        section: "source-control",
        canonicalLegacyPath: "/settings/source-control",
      },
      {
        pathname: "/settings/diffs",
        category: "general-workspace",
        section: "diffs",
        canonicalLegacyPath: "/settings/diffs",
      },
      {
        pathname: "/settings/worktrees",
        category: "general-workspace",
        section: "worktrees",
        canonicalLegacyPath: "/settings/worktrees",
      },
      {
        pathname: "/settings/keybindings",
        category: "general-workspace",
        section: "keybindings",
        canonicalLegacyPath: "/settings/keybindings",
      },
      {
        pathname: "/settings/snap-shot",
        category: "general-workspace",
        section: "snap-shot",
        canonicalLegacyPath: "/settings/snap-shot",
      },
      {
        pathname: "/settings/archived",
        category: "general-workspace",
        section: "archived",
        canonicalLegacyPath: "/settings/archived",
      },

      // Category 2 (Models & Agents) — 5 legacy sub-routes incl. alias integrations
      {
        pathname: "/settings/providers",
        category: "models-agents",
        section: "providers",
        canonicalLegacyPath: "/settings/providers",
      },
      {
        pathname: "/settings/threads",
        category: "models-agents",
        section: "threads",
        canonicalLegacyPath: "/settings/threads",
      },
      {
        pathname: "/settings/browser",
        category: "models-agents",
        section: "browser",
        canonicalLegacyPath: "/settings/browser",
      },
      {
        pathname: "/settings/integrations",
        category: "models-agents",
        section: "browser",
        canonicalLegacyPath: "/settings/browser",
        isAlias: true,
      },
      {
        pathname: "/settings/scheduled-tasks",
        category: "models-agents",
        section: "scheduled-tasks",
        canonicalLegacyPath: "/settings/scheduled-tasks",
      },

      // Category 3 (Appearance & Layout) — 1 legacy sub-route
      {
        pathname: "/settings/appearance",
        category: "appearance-layout",
        section: "appearance",
        canonicalLegacyPath: "/settings/appearance",
      },

      // Category 4 (Plugins & Extensions)
      {
        pathname: "/settings/plugins",
        category: "plugins-extensions",
        section: "plugins",
        canonicalLegacyPath: "/settings/plugins",
      },
      {
        pathname: "/settings/extensions",
        category: "plugins-extensions",
        section: "extensions",
        canonicalLegacyPath: "/settings/extensions",
      },
      {
        pathname: "/settings/xray",
        category: "plugins-extensions",
        section: "context-xray",
        canonicalLegacyPath: "/settings/xray",
      },

      // Category 5 (Bots & Remote) — 3 legacy sub-routes + bots/sync
      {
        pathname: "/settings/bots",
        category: "bots-remote",
        section: "bots",
        canonicalLegacyPath: "/settings/bots",
      },
      {
        pathname: "/settings/sync",
        category: "bots-remote",
        section: "config-sync",
        canonicalLegacyPath: "/settings/sync",
      },
      {
        pathname: "/settings/access",
        category: "bots-remote",
        section: "access",
        canonicalLegacyPath: "/settings/access",
      },
      {
        pathname: "/settings/connections",
        category: "bots-remote",
        section: "connections",
        canonicalLegacyPath: "/settings/connections",
      },
      {
        pathname: "/settings/tunnel",
        category: "bots-remote",
        section: "tunnel",
        canonicalLegacyPath: "/settings/tunnel",
      },

      // Category 6 (Privacy & Firewall)
      {
        pathname: "/settings/privacy",
        category: "privacy-firewall",
        section: "privacy",
        canonicalLegacyPath: "/settings/privacy",
      },
      {
        pathname: "/settings/firewall",
        category: "privacy-firewall",
        section: "firewall",
        canonicalLegacyPath: "/settings/firewall",
      },
      {
        pathname: "/settings/security",
        category: "privacy-firewall",
        section: "security",
        canonicalLegacyPath: "/settings/security",
      },
      {
        pathname: "/settings/approvals",
        category: "privacy-firewall",
        section: "approvals",
        canonicalLegacyPath: "/settings/approvals",
      },

      // Category 7 (Storage, Diagnostics & Updates) — 7 legacy sub-routes incl. aliases + import
      {
        pathname: "/settings/maintenance",
        category: "storage-diagnostics",
        section: "maintenance",
        canonicalLegacyPath: "/settings/maintenance",
      },
      {
        pathname: "/settings/storage",
        category: "storage-diagnostics",
        section: "maintenance",
        canonicalLegacyPath: "/settings/maintenance",
        isAlias: true,
      },
      {
        pathname: "/settings/diagnostics",
        category: "storage-diagnostics",
        section: "diagnostics",
        canonicalLegacyPath: "/settings/diagnostics",
      },
      {
        pathname: "/settings/about",
        category: "storage-diagnostics",
        section: "about",
        canonicalLegacyPath: "/settings/about",
      },
      {
        pathname: "/settings/open-source-licenses",
        category: "storage-diagnostics",
        section: "open-source-licenses",
        canonicalLegacyPath: "/settings/open-source-licenses",
      },
      {
        pathname: "/settings/labs",
        category: "storage-diagnostics",
        section: "labs",
        canonicalLegacyPath: "/settings/labs",
      },
      {
        pathname: "/settings/beta",
        category: "storage-diagnostics",
        section: "labs",
        canonicalLegacyPath: "/settings/labs",
        isAlias: true,
      },
      {
        pathname: "/settings/import",
        category: "storage-diagnostics",
        section: "legacy-import",
        canonicalLegacyPath: "/settings/import",
      },
    ];

    for (const testCase of cases) {
      const resolved = resolveV2SettingsDeepLink({ pathname: testCase.pathname });
      expect(resolved).toMatchObject({
        category: testCase.category,
        categoryLabel: V2_SETTINGS_CATEGORY_LABELS[testCase.category],
        section: testCase.section,
        hash: testCase.section,
        explicitHash: null,
        canonicalLegacyPath: testCase.canonicalLegacyPath,
        isAlias: testCase.isAlias ?? false,
        wasMovedByAnchor: false,
        matched: true,
        url: `/settings/${testCase.category}#${testCase.section}`,
      });

      // Trailing slashes and uppercase variants resolve identically.
      const withTrailingSlash = resolveV2SettingsDeepLink({
        pathname: `${testCase.pathname.toUpperCase()}/`,
      });
      expect(withTrailingSlash.category).toBe(testCase.category);
      expect(withTrailingSlash.section).toBe(testCase.section);
      expect(withTrailingSlash.hash).toBe(testCase.section);
    }
  });

  it("maps historical aliases (integrations, beta, storage) with explicit hash & scope preservation", () => {
    const integrations = resolveV2SettingsDeepLink({
      pathname: "/settings/integrations",
      search: { scope: "project", project: "proj-alpha", machine: "env-local" },
      hash: "#agent-browser-access",
    });
    expect(integrations).toMatchObject({
      category: "models-agents",
      section: "browser",
      hash: "agent-browser-access",
      explicitHash: "agent-browser-access",
      canonicalLegacyPath: "/settings/browser",
      isAlias: true,
      wasMovedByAnchor: false,
      search: { scope: "project", project: "proj-alpha", machine: "env-local" },
      url: "/settings/models-agents?scope=project&project=proj-alpha&machine=env-local#agent-browser-access",
    });

    const beta = resolveV2SettingsDeepLink({
      pathname: "/settings/beta/",
      search: "?scope=environment&environmentId=env-remote",
      hash: "experimental-flags",
    });
    expect(beta).toMatchObject({
      category: "storage-diagnostics",
      section: "labs",
      hash: "experimental-flags",
      explicitHash: "experimental-flags",
      canonicalLegacyPath: "/settings/labs",
      isAlias: true,
      wasMovedByAnchor: false,
      search: {
        scope: "environment",
        machine: "env-remote",
        environmentId: "env-remote",
      },
    });

    const storage = resolveV2SettingsDeepLink({
      pathname: "/settings/storage",
      search: new URLSearchParams("project=proj-1&checkout=wt-2"),
    });
    expect(storage).toMatchObject({
      category: "storage-diagnostics",
      section: "maintenance",
      hash: "maintenance",
      explicitHash: null,
      canonicalLegacyPath: "/settings/maintenance",
      isAlias: true,
      wasMovedByAnchor: false,
      search: { project: "proj-1", checkout: "wt-2" },
    });
  });

  it("applies movedSettingsPath anchor rewrites so explicit #hash always wins", () => {
    const movedWorktrees = resolveV2SettingsDeepLink({
      pathname: "/settings/storage",
      hash: "#storage-worktrees",
    });
    expect(movedWorktrees).toMatchObject({
      category: "general-workspace",
      section: "worktrees",
      hash: "storage-worktrees",
      explicitHash: "storage-worktrees",
      canonicalLegacyPath: "/settings/worktrees",
      isAlias: true,
      wasMovedByAnchor: true,
    });

    const movedDiffs = resolveV2SettingsDeepLink({
      pathname: "/settings/appearance",
      hash: "diff-color-scheme",
    });
    expect(movedDiffs).toMatchObject({
      category: "general-workspace",
      section: "diffs",
      hash: "diff-color-scheme",
      explicitHash: "diff-color-scheme",
      canonicalLegacyPath: "/settings/diffs",
      wasMovedByAnchor: true,
    });

    const movedChat = resolveV2SettingsDeepLink({
      pathname: "/settings/threads",
      hash: "#next-prompt-suggestions",
    });
    expect(movedChat).toMatchObject({
      category: "general-workspace",
      section: "chat",
      hash: "next-prompt-suggestions",
      canonicalLegacyPath: "/settings/chat",
      wasMovedByAnchor: true,
    });

    const movedThreads = resolveV2SettingsDeepLink({
      pathname: "/settings/general",
      hash: "text-generation-model",
    });
    expect(movedThreads).toMatchObject({
      category: "models-agents",
      section: "threads",
      hash: "text-generation-model",
      canonicalLegacyPath: "/settings/threads",
      wasMovedByAnchor: true,
    });

    const movedAccess = resolveV2SettingsDeepLink({
      pathname: "/settings/connections",
      hash: "#authorized-clients",
    });
    expect(movedAccess).toMatchObject({
      category: "bots-remote",
      section: "access",
      hash: "authorized-clients",
      canonicalLegacyPath: "/settings/access",
      wasMovedByAnchor: true,
    });
  });

  it("maps all 5 Control Center tabs plus security/approvals deterministically", () => {
    const tabCases: ReadonlyArray<{
      readonly tab: V2ControlCenterTab;
      readonly category: V2SettingsCategoryId;
      readonly hash: string;
    }> = [
      { tab: "plugins", category: "plugins-extensions", hash: "plugins" },
      { tab: "xray", category: "plugins-extensions", hash: "context-xray" },
      { tab: "bots", category: "bots-remote", hash: "bots" },
      { tab: "sync", category: "bots-remote", hash: "config-sync" },
      { tab: "import", category: "storage-diagnostics", hash: "legacy-import" },
      { tab: "security", category: "privacy-firewall", hash: "approvals" },
      { tab: "approvals", category: "privacy-firewall", hash: "approvals" },
    ];

    for (const { tab, category, hash } of tabCases) {
      const resolved = resolveV2ControlCenterTabTarget(tab);
      expect(resolved).toMatchObject({
        category,
        categoryLabel: V2_SETTINGS_CATEGORY_LABELS[category],
        section: hash,
        hash,
        explicitHash: null,
        matched: true,
        url: `/settings/${category}#${hash}`,
      });
    }

    const withEnvAndHash = resolveV2ControlCenterTabTarget("approvals", {
      environmentId: "env-prod",
      hash: "#approval-req-42",
    });
    expect(withEnvAndHash).toMatchObject({
      category: "privacy-firewall",
      section: "approvals",
      hash: "approval-req-42",
      explicitHash: "approval-req-42",
      search: {
        machine: "env-prod",
        environmentId: "env-prod",
      },
      url: "/settings/privacy-firewall?machine=env-prod&environmentId=env-prod#approval-req-42",
    });
  });

  it("preserves all scope/provider query parameters and normalizes environmentId into machine", () => {
    const providerFromRecord = resolveV2SettingsDeepLink({
      pathname: "/settings/providers",
      search: {
        scope: "project",
        project: "proj-core",
        checkout: "wt-feat",
        environmentId: "env-mac",
        instanceId: "claude-work",
      },
      hash: "#provider-claude-work",
    });
    expect(providerFromRecord.search).toEqual({
      scope: "project",
      project: "proj-core",
      machine: "env-mac",
      checkout: "wt-feat",
      environmentId: "env-mac",
      instanceId: "claude-work",
    });
    expect(providerFromRecord.url).toBe(
      "/settings/models-agents?scope=project&project=proj-core&machine=env-mac&checkout=wt-feat&environmentId=env-mac&instanceId=claude-work#provider-claude-work",
    );

    // Explicit machine is never overwritten by environmentId.
    const explicitMachine = normalizeV2SettingsSearch({
      machine: "env-primary",
      environmentId: "env-secondary",
      instanceId: "codex-1",
    });
    expect(explicitMachine).toEqual({
      machine: "env-primary",
      environmentId: "env-secondary",
      instanceId: "codex-1",
    });

    // Supports inline query & hash embedded in pathname as fallback, ignoring blank values.
    const inlineParsed = resolveV2SettingsDeepLink({
      pathname:
        "/settings/providers?scope=environment&environmentId=env-9&instanceId=inst-7&project=   #custom-anchor",
    });
    expect(inlineParsed).toMatchObject({
      category: "models-agents",
      section: "providers",
      hash: "custom-anchor",
      explicitHash: "custom-anchor",
      search: {
        scope: "environment",
        machine: "env-9",
        environmentId: "env-9",
        instanceId: "inst-7",
      },
    });
  });

  it("handles direct V2 category URLs idempotently and falls back cleanly on unknown routes", () => {
    const first = resolveV2SettingsDeepLink({
      pathname: "/settings/tunnel",
      search: { scope: "machine", machine: "env-1" },
      hash: "#hysteria2",
    });
    const second = resolveV2SettingsDeepLink({
      pathname: first.url,
    });
    expect(second.category).toBe(first.category);
    expect(second.hash).toBe(first.hash);
    expect(second.search).toEqual(first.search);
    expect(second.url).toBe(first.url);
    expect(second.matched).toBe(true);

    const unknown = resolveV2SettingsDeepLink({
      pathname: "/settings/non-existent-page",
      hash: "#keep-anchor",
    });
    expect(unknown).toMatchObject({
      category: "general-workspace",
      section: "general",
      hash: "keep-anchor",
      explicitHash: "keep-anchor",
      matched: false,
      url: formatV2SettingsDeepLinkUrl("general-workspace", {}, "keep-anchor"),
    });
  });
});
