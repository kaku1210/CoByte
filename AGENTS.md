# CoByte Engineering Guidelines & Gates

> **CoByte** is an independent open-source project evolved from MIT-licensed upstream code, built around a plugin microkernel and strict zero-telemetry guarantees. Where anything in the Base Engineering Guide below conflicts with CoByte-specific rules in Sections 1–9, **CoByte rules take precedence**.

## 1. English-First Repository Policy

- **English is the primary language** for all repository-facing content:
  - Git commit messages (Conventional Commits), Pull Request titles/descriptions, GitHub Issues, and GitHub Releases;
  - Code comments, error messages, CLI output, and default UI copy (`en` source strings, localized into 10 languages via i18n catalogs);
  - Public documentation (`README.md`, `TRADEMARK.md`, `SECURITY.md`, `CONTRIBUTING.md`, `AGENTS.md`, `docs/cobyte/README.md`, `docs/cobyte/DEVELOPMENT_STATUS.md`, and all new docs/ADRs).
- **Chinese & other locales are welcome as companions**: place localized documentation alongside English docs with locale suffixes (for example `README.zh-CN.md`) rather than replacing the English primary document. Early Chinese planning archives (`docs/cobyte/01-*` through `13-*`) are retained as historical reference.
- **User conversation language is unaffected**: This policy governs repository artifacts only. Assistant replies and intermediate tool-call progress narration should still follow the user's language or global user instructions (for example, Simplified Chinese).

## 2. Runtime Data Isolation & Repo Boundaries

- CoByte stores all local runtime state under `~/.cobyte/`:
  - Declarative plugin config: `~/.cobyte/userdata/plugins.yml`
  - Default local plugin folder: `~/.cobyte/plugins/`
  - Approval queue & hash-chained audit logs: `~/.cobyte/userdata/plugin-approvals.json`, `~/.cobyte/userdata/logs/control-plane-audit.jsonl`
- **Never mutate, delete, or clean `~/.bytedock/`, `~/.t3/`, `~/.t3-plus/`, or sibling legacy repos (`bytedock-repo`, `t3code`)**. Legacy data migration must go strictly through the signed read-only importer (`plugins/plugin-legacy-importer/importer.ts`, loaded by `apps/server/src/plugins/LegacyWorkspaceImporter.ts`) copying into `~/.cobyte/`.

## 3. Core Seams & Zero-Telemetry Gates (Required Before Push)

- **14 Core Plugin Seams & Reverse-Dependency Rules**: Prefer extending existing host seams registered in [seam-ledger.json](seam-ledger.json) (`// cobyte-seam:<id>` / `// end-cobyte-seam:<id>` or `// cobyte-seam-import:<id>`). Keep differentiated product capabilities inside `plugins/`. `scripts/check-seams.ts` also enforces R4 reverse-dependency rules (blocks pruned workspace/Clerk imports, direct `../plugins/*` core imports, and any `effect` import inside `packages/plugin-ui-renderer`).
- **Seam verification**:
  ```bash
  node scripts/check-seams.ts --base develop
  ```
- **Zero-telemetry gate** (blocks commercial analytics/crash SDKs, telemetry domains, and direct external CLI credential reads):
  ```bash
  node scripts/check-zero-telemetry.ts
  ```
- Keep `vp fmt`, `vp lint --quiet`, `vp run knip:check`, `node scripts/i18n-check.ts`, and affected package `effect-tsgo tsrs --noEmit` passing with zero errors.

## 4. MCP Registration & Agent Context Budget

- Built-in CoByte control-plane MCP tools (`apps/server/src/mcp/toolkits/cobyteControl/`) must mount through the `// cobyte-seam:mcp-dynamic-bridge` seam in `apps/server/src/mcp/McpHttpServer.ts` and be lazily discovered via `tool_search`.
- **Never register CoByte control tools directly on `McpHttpServer.layerTools`** so routine thread context budgets stay bounded.
- After modifying MCP tools or bridges, run:
  - `vp test run apps/server/src/provider/AgentContextBudget.test.ts`
  - `vp test run apps/server/src/mcp/McpHttpServer.test.ts`
  - `vp test run apps/server/src/plugins.controlPlane.test.ts apps/server/src/plugins.fullControl.test.ts`

