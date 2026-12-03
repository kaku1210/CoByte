import {
  ProviderDriverKind,
  ProviderInstanceId,
  type CoordinatorModelProfile,
  type CoordinatorReviewSettings,
  type CoordinatorRoleTemplateConfig,
  type ModelSelection,
  type ProviderExternalCompactionSettings,
  type ProviderInstanceConfig,
  type ProviderInstanceMutation,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@cobyte/contracts";

export const PORTABLE_CONFIG_SYNC_SCHEMA_VERSION = 1 as const;
export const PORTABLE_CONFIG_BUNDLE_FORMAT = "cobyte-portable-config-bundle" as const;

export interface PortableThemeEntry {
  readonly fileName: string;
  readonly content: Readonly<Record<string, unknown>>;
}

export interface PortableConfigBundle {
  readonly format: typeof PORTABLE_CONFIG_BUNDLE_FORMAT;
  readonly schemaVersion: typeof PORTABLE_CONFIG_SYNC_SCHEMA_VERSION;
  readonly manifest: PortableSyncManifest;
  readonly settings: PortableSettingsSnapshot | null;
  readonly clientSettings?: Readonly<Record<string, unknown>> | null | undefined;
  readonly plugins: PortablePluginsSnapshot | null;
  readonly keybindings: ReadonlyArray<Record<string, unknown>>;
  readonly themes: ReadonlyArray<PortableThemeEntry>;
}

export interface PortableProviderTemplate {
  readonly sourceInstanceId: string;
  readonly driver: string;
  readonly displayName?: string | undefined;
  readonly accentColor?: string | undefined;
  readonly enabled?: boolean | undefined;
  readonly allowExtraCredits?: boolean | undefined;
  readonly externalCompaction?: ProviderExternalCompactionSettings | undefined;
  readonly safeConfig?: Readonly<Record<string, unknown>> | undefined;
  readonly referencedBy: ReadonlyArray<string>;
}

export interface PortableSettingsSnapshot {
  readonly schemaVersion: typeof PORTABLE_CONFIG_SYNC_SCHEMA_VERSION;
  readonly portableSettings: Readonly<Record<string, unknown>>;
  readonly providers: ReadonlyArray<PortableProviderTemplate>;
  readonly strippedFieldCount: number;
}

export interface PortablePluginEntry {
  readonly pluginId: string;
  readonly enabled: boolean;
  readonly trust: string;
  readonly version: string;
  readonly config: Readonly<Record<string, unknown>>;
}

export interface PortablePluginsSnapshot {
  readonly schemaVersion: typeof PORTABLE_CONFIG_SYNC_SCHEMA_VERSION;
  readonly plugins: ReadonlyArray<PortablePluginEntry>;
  readonly strippedFieldCount: number;
}

export interface PortableSyncManifest {
  readonly schemaVersion: typeof PORTABLE_CONFIG_SYNC_SCHEMA_VERSION;
  readonly exportedAt: string;
  readonly sourceHost: string;
  readonly sections: {
    readonly settings: boolean;
    readonly clientSettings?: boolean | undefined;
    readonly plugins: boolean;
    readonly keybindings: boolean;
    readonly themes: boolean;
  };
  readonly summary: {
    readonly providersCount: number;
    readonly coordinatorTemplatesCount: number;
    readonly coordinatorProfilesCount: number;
    readonly clientSettingsCount?: number | undefined;
    readonly pluginsCount: number;
    readonly keybindingsCount: number;
    readonly themesCount: number;
    readonly strippedFieldCount: number;
  };
  readonly secretAuditPassed: boolean;
}

export interface LocalProviderSummary {
  readonly instanceId: string;
  readonly driver: string;
  readonly displayName?: string | undefined;
  readonly enabled: boolean;
}

export type ProviderMappingDecision =
  | {
      readonly mode: "map_existing";
      readonly targetInstanceId: string;
      readonly updateExternalCompaction?: boolean | undefined;
    }
  | {
      readonly mode: "create_stub";
      readonly targetInstanceId: string;
      readonly displayName?: string | undefined;
    }
  | {
      readonly mode: "skip";
    };

export interface ProviderMappingSuggestion {
  readonly sourceInstanceId: string;
  readonly driver: string;
  readonly displayName?: string | undefined;
  readonly referencedBy: ReadonlyArray<string>;
  readonly hasExternalCompaction: boolean;
  readonly defaultDecision: ProviderMappingDecision;
  readonly matchingLocalInstanceIds: ReadonlyArray<string>;
  readonly reason: string;
}

export interface CreatedProviderStubSummary {
  readonly sourceInstanceId: string;
  readonly targetInstanceId: string;
  readonly driver: string;
  readonly displayName: string;
}

export interface MappedProviderSummary {
  readonly sourceInstanceId: string;
  readonly targetInstanceId: string;
  readonly driver: string;
  readonly externalCompactionUpdated: boolean;
}

export interface MaterializedSettingsImport {
  readonly settingsPatch: ServerSettingsPatch;
  readonly providerMutations: ReadonlyArray<ProviderInstanceMutation>;
  readonly mappedProviders: ReadonlyArray<MappedProviderSummary>;
  readonly createdStubs: ReadonlyArray<CreatedProviderStubSummary>;
  readonly skippedProviders: ReadonlyArray<string>;
  readonly warnings: ReadonlyArray<string>;
}

const SENSITIVE_KEY_WORDS_RE =
  /(?:^|_)(?:secret|token|password|passwd|pwd|api_?key|access_?key|private_?key|client_?secret|webhook_?secret|app_?secret|signing_?key|credential|cookie|authorization|bearer|oauth|session_?key|refresh_?token|secret_?ref|token_?ref|key_?ref)(?:$|_)/i;

const MACHINE_PATH_KEY_WORDS_RE =
  /(?:^|_)(?:binary_?path|home_?path|cli_?path|executable_?path|worktrees_?directory|state_?dir|data_?dir|config_?path|socket_?path)(?:$|_)/i;

const ALLOWED_NON_SECRET_KEYS = new Set([
  "maxtokens",
  "summarymaxtokens",
  "triggercontexttokens",
  "targetcontexttokens",
  "midturnbreakcontexttokens",
  "externalcompactiontriggertokens",
  "tokencount",
  "tokenbudget",
  "tokens",
]);

const PLAINTEXT_SECRET_VALUE_PATTERNS: ReadonlyArray<RegExp> = [
  /\bsk-(?:proj-|live-|ant-)?[A-Za-z0-9_-]{16,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bglpat-[A-Za-z0-9_-]{16,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/i,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
];

const SAFE_PROVIDER_CONFIG_KEYS = new Set([
  "customModels",
  "defaultModel",
  "reasoningEffort",
  "thoughtLevel",
  "modelOptions",
  "contextWindow",
  "maxOutputTokens",
  "wireApi",
  "effort",
  "personality",
  "approvalMode",
  "baseUrl",
  "apiBaseUrl",
]);

const PORTABLE_SCALAR_SETTINGS_KEYS = [
  "defaultCoordinatorRoleTemplateId",
  "coordinatorRoleTemplates",
  "coordinatorModelProfiles",
  "coordinatorReviewDefaults",
  "usageBillingPlans",
  "usagePriceOverrides",
  "usageModelAliases",
  "favorites",
  "providerModelPreferences",
  "defaultModelSelection",
  "fallbackModelSelection",
  "defaultRuntimeMode",
  "textGenerationModelSelection",
  "nextPromptSuggestionModelSelection",
  "sourceControlWriterModelSelection",
  "reviewGuideModelSelection",
  "speechPostProcessingModelSelection",
  "nextPromptSuggestionsEnabled",
  "promptSuggestionsEnabled",
  "reviewGuidesEnabled",
  "reviewGuideInstructions",
  "threadTitleInstructions",
  "branchNamingMode",
  "branchNamePrefix",
  "branchNameInstructions",
  "removeAgentCreditsOnMerge",
  "sourceControlWritingStyle",
  "pullRequestMergeMethod",
  "offeredSourceControlProviders",
  "defaultThreadEnvMode",
  "newWorktreesStartFromOrigin",
  "worktreeSubmodules",
  "defaultAutoPull",
  "ghqCloneLayout",
  "worktreeCleanup",
  "storageCleanup",
  "defaultTheme",
  "defaultAppearance",
  "backgroundActivity",
  "backgroundActivityProfile",
  "sidebarAutoSettleAfterDays",
  "sidebarAutoSettleKeepPullRequests",
  "sidebarAutoSettleOnMerge",
  "idleCompaction",
  "compactIdleThreads",
  "snoozePresets",
  "snoozeLimitedThreads",
  "autoResumeLimitedThreads",
  "hiddenThreadTags",
  "hideTaggedThreads",
  "responseStreamingMode",
  "agentFeedback",
  "keepAwakeWhileAgentsWork",
  "continueThreadsAfterServerUpdate",
  "enableProviderUpdateChecks",
  "usageHistoryRetentionDays",
  "speechModelId",
  "speechAcceleration",
  "speechModelUnloadTimeout",
  "speechProjectCustomWords",
] as const;

const PORTABLE_CLIENT_SETTINGS_KEYS = [
  "language",
  "uiLanguage",
  "timestampFormat",
  "notificationMode",
  "inAppNotificationsEnabled",
  "diffColorScheme",
  "diffLayout",
  "diffFilesCollapsed",
  "diffIgnoreWhitespace",
  "chatWidth",
  "htmlPreviewWidth",
  "effortDisplay",
  "appearanceContrast",
  "glassOpacity",
  "panelAnimationDurationMs",
  "fontSizeInterface",
  "fontSizePrompt",
  "fontSizeCode",
  "fontSizeTerminal",
  "fontFamilySans",
  "fontFamilyCode",
  "fontFamilyComposer",
  "fontFamilyTerminal",
  "fontSmoothing",
  "wordWrap",
  "mathRenderingEnabled",
  "environmentIdentificationMode",
  "confirmQuit",
  "confirmThreadArchive",
  "confirmTerminalClose",
  "confirmThreadDelete",
  "confirmThreadUnpin",
  "composerRichTextEnabled",
  "persistComposerContextStrip",
  "sendShortcut",
  "followUpBehavior",
  "sideThreadOpenTarget",
  "proactivePanelsEnabled",
  "showSkillsInSlashMenu",
  "boringSidebarEnabled",
  "boringSidebarMultilineRows",
  "toolCallVisibility",
  "enhancedToolGroupDisplay",
  "screenReaderAnnouncements",
  "screenReaderWindowTitle",
  "threadDetailsItems",
  "sidebarWorkingShelfEnabled",
  "sidebarProjectGroupingMode",
  "sidebarProjectSortOrder",
  "sidebarThreadSortOrder",
  "pullRequestLinksOpenInApp",
  "browserDefaultAppearance",
  "browserDefaultZoomFactor",
  "browserLinkTarget",
  "browserSearchEngine",
  "browserAutoShowFloatingPreview",
  "voiceShortcutMode",
  "speechLanguage",
  "speechTranslateToEnglish",
  "speechCustomWords",
  "speechSilenceFiltering",
  "speechStreaming",
  "speechRemoveFillerWords",
  "speechPostProcessingPrompt",
  "speechCorrectionWord",
  "snapShotEnabled",
  "snapShotIncludeAccessibility",
  "snapShotShortcut",
  "snapShotPlaySound",
  "snapShotSound",
  "snapShotFlash",
  "snapShotAnimations",
] as const;

function splitCamelCaseKey(key: string): string {
  return key.replace(/([a-z0-9])([A-Z])/g, "$1_$2");
}

function isSensitiveOrMachineKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (ALLOWED_NON_SECRET_KEYS.has(normalized)) return false;
  const wordKey = splitCamelCaseKey(key);
  return SENSITIVE_KEY_WORDS_RE.test(wordKey) || MACHINE_PATH_KEY_WORDS_RE.test(wordKey);
}

function isSecretRefKey(key: string): boolean {
  const lower = key.toLowerCase();
  return lower.endsWith("secretref") || lower.endsWith("tokenref") || lower.endsWith("keyref");
}

function looksLikePlaintextSecretString(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0) return false;
  if (trimmed.startsWith("secret:") || trimmed.startsWith("env:")) return false;
  return PLAINTEXT_SECRET_VALUE_PATTERNS.some((pattern) => pattern.test(trimmed));
}

function isSafeNonCredentialUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    if (parsed.username || parsed.password) return false;
    for (const [paramKey, paramValue] of parsed.searchParams.entries()) {
      if (isSensitiveOrMachineKey(paramKey) || looksLikePlaintextSecretString(paramValue)) {
        return false;
      }
    }
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

/** Recursively strips credential keys, machine-local paths, and token-like values. */
export function sanitizePortableValue(value: unknown): {
  readonly value: unknown;
  readonly strippedCount: number;
} {
  if (value === null || value === undefined) {
    return { value, strippedCount: 0 };
  }
  if (typeof value === "string") {
    if (looksLikePlaintextSecretString(value)) {
      return { value: undefined, strippedCount: 1 };
    }
    return { value, strippedCount: 0 };
  }
  if (typeof value !== "object") {
    return { value, strippedCount: 0 };
  }
  if (Array.isArray(value)) {
    let strippedCount = 0;
    const next: Array<unknown> = [];
    for (const entry of value) {
      const sanitized = sanitizePortableValue(entry);
      strippedCount += sanitized.strippedCount;
      if (sanitized.value !== undefined) {
        next.push(sanitized.value);
      }
    }
    return { value: next, strippedCount };
  }

  let strippedCount = 0;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (isSecretRefKey(key) || isSensitiveOrMachineKey(key)) {
      strippedCount += 1;
      continue;
    }
    if (
      typeof entry === "object" &&
      entry !== null &&
      "providerId" in entry &&
      "reference" in entry
    ) {
      strippedCount += 1;
      continue;
    }
    const sanitized = sanitizePortableValue(entry);
    strippedCount += sanitized.strippedCount;
    if (sanitized.value !== undefined) {
      out[key] = sanitized.value;
    }
  }
  return { value: out, strippedCount };
}

