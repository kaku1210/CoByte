# 14 · CoByte Modular Core, Packaging & Plugin Distribution Policy

> **Status**: Ratified Architectural Policy (2026-11-30) · **Language**: English primary ([简体中文版](./14-modular-core-and-plugin-distribution-policy.zh-CN.md))
>
> This document defines the binding product priority order, core-vs-plugin boundaries, macOS/Windows per-architecture distribution policy, plugin storage/installation/hot-reload standards, and runtime disk governance for independent **CoByte** (`kaku1210/CoByte`).

---

## 1. Engineering Priority Hierarchy

Every architectural, packaging, and feature decision in CoByte MUST obey the following strict precedence order:

1. **L1 · Security & Minimal Attack Surface**
   - Zero commercial telemetry (`check-zero-telemetry.ts`), default-loopback server binding, Egress Guard L1 + Electron proxy enforcement, human-approved high-risk actions with hash-chained audit logs, zero plaintext secrets, and minimal third-party dependencies.
   - Removing unused third-party packages and binaries is treated as a first-class security obligation ("minimal dependencies = minimal attack surface").
2. **L2 · Performance & Resource Budget (Including Disk & Package Caps)**
   - Cold startup latency, UI frame rate, memory/CPU overhead, installer size, and bounded runtime data growth under `~/.cobyte/userdata` are hard engineering constraints.
   - Runtime data MUST have explicit retention limits, rotation, and user-triggered reclaim controls.
3. **L3 · Ergonomics & Daily Comfort**
   - Predictable coding workflows, clean layouts, honest status feedback, non-disruptive hot-reload, and zero surprise regressions across Windows and macOS.
4. **L4 · Convenience & Extended Capabilities (Plugin Layer)**
   - Everything outside the minimal core lives in toggleable, independently installable/uninstallable plugins.
5. **L5 · Visual Flourish**
   - Clean, clear visual hierarchy only. Heavy decorative assets (such as 3D `.glb` device models, multi-family bundled CJK document fonts, or continuous GPU repaint animations) MUST NOT inflate the core bundle or degrade L1–L4.

---

## 2. Technology Stack & Cross-Platform Policy

- **Retained Desktop Stack**: CoByte retains **Electron + Node.js/TypeScript (Effect 4) + React/Vite** across **Windows** and **macOS**.
  - Rationale: Preserves identical Chromium security boundaries (`session.setProxy`, `sandbox: true`, `contextIsolation: true`, strict CSP) and rendering consistency on both OSes, protects mature `orchestration-v2` and provider recovery logic, and keeps plugin authoring accessible in TypeScript.
- **Independent Repository Strategy**: CoByte evolves independently and does not perform mechanical `git merge upstream`. Valuable upstream fixes are ported via content-level `idea-sync` recorded in [upstream-ledger.jsonl](./upstream-ledger.jsonl).
- **Seam Ledger Evolution**: [seam-ledger.json](../../seam-ledger.json) transitions from an upstream-merge conflict guard into a **Core-vs-Plugin architectural boundary guard**.

---

## 3. Four-Tier Capability Boundary Matrix

### 3.1 Core (Always Shipped, Cannot Be Uninstalled)

- **Security & Control Kernel**: `builtin.egress-guard`, `PluginApprovalStore`, hash-chained audit log, `SecretResolver`, `RpcAuthorization`, loopback default guard, and zero-telemetry gate.
- **Coding & Orchestration Engine**: `orchestration-v2`, SQLite persistence + checkpointing, project/worktree/workspace management, **local Git** (`git`/`vcs` diff, branch, commit), PTY terminal, and dynamic MCP bridge.
- **Built-in Providers (4 Only)**:
  - `Claude`
  - `Codex`
  - `Antigravity`
  - Generic `ACP` (`provider-acp` / `provider-acp-registry`)
- **Plugin Runtime & UI Host**: `@cobyte/plugin-kernel`, `@cobyte/plugin-sdk`, `@cobyte/plugin-ui-renderer`, `PluginInstaller`, dual-mode hot-reload, 4 dynamic extension registries, UI slots, and `PluginSandboxFrame`.
- **Runtime Storage Governance**: Configurable retention caps, log/attachment rotation, and SQLite compaction/reclaim under `~/.cobyte/userdata`.

### 3.2 Default-Bundled, Default-Enabled Official Plugins (Shipped Inside Installer)

The following **4 official plugins** are **pre-bundled inside the desktop installer** under a read-only `resources/bundled-plugins/` directory and **enabled by default (`enabled: true`)** for zero-wait, offline-capable out-of-the-box ergonomics, while strictly obeying the real plugin lifecycle (can be disabled, updated independently into `~/.cobyte/plugins/`, or overridden):

