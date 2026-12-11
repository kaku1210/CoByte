# CoByte V2 Client/Server Physical Decoupling & Standalone Server Lifecycle

> Architecture decision & desktop shell evaluation: [shell-and-decoupling-decision.md](./shell-and-decoupling-decision.md) ([中文版](./shell-and-decoupling-decision.zh-CN.md))

## Why

On `feat/web-ui-v2-reboot`, the clean-slate Web UI V2 (`apps/web/src/v2/*`, ~10 files) still lives inside the legacy 355k-LOC `apps/web` package and is bundled together with `apps/server` inside the ~143 MB Electron desktop installer (`apps/desktop`). This creates three structural bottlenecks:

1. **Bundle & Iteration Weight**: Changing either V2 UI or server logic requires building and reinstalling a monolithic desktop bundle and pulling 1,400+ legacy V1 web components into the V2 module graph.
2. **Lifecycle Coupling**: Server execution is tightly coupled to desktop window hosting (`apps/desktop/src/backend/DesktopBackendManager.ts`), preventing zero-footprint remote-only clients and interrupting running agents when restarting or upgrading the client.
3. **Desktop Shell Lock-In**: Because V2 UI and local server discovery are not isolated behind a thin `HostBridge` contract, evaluating or adopting a lightweight cross-platform shell (such as Tauri 2 or a minimal tray daemon + browser `--app`) remains blocked by legacy Electron internals.

## Compatibility Matrix (Hard Boundary)

Zero extra compatibility work is spent on legacy V1 clients:

| Client                                                       | Target Server                             | Requirement                                                                                                                               |
| :----------------------------------------------------------- | :---------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------- |
| **Legacy V1 Client** (`apps/web` + `apps/desktop`)           | Legacy V1 Server                          | Frozen as-is; no new compatibility code added.                                                                                            |
| **New V2 Client** (`apps/web-v2` + future lightweight shell) | **Legacy V1 Server**                      | **Supported (existing)** via standard V1 HTTP/WS RPC and optional-field fallback on `/.well-known/cobyte/environment`.                    |
| **New V2 Client** (`apps/web-v2` + future lightweight shell) | **New Standalone Server** (`apps/server`) | **Supported (this change)** with local runtime discovery, attach-or-launch lifecycle, protocol version negotiation, and remote-only mode. |

## Scope (Phases 1–3)

This change delivers Phases 1–3 directly on `feat/web-ui-v2-reboot` while keeping Phase 4 (lightweight desktop shell implementation) explicitly deferred behind a clean `HostBridge` interface:

1. **Phase 1 — Standalone Server Discovery & Lifecycle Protocol (`apps/server`, `packages/contracts`)**:
   - Standardize `~/.cobyte/userdata/server-runtime.json` runtime discovery metadata alongside existing state-directory ownership locks (`SERVER_EXIT_CODE_STATE_DIR_OWNED`).
   - Extend `ExecutionEnvironmentDescriptor` (`/.well-known/cobyte/environment`) with optional standalone lifecycle & compatibility metadata so V2 clients auto-detect legacy vs. standalone servers with zero V1 wire breakage.
   - Polish standalone background server UX (`cobyte start --daemon` / `status` / `stop` / `restart`, building on existing `serviceLauncher.ts` and `cli/service.ts`) and fix residual legacy binary naming (`"t3"` → `"cobyte"` in `apps/server/src/serviceLauncher.ts`).
2. **Phase 2 — Physical Extraction of `apps/web-v2`**:
   - Extract `apps/web/src/v2/*` into an independent workspace package `apps/web-v2` (`@cobyte/web-v2`) with its own Vite config, i18n bundle, and tests.
   - Lift the minimal shared connection/state hooks needed by V2 into `@cobyte/client-runtime` (or a thin V2 runtime adapter) so `apps/web-v2` has **zero imports from legacy `apps/web`** and **zero direct Electron dependencies**.
   - Define a minimal `V2HostBridge` interface for host-provided capabilities (window controls, native theme sync, optional local server attach/launch/stop).
3. **Phase 3 — V2 Client Server Connection Modes (Attach / On-Demand Local / Remote-Only)**:
   - Implement the 3-mode connection flow in `apps/web-v2`:
     1. **Attach existing local background server** (default when `server-runtime.json` / loopback probe is live);
     2. **Optional on-demand local server launch** (via `V2HostBridge`, with a user preference to keep the server running in the background after closing the client);
     3. **Remote-only mode** (connect directly to LAN / Tailscale / VPS / WSL servers without spawning any local server process).
   - Surface clear server runtime status (`Standalone Daemon` / `Client-Managed` / `Legacy V1 Server` / `Remote`) and version mismatch guidance in the V2 connection surface.

## Non-Goals (Deferred to Phase 4)

- Rewriting `apps/server` (~340k LOC TypeScript/Effect + JS/TS plugin ecosystem) in Rust or `scriptc`.
- Implementing the Phase 4 lightweight desktop shell (Tauri 2 vs. minimal tray daemon + Chromium `--app`) — only the `V2HostBridge` contract is frozen here.
- Modifying or migrating legacy V1 `apps/web` or V1 `apps/desktop` flows.
