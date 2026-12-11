# Design: CoByte V2 Client/Server Physical Decoupling

> Full candidate trade-off record & Tauri 2 PoC benchmark: [shell-and-decoupling-decision.md](./shell-and-decoupling-decision.md) ([中文版](./shell-and-decoupling-decision.zh-CN.md))

## 1. Target Topology

```text
+----------------------------------------------------------------------+
|  Client Surface (Independent Package: apps/web-v2)                   |
|  - Pure V2 React + Vite SPA, zero imports from legacy apps/web       |
|  - Consumes @cobyte/contracts + @cobyte/client-runtime               |
|  - Optional V2HostBridge (Browser/PWA fallback OR Phase 4 Shell)     |
+----------------------------------+-----------------------------------+
                                   | HTTP / WS RPC + /.well-known probe
                                   v
+----------------------------------------------------------------------+
|  Independent Server (apps/server — cobyte CLI / Node SEA / Daemon)   |
|  - Runs standalone in background (`cobyte service` / `--daemon`)     |
|  - Or launched on-demand by a local client (optional keep-alive)     |
|  - Or omitted entirely when client operates in remote-only mode      |
|  - Owns ~/.cobyte/userdata (statev2.sqlite, plugins.yml, runtime.json)|
+----------------------------------------------------------------------+
```

## 2. Phase 1: Standalone Server Discovery & Protocol Handshake

### 2.1 Runtime Discovery File (`~/.cobyte/userdata/server-runtime.json`)

When `apps/server` starts listening on a local interface, it atomically writes (write-temp + rename) a lightweight discovery record under the active state directory (`~/.cobyte/userdata/server-runtime.json`, never touching legacy paths) and removes it on clean shutdown:

```ts
export const ServerRuntimeRecord = Schema.Struct({
  version: Schema.Literal(1),
  pid: Schema.Int,
  environmentId: EnvironmentId,
  host: TrimmedNonEmptyString,
  port: Schema.Int,
  httpOrigin: TrimmedNonEmptyString,
  serverVersion: TrimmedNonEmptyString,
  orchestrationProtocolVersion: Schema.Int,
  launchMode: Schema.Literals(["standalone", "service", "client-managed"]),
  startedAt: TrimmedNonEmptyString,
});
```

- **Stale-file safety**: Any reader (CLI or client `V2HostBridge`) MUST validate liveness by probing `GET <httpOrigin>/.well-known/cobyte/environment` and matching `environmentId` (never trusting PID alone).
- **Single-owner safety**: Retains existing `SERVER_EXIT_CODE_STATE_DIR_OWNED` (exit code 78) and SQLite/service locks so launching a second local server against the same `~/.cobyte/userdata` fails cleanly and points the caller to the existing owner.
- **No plaintext secrets**: `server-runtime.json` NEVER stores auth tokens or credentials. Loopback auth continues using CoByte's existing pairing/session/cookie flow.

### 2.2 Backward-Compatible Capability Probe (`ExecutionEnvironmentDescriptor`)

In `packages/contracts/src/environment.ts`, `ExecutionEnvironmentDescriptor` already exposes `serverVersion`, `orchestrationProtocolVersion`, `databaseMigration`, and `capabilities`. We add strictly **optional** fields so legacy V1 servers remain 100% parseable without changes:

```ts
runtimeMode: Schema.optionalKey(Schema.Literals(["standalone", "service", "desktop-managed"])),
minV2ClientVersion: Schema.optionalKey(TrimmedNonEmptyString),
```

Detection rule in `apps/web-v2`:

- `runtimeMode === undefined` → **Legacy V1 Server** (all core chat/thread/project/approval features work; standalone lifecycle controls like "Restart Daemon" are hidden).
- `runtimeMode === "standalone" | "service" | "desktop-managed"` → **New Decoupled Server** (full lifecycle badge + version mismatch banner when `minV2ClientVersion` exceeds client version).

### 2.3 Standalone CLI & Residual Cleanup

- Leverage existing `apps/server/src/cli/service.ts` (`install`, `update`, `restart`, `uninstall`, `status`) and `apps/server/src/cli/server.ts` (`start`, `serve`) to provide a clean background daemon flow (`cobyte start --daemon` / `cobyte stop` / `cobyte status --json`) for both Windows and macOS.
- Clean up legacy binary naming in `apps/server/src/serviceLauncher.ts` (line 80 currently resolves non-Windows executable name as `"t3"` instead of `"cobyte"`).

## 3. Phase 2: Physical Split of `apps/web-v2`

### 3.1 Workspace Package Boundary