| Plugin ID             | Responsibility                            | Packaging Requirement                                                                                                                                   |
| --------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `official.scm-github` | GitHub PR/Issue/CI integration            | Pre-bundled in installer, default-enabled, toggleable                                                                                                   |
| `official.scm-gitlab` | GitLab MR/Issue/CI integration            | Pre-bundled in installer, default-enabled, toggleable                                                                                                   |
| `official.preview`    | Built-in browser preview & automation     | Pre-bundled in installer, default-enabled; MUST deduplicate `playwright-core` to a single copy (eliminate dual packaging in `app.asar` + `server.asar`) |
| `official.snapshot`   | Built-in screenshot & annotation workflow | Pre-bundled in installer, default-enabled, isolated via Desktop plugin bridge                                                                           |

### 3.3 On-Demand Downloadable Plugins (Excluded From Default Installer)

Installed only when requested by the user into `~/.cobyte/plugins/<pluginId>/<version>/`, and cleanly removable with optional data purge:

- **Non-Core Providers (7)**: `Cursor` (moves `@cursor/sdk` + native binaries out of the core bundle), `OpenCode`, `Grok`, `Kiro`, `Muse`, `Pi`, `Fx`.
- **Heavy Document & Media Extensions**: Office/PDF preview (`@betteroffice/*` WASM + CJK fonts, `pdfjs-dist`, `sql.js`), local speech-to-text (`transcribe-cpp` + Vulkan/CPU DLLs).
- **Productivity & Remote Extensions**: Heavy usage/cost estimator & `Token X-Ray`, `Bots Core` + 6 individual IM channels (`QQ Official`, `Feishu`, `DingTalk`, `Telegram`, `WeCom`, `NapCatQQ`), one-time `Legacy Workspace Importer`, and future `Remote Gateway`.

### 3.4 Physically Pruned From `cobyte-repo`

- **Legacy Mobile & Marketing Apps**: `apps/mobile` (legacy React Native app + mobile-only scripts/CI/native checks) and `apps/marketing` (website belongs in a separate repository).
  - **Mandatory Preservation Rule**: The new lightweight remote/mobile architecture documents — [10-remote-client-and-relay-architecture.md](./10-remote-client-and-relay-architecture.md) and [12-pc-and-mobile-joint-integration-plan.md](./12-pc-and-mobile-joint-integration-plan.md) — **MUST be preserved intact**. New mobile and lightweight web clients will be built separately per those specifications.
- **Commercial Cloud & Telemetry Remnants**: `@clerk/*` (`clerk-js`, `electron`, `electron-passkeys`, `react`), `@statsig/*`, `apps/server/src/cloud`, `guest`, and `feedback`.
- **Unused Third-Party Forges & Trackers**: `source-control-{azure-devops,bitbucket,forgejo,gitcafe,tanstack-source,cursor-origin}` and `issue-tracker-linear`.
- **Device Simulator & 3D Assets**: `apps/server/src/device`, `apps/web/src/components/device`, and all 5 bundled `.glb` 3D iPhone/iPad models.
- **Packaging Leaks & Duplicate Binaries**: `.patch` files, `.pdb` debug symbols, duplicate `playwright-core`, duplicate `@napi-rs/keyring`, duplicate `OpenConsole.exe`, and duplicate `cobyte-resource-monitor` binaries in staged bundles.
- **Dead Prototypes**: Zero-import legacy prototype directories under `plugins/` once replaced by real packaged plugins.

---

## 4. Windows & macOS Per-Architecture Packaging Policy

- **Windows**:
  - Primary release artifact: **`win32-x64` NSIS installer** (`--platform win --target nsis --arch x64`); optional `win32-arm64` built separately if needed.
- **macOS (Strict Per-Architecture Builds — NO `universal` Fat DMG)**:
  - **Primary artifact**: **`darwin-arm64` DMG** (Apple Silicon M-series Macs, `dist:desktop:dmg:arm64`).
  - **Secondary legacy artifact**: **`darwin-x64` DMG** (Intel Macs, `dist:desktop:dmg:x64`), built and published as a **completely separate file** so legacy Intel Mac support can be cleanly sunset in the future without touching Apple Silicon builds.
  - **`universal` (`arm64 + x64` lipo fat bundle) is explicitly prohibited for standard releases**: avoids doubling Electron Framework + native binaries (~85–105 MB extra download & update bloat), eliminates double notarization overhead, and complies with newer macOS warnings against shipping foreign-architecture binaries inside Apple Silicon apps.
  - Auto-update metadata (`electron-updater`) automatically matches the host architecture (`arm64` vs `x64`).

---

## 5. Plugin Storage, Distribution, Installation & Hot-Reload Policy

### 5.1 Dual-Track Distribution (No End-User `npm install`)

