# Architecture Decision Record: Client/Server Decoupling & Desktop Shell Evaluation

> Companion Chinese version: [shell-and-decoupling-decision.zh-CN.md](./shell-and-decoupling-decision.zh-CN.md) · Related specs: [proposal.md](./proposal.md) · [design.md](./design.md) · [tasks.md](./tasks.md)

## 1. Context & Trigger

This record captures the architectural investigation, candidate comparisons, empirical PoC measurements, and execution decisions made on `feat/web-ui-v2-reboot` for eliminating Electron bloat and decoupling CoByte's Client and Server lifecycles.

### 1.1 Case Study: N3 Code (`jasonkneen/n3code`) & Vercel `scriptc`

We audited `jasonkneen/n3code` directly from source and GitHub Releases to separate social-media framing from engineering reality:

- **Actual Desktop Shell**: A ~165 KB handwritten Objective-C Cocoa + `WKWebView` macOS-only binary (`apps/desktop/macos/main.m`) replacing Electron.
- **Actual Role of `scriptc`**: Vercel Labs' experimental TS-to-native compiler (`--node-islands=off`) compiles only a tiny (<5 KB) synchronous state helper (`apps/desktop/core/src/index.ts`) linked via C ABI (`core.host.lib.a`). It does **not** compile the UI or the Effect/Node server.
- **Actual Server Runtime (`n3-server`)**: A thin native bootstrapper that `dlopen`s a bundled `libnode.137.dylib` to execute the untouched JS server (`apps/server/dist/*.mjs`).
- **Real Bundle Size vs. Marketing Number**:
  - The advertised `2.4 MB` figure measures only the bare macOS shell binary without the bundled server/Node runtime.
  - The actual standalone release asset (`N3Code-...-darwin-arm64.dmg`) is **142.13 MB** (`122.61 MB` zip) — virtually identical to CoByte's current **~143 MB** Windows x64 Electron NSIS installer (`release/CoByte-*-x64.exe`).
- **Engineering Takeaway**: Do **not** adopt `scriptc` or handwritten per-OS Objective-C/Win32 shells. The genuine wins come from **(1) removing bundled Chromium** and **(2) physically decoupling Client and Server lifecycles & distribution**.

---

## 2. CoByte Codebase Audit & Rewrite ROI

Non-test TypeScript source audit of `E:\CoByte` on `feat/web-ui-v2-reboot`:

