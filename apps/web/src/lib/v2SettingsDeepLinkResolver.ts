import { movedSettingsPath } from "../components/settings/settingsSearch";

export const V2_SETTINGS_CATEGORY_IDS = [
  "general-workspace",
  "models-agents",
  "appearance-layout",
  "plugins-extensions",
  "bots-remote",
  "privacy-firewall",
  "storage-diagnostics",
] as const;

export type V2SettingsCategoryId = (typeof V2_SETTINGS_CATEGORY_IDS)[number];

export interface V2SettingsCategoryMeta {
  readonly id: V2SettingsCategoryId;
  readonly label: string;
  readonly defaultSection: string;
  readonly defaultLegacyPath: string;
}

export const V2_SETTINGS_CATEGORY_LABELS: Readonly<Record<V2SettingsCategoryId, string>> = {
  "general-workspace": "General & Workspace",
  "models-agents": "Models & Agents",
  "appearance-layout": "Appearance & Layout",
  "plugins-extensions": "Plugins & Extensions",
  "bots-remote": "Bots & Remote",
  "privacy-firewall": "Privacy & Firewall",
  "storage-diagnostics": "Storage, Diagnostics & Updates",
};

export const V2_SETTINGS_CATEGORIES: ReadonlyArray<V2SettingsCategoryMeta> = [
  {
    id: "general-workspace",
    label: V2_SETTINGS_CATEGORY_LABELS["general-workspace"],
    defaultSection: "general",
    defaultLegacyPath: "/settings/general",
  },
  {
    id: "models-agents",
    label: V2_SETTINGS_CATEGORY_LABELS["models-agents"],
    defaultSection: "providers",
    defaultLegacyPath: "/settings/providers",
  },
  {
    id: "appearance-layout",
    label: V2_SETTINGS_CATEGORY_LABELS["appearance-layout"],
    defaultSection: "appearance",
    defaultLegacyPath: "/settings/appearance",
  },
  {
    id: "plugins-extensions",
    label: V2_SETTINGS_CATEGORY_LABELS["plugins-extensions"],
    defaultSection: "plugins",
    defaultLegacyPath: "/settings/plugins",
  },
  {
    id: "bots-remote",
    label: V2_SETTINGS_CATEGORY_LABELS["bots-remote"],
    defaultSection: "bots",
    defaultLegacyPath: "/settings/bots",
  },
  {
    id: "privacy-firewall",
    label: V2_SETTINGS_CATEGORY_LABELS["privacy-firewall"],
    defaultSection: "privacy",
    defaultLegacyPath: "/settings/privacy",
  },
  {
    id: "storage-diagnostics",
    label: V2_SETTINGS_CATEGORY_LABELS["storage-diagnostics"],
    defaultSection: "maintenance",
    defaultLegacyPath: "/settings/maintenance",
  },
];

const CATEGORY_META_BY_ID: Readonly<Record<V2SettingsCategoryId, V2SettingsCategoryMeta>> =
  Object.fromEntries(V2_SETTINGS_CATEGORIES.map((meta) => [meta.id, meta])) as Record<
    V2SettingsCategoryId,
    V2SettingsCategoryMeta
  >;

export function isV2SettingsCategoryId(value: string): value is V2SettingsCategoryId {
  return Object.hasOwn(V2_SETTINGS_CATEGORY_LABELS, value);
}

export type V2ControlCenterTab =
  | "plugins"
  | "xray"
  | "bots"
  | "sync"
  | "import"
  | "security"
  | "approvals";

export interface V2SettingsDeepLinkSearch {
  readonly scope?: string | undefined;
  readonly project?: string | undefined;
  readonly machine?: string | undefined;
  readonly checkout?: string | undefined;
  readonly environmentId?: string | undefined;
  readonly instanceId?: string | undefined;
}

export type V2SettingsDeepLinkSearchInput =
  | Readonly<Record<string, unknown>>
  | URLSearchParams
  | string
  | undefined;

export interface V2SettingsDeepLinkInput {
  readonly pathname: string;
  readonly search?: V2SettingsDeepLinkSearchInput;
  readonly hash?: string | undefined;
}