- **End-User Plugin Distribution (Prebuilt `.tgz` + Signed Registry)**:
  - Official plugins are published as self-contained, prebuilt tarballs (`.tgz`) on **GitHub Releases** (e.g., `kaku1210/cobyte-plugins`) with optional CDN acceleration (Cloudflare R2 / `cobyte.didyou.eat`) for fast global and China downloads.
  - A compact **`registry.json`** index lists plugin metadata, compatible `minApiVersion`, per-platform asset targets (`noarch`, `win32-x64`, `darwin-arm64`, `darwin-x64`), download URLs, `sha256` digests, permission summaries, and an **Ed25519 signature**.
  - **Security Red Line**: CoByte MUST NEVER run `npm install`, `pnpm add`, or execute arbitrary `postinstall` lifecycle scripts on user machines to install plugins. All plugin network fetches pass through `EgressGuard`.
  - Offline/local installation from a user-supplied `.tgz` or local directory under `~/.cobyte/plugins/` remains supported (with explicit human permission approval).
- **Developer SDK Distribution (`npm` under `@cobyte-dev/*`)**:
  - npm is used strictly for publishing developer-facing type/contract packages (`@cobyte-dev/plugin-sdk`, `@cobyte-dev/plugin-ui-renderer`) and CLI packaging tools.

### 5.2 Two-Tier Plugin Discovery & Atomic Lifecycle

1. **Tier 1 — Bundled Default Plugins (`resources/bundled-plugins/<pluginId>/`)**: Read-only directory shipped inside the installer for the 4 default-enabled plugins (`official.scm-github`, `official.scm-gitlab`, `official.preview`, `official.snapshot`).
2. **Tier 2 — User-Installed Plugins (`~/.cobyte/plugins/<pluginId>/<version>/`)**: Writable directory for on-demand installs, local dev plugins, and independent version overrides of bundled plugins (higher precedence when enabled and approved).
3. **Atomic Install & Clean Uninstall**:
   - Install/update downloads to a staging path → verifies Ed25519 registry signature & tarball SHA-256 → verifies `minApiVersion` and permission approval → atomically switches active version pointer → updates `~/.cobyte/userdata/plugins.yml` via `mtimeMs` CAS → triggers reload.
   - Uninstall invokes plugin `dispose()`, removes plugin code directory, and offers an explicit option to purge plugin-owned storage (`plugins-data/<id>.sqlite`).

### 5.3 Dual-Mode Hot-Reload & Honest Native Lifecycle

- **Prebuilt Fast Path (Production Installed Plugins)**: Installed `.tgz` packages containing prebuilt `dist/server.cjs` load directly into `vm.compileFunction` + `HostModuleRegistry` after hash verification — **zero `esbuild` compilation latency** at runtime.
- **Dev Source Hot-Reload Path**: Local source plugins under `~/.cobyte/plugins/` continue to use `esbuild` whitelist compilation + `kept-previous-on-error` rollback + Revision Pinning so active agent sessions never tear mid-turn.
- **Honest Lifecycle Boundaries**:
  - Pure JS/TS backend plugins & versioned frontend lazy UI modules: **zero-restart live hot-reload**.
  - Native binary (`.dll`/`.node`) plugins (e.g., speech `transcribe-cpp`, Playwright sidecar): run heavy native work in an **isolated child process** when feasible so disable/uninstall kills the child and frees file locks cleanly (preventing Windows `EBUSY`).
  - Electron main-process plugins (`official.preview`, `official.snapshot`) or locked native binaries: upgrades/removals record a pending cleanup queue and prompt a one-click `relaunchApp` restart rather than masking `EBUSY` failures.

### 5.4 Four Dynamic Host Extension Registries

To support real decoupling across Wave 2 and Wave 3, the host kernel exposes 4 open extension registries:

1. **Provider Driver Registry**: Core registers the 4 built-in drivers (`claude`, `codex`, `antigravity`, `acp`); external provider plugins register dynamically by `driverId`.
2. **SCM Adapter Registry**: Core owns local Git; `official.scm-github` and `official.scm-gitlab` (and future forge plugins) register dynamically.
3. **Frontend UI Module Loader**: Serves verified, versioned lazy ES modules for rich plugin surfaces alongside the 12 frozen declarative UI primitives.
4. **Desktop Main-Process Plugin Bridge**: Controlled IPC/window/capture lifecycle bridge for desktop plugins (`official.preview`, `official.snapshot`).

---

## 6. Phased Execution Roadmap & Post-Wave-2 Parallel Strategy