/** Extracts only safe non-secret keys from a provider driver's raw config envelope. */
export function sanitizeProviderConfigForExport(config: unknown): {
  readonly safeConfig: Readonly<Record<string, unknown>> | undefined;
  readonly strippedCount: number;
} {
  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    return { safeConfig: undefined, strippedCount: 0 };
  }
  let strippedCount = 0;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(config as Record<string, unknown>)) {
    if (!SAFE_PROVIDER_CONFIG_KEYS.has(key)) {
      strippedCount += 1;
      continue;
    }
    if (key === "baseUrl" || key === "apiBaseUrl") {
      if (typeof value === "string" && isSafeNonCredentialUrl(value)) {
        out[key] = value;
      } else {
        strippedCount += 1;
      }
      continue;
    }
    const sanitized = sanitizePortableValue(value);
    strippedCount += sanitized.strippedCount;
    if (sanitized.value !== undefined) {
      out[key] = sanitized.value;
    }
  }
  return {
    safeConfig: Object.keys(out).length > 0 ? out : undefined,
    strippedCount,
  };
}

function collectProviderReferences(
  settings: Readonly<Record<string, unknown>>,
): Map<string, Set<string>> {
  const refs = new Map<string, Set<string>>();
  const addRef = (instanceId: unknown, label: string) => {
    if (typeof instanceId !== "string" || instanceId.trim().length === 0) return;
    let bucket = refs.get(instanceId);
    if (!bucket) {
      bucket = new Set<string>();
      refs.set(instanceId, bucket);
    }
    bucket.add(label);
  };

  const singleSelections = [
    "defaultModelSelection",
    "fallbackModelSelection",
    "textGenerationModelSelection",
    "nextPromptSuggestionModelSelection",
    "sourceControlWriterModelSelection",
    "reviewGuideModelSelection",
    "speechPostProcessingModelSelection",
  ] as const;
  for (const key of singleSelections) {
    const sel = settings[key] as { readonly instanceId?: unknown } | null | undefined;
    if (sel && typeof sel === "object") {
      addRef(sel.instanceId, key);
    }
  }

  const templates = settings.coordinatorRoleTemplates as
    | Readonly<Record<string, CoordinatorRoleTemplateConfig>>
    | undefined;
  if (templates && typeof templates === "object") {
    for (const [templateId, tpl] of Object.entries(templates)) {
      for (const tier of ["L0", "L1", "L2"] as const) {
        const sel = tpl?.tierModels?.[tier];
        if (sel) addRef(sel.instanceId, `template:${templateId}.${tier}`);
      }
    }
  }

  const profiles = settings.coordinatorModelProfiles as
    | Readonly<Record<string, CoordinatorModelProfile>>
    | undefined;
  if (profiles && typeof profiles === "object") {
    for (const [profileKey, profile] of Object.entries(profiles)) {
      if (profile && typeof profile === "object") {
        addRef(profile.providerInstanceId, `profile:${profileKey}`);
      }
    }
  }

  const reviewDefaults = settings.coordinatorReviewDefaults as
    | CoordinatorReviewSettings
    | undefined;
  if (reviewDefaults && typeof reviewDefaults === "object") {
    if (reviewDefaults.singleTurnModelSelection) {
      addRef(
        reviewDefaults.singleTurnModelSelection.instanceId,
        "reviewDefaults.singleTurnModelSelection",
      );
    }
    if (reviewDefaults.deepReviewModelSelection) {
      addRef(
        reviewDefaults.deepReviewModelSelection.instanceId,
        "reviewDefaults.deepReviewModelSelection",
      );
    }
    if (reviewDefaults.reviewModelSelection) {
      addRef(reviewDefaults.reviewModelSelection.instanceId, "reviewDefaults.reviewModelSelection");
    }
    for (const id of reviewDefaults.reviewOnlyInstanceIds ?? []) {
      addRef(id, "reviewDefaults.reviewOnlyInstanceIds");
    }
  }

  const favorites = settings.favorites as ReadonlyArray<{ readonly provider?: unknown }> | null;
  if (Array.isArray(favorites)) {
    for (const fav of favorites) {
      addRef(fav?.provider, "favorites");
    }
  }

  const modelPrefs = settings.providerModelPreferences as Readonly<Record<string, unknown>> | null;
  if (modelPrefs && typeof modelPrefs === "object") {
    for (const instanceId of Object.keys(modelPrefs)) {
      addRef(instanceId, "providerModelPreferences");
    }
  }

  return refs;
}

