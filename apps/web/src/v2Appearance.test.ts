import { describe, expect, it } from "vite-plus/test";
import {
  DEFAULT_V2_APPEARANCE_SETTINGS,
  V2_APPEARANCE_STORAGE_KEY,
  decodeV2AppearanceSettings,
  readStoredV2AppearanceSettings,
  resolveActiveV2GlassTier,
  resolveActiveV2Material,
  updateV2AppearanceSettings,
  type V2AppearanceSettings,
} from "./v2Appearance";

describe("decodeV2AppearanceSettings", () => {
  it("defaults on missing or non-object input", () => {
    expect(decodeV2AppearanceSettings(null)).toEqual(DEFAULT_V2_APPEARANCE_SETTINGS);
    expect(decodeV2AppearanceSettings(undefined)).toEqual(DEFAULT_V2_APPEARANCE_SETTINGS);
    expect(decodeV2AppearanceSettings("not-json")).toEqual(DEFAULT_V2_APPEARANCE_SETTINGS);
    expect(decodeV2AppearanceSettings(42)).toEqual(DEFAULT_V2_APPEARANCE_SETTINGS);
  });

  it("parses valid stored JSON", () => {
    const settings = decodeV2AppearanceSettings(
      JSON.stringify({
        appearanceMode: "dark",
        lightMaterial: "daylight-ice",
        darkMaterial: "nebula-translucent",
        glassTierPreference: "t1",
      }),
    );
    expect(settings).toEqual({
      appearanceMode: "dark",
      lightMaterial: "daylight-ice",
      darkMaterial: "nebula-translucent",
      glassTierPreference: "t1",
    });
  });

  it("falls back per field on corrupt values", () => {
    const settings = decodeV2AppearanceSettings(
      JSON.stringify({
        appearanceMode: "high-contrast",
        lightMaterial: "sunset",
        darkMaterial: "titanium-obsidian",
        glassTierPreference: "t9",
      }),
    );
    expect(settings.appearanceMode).toBe("system");
    expect(settings.lightMaterial).toBe("daylight-ice");
    expect(settings.darkMaterial).toBe("titanium-obsidian");
    expect(settings.glassTierPreference).toBe("auto");
  });

  it("accepts an already-decoded object", () => {
    expect(decodeV2AppearanceSettings({ appearanceMode: "light" }).appearanceMode).toBe("light");
  });
});

describe("resolveActiveV2Material day/night auto-follow", () => {
  const lightLocked: V2AppearanceSettings = {
    appearanceMode: "light",
    lightMaterial: "daylight-ice",
    darkMaterial: "obsidian-aurora",
    glassTierPreference: "auto",
  };
  const systemSettings: V2AppearanceSettings = {
    ...lightLocked,
    appearanceMode: "system",
    darkMaterial: "nebula-translucent",
  };

  it("locks manual modes regardless of system preference", () => {
    expect(resolveActiveV2Material(lightLocked, true)).toEqual({
      toneMode: "light",
      material: "daylight-ice",
    });
    expect(resolveActiveV2Material(lightLocked, false)).toEqual({
      toneMode: "light",
      material: "daylight-ice",
    });
  });

  it("follows the host color scheme in system mode", () => {
    expect(resolveActiveV2Material(systemSettings, true)).toEqual({
      toneMode: "dark",
      material: "nebula-translucent",
    });
    expect(resolveActiveV2Material(systemSettings, false)).toEqual({
      toneMode: "light",
      material: "daylight-ice",
    });
  });

  it("dark mode resolves the configured dark material", () => {
    const dark: V2AppearanceSettings = {
      ...lightLocked,
      appearanceMode: "dark",
      darkMaterial: "titanium-obsidian",
    };
    expect(resolveActiveV2Material(dark, false)).toEqual({
      toneMode: "dark",
      material: "titanium-obsidian",
    });
  });
});

describe("resolveActiveV2GlassTier T0/T1/T2 thresholds", () => {
  it("reduced transparency is an accessibility floor: always t0", () => {
    expect(resolveActiveV2GlassTier("t2", { prefersReducedTransparency: true })).toBe("t0");
    expect(resolveActiveV2GlassTier("auto", { prefersReducedTransparency: true })).toBe("t0");
  });

  it("explicit tiers win over hardware signals", () => {
    const lowTier = {
      deviceMemory: 2,
      hardwareConcurrency: 2,
      devicePixelRatio: 1,
    };
    expect(resolveActiveV2GlassTier("t2", lowTier)).toBe("t2");
    expect(resolveActiveV2GlassTier("t0", {})).toBe("t0");
  });

  it("auto drops to t0 on low memory or cores", () => {
    expect(resolveActiveV2GlassTier("auto", { deviceMemory: 4 })).toBe("t0");
    expect(resolveActiveV2GlassTier("auto", { deviceMemory: 2 })).toBe("t0");
    expect(resolveActiveV2GlassTier("auto", { hardwareConcurrency: 4 })).toBe("t0");
  });

  it("auto steps down to t1 below 1.5x pixel ratio", () => {
    expect(resolveActiveV2GlassTier("auto", { devicePixelRatio: 1 })).toBe("t1");
    expect(resolveActiveV2GlassTier("auto", { devicePixelRatio: 1.25 })).toBe("t1");
    expect(resolveActiveV2GlassTier("auto", {})).toBe("t1");
  });

  it("auto defaults to t2 on HiDPI capable hardware", () => {
    expect(resolveActiveV2GlassTier("auto", { devicePixelRatio: 2 })).toBe("t2");
    expect(resolveActiveV2GlassTier("auto", { devicePixelRatio: 1.5 })).toBe("t2");
    expect(
      resolveActiveV2GlassTier("auto", {
        devicePixelRatio: 3,
        hardwareConcurrency: 16,
        deviceMemory: 16,
      }),
    ).toBe("t2");
  });
});

describe("V2 appearance storage helpers", () => {
  it("exposes stable V1-compatible client storage key and safe SSR/storage fallbacks", () => {
    expect(V2_APPEARANCE_STORAGE_KEY).toBe("cobyte:v2-appearance:v1");
    expect(readStoredV2AppearanceSettings()).toEqual(DEFAULT_V2_APPEARANCE_SETTINGS);
    const next = updateV2AppearanceSettings({ darkMaterial: "titanium-obsidian" });
    expect(next.darkMaterial).toBe(
      typeof window === "undefined" ? "obsidian-aurora" : "titanium-obsidian",
    );
  });
});
