---
name: cobyte-dev-workflow
description: Standard CoByte engineering workflow for issue triage ("有个问题" / diagnose), bug fixes ("修复" / fix), feature development ("开发" / implement), and desktop packaging + GitHub release upload ("出包" / "打包" / Quick Local Update + GitHub Releases). Use whenever the user asks to investigate a bug, fix an issue, develop a feature, or build/publish a CoByte installer.
---

# CoByte Development & Release Workflow

Follow the matching flow below based on the user's intent, while honoring all rules in [AGENTS.md](../../../AGENTS.md) (English-first repository content, `~/.cobyte/` isolation, 14 registered seams in `seam-ledger.json`, and zero-telemetry gates).

## Quick Intent Routing

| User Intent / Trigger Phrases                                                                 | Flow                                                                                 | Branch Strategy                                                                                           | Auto-Mutate / Auto-Publish?                                                                                                 |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| **Triage / Diagnose**: `有个问题 ...`, `查一下 ...`, "there is an issue...", "investigate..." | [1. Diagnose](#1-diagnose-有个问题--investigate)                                     | Stay on current branch (read-only)                                                                        | Read-only unless user also asks to fix directly (e.g. `有问题直接修`).                                                      |
| **Bug Fix**: `修复 ...`, `修一下 ...`, "fix..."                                               | [2. Bug Fix](#2-bug-fix-修复--fix)                                                   | Small/localized fix directly on `develop`; multi-module/risky fix on `fix/<slug>` branched from `develop` | Implement + verify + commit locally. Never push, merge `main`, or package unless asked.                                     |
| **Feature Development**: `开发 ...`, `实现 ...`, `重构 ...`, "implement / build..."           | [3. Feature Development](#3-feature-development-开发--implement)                     | Always branch `feat/<slug>` (or `chore/<slug>`) from up-to-date `develop`                                 | Plan first for non-trivial scope → implement → verify → commit; merge to `develop` / push only when confirmed or requested. |
| **Package & Release**: `出包`, `打包发布`, "release build"                                    | [4. Package & Release](#4-package--release-出包--local-quick-update--github-release) | Clean committed `develop` (or `main` when cutting a release)                                              | Local Windows x64 NSIS build into `release/` + `notify-local-update` **AND** upload installer to GitHub Releases.           |
| **Local Package Only**: `本地打包`, `走快捷更新`                                              | [4A. Local Quick Local Update Build](#4a-local-windows-x64-build-quick-local-update) | Clean committed `develop`                                                                                 | Local `release/` build + `local-package.json` + `notify-local-update` only (skip GitHub upload).                            |

Never do routine development directly on `main`. Use sibling `git worktree add` folders (never `/tmp`) when working in parallel, and remove temporary worktrees once merged.

---

## 1. Diagnose (`有个问题 ...` / Investigate)

1. Gather live evidence read-only first:
   - Check `~/.cobyte/userdata/logs/` (`server.trace.ndjson`, `desktop.trace.ndjson`, `server-child.log`), process environment/PATH, and relevant source files.
   - Never mutate `~/.cobyte/userdata` (live DB/settings) or legacy `~/.bytedock`, `~/.t3`, `~/.t3-plus` directories.
2. Separate external/environment failures from CoByte source defects.
3. Report:
   - Confirmed root cause with exact evidence (logs/files/lines);
   - Whether a source change is needed and what the proposed fix covers.
4. Wait for user confirmation before editing code — **unless** the user's message explicitly authorizes fixing (e.g., `查一下，有问题直接修`), in which case continue immediately into **Section 2**.

---

## 2. Bug Fix (`修复 ...` / Fix)

1. **Branch selection**:
   - Confirm you are not on `main`.
   - For small, localized, low-risk fixes: work on `develop`.
   - For cross-module, high-risk, or hotfix changes: create `fix/<short-slug>` from `develop`.
2. **Root-cause fix**:
   - Check every affected surface (`packages/contracts`, `apps/server`, `apps/web`, `apps/desktop`, `packages/client-runtime`, `plugins/`, 10-language i18n, MCP tools).
   - Keep differentiated product logic in `plugins/` and respect the 14 seams in `seam-ledger.json`.
   - Add or update targeted regression tests covering the failure mode.
3. **Required verification gates**:
   - Targeted tests: `vp test run <affected-test-files>`
   - Typecheck affected packages: `vp run --filter <pkg> typecheck`
   - Seam & telemetry checks:
     ```powershell
     node scripts/check-seams.ts --base develop
     node scripts/check-zero-telemetry.ts
     ```
   - i18n parity (when UI strings changed): `node scripts/i18n-check.ts`
   - Format, lint, and unused exports: `vp fmt`, `vp lint --quiet`, `vp run knip:check`
   - MCP context budget tests (when touching MCP tools/bridge):
     `vp test run apps/server/src/provider/AgentContextBudget.test.ts apps/server/src/mcp/McpHttpServer.test.ts apps/server/src/plugins.controlPlane.test.ts apps/server/src/plugins.fullControl.test.ts`
4. **Local commit**:
   - Commit with an English Conventional Commit message (`fix(<scope>): ...`).
   - On Windows PowerShell, prepend `<repo>\node_modules\.bin` to `$env:PATH` so `.vite-hooks/pre-commit` finds `vp staged`.
   - If developed on `fix/<slug>`, merge back to `develop` once verified.
   - Stop before `git push` / merging `main` / packaging unless explicitly requested.

---

## 3. Feature Development (`开发 ...` / Implement)

1. **Branch from `develop`**:
   - Ensure `develop` is clean and up to date, then create `feat/<short-slug>` (or `chore/<short-slug>`). Prefer a sibling `git worktree add` for parallel or long-running features.
2. **Align scope before coding**:
   - Survey affected packages, `seam-ledger.json`, wire contracts, and `openspec/changes/`.
   - For non-trivial or cross-module features, outline a concise plan (goals, non-goals, affected surfaces, seam/plugin boundary, test plan) and confirm key decisions with the user. For formal major capabilities, create/update an OpenSpec package under `openspec/changes/<change-id>/` (`proposal.md`, `specs/`, `design.md`, `tasks.md`).
3. **Implement across all required surfaces**:
   - Wire contracts (`packages/contracts`) → backend Effect services / plugins (`apps/server`, `plugins/`) → shared client state (`packages/client-runtime`) → UI (`apps/web`, `apps/desktop`) → 10-language i18n catalogs → unit/integration tests (and browser verification via `test-cobyte-app` when UI verification is requested).
4. **Run all verification gates** listed in Section 2 step 3 (`vp test run`, `typecheck`, `check-seams.ts --base develop`, `check-zero-telemetry.ts`, `i18n-check.ts`, `vp fmt`, `vp lint --quiet`, `vp run knip:check`).
5. **Commit & hand off**:
   - Commit cleanly on `feat/<short-slug>` using English Conventional Commits.
   - Merge into `develop` (and clean up temporary branch/worktree) when verified and confirmed; only push to remote or merge `main` when the user asks.

---

## 4. Package & Release (`出包` = Local Quick Local Update + GitHub Release)

When the user says **`出包`** (or asks to build and publish an installer), perform **both** **4A** (local Quick Local Update installer) and **4B** (GitHub Release upload). When the user explicitly asks only for **`本地打包` / `走快捷更新`**, run **4A** only.

### 4A. Local Windows x64 Build (Quick Local Update)

1. **Verify clean git state**:
   - All fixes/features must be verified and committed (`git status` clean so `buildInfo.sourceDirty` is `false`).
   - Ensure `.desktop-build.lock` does not exist.
2. **Prepare Windows build environment**:
   - Create a short dot-free temp directory outside `node_modules` (e.g., `E:\cobyte-build-tmp`) and point `TEMP` and `TMP` to it.
   - If `native/resource-monitor` is unchanged or MSVC Spectre libs are unavailable, reuse a precompiled `native/resource-monitor/target/x86_64-pc-windows-msvc/release/cobyte-resource-monitor.exe` with `COBYTE_DESKTOP_REUSE_RESOURCE_MONITOR=true`.
   - If Windows Defender locks unsigned `CoByte.exe` during `afterSign` V8 cache warmup, set `COBYTE_DESKTOP_UNTRUSTED_BUNDLE=true` (hygiene and native dependency checks still run).
   - If Windows system proxy is active (e.g. `http://127.0.0.1:7890`), set `HTTP_PROXY` and `HTTPS_PROXY` for the build shell so staged installs do not stall.
3. **Run the NSIS build into `release/`**:
   - Default Quick Local Update version (`<base>-plus.YYYYMMDD.N`):
     ```powershell
     node scripts/build-desktop-artifact.ts --platform win --target nsis --arch x64 --output-dir release
     ```
   - Or explicit release version (e.g. `0.1.0-preview.3` or `0.1.0`):
     ```powershell
     node scripts/build-desktop-artifact.ts --platform win --target nsis --arch x64 --build-version <ver> --output-dir release
     ```
   - Confirm `release/CoByte-<version>-x64.exe`, `release/CoByte-<version>-x64.exe.blockmap`, and `release/local-package.json` exist.
4. **Notify Quick Local Update & clean up**:
   - Run `node scripts/notify-local-update.ts` so the running CoByte client refreshes its Quick Local Update state immediately.
   - Remove the temporary build directory (`E:\cobyte-build-tmp`), confirm `.desktop-build.lock` is removed, and verify `git status` is clean.
   - **Never** launch the NSIS installer or `CoByte.exe` from an agent-owned shell; leave running/restarting the installed app to the user.

### 4B. Upload Installer to GitHub Releases (`kaku1210/CoByte`)

Execute this phase whenever the user requests **`出包`** or explicitly asks to upload/publish to GitHub:

1. **Sync git branches & version tag**:
   - Push `develop` (and fast-forward merge & push `main` when publishing a release from `main`).
   - Determine the release tag `v<version>` matching the built installer version (`-preview.N` and `-plus.YYYYMMDD.N` are marked `--prerelease`; stable `X.Y.Z` is a standard release). If the tag choice is ambiguous, confirm briefly before creating the tag.
   - If optional plugins changed and belong in the release, also build and sign them (`vp run dist:plugins:build` + `vp run dist:plugins:sign`).
2. **Compute checksum & upload release assets**:
   - Compute SHA-256 of `release/CoByte-<version>-x64.exe` (`Get-FileHash -Algorithm SHA256`).
   - Verify GitHub CLI authentication (`gh auth status`) or `GH_TOKEN`. If missing, report the authentication blocker cleanly (never embed or log plaintext tokens).
   - Create or update the GitHub Release on `kaku1210/CoByte` with concise English release notes (including SHA-256) and upload the installer + blockmap:
     ```powershell
     gh release create "v<version>" `
       "release/CoByte-<version>-x64.exe" `
       "release/CoByte-<version>-x64.exe.blockmap" `
       --repo kaku1210/CoByte `
       --target <branch-or-sha> `
       --title "CoByte v<version>" `
       --notes "<concise English summary + SHA-256>" `
       [--prerelease]
     ```
     (If the release already exists, use `gh release upload "v<version>" ... --clobber --repo kaku1210/CoByte`.)
3. **Final report**:
   - Provide clickable links to the local installer (`release/CoByte-<version>-x64.exe`), `release/local-package.json`, SHA-256 checksum, git commit/tag, and the published GitHub Release URL.