/** Builds a strictly allowlisted, secret-free portable snapshot from encoded ServerSettings. */
export function extractPortableSettingsSnapshot(
  encodedSettings: Readonly<Record<string, unknown>>,
): PortableSettingsSnapshot {
  let strippedFieldCount = 0;
  const portableSettings: Record<string, unknown> = {};

  for (const key of PORTABLE_SCALAR_SETTINGS_KEYS) {
    if (!Object.hasOwn(encodedSettings, key)) continue;
    const raw = encodedSettings[key];
    if (raw === undefined) continue;
    const sanitized = sanitizePortableValue(raw);
    strippedFieldCount += sanitized.strippedCount;
    if (sanitized.value !== undefined) {
      portableSettings[key] = sanitized.value;
    }
  }

  const refMap = collectProviderReferences(portableSettings);
  const rawProviders = (encodedSettings.providerInstances ?? {}) as Readonly<
    Record<string, ProviderInstanceConfig>
  >;

  const providers: Array<PortableProviderTemplate> = [];
  for (const [sourceInstanceId, instance] of Object.entries(rawProviders)) {
    if (!instance || typeof instance !== "object") continue;
    if (Array.isArray(instance.environment) && instance.environment.length > 0) {
      strippedFieldCount += instance.environment.length;
    }
    const { safeConfig, strippedCount } = sanitizeProviderConfigForExport(instance.config);
    strippedFieldCount += strippedCount;

    let sanitizedCompaction: ProviderExternalCompactionSettings | undefined;
    if (instance.externalCompaction !== undefined) {
      const compRes = sanitizePortableValue(instance.externalCompaction);
      strippedFieldCount += compRes.strippedCount;
      sanitizedCompaction = compRes.value as ProviderExternalCompactionSettings | undefined;
      if (sanitizedCompaction?.modelSelection?.instanceId) {
        let bucket = refMap.get(sanitizedCompaction.modelSelection.instanceId);
        if (!bucket) {
          bucket = new Set<string>();
          refMap.set(sanitizedCompaction.modelSelection.instanceId, bucket);
        }
        bucket.add(`externalCompaction:${sourceInstanceId}`);
      }
    }

    providers.push({
      sourceInstanceId,
      driver: String(instance.driver),
      ...(instance.displayName !== undefined ? { displayName: instance.displayName } : {}),
      ...(instance.accentColor !== undefined ? { accentColor: instance.accentColor } : {}),
      ...(instance.enabled !== undefined ? { enabled: instance.enabled } : {}),
      ...(instance.allowExtraCredits !== undefined
        ? { allowExtraCredits: instance.allowExtraCredits }
        : {}),
      ...(sanitizedCompaction !== undefined ? { externalCompaction: sanitizedCompaction } : {}),
      ...(safeConfig !== undefined ? { safeConfig } : {}),
      referencedBy: [...(refMap.get(sourceInstanceId) ?? [])].sort(),
    });
  }

  // Ensure referenced provider IDs that exist only as default/implicit IDs are still visible.
  const exportedIds = new Set(providers.map((entry) => entry.sourceInstanceId));
  for (const [refId, labels] of refMap.entries()) {
    if (exportedIds.has(refId)) continue;
    providers.push({
      sourceInstanceId: refId,
      driver: refId,
      referencedBy: [...labels].sort(),
    });
  }

  providers.sort((a, b) => a.sourceInstanceId.localeCompare(b.sourceInstanceId));

  return {
    schemaVersion: PORTABLE_CONFIG_SYNC_SCHEMA_VERSION,
    portableSettings,
    providers,
    strippedFieldCount,
  };
}

