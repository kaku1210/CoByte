import type { WorkbenchTabId } from "./protocol";

export type IosEmbedLocale = "en" | "zh-Hans";
export type EmbedLocale = IosEmbedLocale;

export interface LocalizedEmbedText {
  readonly en: string;
  readonly zh: string;
}

export function l10nText(en: string, zh: string): LocalizedEmbedText {
  return { en, zh };
}

export function resolveEmbedText(
  locale: EmbedLocale,
  value: LocalizedEmbedText | string | null | undefined,
): string | null {
  if (value === null || value === undefined) return null;
  return typeof value === "string" ? value : locale === "zh-Hans" ? value.zh : value.en;
}

export interface LocalizedBridgeError extends Error {
  readonly localizedText: LocalizedEmbedText;
}

export function createLocalizedBridgeError(
  locale: EmbedLocale,
  en: string,
  zh: string,
): LocalizedBridgeError {
  const error = new Error(tr(locale, en, zh)) as Error & { localizedText: LocalizedEmbedText };
  error.localizedText = l10nText(en, zh);
  return error;
}

const KNOWN_ERROR_TRANSLATIONS: ReadonlyArray<{
  readonly match: RegExp;
  readonly translate: (match: RegExpMatchArray) => LocalizedEmbedText;
}> = [
  {
    match: /^iOS native cobyteBridge is not connected in this webview\.$/u,
    translate: () =>
      l10nText(
        "iOS native cobyteBridge is not connected in this webview.",
        "当前 WebView 未连接 iOS 原生 cobyteBridge。",
      ),
  },
  {
    match: /^Bridge request "([^"]+)" timed out after (\d+)ms\.$/u,
    translate: (m) =>
      l10nText(
        `Bridge request "${m[1]}" timed out after ${m[2]}ms.`,
        `桥接请求“${m[1]}”已超时（${m[2]}ms）。`,
      ),
  },
  {
    match: /^Remote gateway operation failed\.$/u,
    translate: () => l10nText("Remote gateway operation failed.", "远程网关操作失败。"),
  },
  {
    match: /^Bridge disposed\.$/u,
    translate: () => l10nText("Bridge disposed.", "桥接已释放。"),
  },
  {
    match: /^Full control access required\.$/u,
    translate: () => l10nText("Full control access required.", "需要完全控制权限。"),
  },
];

export function l10nError(err: unknown): LocalizedEmbedText {
  if (
    err &&
    typeof err === "object" &&
    "localizedText" in err &&
    err.localizedText &&
    typeof (err.localizedText as LocalizedEmbedText).en === "string" &&
    typeof (err.localizedText as LocalizedEmbedText).zh === "string"
  ) {
    return err.localizedText as LocalizedEmbedText;
  }
  const raw = err instanceof Error ? err.message : String(err);
  for (const entry of KNOWN_ERROR_TRANSLATIONS) {
    const matched = entry.match.exec(raw);
    if (matched) return entry.translate(matched);
  }
  return l10nText(raw, raw);
}

export function l10nErrorNotice(
  enPrefix: string,
  zhPrefix: string,
  err: unknown,
): LocalizedEmbedText {
  const detail = l10nError(err);
  return l10nText(`${enPrefix}: ${detail.en}`, `${zhPrefix}：${detail.zh}`);
}

function matchLocaleToken(value: string | null | undefined): IosEmbedLocale | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (normalized.length === 0) return null;
  if (normalized.startsWith("zh")) return "zh-Hans";
  if (normalized.startsWith("en")) return "en";
  return null;
}

export function resolveIosEmbedLocale(explicit?: string | null): IosEmbedLocale {
  const explicitMatch = matchLocaleToken(explicit);
  if (explicitMatch) return explicitMatch;

  const candidates =
    typeof navigator !== "undefined"
      ? navigator.languages && navigator.languages.length > 0
        ? navigator.languages
        : navigator.language
          ? [navigator.language]
          : []
      : [];

  for (const candidate of candidates) {
    const matched = matchLocaleToken(candidate);
    if (matched) return matched;
  }

  return "en";
}

export function tr(locale: IosEmbedLocale, en: string, zh: string): string {
  return locale === "zh-Hans" ? zh : en;
}

const WORKBENCH_TAB_TITLES_BY_LOCALE: Readonly<
  Record<IosEmbedLocale, Readonly<Record<WorkbenchTabId, string>>>
> = {
  en: {
    gitDiff: "Git & Diff",
    terminal: "Terminal",
    files: "Files",
    pullRequests: "PRs & Issues",
    browserPreview: "Preview",
    controlCenter: "Control Center",
    serverSettings: "Server Settings",
    htmlArtifact: "Artifact",
  },
  "zh-Hans": {
    gitDiff: "Git 与差异",
    terminal: "终端",
    files: "文件",
    pullRequests: "PR 与议题",
    browserPreview: "预览",
    controlCenter: "控制中心",
    serverSettings: "服务端设置",
    htmlArtifact: "产物预览",
  },
};

export function getWorkbenchTabTitle(tab: WorkbenchTabId, locale: IosEmbedLocale): string {
  return WORKBENCH_TAB_TITLES_BY_LOCALE[locale][tab];
}