## 5. AI Control Plane Tiered Security & Zero Plaintext Secrets

- **Low-risk direct actions**: read-only queries, regular plugin toggle/config hot-reload, low-risk `ServerSettings`, keybinding upserts/removals, safe internal UI commands (`/` navigation, Control Center / Dock toggles, notifications), `open_editor`, and disabled local plugin scaffolding under `~/.cobyte/plugins/`.
- **High-risk gated actions**: firewall policy changes (`builtin.egress-guard`), enabling unapproved local plugins, high-risk settings (including fail-safe keyword guards), provider instance mutations, legacy data imports, storage cleanup, offline DB reclaim, external tunnel actions, and host terminal controls:
  1. **Local active main session only** (subagents, linked remote environments, non-thread external clients, and read-only clients are rejected without creating an approval card);
  2. Queued in `PluginApprovalStore` (10-minute TTL) and executed atomically via `hostMutationExecutor` only after explicit human approval in CoByte Control Center;
  3. Recorded in tamper-evident hash-chained audit logs.
- **Zero plaintext secrets**:
  - Reject and never persist plaintext secrets (`findPlaintextSecretViolation` directs callers to `request_secret` / `secretRef`);
  - Settings reads must pass through `ServerSettings.redactServerSettingsForClient(...)` and `Schema.encodeSync(ServerSettings)` plain JSON encoding.

## 6. Upstream Content Analysis (`pingdotgg/t3code` Idea-Sync)