/** Builds a secret-free portable snapshot of plugins.yml state. */
export function extractPortablePluginsSnapshot(
  plugins: ReadonlyArray<{
    readonly id: string;
    readonly enabled: boolean;
    readonly trust: string;
    readonly version: string;
    readonly config: Readonly<Record<string, unknown>>;
  }>,
): PortablePluginsSnapshot {
  let strippedFieldCount = 0;
  const entries: Array<PortablePluginEntry> = [];
  for (const plugin of plugins) {
    const sanitized = sanitizePortableValue(plugin.config ?? {});
    strippedFieldCount += sanitized.strippedCount;
    entries.push({
      pluginId: plugin.id,
      enabled: plugin.enabled,
      trust: plugin.trust,
      version: plugin.version,
      config:
        sanitized.value !== null &&
        typeof sanitized.value === "object" &&
        !Array.isArray(sanitized.value)
          ? (sanitized.value as Readonly<Record<string, unknown>>)
          : {},
    });
  }
  entries.sort((a, b) => a.pluginId.localeCompare(b.pluginId));
  return {
    schemaVersion: PORTABLE_CONFIG_SYNC_SCHEMA_VERSION,
    plugins: entries,
    strippedFieldCount,
  };
}

function allocateUnusedInstanceId(baseId: string, existingIds: ReadonlySet<string>): string {
  const cleaned = baseId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 48) || "imported_provider";
  if (!existingIds.has(cleaned)) return cleaned;
  for (let i = 1; i <= 10_000; i += 1) {
    const candidate = `${cleaned}_sync${i === 1 ? "" : i}`;
    if (!existingIds.has(candidate)) return candidate;
  }
  return `${cleaned}_sync_extra`;
}

const VALID_PORTABLE_THEME_FILE_RE = /^[a-zA-Z0-9._-]+\.json$/;