export interface ResolvedV2SettingsDeepLink {
  readonly category: V2SettingsCategoryId;
  readonly categoryLabel: string;
  readonly section: string;
  readonly hash: string;
  readonly explicitHash: string | null;
  readonly legacyPath: string;
  readonly canonicalLegacyPath: string;
  readonly isAlias: boolean;
  readonly wasMovedByAnchor: boolean;
  readonly matched: boolean;
  readonly search: V2SettingsDeepLinkSearch;
  readonly url: string;
}

interface LegacyRouteMapping {
  readonly category: V2SettingsCategoryId;
  readonly section: string;
  readonly canonicalLegacyPath: string;
  readonly isAlias?: boolean;
}

const LEGACY_SETTINGS_ROUTE_MAP: Readonly<Record<string, LegacyRouteMapping>> = {
  // Category 1: General & Workspace
  "/settings": {
    category: "general-workspace",
    section: "general",
    canonicalLegacyPath: "/settings/general",
  },
  "/settings/general": {
    category: "general-workspace",
    section: "general",
    canonicalLegacyPath: "/settings/general",
  },
  "/settings/chat": {
    category: "general-workspace",
    section: "chat",
    canonicalLegacyPath: "/settings/chat",
  },
  "/settings/projects": {
    category: "general-workspace",
    section: "projects",
    canonicalLegacyPath: "/settings/projects",
  },
  "/settings/source-control": {
    category: "general-workspace",
    section: "source-control",
    canonicalLegacyPath: "/settings/source-control",
  },
  "/settings/diffs": {
    category: "general-workspace",
    section: "diffs",
    canonicalLegacyPath: "/settings/diffs",
  },
  "/settings/worktrees": {
    category: "general-workspace",
    section: "worktrees",
    canonicalLegacyPath: "/settings/worktrees",
  },
  "/settings/keybindings": {
    category: "general-workspace",
    section: "keybindings",
    canonicalLegacyPath: "/settings/keybindings",
  },
  "/settings/snap-shot": {
    category: "general-workspace",
    section: "snap-shot",
    canonicalLegacyPath: "/settings/snap-shot",
  },
  "/settings/archived": {
    category: "general-workspace",
    section: "archived",
    canonicalLegacyPath: "/settings/archived",
  },

  // Category 2: Models & Agents
  "/settings/providers": {
    category: "models-agents",
    section: "providers",
    canonicalLegacyPath: "/settings/providers",
  },
  "/settings/threads": {
    category: "models-agents",
    section: "threads",
    canonicalLegacyPath: "/settings/threads",
  },
  "/settings/browser": {
    category: "models-agents",
    section: "browser",
    canonicalLegacyPath: "/settings/browser",
  },
  "/settings/integrations": {
    category: "models-agents",
    section: "browser",
    canonicalLegacyPath: "/settings/browser",
    isAlias: true,
  },
  "/settings/scheduled-tasks": {
    category: "models-agents",
    section: "scheduled-tasks",
    canonicalLegacyPath: "/settings/scheduled-tasks",
  },

  // Category 3: Appearance & Layout
  "/settings/appearance": {
    category: "appearance-layout",
    section: "appearance",
    canonicalLegacyPath: "/settings/appearance",
  },

  // Category 4: Plugins & Extensions
  "/settings/plugins": {
    category: "plugins-extensions",
    section: "plugins",
    canonicalLegacyPath: "/settings/plugins",
  },
  "/settings/extensions": {
    category: "plugins-extensions",
    section: "extensions",
    canonicalLegacyPath: "/settings/extensions",
  },
  "/settings/xray": {
    category: "plugins-extensions",
    section: "context-xray",
    canonicalLegacyPath: "/settings/xray",
  },

  // Category 5: Bots & Remote
  "/settings/bots": {
    category: "bots-remote",
    section: "bots",
    canonicalLegacyPath: "/settings/bots",
  },
  "/settings/sync": {
    category: "bots-remote",
    section: "config-sync",
    canonicalLegacyPath: "/settings/sync",
  },
  "/settings/access": {
    category: "bots-remote",
    section: "access",
    canonicalLegacyPath: "/settings/access",
  },
  "/settings/connections": {
    category: "bots-remote",
    section: "connections",
    canonicalLegacyPath: "/settings/connections",
  },
  "/settings/tunnel": {
    category: "bots-remote",
    section: "tunnel",
    canonicalLegacyPath: "/settings/tunnel",
  },

  // Category 6: Privacy & Firewall
  "/settings/privacy": {
    category: "privacy-firewall",
    section: "privacy",
    canonicalLegacyPath: "/settings/privacy",
  },
  "/settings/firewall": {
    category: "privacy-firewall",
    section: "firewall",
    canonicalLegacyPath: "/settings/firewall",
  },
  "/settings/security": {
    category: "privacy-firewall",
    section: "security",
    canonicalLegacyPath: "/settings/security",
  },
  "/settings/approvals": {
    category: "privacy-firewall",
    section: "approvals",
    canonicalLegacyPath: "/settings/approvals",
  },

  // Category 7: Storage, Diagnostics & Updates
  "/settings/maintenance": {
    category: "storage-diagnostics",
    section: "maintenance",
    canonicalLegacyPath: "/settings/maintenance",
  },
  "/settings/storage": {
    category: "storage-diagnostics",
    section: "maintenance",
    canonicalLegacyPath: "/settings/maintenance",
    isAlias: true,
  },
  "/settings/diagnostics": {
    category: "storage-diagnostics",
    section: "diagnostics",
    canonicalLegacyPath: "/settings/diagnostics",
  },
  "/settings/about": {
    category: "storage-diagnostics",
    section: "about",
    canonicalLegacyPath: "/settings/about",
  },
  "/settings/open-source-licenses": {
    category: "storage-diagnostics",
    section: "open-source-licenses",
    canonicalLegacyPath: "/settings/open-source-licenses",
  },
  "/settings/labs": {
    category: "storage-diagnostics",
    section: "labs",
    canonicalLegacyPath: "/settings/labs",
  },
  "/settings/beta": {
    category: "storage-diagnostics",
    section: "labs",
    canonicalLegacyPath: "/settings/labs",
    isAlias: true,
  },
  "/settings/import": {
    category: "storage-diagnostics",
    section: "legacy-import",
    canonicalLegacyPath: "/settings/import",
  },
};

