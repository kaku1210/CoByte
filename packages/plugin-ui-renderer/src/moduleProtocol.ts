/**
 * Cross-surface signed ESM/WASM UI module protocol (Wave 2 -> Wave 3 + Mobile Web/PWA).
 * Strictly zero runtime `effect` / `@effect/*` imports so lightweight Web/PWA surfaces can
 * import this contract directly without pulling server/Effect bundles.
 */

export type UiModuleSurface = "desktop-web" | "mobile-pwa";

export type UiModuleAssetKind = "esm" | "wasm" | "css" | "asset";

export interface UiModuleAssetDescriptor {
  /** Normalized POSIX relative path inside the plugin's `client/` root (no `..` or leading `/`). */
  readonly path: string;
  /** Lowercase 64-char hex SHA-256 digest verified before module execution/hydration. */
  readonly sha256: string;
  readonly mimeType?: string | undefined;
  readonly kind?: UiModuleAssetKind | undefined;
}

export interface UiModuleManifest {
  readonly pluginId: string;
  readonly version: string;
  readonly entryPath: string;
  readonly trust: "builtin" | "official" | "verified-community" | "local-dev" | "community";
  readonly surfaces: ReadonlyArray<UiModuleSurface>;
  readonly assets: ReadonlyArray<UiModuleAssetDescriptor>;
}

export interface UiModuleHostCapabilities {
  readonly surface: UiModuleSurface;
  readonly locale: string;
  readonly theme: "light" | "dark";
  readonly apiVersion: string;
}

export interface UiModuleMountContext {
  readonly pluginId: string;
  readonly version: string;
  readonly host: UiModuleHostCapabilities;
  readonly invokeRpc: (method: string, payload?: unknown) => Promise<unknown>;
  readonly resolveAssetUrl: (relativePath: string) => string;
}

export interface UiModuleClientExport {
  readonly mount: (container: unknown, context: UiModuleMountContext) => (() => void) | void;
}

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/i;

/**
 * Rejects path traversal (`..`), absolute paths, backslashes, null bytes, and empty segments.
 */
export function isSafeUiModuleAssetPath(rawPath: string): boolean {
  if (!rawPath || rawPath.includes("\0") || rawPath.includes("\\")) return false;
  if (rawPath.startsWith("/") || /^[a-zA-Z]:/.test(rawPath)) return false;
  const segments = rawPath.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return false;
  }
  return true;
}

export function buildPluginClientAssetUrl(input: {
  readonly pluginId: string;
  readonly version: string;
  readonly assetPath: string;
  readonly basePath?: string | undefined;
}): string {
  if (!isSafeUiModuleAssetPath(input.assetPath)) {
    throw new Error(`Unsafe plugin client asset path: "${input.assetPath}"`);
  }
  const encodedPluginId = encodeURIComponent(input.pluginId);
  const encodedVersion = encodeURIComponent(input.version);
  const encodedSegments = input.assetPath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  const prefix = (input.basePath ?? "").replace(/\/+$/u, "");
  return `${prefix}/api/plugins/${encodedPluginId}/${encodedVersion}/client/${encodedSegments}`;
}

export function isTrustedFirstPartyUiModule(trust: UiModuleManifest["trust"]): boolean {
  return trust === "builtin" || trust === "official";
}

/**
 * Computes SHA-256 hex digest using standard Web Crypto (`crypto.subtle`) so both Desktop Web
 * and Mobile Web/PWA verify lazy UI module payloads with zero Node/Effect dependencies.
 */
export async function computeSha256HexWeb(bytes: Uint8Array): Promise<string> {
  const normalized = new Uint8Array(bytes.byteLength);
  normalized.set(bytes);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", normalized);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function verifyUiModuleAssetSha256(
  bytes: Uint8Array,
  expectedSha256: string,
): Promise<{ readonly ok: boolean; readonly actualSha256: string }> {
  const normalizedExpected = expectedSha256.trim().toLowerCase();
  if (!SHA256_HEX_PATTERN.test(normalizedExpected)) {
    return { ok: false, actualSha256: "" };
  }
  const actualSha256 = await computeSha256HexWeb(bytes);
  return {
    ok: actualSha256 === normalizedExpected,
    actualSha256,
  };
}
