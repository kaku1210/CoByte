export type LegacySourceBrand = "bytedock" | "t3-plus" | "t3" | "custom";

export type LegacyImportCategory =
  | "settings"
  | "keybindings"
  | "themes"
  | "stateDb"
  | "attachments"
  | "usageDb"
  | "secrets"
  | "providerAuth"
  | "acpRuntime"
  | "antigravitySessions";

export interface LegacyCategorySummary {
  readonly category: LegacyImportCategory;
  readonly available: boolean;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly detail: string;
}

export interface LegacySourceScanResult {
  readonly brand: LegacySourceBrand;
  readonly baseDir: string;
  readonly userdataDir: string;
  readonly exists: boolean;
  readonly schemaCompatible: boolean;
  readonly projectCount: number | null;
  readonly threadCount: number | null;
  readonly categories: ReadonlyArray<LegacyCategorySummary>;
  readonly excludedTelemetryItems: ReadonlyArray<string>;
}

export interface LegacyImportOptions {
  readonly sourceBaseDir: string;
  readonly sourceBrand?: LegacySourceBrand | undefined;
  readonly supplementarySourceDirs?: ReadonlyArray<string> | undefined;
  readonly targetStateDir: string;
  readonly targetBaseDir?: string | undefined;
  readonly categories: ReadonlyArray<LegacyImportCategory>;
  readonly overwrite?: boolean | undefined;
  readonly deferLockedStateDb?: boolean | undefined;
}

export interface LegacyImportedCategoryOutcome {
  readonly category: LegacyImportCategory;
  readonly status: "imported" | "staged-for-restart" | "skipped-exists" | "skipped-missing";
  readonly filesCopied: number;
  readonly bytesCopied: number;
  readonly targetPath?: string | undefined;
}

export interface LegacyImportReport {
  readonly sourceBrand: LegacySourceBrand;
  readonly sourceBaseDir: string;
  readonly sourceUserdataDir: string;
  readonly targetStateDir: string;
  readonly importedAt: string;
  readonly sourceReadOnlyVerified: true;
  readonly restartRequired: boolean;
  readonly outcomes: ReadonlyArray<LegacyImportedCategoryOutcome>;
}

/** Operations provided by the authenticated on-demand legacy migration runtime. */
export interface LegacyImporterRuntime {
  readonly discoverLegacySourcesReadOnly: (
    homeDir?: string,
  ) => ReadonlyArray<LegacySourceScanResult>;
  readonly scanLegacySourceReadOnly: (input: {
    readonly baseDir: string;
    readonly brand?: LegacySourceBrand;
    readonly supplementarySourceDirs?: ReadonlyArray<string>;
  }) => LegacySourceScanResult;
  readonly hasLegacyImportReceipt: (targetStateDir: string) => boolean;
  readonly runLegacyReadOnlyImport: (options: LegacyImportOptions) => Promise<LegacyImportReport>;
}