const CONTROL_CENTER_TAB_TARGETS: Readonly<
  Record<
    V2ControlCenterTab,
    {
      readonly category: V2SettingsCategoryId;
      readonly section: string;
      readonly legacyPath: string;
    }
  >
> = {
  plugins: {
    category: "plugins-extensions",
    section: "plugins",
    legacyPath: "/settings/plugins",
  },
  xray: {
    category: "plugins-extensions",
    section: "context-xray",
    legacyPath: "/settings/xray",
  },
  bots: {
    category: "bots-remote",
    section: "bots",
    legacyPath: "/settings/bots",
  },
  sync: {
    category: "bots-remote",
    section: "config-sync",
    legacyPath: "/settings/sync",
  },
  import: {
    category: "storage-diagnostics",
    section: "legacy-import",
    legacyPath: "/settings/import",
  },
  security: {
    category: "privacy-firewall",
    section: "approvals",
    legacyPath: "/settings/security",
  },
  approvals: {
    category: "privacy-firewall",
    section: "approvals",
    legacyPath: "/settings/approvals",
  },
};

const PRESERVED_SEARCH_KEYS = [
  "scope",
  "project",
  "machine",
  "checkout",
  "environmentId",
  "instanceId",
] as const;

type PreservedSearchKey = (typeof PRESERVED_SEARCH_KEYS)[number];

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeHash(raw: string | undefined): string | null {
  if (!raw) return null;
  const stripped = raw.trim().replace(/^#+/, "").trim();
  return stripped.length > 0 ? stripped : null;
}

function parseRawPathname(raw: string): {
  readonly pathname: string;
  readonly inlineSearch: string | undefined;
  readonly inlineHash: string | undefined;
} {
  const trimmed = raw.trim();
  const hashIndex = trimmed.indexOf("#");
  const withoutHash = hashIndex >= 0 ? trimmed.slice(0, hashIndex) : trimmed;
  const inlineHash = hashIndex >= 0 ? trimmed.slice(hashIndex + 1) : undefined;
  const queryIndex = withoutHash.indexOf("?");
  const rawPath = queryIndex >= 0 ? withoutHash.slice(0, queryIndex) : withoutHash;
  const inlineSearch = queryIndex >= 0 ? withoutHash.slice(queryIndex + 1) : undefined;

  const withLeadingSlash = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
  const collapsed = withLeadingSlash.replace(/\/+/g, "/");
  const withoutTrailingSlash = collapsed.length > 1 ? collapsed.replace(/\/+$/, "") : collapsed;

  return {
    pathname: withoutTrailingSlash.toLowerCase(),
    inlineSearch,
    inlineHash,
  };
}

function readSearchParam(
  input: V2SettingsDeepLinkSearchInput,
  key: PreservedSearchKey,
): string | undefined {
  if (!input) return undefined;
  if (typeof input === "string") {
    const query = input.startsWith("?") ? input.slice(1) : input;
    return nonEmptyString(new URLSearchParams(query).get(key));
  }
  if (input instanceof URLSearchParams) {
    return nonEmptyString(input.get(key));
  }
  return nonEmptyString(input[key]);
}

export function normalizeV2SettingsSearch(
  input: V2SettingsDeepLinkSearchInput,
): V2SettingsDeepLinkSearch {
  const scope = readSearchParam(input, "scope");
  const project = readSearchParam(input, "project");
  const rawMachine = readSearchParam(input, "machine");
  const checkout = readSearchParam(input, "checkout");
  const environmentId = readSearchParam(input, "environmentId");
  const instanceId = readSearchParam(input, "instanceId");

  // Keep environmentId accessible for providers while normalizing it into machine when absent.
  const machine = rawMachine ?? environmentId;

  return {
    ...(scope !== undefined ? { scope } : {}),
    ...(project !== undefined ? { project } : {}),
    ...(machine !== undefined ? { machine } : {}),
    ...(checkout !== undefined ? { checkout } : {}),
    ...(environmentId !== undefined ? { environmentId } : {}),
    ...(instanceId !== undefined ? { instanceId } : {}),
  };
}

export function formatV2SettingsDeepLinkUrl(
  category: V2SettingsCategoryId,
  search: V2SettingsDeepLinkSearch,
  hash: string,
): string {
  const params = new URLSearchParams();
  for (const key of PRESERVED_SEARCH_KEYS) {
    const value = search[key];
    if (value !== undefined) {
      params.set(key, value);
    }
  }
  const query = params.toString();
  const normalizedHash = normalizeHash(hash);
  return `/settings/${category}${query ? `?${query}` : ""}${normalizedHash ? `#${normalizedHash}` : ""}`;
}

/**
 * Deterministically resolves any legacy `/settings/*` path (all 25 legacy routes, root `/settings`,
 * historical aliases, anchor-moved paths, or direct V2 category paths) into Block 7's 7-category
 * target while preserving scope/provider query parameters and explicit `#hash` anchors.
 */
export function resolveV2SettingsDeepLink(
  input: V2SettingsDeepLinkInput,
): ResolvedV2SettingsDeepLink {
  const parsed = parseRawPathname(input.pathname);
  const explicitHash = normalizeHash(input.hash ?? parsed.inlineHash);
  const search = normalizeV2SettingsSearch(input.search ?? parsed.inlineSearch);

  const initialMapping = LEGACY_SETTINGS_ROUTE_MAP[parsed.pathname];

  // Respect settingsSearch movedSettingsPath anchor rewrites before mapping into V2 categories.
  const movedTarget = movedSettingsPath(parsed.pathname, explicitHash ?? "");
  const effectivePath = movedTarget ?? parsed.pathname;
  const effectiveMapping = LEGACY_SETTINGS_ROUTE_MAP[effectivePath];

  const isAlias = Boolean(initialMapping?.isAlias);
  const wasMovedByAnchor = Boolean(
    explicitHash &&
    movedTarget !== null &&
    movedTarget !== parsed.pathname &&
    (!initialMapping?.isAlias || movedTarget !== initialMapping.canonicalLegacyPath),
  );

  if (effectiveMapping) {
    const hash = explicitHash ?? effectiveMapping.section;
    return {
      category: effectiveMapping.category,
      categoryLabel: V2_SETTINGS_CATEGORY_LABELS[effectiveMapping.category],
      section: effectiveMapping.section,
      hash,
      explicitHash,
      legacyPath: parsed.pathname,
      canonicalLegacyPath: effectiveMapping.canonicalLegacyPath,
      isAlias,
      wasMovedByAnchor,
      matched: true,
      search,
      url: formatV2SettingsDeepLinkUrl(effectiveMapping.category, search, hash),
    };
  }

  // Idempotent support for direct V2 category paths (`/settings/<categoryId>`).
  if (parsed.pathname.startsWith("/settings/")) {
    const slug = parsed.pathname.slice("/settings/".length);
    if (isV2SettingsCategoryId(slug)) {
      const meta = CATEGORY_META_BY_ID[slug];
      const hash = explicitHash ?? meta.defaultSection;
      return {
        category: meta.id,
        categoryLabel: meta.label,
        section: meta.defaultSection,
        hash,
        explicitHash,
        legacyPath: parsed.pathname,
        canonicalLegacyPath: meta.defaultLegacyPath,
        isAlias: false,
        wasMovedByAnchor: false,
        matched: true,
        search,
        url: formatV2SettingsDeepLinkUrl(meta.id, search, hash),
      };
    }
  }

  const fallbackMeta = CATEGORY_META_BY_ID["general-workspace"];
  const hash = explicitHash ?? fallbackMeta.defaultSection;
  return {
    category: fallbackMeta.id,
    categoryLabel: fallbackMeta.label,
    section: fallbackMeta.defaultSection,
    hash,
    explicitHash,
    legacyPath: parsed.pathname,
    canonicalLegacyPath: fallbackMeta.defaultLegacyPath,
    isAlias: false,
    wasMovedByAnchor: false,
    matched: false,
    search,
    url: formatV2SettingsDeepLinkUrl(fallbackMeta.id, search, hash),
  };
}

export interface V2ControlCenterTabTargetOptions {
  readonly search?: V2SettingsDeepLinkSearchInput;
  readonly hash?: string | undefined;
  readonly environmentId?: string | undefined;
}

/**
 * Deterministically maps legacy `CoByteControlCenterModal` / `cobyte_ui_control(open_control_center)`
 * tabs into Block 7's 7-category Settings surface.
 */
export function resolveV2ControlCenterTabTarget(
  tab: V2ControlCenterTab,
  options?: V2ControlCenterTabTargetOptions,
): ResolvedV2SettingsDeepLink {
  const target = CONTROL_CENTER_TAB_TARGETS[tab];
  const explicitHash = normalizeHash(options?.hash);
  const baseSearch = normalizeV2SettingsSearch(options?.search);
  const envId = nonEmptyString(options?.environmentId);
  const search: V2SettingsDeepLinkSearch =
    envId && !baseSearch.environmentId
      ? {
          ...baseSearch,
          environmentId: envId,
          machine: baseSearch.machine ?? envId,
        }
      : baseSearch;

  const hash = explicitHash ?? target.section;
  return {
    category: target.category,
    categoryLabel: V2_SETTINGS_CATEGORY_LABELS[target.category],
    section: target.section,
    hash,
    explicitHash,
    legacyPath: target.legacyPath,
    canonicalLegacyPath: target.legacyPath,
    isAlias: false,
    wasMovedByAnchor: false,
    matched: true,
    search,
    url: formatV2SettingsDeepLinkUrl(target.category, search, hash),
  };
}
