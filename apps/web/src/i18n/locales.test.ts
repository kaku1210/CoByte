import { describe, expect, it } from "vite-plus/test";

import { resolveHostPreferredLanguages, resolveWebLocaleSelection } from "./locales";

describe("resolveHostPreferredLanguages", () => {
  it("prefers OS display languages from Electron over en-US-pinned navigator.languages", () => {
    const languages = resolveHostPreferredLanguages({
      desktopLanguages: ["zh-Hans-CN", "en-US"],
      desktopSystemLocale: "zh-CN",
      browserLanguages: ["en-US"],
      browserLanguage: "en-US",
    });
    expect(resolveWebLocaleSelection("system", languages)).toEqual({
      catalogLocale: "zh",
      formattingLocale: undefined,
    });
  });

  it("falls back to desktop systemLocale when preferred languages list is empty", () => {
    const languages = resolveHostPreferredLanguages({
      desktopLanguages: [],
      desktopSystemLocale: "zh-CN",
      browserLanguages: ["en-US"],
    });
    expect(resolveWebLocaleSelection("system", languages)).toEqual({
      catalogLocale: "zh",
      formattingLocale: undefined,
    });
  });

  it("uses browser languages when running outside Electron", () => {
    const zhLanguages = resolveHostPreferredLanguages({
      browserLanguages: ["zh-CN", "en-US"],
    });
    expect(resolveWebLocaleSelection("system", zhLanguages)).toEqual({
      catalogLocale: "zh",
      formattingLocale: undefined,
    });

    const enLanguages = resolveHostPreferredLanguages({
      browserLanguages: ["en-US"],
    });
    expect(resolveWebLocaleSelection("system", enLanguages)).toEqual({
      catalogLocale: "en",
      formattingLocale: undefined,
    });
  });
});

describe("resolveWebLocaleSelection", () => {
  it.each([
    ["system", ["en-GB"], "en", undefined],
    ["system", ["zh-CN", "en-US"], "zh", undefined],
    ["system", ["zh-Hans-CN", "en-US"], "zh", undefined],
    ["system", ["zh-TW", "en-GB"], "en", undefined],
    ["en", ["zh-CN"], "en", "en"],
    ["zh", ["en-US"], "zh", "zh"],
    ["en", ["en-GB"], "en", undefined],
    ["en", ["de-DE"], "en", "en"],
    ["de", ["en-US"], "de", "de"],
  ] as const)("%s with browser languages %j", (language, browserLocales, catalog, formatting) => {
    expect(resolveWebLocaleSelection(language, browserLocales)).toEqual({
      catalogLocale: catalog,
      formattingLocale: formatting,
    });
  });
});
