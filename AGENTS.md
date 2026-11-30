# CoByte 专属开发规范与门禁

> 本仓库为独立开源项目 **CoByte**（演化自 MIT 协议源码，保持上游同构微内核与自主插件生态）。下方保留了上游基础工程指南供参考；**遇到冲突时，一律优先遵守本章节 CoByte 规范**。

## 1. 数据目录与仓库隔离红线

- CoByte 本地运行时数据统一位于 `~/.cobyte/`：
  - 插件声明式配置文件：`~/.cobyte/userdata/plugins.yml`
  - 默认本地插件目录：`~/.cobyte/plugins/`
  - 审批与哈希链审计日志：`~/.cobyte/userdata/plugin-approvals.json`、`~/.cobyte/userdata/logs/control-plane-audit.jsonl`
- **严禁读写、修改或清理 `~/.bytedock/`、`~/.t3/`、`~/.t3-plus/` 以及同工作区中的原 `bytedock-repo` / `t3code` 仓库**；历史数据迁移仅允许通过只读导入器 `apps/server/src/plugins/LegacyWorkspaceImporter.ts` 复制进入 `~/.cobyte/`。

## 2. 核心边界守卫与零遥测门禁（提交前必过）

- **14 处插件核心接缝台账**：核心编排与宿主扩展点变更优先复用 [seam-ledger.json](seam-ledger.json) 已登记的 14 处插口（标记为 `// cobyte-seam:<id>` / `// end-cobyte-seam:<id>` 或 `// cobyte-seam-import:<id>`），80% 差异化业务能力下沉到 `plugins/` 层。
- **缝隙校验命令**（相对于默认主干 `main` 校验核心接缝改动）：
  ```bash
  node scripts/check-seams.ts
  ```
- **零遥测硬门禁**：禁止引入商业遥测/崩溃上报域名、SDK 或外部 CLI 凭据直读，所有源码改动必须通过：
  ```bash
  node scripts/check-zero-telemetry.ts
  ```
- 同时保持 `vp fmt`、`vp lint --quiet`、`vp run knip:check` 与相关包 `effect-tsgo tsrs --noEmit` 零报错。

## 3. MCP 工具注册与上下文预算约束

- 所有 CoByte 内置 MCP 工具（`apps/server/src/mcp/toolkits/cobyteControl/`）必须通过 `apps/server/src/mcp/McpHttpServer.ts` 既有的 `// cobyte-seam:mcp-dynamic-bridge` 缝隙挂载，并经 `tool_search` 按需延迟发现。
- **禁止向 `McpHttpServer.layerTools` 添加 CoByte 工具**，以免挤占常规会话上下文预算。
- 涉及 MCP 工具或桥接修改后，必须验证：
  - `vp test run apps/server/src/provider/AgentContextBudget.test.ts`
  - `vp test run apps/server/src/mcp/McpHttpServer.test.ts`
  - `vp test run apps/server/src/plugins.controlPlane.test.ts apps/server/src/plugins.fullControl.test.ts`

## 4. AI 控制面分级权限与密钥安全底线

- **低风险直通**：只读查询、普通插件启停/参数热更、常规低风险 `ServerSettings`、快捷键增删、安全前端 UI 指令（站内 `/` 路径导航、开关 Control Center / Dock 面板、通知横幅）、`open_editor` 及 `~/.cobyte/plugins/` 禁用态本地脚手架可直接热生效。
- **高风险强门禁**：防火墙规则变更（`builtin.egress-guard`）、未审批本地插件启用、高风险设置键（含 fail-safe 关键词兜底）、Provider 实例增删改、T3 历史数据导入、存储清理、数据库离线回收、外部隧道操作与宿主终端控制：
  1. **仅限本机活跃主会话发起**（子代理、linked 远端环境、外部非线程客户端、只读客户端一律直接拒绝且不建审批单）；
  2. 必须写入统一 `PluginApprovalStore` 队列，由人工在 CoByte Control Center 批准后经 `hostMutationExecutor` 原子执行；
  3. 全流程写入防篡改哈希链审计日志。
