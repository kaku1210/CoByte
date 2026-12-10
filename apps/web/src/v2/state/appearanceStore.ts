import { useSyncExternalStore } from "react";

export type V2MaterialId =
  | "obsidian-aurora"
  | "daylight-ice"
  | "titanium-obsidian"
  | "nebula-translucent";

export type V2GlassTier = "t2" | "t1" | "t0";
export type V2DataMode = "auto" | "showcase" | "live";

export interface V2AppearanceState {
  readonly material: V2MaterialId;
  readonly glassTier: V2GlassTier;
  readonly dataMode: V2DataMode;
}

const STORAGE_KEY = "cobyte:v2-reboot-appearance:v1";

const DEFAULT_STATE: V2AppearanceState = {
  material: "obsidian-aurora",
  glassTier: "t2",
  dataMode: "auto",
};

const VALID_MATERIALS = new Set<V2MaterialId>([
  "obsidian-aurora",
  "daylight-ice",
  "titanium-obsidian",
  "nebula-translucent",
]);
const VALID_TIERS = new Set<V2GlassTier>(["t2", "t1", "t0"]);
const VALID_MODES = new Set<V2DataMode>(["auto", "showcase", "live"]);

function readInitialState(): V2AppearanceState {
  if (typeof window === "undefined") return DEFAULT_STATE;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_STATE;
    const parsed = JSON.parse(raw) as Partial<V2AppearanceState>;
    return {
      material:
        parsed.material && VALID_MATERIALS.has(parsed.material)
          ? parsed.material
          : DEFAULT_STATE.material,
      glassTier:
        parsed.glassTier && VALID_TIERS.has(parsed.glassTier)
          ? parsed.glassTier
          : DEFAULT_STATE.glassTier,
      dataMode:
        parsed.dataMode && VALID_MODES.has(parsed.dataMode)
          ? parsed.dataMode
          : DEFAULT_STATE.dataMode,
    };
  } catch {
    return DEFAULT_STATE;
  }
}

let currentState: V2AppearanceState = readInitialState();
const listeners = new Set<() => void>();

function isV2MaterialDark(material: V2MaterialId): boolean {
  return material !== "daylight-ice";
}

function syncRootColorScheme(state: V2AppearanceState): void {
  if (typeof document === "undefined") return;
  const dark = isV2MaterialDark(state.material);
  document.documentElement.classList.toggle("dark", dark);
  document.documentElement.style.colorScheme = dark ? "dark" : "light";
  try {
    void window.desktopBridge?.setTheme?.(dark ? "dark" : "light");
  } catch {
    // Non-desktop or older preload bridge safely ignored.
  }
}

export function setV2Appearance(patch: Partial<V2AppearanceState>): void {
  currentState = { ...currentState, ...patch };
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(currentState));
  } catch {
    // Ignore private storage quota errors.
  }
  syncRootColorScheme(currentState);
  for (const listener of listeners) listener();
}

export function useV2Appearance(): V2AppearanceState {
  return useSyncExternalStore(
    (onStoreChange) => {
      syncRootColorScheme(currentState);
      listeners.add(onStoreChange);
      return () => {
        listeners.delete(onStoreChange);
      };
    },
    () => currentState,
    () => DEFAULT_STATE,
  );
}