/** Extracts strictly allowlisted, secret-free client UI settings for portable export/import. */
export function extractPortableClientSettings(rawClientSettings: unknown): {
  readonly clientSettings: Readonly<Record<string, unknown>>;
  readonly strippedCount: number;
} {
  if (
    rawClientSettings === null ||
    typeof rawClientSettings !== "object" ||
    Array.isArray(rawClientSettings)
  ) {
    return { clientSettings: {}, strippedCount: 0 };
  }
  const source = rawClientSettings as Readonly<Record<string, unknown>>;
  let strippedCount = 0;
  const out: Record<string, unknown> = {};
  for (const key of PORTABLE_CLIENT_SETTINGS_KEYS) {
    if (!Object.hasOwn(source, key)) continue;
    const raw = source[key];
    if (raw === undefined) continue;
    const sanitized = sanitizePortableValue(raw);
    strippedCount += sanitized.strippedCount;
    if (sanitized.value !== undefined) {
      out[key] = sanitized.value;
    }
  }
  return { clientSettings: out, strippedCount };
}

/** Validates and normalizes a single-file CoByte portable config JSON bundle. */
export function parsePortableConfigBundle(raw: unknown): PortableConfigBundle {
  let candidate: unknown = raw;
  if (typeof raw === "string") {
    try {
      candidate = JSON.parse(raw) as unknown;
    } catch (err) {
      throw new Error(
        `Invalid portable config JSON: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
  }
  if (candidate === null || typeof candidate !== "object" || Array.isArray(candidate)) {
    throw new Error("Portable config bundle must be a JSON object.");
  }
  const obj = candidate as Readonly<Record<string, unknown>>;
  if (obj.format !== PORTABLE_CONFIG_BUNDLE_FORMAT) {
    throw new Error(
      `Unsupported portable config bundle format (expected "${PORTABLE_CONFIG_BUNDLE_FORMAT}").`,
    );
  }
  if (obj.schemaVersion !== PORTABLE_CONFIG_SYNC_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported portable config bundle schemaVersion (expected ${PORTABLE_CONFIG_SYNC_SCHEMA_VERSION}).`,
    );
  }

  let settings: PortableSettingsSnapshot | null = null;
  if (obj.settings !== null && obj.settings !== undefined) {
    if (typeof obj.settings !== "object" || Array.isArray(obj.settings)) {
      throw new Error("Portable config bundle 'settings' section must be an object or null.");
    }
    const rawSettings = obj.settings as Readonly<Record<string, unknown>>;
    if (
      rawSettings.schemaVersion !== PORTABLE_CONFIG_SYNC_SCHEMA_VERSION ||
      rawSettings.portableSettings === null ||
      typeof rawSettings.portableSettings !== "object" ||
      Array.isArray(rawSettings.portableSettings) ||
      !Array.isArray(rawSettings.providers)
    ) {
      throw new Error("Portable config bundle 'settings' section has invalid structure.");
    }
    settings = rawSettings as unknown as PortableSettingsSnapshot;
  }

  let clientSettings: Readonly<Record<string, unknown>> | null = null;
  if (obj.clientSettings !== null && obj.clientSettings !== undefined) {
    if (typeof obj.clientSettings !== "object" || Array.isArray(obj.clientSettings)) {
      throw new Error("Portable config bundle 'clientSettings' section must be an object or null.");
    }
    clientSettings = obj.clientSettings as Readonly<Record<string, unknown>>;
  }

  let plugins: PortablePluginsSnapshot | null = null;
  if (obj.plugins !== null && obj.plugins !== undefined) {
    if (typeof obj.plugins !== "object" || Array.isArray(obj.plugins)) {
      throw new Error("Portable config bundle 'plugins' section must be an object or null.");
    }
    const rawPlugins = obj.plugins as Readonly<Record<string, unknown>>;
    if (
      rawPlugins.schemaVersion !== PORTABLE_CONFIG_SYNC_SCHEMA_VERSION ||
      !Array.isArray(rawPlugins.plugins)
    ) {
      throw new Error("Portable config bundle 'plugins' section has invalid structure.");
    }
    plugins = rawPlugins as unknown as PortablePluginsSnapshot;
  }

  const keybindings: Array<Record<string, unknown>> = [];
  if (Array.isArray(obj.keybindings)) {
    for (const entry of obj.keybindings) {
      if (entry !== null && typeof entry === "object" && !Array.isArray(entry)) {
        keybindings.push(entry as Record<string, unknown>);
      }
    }
  }

  const themes: Array<PortableThemeEntry> = [];
  if (Array.isArray(obj.themes)) {
    for (const entry of obj.themes) {
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
      const rec = entry as Readonly<Record<string, unknown>>;
      if (
        typeof rec.fileName === "string" &&
        VALID_PORTABLE_THEME_FILE_RE.test(rec.fileName) &&
        rec.content !== null &&
        typeof rec.content === "object" &&
        !Array.isArray(rec.content)
      ) {
        themes.push({
          fileName: rec.fileName,
          content: rec.content as Readonly<Record<string, unknown>>,
        });
      }
    }
  }

  const rawManifest = obj.manifest;
  if (rawManifest === null || typeof rawManifest !== "object" || Array.isArray(rawManifest)) {
    throw new Error("Portable config bundle is missing a valid 'manifest' object.");
  }
  const mObj = rawManifest as Readonly<Record<string, unknown>>;
  const coordinatorTemplates =
    settings?.portableSettings.coordinatorRoleTemplates &&
    typeof settings.portableSettings.coordinatorRoleTemplates === "object" &&
    !Array.isArray(settings.portableSettings.coordinatorRoleTemplates)
      ? Object.keys(settings.portableSettings.coordinatorRoleTemplates as Record<string, unknown>)
          .length
      : 0;
  const coordinatorProfiles =
    settings?.portableSettings.coordinatorModelProfiles &&
    typeof settings.portableSettings.coordinatorModelProfiles === "object" &&
    !Array.isArray(settings.portableSettings.coordinatorModelProfiles)
      ? Object.keys(settings.portableSettings.coordinatorModelProfiles as Record<string, unknown>)
          .length
      : 0;
  const clientSettingsCount = clientSettings ? Object.keys(clientSettings).length : 0;

  const manifest: PortableSyncManifest = {
    schemaVersion: PORTABLE_CONFIG_SYNC_SCHEMA_VERSION,
    exportedAt: typeof mObj.exportedAt === "string" ? mObj.exportedAt : "1970-01-01T00:00:00.000Z",
    sourceHost:
      typeof mObj.sourceHost === "string" && mObj.sourceHost.trim() ? mObj.sourceHost : "unknown",
    sections: {
      settings: settings !== null,
      clientSettings: clientSettingsCount > 0,
      plugins: plugins !== null,
      keybindings: keybindings.length > 0,
      themes: themes.length > 0,
    },
    summary: {
      providersCount: settings?.providers.length ?? 0,
      coordinatorTemplatesCount: coordinatorTemplates,
      coordinatorProfilesCount: coordinatorProfiles,
      clientSettingsCount,
      pluginsCount: plugins?.plugins.length ?? 0,
      keybindingsCount: keybindings.length,
      themesCount: themes.length,
      strippedFieldCount:
        typeof (mObj.summary as Readonly<Record<string, unknown>> | undefined)
          ?.strippedFieldCount === "number"
          ? ((mObj.summary as Readonly<Record<string, unknown>>).strippedFieldCount as number)
          : (settings?.strippedFieldCount ?? 0) + (plugins?.strippedFieldCount ?? 0),
    },
    secretAuditPassed: mObj.secretAuditPassed === true,
  };

  return {
    format: PORTABLE_CONFIG_BUNDLE_FORMAT,
    schemaVersion: PORTABLE_CONFIG_SYNC_SCHEMA_VERSION,
    manifest,
    settings,
    clientSettings,
    plugins,
    keybindings,
    themes,
  };
}

/** Suggests sensible default mappings from exported source providers to local providers or stubs. */
export function buildSuggestedProviderMappings(
  sourceProviders: ReadonlyArray<PortableProviderTemplate>,
  localProviders: ReadonlyArray<LocalProviderSummary>,
): ReadonlyArray<ProviderMappingSuggestion> {
  const localById = new Map(localProviders.map((entry) => [entry.instanceId, entry]));
  const existingIds = new Set(localProviders.map((entry) => entry.instanceId));
  // Track local providers already claimed by an exact source-ID + driver match so a distinct
  // custom provider sharing the same driver (e.g. `fableAI` alongside `claudeAgent`) defaults to
  // creating a new stub rather than silently collapsing into the built-in instance.
  const exactClaimedLocalIds = new Set<string>();
  for (const source of sourceProviders) {
    const exact = localById.get(source.sourceInstanceId);
    if (exact && exact.driver === source.driver) {
      exactClaimedLocalIds.add(exact.instanceId);
    }
  }

  return sourceProviders.map((source) => {
    const matchingDriverLocals = localProviders.filter((local) => local.driver === source.driver);
    const matchingLocalInstanceIds = matchingDriverLocals.map((local) => local.instanceId);
    const exact = localById.get(source.sourceInstanceId);

    if (exact && exact.driver === source.driver) {
      return {
        sourceInstanceId: source.sourceInstanceId,
        driver: source.driver,
        ...(source.displayName !== undefined ? { displayName: source.displayName } : {}),
        referencedBy: source.referencedBy,
        hasExternalCompaction: source.externalCompaction !== undefined,
        defaultDecision: {
          mode: "map_existing",
          targetInstanceId: exact.instanceId,
          updateExternalCompaction: source.externalCompaction !== undefined,
        },
        matchingLocalInstanceIds,
        reason: "Exact local instance ID and driver match.",
      };
    }

    const unclaimedMatchingLocals = matchingDriverLocals.filter(
      (local) => !exactClaimedLocalIds.has(local.instanceId),
    );
    if (matchingDriverLocals.length === 1 && unclaimedMatchingLocals.length === 1) {
      const single = unclaimedMatchingLocals[0]!;
      return {
        sourceInstanceId: source.sourceInstanceId,
        driver: source.driver,
        ...(source.displayName !== undefined ? { displayName: source.displayName } : {}),
        referencedBy: source.referencedBy,
        hasExternalCompaction: source.externalCompaction !== undefined,
        defaultDecision: {
          mode: "map_existing",
          targetInstanceId: single.instanceId,
          updateExternalCompaction: source.externalCompaction !== undefined,
        },
        matchingLocalInstanceIds,
        reason: `Single local "${source.driver}" provider available.`,
      };
    }

    const stubId = allocateUnusedInstanceId(source.sourceInstanceId, existingIds);
    existingIds.add(stubId);
    return {
      sourceInstanceId: source.sourceInstanceId,
      driver: source.driver,
      ...(source.displayName !== undefined ? { displayName: source.displayName } : {}),
      referencedBy: source.referencedBy,
      hasExternalCompaction: source.externalCompaction !== undefined,
      defaultDecision: {
        mode: "create_stub",
        targetInstanceId: stubId,
        displayName: source.displayName ?? source.sourceInstanceId,
      },
      matchingLocalInstanceIds,
      reason:
        matchingDriverLocals.length > 0
          ? `Choose an existing local "${source.driver}" provider or create a new unconfigured stub.`
          : `No local "${source.driver}" provider found; creates a disabled unconfigured stub for local sign-in / API setup.`,
    };
  });
}

function rewriteModelSelection(
  selection: unknown,
  instanceIdMap: ReadonlyMap<string, ProviderInstanceId | null>,
): ModelSelection | null | undefined {
  if (selection === undefined) return undefined;
  if (selection === null) return null;
  if (typeof selection !== "object") return undefined;
  const record = selection as {
    readonly instanceId?: unknown;
    readonly model?: unknown;
    readonly options?: unknown;
  };
  if (typeof record.instanceId !== "string" || typeof record.model !== "string") {
    return undefined;
  }
  if (!instanceIdMap.has(record.instanceId)) {
    return selection as ModelSelection;
  }
  const mapped = instanceIdMap.get(record.instanceId);
  if (mapped === null || mapped === undefined) {
    return null;
  }
  return {
    ...(selection as ModelSelection),
    instanceId: mapped,
  };
}

function rewriteExternalCompaction(
  compaction: ProviderExternalCompactionSettings | undefined,
  instanceIdMap: ReadonlyMap<string, ProviderInstanceId | null>,
): ProviderExternalCompactionSettings | undefined {
  if (compaction === undefined) return undefined;
  const rewrittenSelection = rewriteModelSelection(compaction.modelSelection, instanceIdMap);
  return {
    ...compaction,
    modelSelection:
      rewrittenSelection === undefined ? compaction.modelSelection : rewrittenSelection,
  };
}

function rewriteProfileKey(
  rawKey: string,
  sourceInstanceId: string,
  targetInstanceId: string,
): string {
  if (rawKey.startsWith(`${sourceInstanceId}::`)) {
    return `${targetInstanceId}::${rawKey.slice(sourceInstanceId.length + 2)}`;
  }
  if (rawKey.startsWith(`${sourceInstanceId}:`)) {
    return `${targetInstanceId}:${rawKey.slice(sourceInstanceId.length + 1)}`;
  }
  return rawKey;
}

/**
 * Materializes a safe ServerSettings patch and ProviderInstanceMutations from an exported snapshot
 * using the user's explicit provider mapping decisions.
 */
export function materializeImportedSettings(input: {
  readonly currentSettings: ServerSettings;
  readonly snapshot: PortableSettingsSnapshot;
  readonly mappings: Readonly<Record<string, ProviderMappingDecision>>;
}): MaterializedSettingsImport {
  const warnings: Array<string> = [];
  const mappedProviders: Array<MappedProviderSummary> = [];
  const createdStubs: Array<CreatedProviderStubSummary> = [];
  const skippedProviders: Array<string> = [];
  const providerMutations: Array<ProviderInstanceMutation> = [];

  const instanceIdMap = new Map<string, ProviderInstanceId | null>();
  const reservedTargetIds = new Set<string>(Object.keys(input.currentSettings.providerInstances));

  for (const source of input.snapshot.providers) {
    const decision = input.mappings[source.sourceInstanceId];
    if (!decision || decision.mode === "skip") {
      instanceIdMap.set(source.sourceInstanceId, null);
      skippedProviders.push(source.sourceInstanceId);
      continue;
    }

    if (decision.mode === "map_existing") {
      const targetId = ProviderInstanceId.make(decision.targetInstanceId.trim());
      const existing = input.currentSettings.providerInstances[targetId];
      if (!existing) {
        warnings.push(
          `Mapped local provider "${targetId}" for "${source.sourceInstanceId}" was not found; skipped.`,
        );
        instanceIdMap.set(source.sourceInstanceId, null);
        skippedProviders.push(source.sourceInstanceId);
        continue;
      }
      instanceIdMap.set(source.sourceInstanceId, targetId);
      continue;
    }

    // create_stub
    const requestedId = decision.targetInstanceId.trim() || source.sourceInstanceId;
    const targetIdStr = reservedTargetIds.has(requestedId)
      ? allocateUnusedInstanceId(requestedId, reservedTargetIds)
      : requestedId;
    if (targetIdStr !== requestedId) {
      warnings.push(
        `Stub provider ID "${requestedId}" already exists locally; created "${targetIdStr}" instead.`,
      );
    }
    reservedTargetIds.add(targetIdStr);
    instanceIdMap.set(source.sourceInstanceId, ProviderInstanceId.make(targetIdStr));
  }

  // Second pass: build provider mutations now that `instanceIdMap` is complete (so externalCompaction.modelSelection rewrites cleanly).
  for (const source of input.snapshot.providers) {
    const decision = input.mappings[source.sourceInstanceId];
    const mappedId = instanceIdMap.get(source.sourceInstanceId);
    if (!decision || decision.mode === "skip" || !mappedId) continue;

    if (decision.mode === "map_existing") {
      const existing = input.currentSettings.providerInstances[mappedId];
      if (!existing) continue;
      const shouldUpdateCompaction =
        decision.updateExternalCompaction !== false && source.externalCompaction !== undefined;
      if (shouldUpdateCompaction) {
        const rewrittenCompaction = rewriteExternalCompaction(
          source.externalCompaction,
          instanceIdMap,
        );
        providerMutations.push({
          operation: "upsert",
          instanceId: mappedId,
          instance: {
            ...existing,
            ...(rewrittenCompaction !== undefined
              ? { externalCompaction: rewrittenCompaction }
              : {}),
          },
        });
      }
      mappedProviders.push({
        sourceInstanceId: source.sourceInstanceId,
        targetInstanceId: mappedId,
        driver: String(existing.driver),
        externalCompactionUpdated: shouldUpdateCompaction,
      });
      continue;
    }

    const displayName = (
      decision.displayName?.trim() ||
      source.displayName?.trim() ||
      `${source.sourceInstanceId} (Setup Required)`
    ).slice(0, 80);
    const rewrittenCompaction = rewriteExternalCompaction(source.externalCompaction, instanceIdMap);
    const stubInstance: ProviderInstanceConfig = {
      driver: ProviderDriverKind.make(source.driver),
      displayName,
      ...(source.accentColor !== undefined ? { accentColor: source.accentColor } : {}),
      // Always start newly created stubs disabled and credential-free until configured locally.
      enabled: false,
      ...(source.allowExtraCredits !== undefined
        ? { allowExtraCredits: source.allowExtraCredits }
        : {}),
      ...(source.safeConfig !== undefined ? { config: source.safeConfig } : {}),
      ...(rewrittenCompaction !== undefined ? { externalCompaction: rewrittenCompaction } : {}),
    };
    providerMutations.push({
      operation: "create",
      instanceId: mappedId,
      instance: stubInstance,
    });
    createdStubs.push({
      sourceInstanceId: source.sourceInstanceId,
      targetInstanceId: mappedId,
      driver: source.driver,
      displayName,
    });
  }

  // Rewrite portable ServerSettings fields cleanly.
  const src = input.snapshot.portableSettings;
  const patch: Record<string, unknown> = {};

  for (const key of PORTABLE_SCALAR_SETTINGS_KEYS) {
    if (!Object.hasOwn(src, key)) continue;
    const raw = src[key];
    if (raw === undefined) continue;

    if (
      key === "defaultModelSelection" ||
      key === "fallbackModelSelection" ||
      key === "nextPromptSuggestionModelSelection" ||
      key === "sourceControlWriterModelSelection" ||
      key === "reviewGuideModelSelection" ||
      key === "speechPostProcessingModelSelection"
    ) {
      const rewritten = rewriteModelSelection(raw, instanceIdMap);
      if (rewritten !== undefined) {
        patch[key] = rewritten;
      }
      continue;
    }

    if (key === "textGenerationModelSelection") {
      const rewritten = rewriteModelSelection(raw, instanceIdMap);
      if (rewritten !== null && rewritten !== undefined) {
        patch[key] = rewritten;
      }
      continue;
    }

    if (key === "coordinatorRoleTemplates" && raw !== null && typeof raw === "object") {
      const nextTemplates: Record<string, unknown> = {};
      for (const [templateId, tpl] of Object.entries(
        raw as Readonly<Record<string, CoordinatorRoleTemplateConfig>>,
      )) {
        if (!tpl || typeof tpl !== "object") continue;
        nextTemplates[templateId] = {
          ...tpl,
          tierModels: {
            L0: rewriteModelSelection(tpl.tierModels?.L0, instanceIdMap) ?? null,
            L1: rewriteModelSelection(tpl.tierModels?.L1, instanceIdMap) ?? null,
            L2: rewriteModelSelection(tpl.tierModels?.L2, instanceIdMap) ?? null,
          },
        };
      }
      patch[key] = nextTemplates;
      continue;
    }

    if (key === "coordinatorModelProfiles" && raw !== null && typeof raw === "object") {
      const nextProfiles: Record<string, unknown> = {};
      for (const [profileKey, profile] of Object.entries(
        raw as Readonly<Record<string, CoordinatorModelProfile>>,
      )) {
        if (!profile || typeof profile !== "object") continue;
        const sourceId = String(profile.providerInstanceId);
        const mapped = instanceIdMap.has(sourceId)
          ? instanceIdMap.get(sourceId)
          : profile.providerInstanceId;
        if (!mapped) continue;
        const nextKey = rewriteProfileKey(profileKey, sourceId, mapped);
        nextProfiles[nextKey] = {
          ...profile,
          providerInstanceId: mapped,
        };
      }
      patch[key] = nextProfiles;
      continue;
    }

    if (key === "coordinatorReviewDefaults" && raw !== null && typeof raw === "object") {
      const review = raw as CoordinatorReviewSettings;
      const nextReview: Record<string, unknown> = {
        ...review,
      };
      if (review.singleTurnModelSelection !== undefined) {
        nextReview.singleTurnModelSelection =
          rewriteModelSelection(review.singleTurnModelSelection, instanceIdMap) ?? null;
      }
      if (review.deepReviewModelSelection !== undefined) {
        nextReview.deepReviewModelSelection =
          rewriteModelSelection(review.deepReviewModelSelection, instanceIdMap) ?? null;
      }
      if (review.reviewModelSelection !== undefined) {
        nextReview.reviewModelSelection =
          rewriteModelSelection(review.reviewModelSelection, instanceIdMap) ?? null;
      }
      if (Array.isArray(review.reviewOnlyInstanceIds)) {
        const nextIds = new Set<ProviderInstanceId>();
        for (const id of review.reviewOnlyInstanceIds) {
          const mapped = instanceIdMap.has(id) ? instanceIdMap.get(id) : id;
          if (mapped) nextIds.add(mapped);
        }
        nextReview.reviewOnlyInstanceIds = [...nextIds];
      }
      patch[key] = nextReview;
      continue;
    }

    if (key === "favorites") {
      if (!Array.isArray(raw)) continue;
      const nextFavs: Array<{ readonly provider: ProviderInstanceId; readonly model: string }> = [];
      for (const fav of raw as ReadonlyArray<{
        readonly provider?: unknown;
        readonly model?: unknown;
      }>) {
        if (typeof fav?.provider !== "string" || typeof fav?.model !== "string") continue;
        const mapped = instanceIdMap.has(fav.provider)
          ? instanceIdMap.get(fav.provider)
          : ProviderInstanceId.make(fav.provider);
        if (!mapped) continue;
        nextFavs.push({ provider: mapped, model: fav.model });
      }
      patch[key] = nextFavs;
      continue;
    }

    if (key === "providerModelPreferences") {
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) continue;
      const nextPrefs: Record<string, unknown> = {};
      for (const [sourceId, pref] of Object.entries(raw as Readonly<Record<string, unknown>>)) {
        const mapped = instanceIdMap.has(sourceId) ? instanceIdMap.get(sourceId) : sourceId;
        if (!mapped) continue;
        nextPrefs[mapped] = pref;
      }
      patch[key] = nextPrefs;
      continue;
    }

    patch[key] = raw;
  }

  return {
    settingsPatch: patch as ServerSettingsPatch,
    providerMutations,
    mappedProviders,
    createdStubs,
    skippedProviders,
    warnings,
  };
}

/** Merges imported non-secret plugin config into existing local config while preserving local secret references. */
export function mergePortablePluginConfig(
  localConfig: Readonly<Record<string, unknown>>,
  importedConfig: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const sanitizedImport = sanitizePortableValue(importedConfig).value;
  const importedObj =
    sanitizedImport !== null &&
    typeof sanitizedImport === "object" &&
    !Array.isArray(sanitizedImport)
      ? (sanitizedImport as Readonly<Record<string, unknown>>)
      : {};
  const merged: Record<string, unknown> = { ...localConfig };
  for (const [key, value] of Object.entries(importedObj)) {
    if (isSecretRefKey(key) || isSensitiveOrMachineKey(key)) continue;
    const localVal = localConfig[key];
    if (
      localVal !== null &&
      typeof localVal === "object" &&
      !Array.isArray(localVal) &&
      value !== null &&
      typeof value === "object" &&
      !Array.isArray(value)
    ) {
      merged[key] = mergePortablePluginConfig(
        localVal as Readonly<Record<string, unknown>>,
        value as Readonly<Record<string, unknown>>,
      );
    } else {
      merged[key] = value;
    }
  }
  return merged;
}