Create `apps/web-v2` (`"name": "@cobyte/web-v2"`, matched automatically by `pnpm-workspace.yaml`'s `apps/*` glob):

- **Owned by `apps/web-v2`**:
  - V2 UI modules migrated from `apps/web/src/v2/*` (`shell`, `directory`, `session`, `composer`, `state`, `styles`, `data`).
  - Minimal Vite entry (`index.html`, `src/main.tsx`, `vite.config.ts` with single-origin `/api`, `/ws`, `/oauth`, `/.well-known` dev proxy to `COBYTE_PORT` / `3773`).
  - V2-only i18n catalog and browser tests (`V2RootApp.browser.test.tsx`).
- **Dependency Guardrails**:
  - `apps/web-v2` MAY import `@cobyte/contracts`, `@cobyte/shared/*`, `@cobyte/client-runtime/*`, `@cobyte/plugin-ui-renderer`.
  - `apps/web-v2` MUST NOT import from `apps/web` or `apps/desktop`.
  - Legacy `apps/web` and `apps/desktop` remain untouched except removing any temporary V2 route hook if desired once `apps/web-v2` is verified standalone.

### 3.2 Extracting Thin Shared Connection Hooks

Audit of current `apps/web/src/v2/*` imports shows only 4 legacy `apps/web` coupling points:

1. `~/state/environments` (`useEnvironments`)
2. `~/state/entities` (`useProjects`, `useVisibleThreadShells`, `useThreadVisibleTurnItems`)
3. `~/connection/onboarding` (`connectPairing`) & `~/state/use-atom-command`
4. `~/components/settings/ConnectionsSettings.logic` (`parsePairingUrlFields`)

All underlying transport/store primitives already live in `packages/client-runtime`. Moving the pure parsing helper and connection/entity React hook glue into a clean shared subpath (e.g., `@cobyte/client-runtime/react` or a slim `apps/web-v2/src/runtime/` adapter directly binding `@cobyte/client-runtime`) completely severs V2 from the 355k-LOC V1 web app.

### 3.3 `V2HostBridge` Interface (Shell-Agnostic Contract for Phase 4)

All native/host interactions inside `apps/web-v2` go through one optional interface injected on `window.__COBYTE_HOST__` (with a built-in pure Web/PWA no-op default when opened in a browser):

```ts
export interface V2HostBridge {
  readonly kind: "web" | "tauri" | "electron" | "daemon-app";
  readonly platform: "win32" | "darwin" | "linux" | "web";
  readonly window?: {
    minimize(): Promise<void>;
    toggleMaximize(): Promise<void>;
    close(): Promise<void>;
    isMaximized(): Promise<boolean>;
    onMaximizedChange?(cb: (maximized: boolean) => void): () => void;
    safeAreaInsets(): { topLeft: number; topRight: number };
  };
  readonly localServer?: {
    discover(): Promise<LocalServerDiscoveryResult>;
    start(options: { keepAliveOnClientExit: boolean }): Promise<LocalServerDiscoveryResult>;
    stop(): Promise<void>;
    restart(): Promise<LocalServerDiscoveryResult>;
  };
  readonly theme?: {
    getSystemColorScheme(): "light" | "dark";
    onSystemColorSchemeChange(cb: (scheme: "light" | "dark") => void): () => void;
  };
}
```

This decouples V2 UI development from Phase 4 desktop shell selection: `apps/web-v2` works identically in a regular browser/PWA today and drops into any Phase 4 shell later with zero UI rewrites.

## 4. Phase 3: Client Connection & Local Server Control Flow

1. **Startup Resolution Order**:
   - Read client preference `localServerMode: "auto-attach" | "always-local" | "remote-only"` (default `"auto-attach"`).
   - If `"remote-only"`: skip local probe completely and connect straight to saved remote environment(s).
   - If `"auto-attach"` or `"always-local"`:
     1. Probe existing local server (via `V2HostBridge.localServer.discover()` or same-origin `/.well-known/cobyte/environment`).
     2. If live → attach immediately and display badge (`Local Daemon` or `Legacy V1 Server`).
     3. If not live → show non-blocking connect banner with 1-click **[Start Local Server]** (when `V2HostBridge.localServer` is present) or **[Connect Remote / Pair]** (works in pure browser too), plus toggle **"Keep local server running after closing window"**.
2. **Version Mismatch Handling**:
   - If descriptor `minV2ClientVersion` > client version (or client minimum > `serverVersion`), surface an inline non-blocking warning in the connection popover with explicit upgrade instructions rather than silently breaking RPC calls.

## 5. Phase 4 Shell Evaluation Reference (Windows + macOS Parallel Maintenance)

Deferred until Phases 1–3 prove out, summarized here so `V2HostBridge` remains compatible with all finalists:

| Option                                           | Win + macOS Single Codebase               | Bundle Size (Client Shell) | Idle RAM          | V2 Optical Material (Win11 Mica + macOS Vibrancy + Custom Titlebar)                                | Main Trade-off                                                                                                       |
| :----------------------------------------------- | :---------------------------------------- | :------------------------- | :---------------- | :------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------- |
| **Tauri 2** (Rust + WebView2 / WKWebView)        | **High** (1 Rust crate + unified plugins) | **~8–15 MB**               | **~80–150 MB**    | **Full support** (`window-vibrancy` / native Mica + frameless insets)                              | Minor WebKit vs Chromium CSS checks on macOS; browser preview automation should connect to local Chrome/Edge via CDP |
| **Tray Daemon (Rust/Go) + Chrome/Edge `--app`**  | **Highest** (zero WebView code)           | **~3–5 MB**                | Shared w/ browser | **Limited** (cannot render native OS Mica / `under-window` vibrancy or custom traffic-light merge) | Sacrifices native glass window chrome for zero WebView divergence                                                    |
| **Thin Electron Shell** (Server removed)         | **High** (identical Chromium)             | **~90–110 MB**             | **~250–350 MB**   | **Full support**                                                                                   | Still carries Chromium footprint; least slimming                                                                     |
| **Handwritten ObjC + Win32 C++** (N3 Code style) | **Poor** (2 separate native apps)         | **~3–8 MB**                | **~80–150 MB**    | Full support (manual per OS)                                                                       | Double native maintenance burden                                                                                     |

## 6. Verification Gates

- `node scripts/check-seams.ts --base develop`
- `node scripts/check-zero-telemetry.ts`
- `vp run --filter @cobyte/contracts typecheck`
- `vp run --filter @cobyte/server typecheck`
- `vp run --filter @cobyte/web-v2 typecheck`
- Targeted Vitest unit/browser tests for `ServerRuntimeRecord`, `ExecutionEnvironmentDescriptor`, `apps/web-v2`, and connection mode resolution.
