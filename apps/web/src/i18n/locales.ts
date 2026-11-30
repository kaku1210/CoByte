import { resolveLocale } from "@cobyte/client-runtime/locales";

import gtConfig from "../../gt.config.json";

export const DEFAULT_LOCALE = gtConfig.defaultLocale;
export const SUPPORTED_LOCALES: ReadonlyArray<string> = [DEFAULT_LOCALE, ...gtConfig.locales];

export interface HostLanguageSources {
  readonly desktopLanguages?: ReadonlyArray<string> | null | undefined;
  readonly desktopSystemLocale?: string | null | undefined;
  readonly browserLanguages?: ReadonlyArray<string> | null | undefined;
  readonly browserLanguage?: string | null | undefined;
}

/**
 * Returns host UI language candidates in priority order. Packaged Electron builds ship only
 * en-US Chromium resources, so the OS preferred language list leads over `navigator.languages`.
 */
export function resolveHostPreferredLanguages(sources: HostLanguageSources): ReadonlyArray<string> {
  const nonEmpty = (values: ReadonlyArray<string> | null | undefined) =>
    (values ?? []).map((tag) => tag.trim()).filter((tag) => tag.length > 0);
  const desktop = nonEmpty(sources.desktopLanguages);
  const desktopFallback =
    desktop.length === 0 && sources.desktopSystemLocale?.trim()
      ? [sources.desktopSystemLocale.trim()]
      : [];
  const browser = nonEmpty(sources.browserLanguages);
  const browserFallback =
    browser.length === 0 && sources.browserLanguage?.trim() ? [sources.browserLanguage.trim()] : [];
  return [...desktop, ...desktopFallback, ...browser, ...browserFallback];
}

export function resolveWebLocaleSelection(language: string, browserLocales: ReadonlyArray<string>) {
  const catalogLocale = resolveLocale(language, browserLocales, SUPPORTED_LOCALES, DEFAULT_LOCALE);
  // Undefined formats with the host locale: "system", and English over a regional English browser.
  const keepEnglishRegion =
    language === DEFAULT_LOCALE && /^en(?:-|$)/i.test(browserLocales[0] ?? "");
  const formattingLocale = language === catalogLocale && !keepEnglishRegion ? language : undefined;
  return { catalogLocale, formattingLocale };
}
