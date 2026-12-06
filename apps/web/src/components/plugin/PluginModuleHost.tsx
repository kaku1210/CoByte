import {
  buildPluginClientAssetUrl,
  isTrustedFirstPartyUiModule,
  verifyUiModuleAssetSha256,
  type UiModuleClientExport,
  type UiModuleManifest,
  type UiModuleSurface,
} from "@cobyte/plugin-ui-renderer/moduleProtocol";
import type { SandboxEnvelope } from "@cobyte/plugin-ui-renderer/sandboxBridge";
import { T, Var } from "gt-react";
import { Component, type ErrorInfo, type ReactNode, useEffect, useRef, useState } from "react";

import { PluginSandboxFrame } from "./PluginSandboxFrame";

export interface PluginModuleHostProps {
  readonly manifest: UiModuleManifest;
  readonly title: string;
  readonly basePath?: string | undefined;
  readonly surface?: UiModuleSurface | undefined;
  readonly theme?: "light" | "dark" | undefined;
  readonly locale?: string | undefined;
  readonly apiVersion?: string | undefined;
  readonly sandboxHtml?: string | undefined;
  readonly fetchImpl?: typeof globalThis.fetch | undefined;
  readonly importModuleImpl?: ((moduleUrl: string) => Promise<UiModuleClientExport>) | undefined;
  readonly onInvokeRpc?: ((method: string, payload?: unknown) => Promise<unknown>) | undefined;
  readonly onSandboxMessage?: ((envelope: SandboxEnvelope) => void) | undefined;
  readonly className?: string | undefined;
}

type ModuleLoadState =
  | { readonly phase: "loading" }
  | { readonly phase: "mounted" }
  | { readonly phase: "error"; readonly message: string };

class PluginModuleErrorBoundary extends Component<
  { readonly pluginId: string; readonly children: ReactNode },
  { readonly crashed: string | null }
> {
  override state: { readonly crashed: string | null } = { crashed: null };

  static getDerivedStateFromError(error: unknown): { readonly crashed: string } {
    return { crashed: error instanceof Error ? error.message : String(error) };
  }

  override componentDidCatch(_error: unknown, _info: ErrorInfo): void {
    // Error captured in state for isolated fallback UI without crashing host shell.
  }

  override render() {
    if (this.state.crashed) {
      return (
        <div
          data-cobyte-plugin-module-error={this.props.pluginId}
          className="rounded-md border border-error/40 bg-error-surface/40 p-3 text-xs text-error"
        >
          <T>
            Plugin UI module <Var>{this.props.pluginId}</Var> failed to render:{" "}
            <Var>{this.state.crashed}</Var>
          </T>
        </div>
      );
    }
    return this.props.children;
  }
}

async function defaultImportBlobModule(blobUrl: string): Promise<UiModuleClientExport> {
  return (await import(/* @vite-ignore */ blobUrl)) as UiModuleClientExport;
}