- **Phase 1 (OpenSpec: `cobyte-modular-core-wave1-2` — Must Land First as Solid Foundation)**:
  - **Wave 0**: Freeze startup/wire/size baselines and evolve `seam-ledger.json` into a Core-vs-Plugin boundary guard.
  - **Wave 1**: Physical pruning of legacy apps/dependencies/packaging leaks (preserving `10-*` & `12-*` remote/mobile specs), macOS per-arch DMG policy enforcement (`arm64` / `x64`, no `universal`), `playwright-core` deduplication, and `~/.cobyte/userdata` storage cap governance.
  - **Wave 2**: Signed `registry.json` + `PluginInstaller` + two-tier (`resources/bundled-plugins/` for the 4 default-enabled plugins + `~/.cobyte/plugins/`) discovery + prebuilt `server.cjs` fast hot-reload + 4 dynamic extension registries + Control Center plugin management UI.
  - **Mandatory Wave 0–2 Foundation Guarantees for Parallel Phase 2**:
    1. **Cross-Surface UI Module Protocol**: Wave 2's Frontend Lazy UI Module Loader MUST lock a single signed/SHA-256-verified ESM/WASM module manifest & export format reusable by both PC (`apps/web`, Wave 3 Office/PDF split) and lightweight Mobile/Remote (`apps/remote` `packages/ui-modules/*`).
    2. **Zero-`effect` UI Renderer & Clean Core Boundaries**: Keep `@cobyte/plugin-ui-renderer` free of runtime `effect` dependencies and keep `packages/contracts` `import type`-friendly so `apps/remote` (Preact ≤ 120 KB Core) and `plugin-remote-gateway` mount directly onto Wave 2's standard plugin format with zero rework.
    3. **Clean Root Workspace Configs**: Complete root config pruning (`pnpm-workspace.yaml`, `knip.jsonc`, `package.json`, `seam-ledger.json`) in Wave 1–2 so subsequent parallel branches have minimal shared-file overlap.
- **Phase 2 (Parallel Execution After Wave 0–2 Lands on `develop`)**:
  - **Track A · Wave 3 (`feat/cobyte-wave3-plugins`)**: Extract the 4 default-bundled plugins (`github`, `gitlab`, `preview`, `snapshot`) into `resources/bundled-plugins/`; extract heavy & optional modules (Office WASM+fonts, Speech, 7 non-core Providers, Bots Core + 6 IM channels, Legacy Importer, Token X-Ray) into on-demand downloadable plugins and remove legacy zero-import `plugins/` prototypes. (Extract server/desktop plugins first, then split Office/PDF using the aligned cross-surface `ui-modules` contract.)
  - **Track B · Mobile Phase 1 (`feat/cobyte-remote-mvp`)**: Build the lightweight Web/PWA remote client loop in parallel per [10-remote-client-and-relay-architecture.md](./10-remote-client-and-relay-architecture.md) and [12-pc-and-mobile-joint-integration-plan.md](./12-pc-and-mobile-joint-integration-plan.md) (`infra/cobyte-relay` in Go + `plugins/plugin-remote-gateway` as a standard Wave-2 plugin + `apps/remote` Preact ≤ 120 KB Core + `packages/surface-bridge`), keeping `packages/contracts` `import type`-only.
- **Phase 3 (After Mobile Phase 1 Real-Device Acceptance & Wave 3 Core Packaging)**:
  - **Mobile Phase 2 (`mobile-shell/`)**: Wrap the proven `apps/remote` bundle in the thin Capacitor native shell (Secure Enclave/StrongBox keys, APNs/FCM push, quick reply, Live Activities, widgets) without colliding with desktop packaging work.

## Building and signing the official plugin catalog

Run `vp run dist:plugins:build` on the target platform with the workspace dependencies installed. The builders write the document viewers, speech runtime, seven provider drivers, six bot transports, legacy importer and Context X-Ray archives to `release/plugins/`. The native speech and Cursor archives are platform-specific. Use a clean release directory for each version. Review its archives before signing.

Sign the catalog with `node scripts/sign-plugin-catalog.ts release/plugins <https-download-base> <ed25519-private-key-file>`. Publish the archives at that HTTPS base when releasing. The catalog pins each archive and its extracted file tree. Desktop builds default to the signed catalog and public key in `apps/desktop/bundled-plugins/`, taken from the published `v0.1.0-preview.2` installer. This lets a clean checkout build an update that recognizes existing installations offline. A catalog in `release/plugins/` or an explicit `COBYTE_PLUGIN_REGISTRY_DIR` overrides that pair. Packaging verifies the signature in the finished resources. Keep the private key outside the source tree and release directories.

For isolated acceptance, use `--local-test` in place of the private-key file. This generates a disposable key. Set `COBYTE_PLUGIN_ARCHIVE_MIRROR` to the local archive directory when running the test server. The same signature and digest checks apply to that mirror. Production distribution requires the release key and published HTTPS assets.

The six bot channels keep their original configuration IDs. The host stores credentials and allowlists while a channel is disabled. Each channel uses its own signed transport and closes its connections, polling and webhook handlers when disabled or uninstalled.