- **密钥零明文红线**：
  - 严禁接受或落盘明文密钥（经 `findPlaintextSecretViolation` 拦截，引导使用 `request_secret` / `secretRef`）；
  - 读取宿主设置必须经过 `ServerSettings.redactServerSettingsForClient(...)` 与 `Schema.encodeSync(ServerSettings)` 纯 JSON 序列化（避免 `Duration` `BigInt` 序列化失败及凭据泄露）。

## 5. 上游内容分析与选择性吸收规范（`pingdotgg/t3code`）

- CoByte 为全量去 T3 化的独立仓库，**不再执行机械 `git merge upstream`**；上游有价值的修复或特性统一按内容分析后以 **`idea-sync`**（提炼根因、架构思路与测试场景，在 CoByte 插件层或核心区原生重写并补齐回归测试）方式吸收。
- 每次评估或吸收上游变更后：
  1. 审计新增代码无 `.t3` / `.t3-plus` / `.bytedock` 写死运行路径且无商业遥测；
  2. 将评审结论、上游 SHA 与本地提交追加登记至 [docs/cobyte/upstream-ledger.jsonl](docs/cobyte/upstream-ledger.jsonl)；
  3. 复验 `check-zero-telemetry.ts`、`check-seams.ts`、类型检查与定向回归。
- 完整分诊机制见 [docs/cobyte/05-upstream-radar-workflow.md](docs/cobyte/05-upstream-radar-workflow.md)。

## 6. 分支开发、Worktree 与合入规范

- **日常开发分支**：日常开发一律在 `develop` 或从 `develop` 拉出的特性分支（如 `feat/*`）上进行，**不在 `main` 上直接进行日常开发**：
  - 简单开发、局部修复与小优化可直接在 `develop` 进行；
  - 大功能变动、跨模块重构或长周期需求一律从 `develop` 开新分支（`feat/*` 等）独立推进。
- **本地 Worktree 协作**：本地可保留 `main` 分支源码检出，并通过 `git worktree` 在独立目录拉出 `develop` / `feat/*` 分支并行开发（遵循下方 `Extra checkouts` 约定，worktree 放同级目录而非 `/tmp`）。
- **统一合入 `main`**：所有通过验证的开发内容最终统一合入 `main`；确认发版后再将 `develop` / 特性分支合并进 `main`，并同步远端分支。

## 7. Windows 桌面端打包与发布约定

- **打包基线与时机**：所有正式/验收打包统一**基于 `main` 分支**进行；大功能合入 `main` 后执行打包，简单优化完成后视实际需要决定是否打包。
- 标准打包命令（无需手工改写 `apps/desktop/package.json` 版本号，脚本会自动临时注入并还原）：
  ```powershell
  node scripts/build-desktop-artifact.ts --platform win --target nsis --arch x64 --build-version <ver> --output-dir release
  ```
- **Windows 本机环境常见复用与避坑项**：
  - 如已编译好 `native/resource-monitor/target/x86_64-pc-windows-msvc/release/cobyte-resource-monitor.exe` 且环境缺少 MSVC Spectre 库，可设 `$env:COBYTE_DESKTOP_REUSE_RESOURCE_MONITOR = "true"` 复用预编译二进制；
  - 务必将打包会话的 `TEMP` / `TMP` 指向无点号短路径且无祖先 `node_modules` 的目录（如 `D:\cobyte-build-tmp`），既可规避 Windows 260 字符路径限制与自包含隔离校验，也可避免 `@electron/asar` 在含点目录（如 `.t3-plus`）下原生二进制解包失配；
  - 如 `PATH` 中缺少全局 `pnpm` 导致 staging `vp install --prod` 失败，优先注入 Vite+ 托管 `pnpm` 或在短路径临时目录（如 `D:\cobyte-build-tmp\shim`）提供 `pnpm.cmd`（`@echo off` + `corepack pnpm %*`）；
  - 如 `afterSign` 阶段试跑未签名 `CoByte.exe` 预热 V8 字节码缓存时被 Windows Defender（`MsMpEng`）锁死进程句柄，可设 `$env:COBYTE_DESKTOP_UNTRUSTED_BUNDLE = "true"` 跳过构建期预热（完整保留文件与原生依赖校验，应用首启自动生成缓存）；
  - 在未全局注册 `vp` 的 Windows PowerShell 会话执行 `git commit` 前，先将 `<repo>\node_modules\.bin` 前置到 `$env:PATH`，以确保 `.vite-hooks/pre-commit` 可正常调用 `vp staged`；
  - 打包中断或结束后检查 `.desktop-build.lock` 与 `git status`，确保临时修改的 `package.json` 已恢复干净。
