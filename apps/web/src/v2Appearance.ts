/**
 * CoByte V2 appearance runtime ("Still as Paper, Fluid as Glass" material
 * engine). Writes `cobyte:v2-appearance:v1` and keeps the root data
 * attributes in sync with the V1 theme system, which stays authoritative
 * for `.dark`, `data-theme-id`, and the server wire (100% V1 compatible).
 */
import { useSyncExternalStore } from "react";
import { THEME_APPEARANCE_MODE_STORAGE_KEY } from "./themePalette";

export const V2_APPEARANCE_STORAGE_KEY = "cobyte:v2-appearance:v1";

export type V2AppearanceMode = "system" | "light" | "dark";
export type V2LightMaterialId = "daylight-ice";
export type V2DarkMaterialId = "obsidian-aurora" | "titanium-obsidian" | "nebula-translucent";
export type V2MaterialId = V2LightMaterialId | V2DarkMaterialId;
export type V2GlassTierPreference = "auto" | "t0" | "t1" | "t2";
export type V2ResolvedGlassTier = "t0" | "t1" | "t2";

export interface V2AppearanceSettings {
  appearanceMode: V2AppearanceMode;
  lightMaterial: V2LightMaterialId;
  darkMaterial: V2DarkMaterialId;
  glassTierPreference: V2GlassTierPreference;
}

export interface V2GlassTierEnvironment {
  prefersReducedTransparency?: boolean;
  devicePixelRatio?: number | undefined;
  hardwareConcurrency?: number | undefined;
  deviceMemory?: number | undefined;
}

export interface V2AppearanceSettingsPatch {
  appearanceMode?: V2AppearanceMode;
  lightMaterial?: V2LightMaterialId;
  darkMaterial?: V2DarkMaterialId;
  glassTierPreference?: V2GlassTierPreference;
}

export const DEFAULT_V2_APPEARANCE_SETTINGS: V2AppearanceSettings = {
  appearanceMode: "system",
  lightMaterial: "daylight-ice",
  darkMaterial: "obsidian-aurora",
  glassTierPreference: "auto",
};

const V2_APPEARANCE_CHANGE_EVENT = "cobyte:v2-appearance-change";

const V2_APPEARANCE_MODES: readonly V2AppearanceMode[] = ["system", "light", "dark"];
const V2_LIGHT_MATERIALS: readonly V2LightMaterialId[] = ["daylight-ice"];
const V2_DARK_MATERIALS: readonly V2DarkMaterialId[] = [
  "obsidian-aurora",
  "titanium-obsidian",
  "nebula-translucent",
];
const V2_GLASS_TIER_PREFERENCES: readonly V2GlassTierPreference[] = ["auto", "t0", "t1", "t2"];

function isOneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value);
}

/** Safe read: corrupt or missing JSON falls back to per-field defaults. */
export function decodeV2AppearanceSettings(raw: unknown): V2AppearanceSettings {
  const decoded: V2AppearanceSettings = { ...DEFAULT_V2_APPEARANCE_SETTINGS };
  if (raw === null || raw === undefined) return decoded;
  let candidate: unknown = raw;
  if (typeof raw === "string") {
    try {
      candidate = JSON.parse(raw);
    } catch {
      return decoded;
    }
  }
  if (typeof candidate !== "object" || candidate === null) return decoded;
  const source = candidate as Record<string, unknown>;
  if (isOneOf(source.appearanceMode, V2_APPEARANCE_MODES)) {
    decoded.appearanceMode = source.appearanceMode;
  }
  if (isOneOf(source.lightMaterial, V2_LIGHT_MATERIALS)) {
    decoded.lightMaterial = source.lightMaterial;
  }
  if (isOneOf(source.darkMaterial, V2_DARK_MATERIALS)) {
    decoded.darkMaterial = source.darkMaterial;
  }
  if (isOneOf(source.glassTierPreference, V2_GLASS_TIER_PREFERENCES)) {
    decoded.glassTierPreference = source.glassTierPreference;
  }
  return decoded;
}

export function readStoredV2AppearanceSettings(): V2AppearanceSettings {
  if (typeof window === "undefined") return { ...DEFAULT_V2_APPEARANCE_SETTINGS };
  try {
    return decodeV2AppearanceSettings(window.localStorage.getItem(V2_APPEARANCE_STORAGE_KEY));
  } catch {
    return { ...DEFAULT_V2_APPEARANCE_SETTINGS };
  }
}

/** Day/night auto-follow: `system` resolves per host color scheme, manual modes lock. */
export function resolveActiveV2Material(
  settings: V2AppearanceSettings,
  systemPrefersDark: boolean,
): { toneMode: "light" | "dark"; material: V2MaterialId } {
  const toneMode =
    settings.appearanceMode === "light"
      ? "light"
      : settings.appearanceMode === "dark"
        ? "dark"
        : systemPrefersDark
          ? "dark"
          : "light";
  return {
    toneMode,
    material: toneMode === "dark" ? settings.darkMaterial : settings.lightMaterial,
  };
}

