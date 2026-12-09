import type { WorkbenchTabId } from "./protocol";

export type IosEmbedLocale = "en" | "zh-Hans";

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