- CoByte is an independent, fully de-T3'd repository and **does not perform mechanical `git merge upstream`**.
- Valuable upstream improvements are evaluated by content and ported natively via **`idea-sync`** (extracting root cause, architecture, and regression tests into CoByte's plugin layer or core seams):
  1. Audit that no hardcoded `.t3` / `.t3-plus` / `.bytedock` runtime paths or commercial telemetry enter CoByte;
  2. Record evaluation outcomes, upstream commit SHAs, and local commits in [docs/cobyte/upstream-ledger.jsonl](docs/cobyte/upstream-ledger.jsonl);
  3. Re-verify `check-zero-telemetry.ts`, `check-seams.ts`, typecheck, and targeted tests.

## 7. Branching, Worktrees & Release Flow

- **`main` (stable release branch)**: Never do routine development directly on `main`. `main` only receives verified merges from `develop` or hotfix branches.
- **`develop` (active integration branch)**: Routine small fixes and polish may land on `develop`; larger features, cross-module refactors, or multi-step work must branch from `develop` (`feat/*`, `fix/*`, `chore/*`) and merge back into `develop` once verified.
- **Git Worktrees**: Prefer `git worktree add` in a sibling folder (never `/tmp`) for parallel branches, and remove temporary worktrees when finished.
- **Package Publishing & Naming**:
  - Public npm CLI package: `cobyte`
  - Public npm organization scope for future published SDKs: `@cobyte-dev/*`
  - Internal monorepo workspace packages remain private under `@cobyte/*` (`"private": true`).
- **Releases**: Cutting tags, uploading GitHub Releases, and publishing npm packages require explicit maintainer confirmation (never publish silently on merge).
- **Standard Command-Driven Workflow**: Follow [.agents/skills/cobyte-dev-workflow/SKILL.md](.agents/skills/cobyte-dev-workflow/SKILL.md) for routine requests:
  - **Diagnose (`有个问题 ...` / investigate)**: read-only root-cause triage first; edit only after confirmation (or when the user explicitly asks to fix directly).
  - **Fix (`修复 ...` / fix)**: localized fixes on `develop` (multi-module/risky fixes on `fix/*` from `develop`) → regression tests + required gates → local commit (no unasked push/merge/package).
  - **Develop (`开发 ...` / implement)**: always branch `feat/*` (or `chore/*`) from `develop` → concise plan/OpenSpec alignment for non-trivial work → implement across surfaces + gates → commit & merge into `develop` when confirmed.
  - **Package & Release (`出包`)**: clean committed local Windows x64 NSIS build into `release/` + `local-package.json` + `node scripts/notify-local-update.ts` (Quick Local Update path) **and** upload the installer artifacts to GitHub Releases on `kaku1210/CoByte` (`本地打包` / `走快捷更新` runs the local Quick Local Update build only).

## 8. Desktop Packaging Runbook (Windows & macOS Per-Arch)

- **Windows x64 NSIS**:
  ```powershell
  node scripts/build-desktop-artifact.ts --platform win --target nsis --arch x64 --build-version <ver> --output-dir release
  ```
- **macOS Per-Architecture Independent Packaging (No `universal` Fat DMG)**:
  - Primary Apple Silicon package: `vp run dist:desktop:dmg:arm64` (`darwin-arm64`)
  - Optional legacy Intel package: `vp run dist:desktop:dmg:x64` (`darwin-x64`)
  - Standard releases reject `--arch universal`; `scripts/lib/packaged-artifact-hygiene.ts` enforces zero `.patch`/`.pdb`/`.glb`/`@clerk/*` leakage, single deduplicated `playwright-core`, single-architecture Mach-O binaries, and 4 default-bundled plugins in `resources/bundled-plugins/` (`official.scm-github`, `official.scm-gitlab`, `official.preview`, `official.snapshot`).
  - `scripts/merge-release-update-manifests.ts` supports `--allow-mac-arm64-only` for future Intel sunset while enforcing strict pairing by default.
- **Windows local build tips**:
  - Reuse a precompiled `native/resource-monitor/target/x86_64-pc-windows-msvc/release/cobyte-resource-monitor.exe` with `$env:COBYTE_DESKTOP_REUSE_RESOURCE_MONITOR = "true"` when MSVC Spectre libs are unavailable;
  - Point `TEMP` and `TMP` to a short dot-free path outside any `node_modules` tree (e.g. `D:\cobyte-build-tmp`) to avoid Windows 260-char limits and `@electron/asar` extraction mismatches on dot-prefixed folders;
  - If global `pnpm` is absent from `PATH`, provide a `pnpm.cmd` shim (`@echo off` + `corepack pnpm %*`) on `PATH` (e.g. `D:\cobyte-build-tmp\shim`);
  - If Windows Defender (`MsMpEng`) locks the unsigned `CoByte.exe` during `afterSign` V8 cache warmup, set `$env:COBYTE_DESKTOP_UNTRUSTED_BUNDLE = "true"` (file and native dependency checks still run; cache warms on first app launch);
  - On Windows PowerShell without global `vp`, prepend `<repo>\node_modules\.bin` to `$env:PATH` before `git commit` so `.vite-hooks/pre-commit` finds `vp staged`;
  - After any interrupted or completed build, check `.desktop-build.lock` and `git status` to ensure temporary `package.json` version edits were restored.

## 9. CoByte Documentation Entry Points

- Architecture & documentation index: [docs/cobyte/README.md](docs/cobyte/README.md)
- Development status & release ledger: [docs/cobyte/DEVELOPMENT_STATUS.md](docs/cobyte/DEVELOPMENT_STATUS.md)
- Upstream content-sync ledger: [docs/cobyte/upstream-ledger.jsonl](docs/cobyte/upstream-ledger.jsonl)
- OpenSpec changes & specifications: [openspec/changes/](openspec/changes/) · [openspec/specs/](openspec/specs/)

---

# Base Engineering Guide

CoByte is a fast, local-first multi-surface GUI for coding agents. A Node WebSocket server wraps provider CLIs and agents (Claude Code, Codex, Antigravity, Cursor, Grok, OpenCode, Kiro, Pi, Muse Code, fx) and serves **web**, **desktop**, and **mobile** clients.

## Core Principles

1. **Open & zero-telemetry**: Transparent architecture, MIT-licensed source code (see [TRADEMARK.md](TRADEMARK.md) for branding), and zero commercial telemetry.
2. **Performance without compromise**: Guard against bloated WebSocket payloads, GPU-pegging CSS animations, and sluggish lists.
3. **Remote ready**: Features should work across local connections, LAN/Tailscale, and tunnel relays.
4. **Multi-surface**: Consider **web**, **desktop** (Electron shell/IPC), and **mobile** (React Native) together; put shared logic in `packages/client-runtime`.
5. **Minimalism**: Understand the real constraint first and favor the smallest clear model over speculative abstractions.

Never start the installed desktop app (`CoByte.exe`) from an agent-owned console window (`Start-Process` / `start`): closing the console kills the app. Leave launching installed desktop binaries to the developer.

## Terminology

- **you** = the agent reading this file. **maintainers** = people maintaining CoByte. **user** = person driving coding agents in CoByte. **agent** = coding agent running inside CoByte.
- Domain terms (environment, project, thread, turn, provider, checkpoint, etc.): [00_glossary.md](docs/internals/00_glossary.md).

## The Three Ways to Hurt Yourself

1. **Killing by pattern.** Never `pkill -f`, `pgrep | kill`, or kill a PID matched by name/path/worktree string. Only kill a PID you captured at spawn or confirmed via port ownership + cwd.
2. **Writing to the live install.** `~/.cobyte/userdata` is the developer's live CoByte database. Never start a dev server against it, open it read-write, or clean it up.
3. **Baking in origins.** Never set `VITE_HTTP_URL` or `VITE_WS_URL` for dev. Dev is single-origin and Vite proxies `/api`, `/ws`, `/oauth`, and `/.well-known`.

## Hit Every Surface

Before calling a frontend or cross-cutting feature done, check:

- **Entry points**: Chat view, Settings, command palette, and keybindings.
- **Clients**: Web, desktop (Electron shell/IPC), and mobile (React Native). Shared logic lives in `packages/client-runtime`.
- **Providers**: Every provider adapter needs an explicit decision, even if "not supported here".
- **Agents**: User-triggered capabilities should be service methods reachable by MCP tools and scheduled tasks.
- **Contracts**: Wire changes go in `packages/contracts` so server, web, mobile, and desktop stay aligned.
- **Reverse states**: Every way in needs a way out and a visible status.
- **Connection modes**: Local, remote/relay, and tunnel; multi-device and multi-environment.
- **Languages**: Keep `en` as source copy and sync `apps/{web,mobile,desktop}/src/i18n/translations` (`node scripts/i18n-check.ts`). See [14_i18n.md](docs/internals/14_i18n.md).
- **Docs**: Update affected docs only when behavior or constraints actually changed.

## Dev Servers & Test Data

See [00_development.md](docs/operations/00_development.md) for setup, ports, and seeding (`vp run migrate-dev-db`):

- **Worktree setup**: Wait while `.cobyte/setup-running` names a live PID; do not run `vp i` concurrently.
- **Process lifecycle**: Start dev servers and builds from your own shell so they exit with your session—never detach unless asked.
- **Test data**: Copy (never symlink) `statev2.sqlite` into isolated temp directories for test runs.
- **Extra checkouts**: Put `git worktree add` next to this checkout, not in `/tmp`, and remove when done.

## Verification

- Before pushing, run `vp run check:changed` (plus `node scripts/check-zero-telemetry.ts` and `node scripts/i18n-check.ts` when applicable). Avoid unnecessary full-repo test runs locally when targeted verification covers the changed surface.
- Iterate with `vp test run <files>` and `vp run --filter <pkg> typecheck` (`effect-tsgo tsrs --noEmit`).
- Follow [15_testing.md](docs/internals/15_testing.md) for test structure, draining async work (no arbitrary sleeps), and web browser tests (`await using screen = await render(...)`).

## Pull Requests & Commits

- Never open a PR unless the maintainer asks.
- Use English **Conventional Commit** titles in plain language, e.g. `fix(web): prevent CPU spike on new thread creation`.
- Write concise English PR/commit bodies describing the problem and fix.
- Keep one logical problem per PR; never commit PR-only screenshots or temporary scratch files.

## Where Code Lives

- `apps/server` — WebSocket server, event-sourced orchestration (`Orchestrator` → `EventSink` → `EffectWorker`), providers (`ProviderDriverRegistry`: 4 core built-ins `claudeAgent`/`codex`/`antigravity`/`acpRegistry` + installed official driver plugins), checkpointing, storage retention (`StorageRetentionService`), plugins & MCP control plane. Read [02_effect-services.md](docs/internals/02_effect-services.md).
- `apps/web` — React/Vite UI wrapped by `apps/desktop` (Electron). Legacy React Native `apps/mobile` and `apps/marketing` were pruned in Wave 1; lightweight Remote Web/PWA planning lives in `docs/cobyte/10-*` and `12-*`.
- `packages/contracts` — Effect/Schema wire contracts and lightweight derived helpers.
- `packages/shared` — Shared runtime utilities (subpath exports, no barrel).
- `packages/client-runtime` — Client connection and domain state shared across web and future remote surfaces.
- `packages/plugin-kernel`, `packages/plugin-sdk`, `packages/plugin-ui-renderer` (strictly zero-`effect`), `plugins/` — CoByte plugin microkernel, signed registry/installer, dual-mode hot-reload, cross-surface UI module protocol, and first-party plugins.

### Internal Docs by Area

| Area                                       | Read first                                                                                                                                                                                        |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Architecture & orchestration               | [00_glossary.md](docs/internals/00_glossary.md), [01_architecture.md](docs/internals/01_architecture.md)                                                                                          |
| Server Effect services & errors            | [02_effect-services.md](docs/internals/02_effect-services.md)                                                                                                                                     |
| Providers & ACP                            | [03_providers.md](docs/internals/03_providers.md)                                                                                                                                                 |
| Auth, MCP, guest links, assets, security   | [04_environment-auth.md](docs/internals/04_environment-auth.md), [SECURITY.md](SECURITY.md)                                                                                                       |
| Remote routes, peer links, previews        | [05_remote.md](docs/internals/05_remote.md)                                                                                                                                                       |
| CoByte Connect & relay                     | [06_cobyte-connect.md](docs/internals/06_cobyte-connect.md)                                                                                                                                       |
| Server updates & crash recovery            | [07_server-updates.md](docs/internals/07_server-updates.md)                                                                                                                                       |
| Client connection & sync runtime           | [09_connection-runtime.md](docs/internals/09_connection-runtime.md)                                                                                                                               |
| Web UI primitives, styles & React Compiler | [10_web-ui.md](docs/internals/10_web-ui.md)                                                                                                                                                       |
| Mobile layout, navigation & dev lifecycle  | [11_mobile-layout.md](docs/internals/11_mobile-layout.md), [12_mobile-navigation.md](docs/internals/12_mobile-navigation.md), [13_mobile-development.md](docs/internals/13_mobile-development.md) |
| Translations & UI copy                     | [14_i18n.md](docs/internals/14_i18n.md)                                                                                                                                                           |
| Writing & reviewing tests                  | [15_testing.md](docs/internals/15_testing.md)                                                                                                                                                     |
| Wire budgets, server metrics & perf        | [16_performance-regressions.md](docs/internals/16_performance-regressions.md)                                                                                                                     |
| Repo & package scripts                     | [17_scripts.md](docs/internals/17_scripts.md)                                                                                                                                                     |

## Engineering Taste

- Complexity belongs at the adapter boundary. Orchestration stays pure, UI stays dumb.
- Client mutations use `createEnvironmentRpcCommand`, declare protected methods in `CLIENT_GUARDED_RPC_SCOPES`, and gate UI with `permissionAtom` (server stays authoritative).
- Server features are Effect services using `Effect.fn("Service.operation")` with thin transport handlers; see [02_effect-services.md](docs/internals/02_effect-services.md).
- `apps/web/src/components/ui` exports own their styling (`shadcn/no-restyle` enforces this); see [10_web-ui.md](docs/internals/10_web-ui.md).
- Inferred types over annotations; avoid `any`.
- Keep code comments brief (1–4 lines max) and explain constraints or invariants the code cannot express on its own (`cobyte/no-low-value-comments`).
- React effects are only for synchronizing with external systems; derive in render and act in handlers.
- Avoid continuously repainting animations that peg the GPU on high-refresh displays.