/**
 * Adaptive glass performance tier. `prefers-reduced-transparency` is an
 * accessibility floor and always resolves to `t0`; low-tier hardware
 * (<= 4 GB memory / <= 4 cores under auto) also drops to `t0`.
 */
export function resolveActiveV2GlassTier(
  preference: V2GlassTierPreference,
  env: V2GlassTierEnvironment = {},
): V2ResolvedGlassTier {
  if (env.prefersReducedTransparency === true) return "t0";
  if (preference !== "auto") return preference;
  if (
    (env.deviceMemory !== undefined && env.deviceMemory <= 4) ||
    (env.hardwareConcurrency !== undefined && env.hardwareConcurrency <= 4)
  ) {
    return "t0";
  }
  if ((env.devicePixelRatio ?? 1) < 1.5) return "t1";
  return "t2";
}

function notifyV2AppearanceChange(): void {
  if (typeof window === "undefined" || typeof CustomEvent === "undefined") return;
  window.dispatchEvent(new CustomEvent(V2_APPEARANCE_CHANGE_EVENT));
}

function writeV2AppearanceStorage(settings: V2AppearanceSettings): void {
  try {
    window.localStorage.setItem(V2_APPEARANCE_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Transient storage failures (private mode, quota) never block appearance.
  }
}

function getGlassTierEnvironment(): V2GlassTierEnvironment {
  const prefersReducedTransparency =
    typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-reduced-transparency: reduce)").matches
      : false;
  const devicePixelRatio =
    typeof window.devicePixelRatio === "number" ? window.devicePixelRatio : undefined;
  const hardwareConcurrency =
    typeof navigator !== "undefined" ? navigator.hardwareConcurrency : undefined;
  const deviceMemory =
    typeof navigator !== "undefined"
      ? (navigator as Navigator & { deviceMemory?: number }).deviceMemory
      : undefined;
  return { prefersReducedTransparency, devicePixelRatio, hardwareConcurrency, deviceMemory };
}

function applyMaterialAttributes(root: HTMLElement, settings: V2AppearanceSettings): void {
  const { toneMode, material } = resolveActiveV2Material(
    settings,
    settings.appearanceMode === "system"
      ? getSystemPrefersDark()
      : settings.appearanceMode === "dark",
  );
  delete root.dataset.v2ToneMode;
  delete root.dataset.v2Material;
  if (settings.appearanceMode === "system") {
    // Unspecified attributes resolve to the per-tone defaults in CSS
    // (`:root` light, `.dark` dark) so the V1 theme rules stay authoritative.
    return;
  }
  root.dataset.v2ToneMode = toneMode;
  root.dataset.v2Material = material;
}

function applyGlassTierAttribute(root: HTMLElement, settings: V2AppearanceSettings): void {
  const tier = resolveActiveV2GlassTier(settings.glassTierPreference, getGlassTierEnvironment());
  delete root.dataset.v2GlassTier;
  // t2 is the default glass budget, so only set the attribute on t0 / t1,
  // which actually override `--v2-glass-blur` in the CSS.
  if (tier !== "t2") {
    root.dataset.v2GlassTier = tier;
  }
}

function getSystemPrefersDark(): boolean {
  return (
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches
  );
}

/**
 * Bridge a V2 appearance-mode change into V1 theme storage so the pre-paint
 * boot script and `useTheme` pick up the new day/night lock. Runs only on
 * explicit V2 mutations, never on passive module load, and never clobbers
 * V1's follow-system flag or `.dark` class — those remain owned by V1.
 */
function syncV1ThemeModeBridge(settings: V2AppearanceSettings, changed: boolean): void {
  if (typeof window === "undefined" || !changed) return;
  if (settings.appearanceMode === "system") {
    // Leave V1 storage untouched; day/night follows the host.
    return;
  }
  let storedMode: string | null = null;
  try {
    storedMode = window.localStorage.getItem(THEME_APPEARANCE_MODE_STORAGE_KEY);
  } catch {
    return;
  }
  if (storedMode === settings.appearanceMode) return;
  try {
    window.localStorage.setItem(THEME_APPEARANCE_MODE_STORAGE_KEY, settings.appearanceMode);
  } catch {
    // Transient storage failures never block appearance.
  }
}

/**
 * Apply the V2 material, glass tier, and tone-mode attributes to the root.
 */
export function applyV2AppearanceToRoot(root?: HTMLElement): void {
  if (typeof document === "undefined") return;
  const target = root ?? document.documentElement;
  if (!target) return;
  const settings = readStoredV2AppearanceSettings();
  applyMaterialAttributes(target, settings);
  applyGlassTierAttribute(target, settings);
}