- 发布版本与安装包上传需由开发者明确授权（不自动在每次合并 `main` 时静默发布）。

## 8. CoByte 文档与进度入口

- 核心架构设计总索引：[docs/cobyte/README.md](docs/cobyte/README.md)
- 开发进度与发布总账：[docs/cobyte/DEVELOPMENT_STATUS.md](docs/cobyte/DEVELOPMENT_STATUS.md)
- OpenSpec 变更规格与验收证据：[openspec/changes/](openspec/changes/)

---

# CoByte (Upstream Base Guide)

CoByte is a minimal GUI for coding agents. A Node WebSocket server wraps provider CLIs and agents (Codex, Claude Code, Cursor, Grok, OpenCode, Antigravity, Kiro, Pi, Muse Code, fx) and serves web, desktop, and mobile clients.

You can think of CoByte as an open source "bring-your-own-subscription" alternative to apps like Claude Desktop, Codex App, Cursor Glass and Conductor.

## What makes CoByte special?

We have over 500,000 users who love CoByte. It's important we maintain the things they love as we continue to iterate on the product. Here's a brief list of the things we can never compromise on.

### 1. Open at the core

CoByte is truly open. We share our roadmap, we share how we think about things, and of course we share all our code. A large number of our users run forks (our MIT license covers source code only, not CoByte's trademarks or branding; see [TRADEMARK.md](TRADEMARK.md)). We work in the open, and should strive to stay that way.

### 2. Performance without compromise

Lots of apps have gotten bogged down with bad tech decisions and "slop". We have not, and we're proud of the performance of CoByte. We regularly audit for performance regressions, often caused by sending too much data over websockets, css animations causing gpu spikes, lists being hard to render, and more. Make sure all changes are considerate of performance impact.

### 3. Remote ready

The architecture of CoByte's websocket layer (`t3`) enables a lot of awesome remote features. These have become core to the product. Whether users are connecting directly over their local network, using Tailscale, or leaning in fully with CoByte Connect (our tunnel solution, also in this repo), we need to make sure new features are properly supported.

### 4. Multi-surface

CoByte has 3 key app surfaces: **web**, **desktop**, and **mobile**.

**Web** is kind of two surfaces, as we have the public facing "app.cobyte.didyou.eat" as well as locally hosting the web app through the `cobyte` command. Both need to be supported by all new features where reasonable.

**Desktop** is the main surface most users install first. It's a full Electron app that bundles the server runner as well. The desktop app can also be used as the host server, allowing remote connections from app.cobyte.didyou.eat or the mobile app.

**Mobile** is a React Native app for both iOS and Android, available on the App Store and Google Play. The mobile app allows for connecting to any CoByte server to control work remotely.

## A note from Theo

I like ambitious ideas, simple systems, and software that feels obvious. Do not preserve complexity just because it already exists. Do not introduce machinery because it looks architecturally impressive. Understand the real constraint, then fight for the smallest model that makes the correct behavior unsurprising.

Channel both "measure twice, cut once" and "yagni". Fight scope creep. Try to honor the dev's intent in both a minimal and realistic fashion.

The rest of this document is meant to help you navigate the codebase and make changes effectively. Think of these instructions less as "hard rules", more as "good defaults". The developer's preferences should be able to override anything here.

Of note: Most CoByte contributions will come from CoByte itself, often controlled remotely. This means you should be careful about accessing data, killing dev servers, and other things that may damage the CoByte instance that the contributor is using.

Never start the installed desktop app (CoByte or CoByte) from a console window you or your script opened, for example with `Start-Process` or `start` in a `.cmd` or PowerShell window. The app stays tied to that console, so closing the window also closes the app. Leave starting it to the developer, from the Start menu or a desktop shortcut, and tell them when it needs a restart.

## Terminology

- **you** = the agent reading this file. **we / us / maintainers** = Theo, Julius, and the people building CoByte. **user** = person driving coding agents in CoByte. **agent** = coding agent running inside CoByte.
- Domain terms (environment, project, thread, turn, provider, checkpoint, etc.): [00_glossary.md](docs/internals/00_glossary.md).

## The three ways to hurt yourself

1. **Killing by pattern.** Never `pkill -f`, `pgrep | kill`, or `kill` a PID you found by matching a name, path, or worktree string. Your own agent process has this worktree's path in its argv, and this machine runs several other dev servers at once. Kill only a PID you captured at spawn, or the owner of your port from `ss -H -ltnp` after confirming `/proc/<pid>/cwd` is your worktree.
2. **Writing to the live install.** `~/.cobyte/userdata` is the developer's real CoByte database, in use while you work. Reading or copying from it is fine. Never start a server against it, never open it read-write, never clean it up.
3. **Baking in origins.** Never set `VITE_HTTP_URL` or `VITE_WS_URL` for dev. Dev is single-origin and Vite proxies `/api`, `/ws`, `/oauth`, and `/.well-known`. Setting them bakes localhost into the bundle and silently breaks every remote browser.

## Hit every surface

The most common defect in this repo is a change that works on the path you tested and is missing everywhere else. Before calling frontend work done, walk this list and say which entries applied:

- **Entry points.** Chat view, Settings, command palette, and keybindings. Fixing one is not fixing the feature.
- **Clients.** Web, desktop (Electron shell/IPC), and mobile (React Native). Shared logic lives in `packages/client-runtime`.
- **Providers.** Every provider adapter needs a decision, even if the decision is "not supported here".
- **Agents.** Capabilities a user triggers should be service methods reachable by MCP tools and scheduled tasks, not inline handler code.
- **Contracts.** Wire changes go in `packages/contracts` so server, web, mobile, and desktop follow.
- **Reverse states.** Every way in needs a way out and a way to see it (snooze/unsnooze, close/reopen). A one-way door is a bug.
- **Connection modes.** Local, remote/relay, and tunnel; multi-device and multi-environment.
- **Languages.** Translate user-facing copy in `apps/{web,mobile}/src/i18n/translations` (`vp run i18n:generate` / `vp run i18n:check`) and `apps/marketing/src/i18n`. See [14_i18n.md](docs/internals/14_i18n.md).
- **Docs.** Check whether the change makes existing guidance inaccurate. Follow [Documentation](#documentation).

## Dev servers and test data

See [00_development.md](docs/operations/00_development.md) for setup, ports, seeding (`vp run migrate-dev-db`), and [reusable dev auth](docs/operations/00_development.md#reusable-dev-credential). Agent-specific rules:

- **Worktree setup:** Wait while `.t3/setup-running` names a live PID; do not run `vp i` concurrently. If no `.t3/setup-*` marker exists, run `vp i` yourself.
- **Process lifecycle:** Start dev servers, Metro, and builds from your own shell so they exit with your session—never detach with `systemd-run`, `nohup`, `setsid`, or `tmux` unless asked. Stop background tasks with your harness's own stop (`vp` does not forward SIGTERM to child Vite/server processes).
- **Sharing (`vp run dev --share`):** Wait for `pairingUrl:` and hand the full URL to the user. Never wire `tailscale serve` by hand, open the URL yourself, or consume the user's one-time pairing link. Mint another with `node apps/server/src/bin.ts pair` if needed.
- **Test data:** Always copy in (never symlink) and refresh `statev2.sqlite`, not `state.sqlite`. Bring `secrets` / `settings.json` only if the flow under test needs them.
- **Extra checkouts:** Put `git worktree add` next to this worktree, not in `/tmp`, and remove it when done.

## Verifying

- Before you push, run `vp run check:changed`. **Do not run repo-wide checks** (`vp check`, `vp run -r test`, `vp run -r typecheck`) unless asked—CI owns the full suite.
- Iterate with `vp test run <files>` (add `-t "<name>"` for large files) and `vp run typecheck` (`effect-tsgo tsrs --noEmit`). Run `node -e` snippets from the owning package (`effect` does not resolve from repo root).
- Follow [15_testing.md](docs/internals/15_testing.md) for what to test, bug-fix proof, draining async work (no sleeps/polling), web browser tests (`await using screen = await render(...)`), and real-app [Scenarios](docs/internals/15_testing.md#scenarios) (`vp run scenarios:prove`).
- Give user-visible frontend changes one integrated pass in a real client: `test-cobyte-app` for web, `test-cobyte-mobile` for mobile (primary agent only; subagents do not launch dev servers). Inspect the rendered result and walk the flow as a user using the feature—checking layout, visual hierarchy, and ergonomics—and fix anything rough until you are satisfied before handing back. Use the free `Replay (dev)` provider unless the change depends on a real provider (then pick its cheapest model, e.g. Haiku or Luna). On mobile, run `vp run mobile:install <ios|android> [device-id]` before Metro rather than rebuilding from scratch.

## Evals

`evals/` checks how real models behave with CoByte's model-facing text: agent instructions, MCP tool descriptions and schemas, and generated titles. Before changing that text, read [evals/README.md](evals/README.md) and run the evals it names. When fixing a model behavior bug, add a case that fails before the fix.

## Pull requests

- Never make a PR unless the developer explicitly asks you to do so.
- `origin` is not always GitHub. Check `git remote get-url origin` before your first forge command and use that forge's CLI and skill. See [Forge mirror](docs/operations/00_development.md#forge-mirror-optional).
- Conventional commit titles, plain language: `fix(web): new threads no longer spike CPU`.
- Body: the problem in a sentence or two, then how you fixed it. End with the model and harness that did the work.
- UI changes need before/after images; motion or timing needs a short video. Upload PR evidence to GitHub—never commit PR-only screenshots or assets.
- One request is one PR. Split only when asked. Outside contributions follow [CONTRIBUTING.md](CONTRIBUTING.md#one-problem).
- On develop, the installed CoByte's Quick local update notices builds (p run dist:desktop:win:x64) and commits by itself. When a session ends with uncommitted source changes it should see, run p run notify:local-update. Do not run it on main.
- Every time you merge into main, also publish a CoByte GitHub release from the merged main, following [Publish on every merge to main](docs/operations/03_release.md#publish-on-every-merge-to-main), so other machines update to the latest version. This merge is the developer's standing approval for that release. Publish at other times only when the developer asks or a release is clearly needed, and confirm first.
- When babysitting: call watch_pull_request and end your turn. CoByte wakes you on checks, comments, or conflicts. Do not poll or sleep. Verify each bot finding against the source, fix real ones, dismiss false positives with a written reason. Stay quiet when nothing is new; stop when bots are green on the latest commit.

## Documentation

Most code changes do not need an internal documentation change. Agents can read the code.

- `docs/internals/` is for architectural decisions and their reasons, constraints that span components, and implementation traps that are hard to discover from the source. Before adding a paragraph, ask what a maintainer would get wrong without it. If reading the relevant code answers the question, leave it out.
- Do not document every feature, enumerate fields, methods, constants, timeouts, or migration numbers, narrate control flow, maintain file catalogs, or append PR summaries. Anything that can drift will drift; types, tests, and code already record the implementation. The glossary defines shared vocabulary; it is not a feature index.
- A local reason the code can't show goes in a short nearby code comment. Use an internal doc when the reasoning crosses boundaries or needs context the code cannot carry well. Link to the relevant source instead of copying it.
- When a documented decision or constraint changes, rewrite or remove the affected text. Do not append another account of the new behavior. A new internal page needs a distinct, durable reason to exist.
- `docs/user/` helps users accomplish tasks in the shipped product's voice, without implementation details or contributor tooling. Focus on what a feature does, how to start, and anything unintuitive—not descriptions of buttons, layouts, or UI tweaks.
- `docs/operations/` holds maintainer setup, release, and debugging runbooks. Keep end-user server instructions in `docs/user/`.

## Plans and work artifacts

- Do not commit implementation plans, research notes, or agent scratch files (keep temporary material outside the worktree).
- Track active maintainer work in its GitHub issue or project item; external proposals belong in Ideas discussions. A merged PR is the implementation record.

## Where code lives

- `apps/server` - WebSocket, event-sourced orchestration (`Orchestrator` → `EventSink` → `EffectWorker`), providers, checkpointing. Read [02_effect-services.md](docs/internals/02_effect-services.md) and `.repos/effect/LLMS.md`.
- `apps/web` - React/Vite UI. `apps/desktop` wraps it; `apps/mobile` is React Native; `apps/marketing` is the site.
- `packages/contracts` - Effect/Schema wire contracts plus small derived helpers. No heavy runtime logic.
- `packages/shared` - shared runtime utils, subpath exports, no barrel.
- `packages/client-runtime` - client connection and domain state shared by web and mobile.
- `.repos/` - vendored read-only references. Never edit or import from them (`vpr sync:repos` updates them; if sparse-checked-out, read via `git show origin/main:.repos/<path>`).

### Internal docs by area

Read the matching doc before changing code in that area; code review enforces them.

| Area                                       | Read first                                                                                                                                                                                        |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Architecture & orchestration               | [00_glossary.md](docs/internals/00_glossary.md), [01_architecture.md](docs/internals/01_architecture.md)                                                                                          |
| Server Effect services & errors            | [02_effect-services.md](docs/internals/02_effect-services.md)                                                                                                                                     |
| Providers & ACP                            | [03_providers.md](docs/internals/03_providers.md)                                                                                                                                                 |
| Auth, MCP, guest links, assets, security   | [04_environment-auth.md](docs/internals/04_environment-auth.md), [SECURITY.md](SECURITY.md)                                                                                                       |
| Remote routes, peer links, previews        | [05_remote.md](docs/internals/05_remote.md)                                                                                                                                                       |
| CoByte Connect & relay                     | [06_cobyte-connect.md](docs/internals/06_cobyte-connect.md)                                                                                                                                       |
| Server updates & crash recovery            | [07_server-updates.md](docs/internals/07_server-updates.md)                                                                                                                                       |
| Telemetry & analytics                      | [08_product-analytics.md](docs/internals/08_product-analytics.md)                                                                                                                                 |
| Client connection & sync runtime           | [09_connection-runtime.md](docs/internals/09_connection-runtime.md)                                                                                                                               |
| Web UI primitives, styles & React Compiler | [10_web-ui.md](docs/internals/10_web-ui.md)                                                                                                                                                       |
| Mobile layout, navigation & dev lifecycle  | [11_mobile-layout.md](docs/internals/11_mobile-layout.md), [12_mobile-navigation.md](docs/internals/12_mobile-navigation.md), [13_mobile-development.md](docs/internals/13_mobile-development.md) |
| Translations & UI copy                     | [14_i18n.md](docs/internals/14_i18n.md)                                                                                                                                                           |
| Writing & reviewing tests                  | [15_testing.md](docs/internals/15_testing.md)                                                                                                                                                     |
| Wire budgets, server metrics & perf        | [16_performance-regressions.md](docs/internals/16_performance-regressions.md)                                                                                                                     |
| Repo & package scripts                     | [17_scripts.md](docs/internals/17_scripts.md)                                                                                                                                                     |

## Taste

- Complexity belongs at the adapter boundary. Orchestration stays pure, UI stays dumb.
- Client mutations use `createEnvironmentRpcCommand`, declare protected methods in `CLIENT_GUARDED_RPC_SCOPES`, and gate UI with `permissionAtom` (server stays authoritative). Keep raw RPC clients inside `rpc/`.
- Server features are Effect services using `Effect.fn("Service.operation")` with thin transport handlers; see [02_effect-services.md](docs/internals/02_effect-services.md).
- `apps/web/src/components/ui` exports own their look (`shadcn/no-restyle` enforces this); see [10_web-ui.md](docs/internals/10_web-ui.md).
- Inferred types over annotations. `any` is the enemy.
- Default to no comment. Write one only for a constraint, external quirk, or invariant the code can't show (1–4 lines max; `cobyte/no-low-value-comments` enforces this).
- React effects are only for synchronizing with external systems. Derive in render and act in handlers; any remaining effect states its reason via `// oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- <why>`.
- No continuously repainting animations; they peg the GPU on high-refresh displays.
- Security matters, but do not over-index on dev-mode or maintainer-only features. Read [SECURITY.md](SECURITY.md) before auditing or triaging reports.
- If a rule here fights the task in front of you, say so loudly and get a human sign-off before breaking it.
