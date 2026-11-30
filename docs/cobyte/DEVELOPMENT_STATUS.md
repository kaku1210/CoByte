# CoByte Development Status & Release Ledger

> Authoritative repository status tracker. Updated on major milestones, upstream content evaluations, and releases. All primary entries are maintained in English.

## 1. Current Snapshot (2026-11-30)

| Dimension                  | Current State                                                                                                                                                        |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Repository & Branches      | [`kaku1210/CoByte`](https://github.com/kaku1210/CoByte) — clean root history on `main` + `develop` (branch-first workflow active from `v0.1.0`)                      |
| Package Coordinates (npm)  | Top-level CLI `cobyte` reserved under `kaku1210`; public org scope `@cobyte-dev/*` owned by `kaku1210`; private monorepo workspace packages stay under `@cobyte/*`   |
| Upstream Content Baseline  | Tracked in [upstream-ledger.jsonl](./upstream-ledger.jsonl) (`pingdotgg/t3code` `v0.1.12`, `t3code-plus` `534f28eb75`, predecessor `kaku1210/ByteDock` `dcafa998c5`) |
| Core Seams Ledger          | 14 registered seams (`cobyte-seam:*`) in [seam-ledger.json](../../seam-ledger.json)                                                                                  |
| Zero-Telemetry Static Gate | **PASS** — 0 violations (`node scripts/check-zero-telemetry.ts`)                                                                                                     |
| AI Control Plane MCP Tools | 9 lazy-discovered `cobyte_*` tools via `mcp-dynamic-bridge` (0 direct bloat on `layerTools`)                                                                         |
| OpenSpec Status            | 3 archived changes (10 specs / 40 requirements in `openspec/specs/`); 1 active change (`cobyte-official-bot-channels`, pending task `6.1` live QQ mobile check)      |

---

## 2. Completed Milestones

| Milestone                                            | Highlights                                                                                                                                                                                                                                     |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Plugin Microkernel & Zero-Telemetry Foundation**   | Isolated `~/.cobyte/` home, `seam-ledger.json` + `check-seams.ts`, `check-zero-telemetry.ts`, `@cobyte/plugin-kernel` (Revision Pinning, ScopeBroker, KV, Hooks, MCP Bridge, HotReload), and `plugin-upstream-radar`.                          |
| **Egress Guard & Token Optimizer**                   | `builtin.egress-guard` (L1 host + Electron proxy enforcement, denied telemetry baseline, dual-segment `EgressProof`), `builtin.token-optimizer`, footer observability bar (`TTFT/TPS/honest 3-state cache`), Context X-Ray, and Watchdog.      |
| **AI Self-Control Plane (Phase 1 & 2)**              | Live `plugins.yml` + `~/.cobyte/plugins/` watch hot-reload, `PluginApprovalStore` (hash-chained audit + 10-minute Effect-Clock TTL + real-time push refresh + expired/resolved history), 9 `cobyte_*` MCP tools, and real-time UI control bus. |
| **Bots Core & 5 Official Zero-Ban IM Channels**      | `SOUL.md` / `MEMORY.md` runtime, Decision Gate, 15-minute one-time pairing codes, default-off plugins for QQ Official v2, Feishu/Lark, DingTalk, Telegram, WeCom, plus optional loopback `community.napcat-qq`.                                |
| **One-Click Read-Only Legacy Migration & Installer** | Read-only discovery prioritizing `~/.bytedock` → `~/.t3-plus` → `~/.t3` into `~/.cobyte` (settings, dual SQLite DBs, provider auth, Antigravity ACP), `relaunchApp` IPC, Windows Defender legacy exclusion cleanup, and optional NSIS folder.  |
| **Independent CoByte Bootstrap & Full De-T3**        | Clean `kaku1210/CoByte` repo (`068d6c2`), 92 approved CoByte brand assets imported, 52 workspace packages renamed to `@cobyte/*` / `cobyte`, 12 mobile native modules + Rust `cobyte-resource-monitor` renamed, and 10-language i18n synced.   |
| **Live-Acceptance Defect Fixes (3/3 Resolved)**      | ① Removed unconditional QQ Official "DeskCourier running" false alarm (replaced with live process detection); ② Added workspace root probing, direct credentials-file tolerance, and Browse Folder picker; ③ Real-time approval refresh + TTL. |

---

## 3. Built-In Capability Maturity Matrix

| Subsystem / Built-in Plugin                        | Backend & Hot-Reload                        | MCP AI Control                                 | Frontend UI                                                                           |
| -------------------------------------------------- | ------------------------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------- |
| `builtin.egress-guard`                             | Complete (L1 + Electron proxy + audit)      | Main-session gated + `egress_proof`/`audit`    | Control Center panel + KPI + `EgressProof`                                            |
| `builtin.legacy-importer`                          | Complete (`~/.bytedock`/`.t3-plus`/`.t3`)   | `legacy_scan` + approval-gated `legacy_import` | Startup prompt + Control Center panel + Defender exclusion cleanup + 1-click relaunch |
| `builtin.control-plane` & `HostControlService`     | Complete (`plugins.yml` + hash-chain audit) | 9 `cobyte_*` tools                             | Approval queue (live push, 10m TTL, expired/resolved history), plugin/config UI       |
| `builtin.token-optimizer`                          | Complete (Hook telemetry + hot-reload)      | Toggle/patch/`status`/`threadSummary` + UI     | Footer `TTFT/latency/TPS/cache` bar + Context X-Ray + hang Watchdog                   |
| `builtin.bots-core` + 5 official channels + NapCat | Complete (all 6 channels default-off)       | Gated toggle, read-only status, `openGate`     | Control Center **Bots & Channels** quick setup, Browse Folder picker, Decision Gate   |
| Local plugins (`~/.cobyte/plugins/`)               | Auto-discovery, fingerprint approval, HMR   | `scaffold_local_plugin`, gated enable, reload  | Visible & manageable in Control Center                                                |

---

## 4. Verification Snapshot (Latest Baseline)

| Gate                          | Command / Scope                                                                      | Result                  |
| ----------------------------- | ------------------------------------------------------------------------------------ | ----------------------- |
| Formatting & Lint             | `vp fmt --write` & `vp lint --quiet` (8,058 files, 206 rules)                        | **PASS** (0 errors)     |
| Workspace Typecheck           | `effect-tsgo tsrs --noEmit` across all 52 workspace packages + `astro check`         | **PASS**                |
| Unused Files / Exports        | `vp run knip:check`                                                                  | **PASS** (3/3)          |
| i18n Catalog Parity           | `node scripts/i18n-check.ts` (`apps/web`, `apps/mobile`, `apps/desktop`, 10 locales) | **PASS**                |
| Zero-Telemetry Gate           | `node scripts/check-zero-telemetry.ts`                                               | **PASS** (0 violations) |
| Rust Resource Monitor         | `cargo test --locked --manifest-path native/resource-monitor/Cargo.toml`             | **PASS** (20/20)        |
| Core Unit & Integration Tests | Control plane, bots, importer, Defender, updater, MCP budget, feedback, shared links | **PASS**                |
| Web Chromium Browser Tests    | `CoByteControlCenterModal.browser.test.tsx`, `LegacyMigrationPanel.browser.test.tsx` | **PASS** (6/6)          |

---

## 5. Open Items & Roadmap

### P0 · First Public `v0.1.0` Release Readiness

- [x] Independent `kaku1210/CoByte` repo, 92 brand icons, full de-T3 rename, and 3 live-acceptance bug fixes.
- [x] npm brand reservation (`cobyte` CLI package + `@cobyte-dev` public organization scope).
- [x] English-first repository conventions, bilingual README, and English-first desktop updater strings.
- [ ] **Local & company PC live acceptance on `CoByte-0.1.0-x64.exe`**: verify `~/.bytedock` → `~/.cobyte` 1-click migration + Defender cleanup, inspect desktop/tray icons, verify the 3 fixed defects live, then cut `v0.1.0` tag & GitHub Release.
- [ ] **QQ Official mobile round-trip (`cobyte-official-bot-channels` task `6.1`)**: verify `/status`, task dispatch, and Decision Gate `/approve` from mobile QQ, then archive the final active OpenSpec.

### P1 · Post-`v0.1.0` Product Hardening

- [ ] Deploy marketing site (`apps/marketing`) to `cobyte.didyou.eat` and archive predecessor repo `kaku1210/ByteDock`.
- [ ] Apply for open-source code signing (**SignPath Foundation** or **Azure Trusted Signing**) to eliminate Windows SmartScreen warnings.
- [ ] Workspace shell upgrade (**Dockview** dockable panes) and Pinned Quick Commands.

### P2 · Long-Term Architecture & Ecosystem

- [ ] PC bundle slimming (lazy Office WASM/fonts, removing `@clerk/*`) and lightweight E2EE remote client (`apps/remote` + `infra/cobyte-relay`, per archived blueprints `10` & `12`).
- [ ] Publish stable `@cobyte-dev/plugin-sdk` and `@cobyte-dev/plugin-ui-renderer` packages to npm for community plugin authors.
- [ ] Automated upstream content triage via `plugin-upstream-radar` into `docs/cobyte/upstream-ledger.jsonl`.