/** Merge a patch into the persisted settings, persist, apply, and notify. */
export function updateV2AppearanceSettings(patch: V2AppearanceSettingsPatch): V2AppearanceSettings {
  if (typeof window === "undefined") return { ...DEFAULT_V2_APPEARANCE_SETTINGS };
  const previous = readStoredV2AppearanceSettings();
  const settings: V2AppearanceSettings = { ...previous, ...patch };
  const appearanceModeChanged = patch.appearanceMode !== undefined;
  writeV2AppearanceStorage(settings);
  applyV2AppearanceToRoot();
  syncV1ThemeModeBridge(settings, appearanceModeChanged);
  notifyV2AppearanceChange();
  return settings;
}

interface V2AppearanceSnapshot {
  settings: V2AppearanceSettings;
}

const V2_EMPTY_SNAPSHOT: V2AppearanceSnapshot = { settings: { ...DEFAULT_V2_APPEARANCE_SETTINGS } };
let v2Snapshot: V2AppearanceSnapshot = { settings: readStoredV2AppearanceSettings() };
let v2SnapshotRaw: string | null = null;

function v2GetSnapshot(): V2AppearanceSnapshot {
  if (typeof window === "undefined") return V2_EMPTY_SNAPSHOT;
  let raw: string | null;
  try {
    raw = window.localStorage.getItem(V2_APPEARANCE_STORAGE_KEY);
  } catch {
    raw = null;
  }
  // Keep the snapshot referentially stable unless the stored value changed,
  // which useSyncExternalStore requires to avoid re-render loops.
  if (raw === v2SnapshotRaw) return v2Snapshot;
  v2SnapshotRaw = raw;
  v2Snapshot = { settings: decodeV2AppearanceSettings(raw) };
  return v2Snapshot;
}

function v2Subscribe(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const mqDark =
    typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-color-scheme: dark)")
      : null;
  const mqReduced =
    typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-reduced-transparency: reduce)")
      : null;
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === V2_APPEARANCE_STORAGE_KEY) {
      v2SnapshotRaw = null;
      listener();
    }
  };
  const notify = () => {
    v2SnapshotRaw = null;
    listener();
  };
  mqDark?.addEventListener("change", notify);
  mqReduced?.addEventListener("change", notify);
  window.addEventListener("storage", onStorage);
  window.addEventListener(V2_APPEARANCE_CHANGE_EVENT, notify);
  return () => {
    mqDark?.removeEventListener("change", notify);
    mqReduced?.removeEventListener("change", notify);
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(V2_APPEARANCE_CHANGE_EVENT, notify);
  };
}

/**
 * Reactive V2 appearance settings. Re-renders on local updates (custom
 * event), cross-tab `storage`, host day/night changes, and reduced-
 * transparency changes; the glass tier is resolved at read time.
 */
export function useV2Appearance(): {
  settings: V2AppearanceSettings;
  activeMaterial: V2MaterialId;
  toneMode: "light" | "dark";
  glassTier: V2ResolvedGlassTier;
  setAppearance: typeof updateV2AppearanceSettings;
} {
  const { settings } = useV2AppearanceStore();
  const systemPrefersDark = useV2SystemPrefersDark();
  // Re-render trigger only: the tier is re-resolved from live environment
  // signals (including reduced transparency) on each render.
  useV2ReducedTransparency();
  const { toneMode, material } = resolveActiveV2Material(settings, systemPrefersDark);
  return {
    settings,
    activeMaterial: material,
    toneMode,
    glassTier: resolveActiveV2GlassTier(settings.glassTierPreference, getGlassTierEnvironment()),
    setAppearance: updateV2AppearanceSettings,
  };
}

function useV2AppearanceStore(): V2AppearanceSnapshot {
  return useSyncExternalStore(v2Subscribe, v2GetSnapshot, () => ({
    settings: { ...DEFAULT_V2_APPEARANCE_SETTINGS },
  }));
}

function useV2SystemPrefersDark(): boolean {
  return useSyncExternalStore(
    (onStoreChange) => {
      if (typeof window.matchMedia !== "function") return () => {};
      const media = window.matchMedia("(prefers-color-scheme: dark)");
      media.addEventListener("change", onStoreChange);
      return () => media.removeEventListener("change", onStoreChange);
    },
    () =>
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-color-scheme: dark)").matches,
    () => false,
  );
}

function useV2ReducedTransparency(): boolean {
  return useSyncExternalStore(
    (onStoreChange) => {
      if (typeof window.matchMedia !== "function") return () => {};
      const media = window.matchMedia("(prefers-reduced-transparency: reduce)");
      media.addEventListener("change", onStoreChange);
      return () => media.removeEventListener("change", onStoreChange);
    },
    () =>
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-transparency: reduce)").matches,
    () => false,
  );
}

// Apply attributes once on module load so the tree renders V2-ready; the
// pre-paint script in index.html has already set them before hydration.
if (typeof window !== "undefined") {
  applyV2AppearanceToRoot();
}