| Layer                         | Files | Non-Test LOC | Role                                                                                                                    | Rewrite Verdict                                                                                                                                                                                                                                                            |
| :---------------------------- | ----: | -----------: | :---------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/server/src`             |   900 |     ~339,753 | Effect event-sourced orchestration, multi-provider adapters, MCP dynamic bridge, plugin microkernel, SQLite projections | **Do NOT rewrite in Rust.** Latency is LLM/subprocess-bound; rewriting breaks JS/TS plugin ecosystem, `@anthropic-ai/claude-agent-sdk`, and upstream idea-sync. Keep **surgical Rust** for hot spots (`@ff-labs/fff-node`, `@napi-rs/keyring`, `native/resource-monitor`). |
| `apps/web/src`                | 1,439 |     ~354,860 | Legacy V1 React SPA (currently also hosting ~10 clean V2 files under `src/v2/`)                                         | **Do NOT rewrite UI into Rust GUI.** Instead, **extract `src/v2/` into an independent `apps/web-v2` package** now while only ~10 files exist.                                                                                                                              |
| `apps/desktop/src`            |   188 |      ~53,472 | Legacy Electron host shell (process supervision, WSL/SSH/Relay, `WebContentsView`, updater)                             | **Freeze legacy V1 shell; replace in Phase 4** with a thin shell behind `V2HostBridge` after decoupling server management.                                                                                                                                                 |
| `packages/client-runtime/src` |   258 |      ~60,153 | Cross-surface connection, sync, and domain state                                                                        | **Reuse directly** in `apps/web-v2`.                                                                                                                                                                                                                                       |
| `packages/contracts/src`      |    96 |      ~31,662 | Wire schemas & RPC contracts                                                                                            | **Reuse directly**; extend with optional fields only.                                                                                                                                                                                                                      |
| `packages/plugin-kernel/src`  |    18 |       ~5,704 | Plugin microkernel                                                                                                      | **Reuse directly** in standalone server.                                                                                                                                                                                                                                   |

### Why Both Server Decoupling AND V2 Client Extraction Are Required Now

1. **Server Decoupling (Not Rewrite)**: `apps/server` already includes `build:exe` (Node SEA), `__service-launcher` (`serviceLauncher.ts`), `cli/service.ts` (`install/update/restart/status`), and `SERVER_EXIT_CODE_STATE_DIR_OWNED` lock protection. Turning it into an independent background daemon (attach existing / optional on-demand local launch / pure remote mode) eliminates carrying 1,390+ lines of `DesktopBackendManager.ts` process-supervision baggage into the new client and unlocks 3–8 MB incremental updates plus uninterrupted background agents.
2. **Physical Split of `apps/web-v2`**: Currently `apps/web/src/v2/*` is mounted under legacy `apps/web/src/routes/__root.tsx`, dragging 1,400+ V1 files into builds. Only 4 lightweight legacy imports remain (`~/state/environments`, `~/state/entities`, `~/connection/onboarding`, `~/components/settings/ConnectionsSettings.logic`). Splitting now preserves a clean-slate V2 client with zero legacy debt.

---

## 3. Desktop Shell Candidate Comparison (Windows + macOS Parallel Maintenance)

We evaluated 5 shell candidates specifically against CoByte V2's requirements: **Windows + macOS single-codebase maintenance**, **minimal footprint & instant startup**, **native Win11 Mica / macOS `under-window` Vibrancy + frameless titlebar**, and **high-refresh (144Hz/240Hz) smoothness**.

| Candidate                                                                | Win + macOS Parallelism                                          | Client Shell Size       | Idle RAM                                              | Cold Start                    | V2 Native Optical Material (Mica + Vibrancy + Frameless)                              | Key Strengths                                                                                                                                     | Key Drawbacks / Risks                                                                                                                                                                                                                  |
| :----------------------------------------------------------------------- | :--------------------------------------------------------------- | :---------------------- | :---------------------------------------------------- | :---------------------------- | :------------------------------------------------------------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. Tauri 2** (Rust + WebView2 / WKWebView)                             | **High** (1 Rust crate + unified plugins & CI)                   | **~3–15 MB**            | **~60–150 MB**                                        | **0.2–0.8s**                  | **Full native support** (`window-vibrancy` / DWM Mica + macOS `NSVisualEffectView`)   | Standalone native `.exe`/`.app`; isolated from browser extensions & shortcut hijacking; native file paths, Keyring, tray, global hotkeys, updater | Two web engines (Win=Chromium WebView2, Mac=Safari WKWebView) require macOS CSS/IME checks; macOS WKWebView lacks native CDP (AI browser preview should use server-side CDP to local Chrome/Edge)                                      |
| **2. Minimal Tray Daemon (Rust/Go) + Chrome/Edge `--app` / PWA**         | **Highest** (zero WebView code; identical Chromium on both OSes) | **~3–6 MB** (UI = 0 MB) | ~80–150 MB shared (or 300–500 MB if isolated profile) | 0.1–0.3s warm / 0.8–1.5s cold | **Not supported** (forced 32–40px browser titlebar; no OS Mica or macOS translucency) | Lowest maintenance; 100% Chromium parity; zero WebKit bugs                                                                                        | Breaks V2 frameless glass aesthetics; browser extension injection breaks styling/shortcuts; `Ctrl+W`/`Cmd+Q` kills app or all browser tabs; browser sandbox hides real disk paths on drag-and-drop; depends on user having Chrome/Edge |
| **3. Thin Electron Shell** (Server decoupled)                            | **High** (identical Chromium)                                    | **~90–110 MB**          | **~250–350 MB**                                       | 1.5–3s                        | **Full support**                                                                      | 100% deterministic rendering; full `WebContentsView` + CDP control                                                                                | Still heavy in disk, RAM, cold start, and packaging hygiene (asar / V8 cache / Defender locks)                                                                                                                                         |
| **4. Handwritten Native Shells** (ObjC Cocoa + Win32 C++, N3 Code style) | **Poor** (two separate codebases & languages)                    | **~3–8 MB**             | **~60–150 MB**                                        | 0.2–0.6s                      | Full support (implemented twice)                                                      | Maximum OS control                                                                                                                                | Doubles native maintenance burden; unsuitable for Win + macOS parallel delivery                                                                                                                                                        |
| **5. Full Rust Native GUI** (GPUI / Iced / egui)                         | Medium                                                           | ~10–25 MB               | ~40–100 MB                                            | <0.2s                         | Custom                                                                                | Extreme native speed                                                                                                                              | Discards `apps/web-v2`, web/mobile remote sharing, and `@cobyte/plugin-ui-renderer` ecosystem                                                                                                                                          |

### 3.1 Empirical Local PoC Validation (Tauri 2 on Windows 11 x64)

To verify that Tauri 2 delivers a true native desktop experience (not a browser-hosted HTML tab), we built a standalone zero-server PoC (`cobyte-tauri2-demo.exe`) with Rust `1.99.1` + `tauri 2.13.0` + `window-vibrancy 0.6` on Windows 11 x64 (WebView2 `158.0.4370.61`):

- **Standalone release binary size**: **`3.18 MB`** (single self-contained stripped `.exe` with embedded V2 HTML/CSS/JS + icons, zero installer/external files).
- **Verified native capabilities**: Frameless custom glass window controls, draggable titlebar (`data-tauri-drag-region`), zero browser chrome/extensions, real-time OS DWM material switching (`Windows 11 DWM Mica Dark` / `Mica Light` / `Native Acrylic`), `Ctrl+B` exclusive shortcut handling, and Rust IPC metrics (`PID`, `.exe` size, cold-start ms, live FPS).

---

## 4. Why Mainstream Desktop Apps Still Use Electron vs. Why CoByte V2 Fits Tauri 2

### Why VS Code, Cursor, Slack, Discord, Notion, Figma, and Obsidian Use Electron

1. **Historical Timing**: Most launched between 2014–2020 when Electron was the only viable cross-platform option; Tauri 2.0 did not ship until late 2024. Existing multi-million-LOC codebases and plugin ecosystems cannot economically migrate.
2. **Deterministic Single-Engine QA**: Bundling one pinned Chromium eliminates cross-engine bugs across Windows, older macOS Safari WebKit versions, and Linux WebKitGTK — saving massive enterprise QA/support cost.
3. **In-Process Node.js Plugin Ecosystems**: IDEs and note apps run thousands of third-party JS/TS plugins directly inside Electron's bundled Node runtime.
4. **Deep Browser Kernel Hooks**: Custom WebRTC codecs (Discord), heavy WebGL consistency (Figma), and arbitrary embedded third-party webviews with full CDP/CORS/preload control (`WebContentsView`) are restricted or unavailable in Apple's `WKWebView`.
5. **Single JS/TS Hiring Pool**: Full-stack TypeScript teams avoid maintaining a Rust systems layer.
6. **Risk Asymmetry**: Shipping 150 MB extra rarely loses commercial users on 16–64 GB machines, whereas OS WebView regressions cause immediate support incidents.

### Why CoByte V2 Changes the Equation

1. **C/S Decoupling Eliminates Tauri's Biggest Weakness**: Because `apps/server` runs independently as a standalone Node/SEA process, the desktop shell needs **zero embedded Node.js** — Tauri 2 stays a 500–1,500 LOC Rust window container while preserving 100% of CoByte's TypeScript server and plugin microkernel.
2. **Clean-Slate `apps/web-v2`**: Unlike migrating 355k LOC of legacy UI, a greenfield V2 client easily avoids WebKit edge cases from day one.
3. **Modern OS WebViews**: Windows 11 ships Evergreen Chromium WebView2 by default, and modern macOS WKWebView supports CSS Container Queries, `backdrop-filter`, and modern JS.
4. **Zero Lock-In via `V2HostBridge`**: Phases 1–3 build `apps/web-v2` against an abstract `V2HostBridge` with a default Web/PWA implementation. Users get browser/`--app` mode for free on day one of Phase 3, and Phase 4 can wrap the exact same `apps/web-v2` inside **Tauri 2** (leading candidate) with zero UI rewrite.

---

## 5. Agreed Decisions & Execution Order

1. **Branch Strategy**: Execute directly on `feat/web-ui-v2-reboot` (no separate architecture branch; legacy `apps/web` and `apps/desktop` remain frozen untouched).
2. **Compatibility Boundary**:
   - Legacy V1 Client → frozen (no extra compatibility code).
   - New V2 Client → supports **Legacy V1 Server** (already working) AND **New Standalone Server** (Phases 1–3).
3. **Phased Delivery**:
   - **Phase 1**: Standalone `apps/server` discovery (`~/.cobyte/userdata/server-runtime.json`, zero plaintext secrets), optional capability fields on `ExecutionEnvironmentDescriptor`, daemon CLI polish, and legacy `"t3"` filename cleanup in `serviceLauncher.ts`.
   - **Phase 2**: Physical extraction of `apps/web/src/v2/*` into independent `@cobyte/web-v2` (`apps/web-v2`) with `V2HostBridge` and zero imports from legacy `apps/web`.
   - **Phase 3**: V2 client 3-mode server connector (**Attach Existing Local Daemon** / **Optional On-Demand Local Launch with Keep-Alive** / **Remote-Only Zero-Local-Process**).
   - **Phase 4 (Deferred until Phases 1–3 land)**: Lightweight native desktop shell (**Tauri 2** as primary candidate; browser/`--app` remains available natively via `apps/web-v2`).

---

## 6. Cross-Device Handoff: Verified Codebase Map, PoC Recipe & Open Questions

This section allows continuing analysis or implementation immediately on any other device without needing the original chat transcript.

### 6.1 Verified CoByte File Map (as of `feat/web-ui-v2-reboot` @ `6d6189a2`)

- **Server standalone foundations (already in repo)**:
  - `apps/server/package.json` — defines `bin.cobyte = "./dist/bin.mjs"`, `build:exe` (`node scripts/cli.ts build-exe`), Node `>=22.16`, key deps (`@anthropic-ai/claude-agent-sdk`, `@cobyte/plugin-kernel`, `playwright-core`, `effect`, `node-pty`, `sharp`, `@ff-labs/fff-node`, `@napi-rs/keyring`).
  - `apps/server/src/bin.ts` — already supports `NodeSea.isSea()`, `__service-launcher`, and `__process-launcher`.
  - `apps/server/src/binCli.ts` — already exposes `start`, `serve`, `up`, `status`, `service`, `update`, `install`, `uninstall`, `pair`, `auth`, `doctor`.
  - `apps/server/src/cli/service.ts` — subcommands `install`, `update`, `restart`, `uninstall`, `status`, `protect`.
  - `apps/server/src/serviceLauncher.ts` (1,670 lines) — versioned service launcher with selection/serving locks and `STATE_DIR_OWNED_EXIT_CODE = 78`. **Known cleanup item**: line 80 still uses `process.platform === "win32" ? "cobyte.exe" : "t3"` (change `"t3"` to `"cobyte"` in Phase 1).
- **Wire contracts**:
  - `packages/contracts/src/environment.ts` (lines 237–247) — `ExecutionEnvironmentDescriptor` already carries `environmentId`, `label`, `platform`, `serverVersion`, `orchestrationProtocolVersion` (optional Int), `databaseMigration` (optional Int), and `capabilities` (`// cobyte-seam:capability-plugins`). Add optional `runtimeMode` and `minV2ClientVersion` here so Legacy V1 servers remain 100% compatible.
- **V2 UI current footprint & exact couplings to sever in Phase 2**:
  - Current V2 source directory (`apps/web/src/v2/`): `shell/V2RootApp.tsx`, `shell/V2RootApp.browser.test.tsx`, `composer/V2Composer.tsx`, `directory/V2DirectoryPane.tsx`, `session/V2MessageStream.tsx`, `session/V2SessionHeader.tsx`, `data/useV2WorkspaceData.ts`, `data/showcaseData.ts`, `state/appearanceStore.ts`, `state/popoverStore.ts`, `styles/v2.css`.
  - Mounted currently inside legacy `apps/web/src/routes/__root.tsx`.
  - Exact legacy imports to extract/replace via `@cobyte/client-runtime`:
    1. `~/state/environments` (`useEnvironments`)
    2. `~/state/entities` (`useProjects`, `useVisibleThreadShells`, `useThreadVisibleTurnItems`)
    3. `~/connection/onboarding` (`connectPairing`) + `~/state/use-atom-command`
    4. `~/components/settings/ConnectionsSettings.logic` (`parsePairingUrlFields`)
    5. `~/env` (`isElectron`) → replace with `V2HostBridge`.
  - Workspace registration: `pnpm-workspace.yaml` already globs `apps/*`, so adding `apps/web-v2` registers `@cobyte/web-v2` automatically.
- **Legacy Electron desktop footprint (frozen reference)**:
  - `apps/desktop/src/` spans 18 directories (`app`, `backend`, `electron`, `i18n`, `ipc`, `permissions`, `plugins`, `preview`, `relay`, `settings`, `shell`, `snapShot`, `ssh`, `telemetry`, `updates`, `window`, `wsl`), including `backend/DesktopBackendManager.ts` (1,390 lines, `BACKEND_READINESS_PATH = "/.well-known/cobyte/environment"`).
  - Current Windows NSIS installer in `release/`: `~143.16 MB`.

### 6.2 Reproducible Tauri 2 PoC Configuration (Tested Locally -> `3.18 MB`)

Reference configuration verified on Windows 11 x64 (`rustc 1.99.1`, `tauri 2.13.0`, `window-vibrancy 0.6`, Edge WebView2 `158.0.4370.61`; local untracked scratch copy was placed under `.cobyte/tauri2-demo/`):

- `Cargo.toml`: `tauri = "2"`, `window-vibrancy = "0.6"`, `serde`, `serde_json`, `[build-dependencies] tauri-build = "2"`, release profile `lto = true`, `opt-level = "s"`, `strip = true`, `codegen-units = 1`, `panic = "abort"`.
- `tauri.conf.json`: `app.withGlobalTauri = true`, single window with `decorations = false`, `transparent = true`, `shadow = true`, `build.frontendDist = "./dist"`.
- Native materials:
  - Windows 11: `window_vibrancy::apply_mica(&window, Some(true | false))` + `apply_acrylic` fallback.
  - macOS: `window_vibrancy::apply_vibrancy(&window, NSVisualEffectMaterial::UnderWindowBackground, None, Some(14.0))`.
- Build tip for restricted/China networks: configure `.cargo/config.toml` with `[source.crates-io] replace-with = "rsproxy-sparse"` and `registry = "sparse+https://rsproxy.cn/index/"`.

### 6.3 Open Decisions for Next Device / Future Sessions

1. **macOS WKWebView Visual Verification (Before Locking Phase 4)**: Test `apps/web-v2` optical glass tiers (`obsidian-aurora`, `daylight-ice`, `T0/T1/T2`, IME input, container queries) in macOS Safari / WKWebView to quantify real WebKit divergence.
2. **Browser Preview Automation Architecture**: Decide whether Phase 4 Tauri 2 delegates AI browser preview automation (`official.preview` / `playwright-core`) strictly to local Chrome/Edge via CDP on the server side, or also embeds a lightweight non-CDP child WebView for visual-only inspection.
3. **Standalone Server Distribution Mode**: Decide default install UX for `cobyte-server` alongside the ~10 MB client shell — (a) reuse system Node `>=22` (`~10–15 MB` server bundle, smallest), (b) on-demand download of Node SEA single executable to `~/.cobyte/bin/` (`~45–60 MB`, zero Node prerequisite), or (c) both with auto-detection.
4. **Phase 1 Go-Ahead**: Confirm when ready to execute `tasks.md` items `1.1–1.5` directly on `feat/web-ui-v2-reboot`.