async function loadVerifiedPluginModule(params: {
  readonly manifest: UiModuleManifest;
  readonly basePath: string;
  readonly fetchImpl: typeof globalThis.fetch;
  readonly importModuleImpl: (moduleUrl: string) => Promise<UiModuleClientExport>;
  readonly isCancelled: () => boolean;
  readonly onObjectUrl: (url: string) => void;
}): Promise<UiModuleClientExport | null> {
  const { manifest, basePath, fetchImpl, importModuleImpl, isCancelled, onObjectUrl } = params;
  const entryDescriptor = manifest.assets.find((a) => a.path === manifest.entryPath);
  if (!entryDescriptor) {
    throw new Error(
      `Manifest for "${manifest.pluginId}" is missing SHA-256 asset entry for "${manifest.entryPath}".`,
    );
  }

  const assetUrl = buildPluginClientAssetUrl({
    basePath,
    pluginId: manifest.pluginId,
    version: manifest.version,
    assetPath: manifest.entryPath,
  });
  const response = await fetchImpl(assetUrl);
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} loading ${manifest.entryPath}`);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  const verification = await verifyUiModuleAssetSha256(bytes, entryDescriptor.sha256);
  if (!verification.ok) {
    throw new Error(
      `SHA-256 verification failed for ${manifest.pluginId} (expected ${entryDescriptor.sha256}, got ${verification.actualSha256}).`,
    );
  }
  if (isCancelled()) return null;

  const blob = new Blob([bytes], { type: "application/javascript" });
  const objectUrl = URL.createObjectURL(blob);
  onObjectUrl(objectUrl);
  const mod = await importModuleImpl(objectUrl);
  if (isCancelled()) return null;
  return mod;
}

function mountPluginModule(params: {
  readonly mod: UiModuleClientExport;
  readonly container: HTMLDivElement;
  readonly manifest: UiModuleManifest;
  readonly basePath: string;
  readonly surface: UiModuleSurface;
  readonly locale: string;
  readonly theme: "light" | "dark";
  readonly apiVersion: string;
  readonly onInvokeRpc: ((method: string, payload?: unknown) => Promise<unknown>) | undefined;
}): (() => void) | undefined {
  const { mod, container, manifest, basePath, surface, locale, theme, apiVersion, onInvokeRpc } =
    params;
  if (typeof mod.mount !== "function") {
    throw new Error(`Plugin UI module "${manifest.pluginId}" must export mount().`);
  }
  const cleanup = mod.mount(container, {
    pluginId: manifest.pluginId,
    version: manifest.version,
    host: {
      surface,
      locale,
      theme,
      apiVersion,
    },
    invokeRpc: async (method, payload) => {
      if (!onInvokeRpc) {
        throw new Error("Plugin RPC invoker is unavailable.");
      }
      return onInvokeRpc(method, payload);
    },
    resolveAssetUrl: (relativePath) =>
      buildPluginClientAssetUrl({
        basePath,
        pluginId: manifest.pluginId,
        version: manifest.version,
        assetPath: relativePath,
      }),
  });
  return typeof cleanup === "function" ? cleanup : undefined;
}

function FirstPartyPluginModuleInner({
  manifest,
  basePath = "",
  surface = "desktop-web",
  theme = "dark",
  locale = "en",
  apiVersion = "1.0.0",
  fetchImpl = globalThis.fetch,
  importModuleImpl = defaultImportBlobModule,
  onInvokeRpc,
  className,
}: PluginModuleHostProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [state, setState] = useState<ModuleLoadState>({ phase: "loading" });

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- loads, verifies, and mounts an imperative external ESM module into the host DOM container and cleans up its blob URL on unmount
  useEffect(() => {
    let cancelled = false;
    let disposeMounted: (() => void) | undefined;
    let objectUrl: string | undefined;

    const loadAndMount = async () => {
      try {
        setState({ phase: "loading" });
        const mod = await loadVerifiedPluginModule({
          manifest,
          basePath,
          fetchImpl,
          importModuleImpl,
          isCancelled: () => cancelled,
          onObjectUrl: (url) => {
            objectUrl = url;
          },
        });
        if (!mod || cancelled) return;

        const container = containerRef.current;
        if (!container) return;
        disposeMounted = mountPluginModule({
          mod,
          container,
          manifest,
          basePath,
          surface,
          locale,
          theme,
          apiVersion,
          onInvokeRpc,
        });
        if (!cancelled) {
          setState({ phase: "mounted" });
        }
      } catch (cause) {
        if (!cancelled) {
          setState({
            phase: "error",
            message: cause instanceof Error ? cause.message : String(cause),
          });
        }
      }
    };

    void loadAndMount();

    return () => {
      cancelled = true;
      try {
        disposeMounted?.();
      } catch {
        // Ignore cleanup errors during unmount.
      }
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [
    basePath,
    manifest,
    surface,
    theme,
    locale,
    apiVersion,
    fetchImpl,
    importModuleImpl,
    onInvokeRpc,
  ]);

  return (
    <div
      data-cobyte-plugin-module={manifest.pluginId}
      data-cobyte-plugin-module-state={state.phase}
      className={className}
    >
      {state.phase === "error" ? (
        <div
          data-cobyte-plugin-module-error={manifest.pluginId}
          className="rounded-md border border-error/40 bg-error-surface/40 p-3 text-xs text-error"
        >
          {state.message}
        </div>
      ) : null}
      <div ref={containerRef} />
    </div>
  );
}

/**
 * Lazy-loading host for verified plugin UI modules:
 * - First-party (`builtin` / `official`) ESM modules are SHA-256 verified before execution
 *   and isolated inside a React ErrorBoundary.
 * - Untrusted/community modules are strictly routed into `PluginSandboxFrame` (opaque origin).
 */
export function PluginModuleHost(props: PluginModuleHostProps) {
  if (!isTrustedFirstPartyUiModule(props.manifest.trust)) {
    const html =
      props.sandboxHtml ??
      `<div style="font-family:system-ui;font-size:12px;padding:8px">Sandboxed plugin UI (${props.manifest.pluginId}@${props.manifest.version})</div>`;
    return (
      <PluginSandboxFrame
        pluginId={props.manifest.pluginId}
        title={props.title}
        html={html}
        onMessage={props.onSandboxMessage}
        className={props.className}
      />
    );
  }

  return (
    <PluginModuleErrorBoundary pluginId={props.manifest.pluginId}>
      <FirstPartyPluginModuleInner {...props} />
    </PluginModuleErrorBoundary>
  );
}
