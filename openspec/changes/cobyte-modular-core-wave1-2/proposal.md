# Proposal: Modular Core Slimming, Per-Arch Packaging & Plugin Distribution Platform (Wave 1–2)

## Why

独立仓库 `cobyte-repo`（`kaku1210/CoByte`）虽已完成去 T3 化、独立根历史与数据目录隔离（`~/.cobyte/`），但内部仍完整背负着上游单体的历史体量与“名义插件、实际写死进宿主”的结构债：

1. **安装包与运行数据双膨胀**：当前 `CoByte-0.1.0-x64.exe` 达 **210.5 MB**（解压约 **720 MB**），其中包含大量纯打包泄漏与非核心重资产——如 `patches/*.patch`（16.7 MB）、`node-pty` 的 `.pdb` 调试符号（10.1 MB）、`playwright-core` 双份打包（24.2 MB）、5 个 3D `.glb` 模型（11.5 MB）、重复的原生二进制、`@clerk/*` 与 `@statsig/*` 商业云/遥测残留；同时运行时 `~/.cobyte/userdata` 缺乏上限治理（历史迁移库可达 **3.5 GB** 以上）。
2. **源码体量与依赖攻击面过重**：仓库仍保留旧版 React Native `apps/mobile`（~18.5 万行，未来将按 `docs/cobyte/10-*` / `12-*` 单独重做极轻远控客户端）、`apps/marketing`、6 个冷门源码托管平台、`issue-tracker-linear`、`device` 模拟器及商业云逻辑，违背 **「安全 > 性能与资源预算 > 操作舒适 > 便捷 > 画面」** 的工程优先级。
3. **macOS 分发架构与默认插件形态需定型**：
   - macOS 必须明确采用 **按架构独立打包（`arm64` 主推 DMG + `x64` 独立 DMG，禁止常规发布 `universal` 胖包）**，既节省 ~85–105 MB/包下载与更新流量，也方便后续平滑淘汰旧版 Intel Mac；
   - `GitHub`、`GitLab`、`Preview`、`SnapShot` 四个高频能力需要确立为 **随安装包预装且默认开启的官方插件**（位于只读 `resources/bundled-plugins/`，开箱零等待、可停用/可被 `~/.cobyte/plugins/` 独立升级），而其他非主力 Provider、Office WASM、语音、Bots、迁移器与 X-Ray 则在 Wave 3 全部走按需下载插件。
4. **缺少真正的插件安装器、成品直载热重载与动态扩展注册口**：当前 `@cobyte/plugin-kernel` 已具备 `esbuild` 源码热编译与 Revision Pinning，但缺少**安全验签的 `.tgz` 插件安装/更新/卸载引擎（严禁用户端 `npm install`）**、**预编译 `server.cjs` 零编译直载**，以及 **Provider / SCM / 前端懒加载 UI / Desktop 主进程** 4 个开放扩展注册表。若不先补齐 Wave 2 底座，Wave 3 的真实插件拆分无法干净落地。

本 OpenSpec 变更为第一期（**Wave 1 + Wave 2**），严格遵循 [14-modular-core-and-plugin-distribution-policy.md](../../../docs/cobyte/14-modular-core-and-plugin-distribution-policy.md)：先用 Wave 1 完成源码物理减法、打包去冗、macOS 分架构规则与运行数据上限治理；再用 Wave 2 落地插件安装器、预装 4 默认插件装载目录、双模热重载与 4 个动态扩展注册表，为第二期（Wave 3）全面业务插件拆分扫清全部障碍。

## What Changes

### Wave 1 · 源码大减法、打包净化、macOS 分架构独立打包与数据上限治理

- **源码物理裁剪（保护新移动端架构文档）**：
  - 物理移除旧 React Native `apps/mobile` 及旧移动端脚本/检查（`mobile:*`、`lint:mobile`、`screenshots:mobile`、`icons:export:android` 等），同时**强制完整保留** `docs/cobyte/10-remote-client-and-relay-architecture.md` 与 `docs/cobyte/12-pc-and-mobile-joint-integration-plan.md` 两份新移动端/轻网页版架构文档；
  - 物理移除 `apps/marketing`（官网迁移独立仓库维护）；
  - 彻底剥离商业云与遥测残留：`@clerk/*`（`clerk-js`/`electron`/`electron-passkeys`/`react`）、`@statsig/*`、`apps/server/src/cloud`、`apps/server/src/guest`、`apps/server/src/feedback` 及前端 `components/clerk` / `components/cloud`；
  - 物理移除 6 个冷门源码托管包（`source-control-{azure-devops,bitbucket,forgejo,gitcafe,tanstack-source,cursor-origin}`）与 `issue-tracker-linear` / `apps/server/src/issue`；
  - 物理移除模拟器模块 `apps/server/src/device`、`apps/web/src/components/device` 与全部 5 个 `.glb` 3D 模型（11.5 MB）；
  - 将 `seam-ledger.json` 与 `scripts/check-seams.ts` 演进为 **Core 与 Plugin 架构边界守卫**（不再假设 `git merge upstream`）。
- **双端打包净化与 macOS 按架构独立打包**：
  - 修复 `scripts/build-desktop-artifact.ts`：严禁将 `patches/*.patch`、`*.pdb` 调试符号打入生产 `server.asar` / `app.asar`；去重 `playwright-core`（仅保留单份）、`@napi-rs/keyring`、`OpenConsole.exe` 与 `cobyte-resource-monitor`；
  - **macOS 强制分架构独立打包**：标准构建与 CI 发布分别产出独立 **`darwin-arm64` DMG（主推）** 与独立 **`darwin-x64` DMG（兼容旧机）**，移除常规发布路径上的 `universal` 合并胖包目标并确保 `electron-updater` 按宿主机架构自动匹配更新；
  - 预留只读内置插件打包槽位 **`resources/bundled-plugins/`**，用于在桌面安装包内随包承载 4 个默认开启官方插件（`official.scm-github`、`official.scm-gitlab`、`official.preview`、`official.snapshot`）。
- **运行时磁盘上限治理（`~/.cobyte/userdata`）**：
  - 为日志（`logs/`）、附件缓存（`attachments/`）与 SQLite 历史库（`statev2.sqlite` / `usage-estimates.sqlite`）建立可配置的软上限、自动轮转与一键空间回收策略（遵守高风险审批/主会话安全边界）。

### Wave 2 · 插件安装与分发系统、双模热重载与 4 个开放扩展注册表

- **签名插件索引与安全安装器（`PluginInstaller` · 零 `npm install`）**：
  - 定义签名 `registry.json` 规范（含插件元数据、`minApiVersion`、按 `noarch`/`win32-x64`/`darwin-arm64`/`darwin-x64` 过滤的预编译 `.tgz` 下载地址、`sha256` 哈希、权限摘要与 **Ed25519 清单签名**）；
  - 在 `@cobyte/plugin-kernel` 与 `apps/server/src/plugins/` 实现 `PluginInstaller`：经 `EgressGuard` 拉取 `.tgz` → 校验 Ed25519 签名 + SHA-256 + `minApiVersion` → 人工权限确认 → 原子解压至 `~/.cobyte/plugins/<pluginId>/<version>/` → `mtimeMs` CAS 写 `plugins.yml` → 触发热重载；
  - 支持离线/本地 `.tgz` 安装、版本更新与干净卸载（调用 `dispose()`、删代码目录、可选同步清理 `plugins-data/<id>.sqlite`）；
  - 落实两层插件目录发现与优先级：`resources/bundled-plugins/`（随包预装 4 个默认开启官方插件，默认 `enabled: true`）与 `~/.cobyte/plugins/`（用户按需安装与版本覆盖，优先级高于只读预装目录）。
- **热重载系统 2.0（预编译成品直载 + 开发源码热编 + 诚实原生生命周期）**：
  - 扩展 `packages/plugin-kernel/src/hotReload.ts`：对包含预编译 `dist/server.cjs` 的已安装/预装插件直接校验内容哈希并载入 `vm.compileFunction` + `HostModuleRegistry`（零 `esbuild` 编译延迟）；保留本地源码目录的 `esbuild` 白名单热编与 `kept-previous-on-error` 回滚能力；
  - 对含原生二进制（`.dll`/`.node`）或 Electron 主进程能力的插件建立诚实生命周期：优先子进程释放文件句柄；遇到 Windows 文件锁（`EBUSY`）或主进程插件变更时写入待清理队列并提示一键 `relaunchApp` 重启生效。
- **四个开放宿主扩展注册表**：
  1. **Provider Driver Registry**：Core 默认注册 `Claude`、`Codex`、`Antigravity` 与通用 `ACP` 四个内置驱动，打破闭合联合限制，支持外部 Provider 插件动态注册/注销；
  2. **SCM Adapter Registry**：Core 保留本地 Git，支持 `official.scm-github`、`official.scm-gitlab` 及社区托管平台插件动态注册；
  3. **Frontend Lazy UI Module Loader**：在 12 冻结原语之外，提供带哈希校验的插件版本化前端懒加载 ES 模块挂载协议（`/api/plugins/<id>/<version>/client/*` + 严格 CSP）；
  4. **Desktop Main-Process Plugin Bridge**：为 `official.preview` 与 `official.snapshot` 提供受控 Electron 窗口/IPC/生命周期注册桥，为 Wave 3 完整拆出做好契约对齐。
- **Control Center 插件管理界面升级**：
  - 在现有 CoByte Control Center 中新增已安装/预装/可安装插件视图（清晰标注「预装默认开启」与「按需安装」）、下载进度、权限声明审核、一键启停/更新/卸载（含可选清数据）及重启生效提示，并同步 10 语言 i18n。

## Capabilities

### New Capabilities

- `cobyte-core-slimming-and-packaging`: Core repository physical pruning (preserving new remote/mobile docs `10-*` & `12-*`), desktop packaging leak elimination & `playwright-core` deduplication, strict per-architecture macOS DMG (`arm64` / `x64`, prohibiting `universal`), `resources/bundled-plugins/` packaging slot for the 4 default-enabled plugins, and `~/.cobyte/userdata` storage cap governance.
- `cobyte-plugin-installer-and-registry`: Signed `registry.json` discovery, Ed25519 + SHA-256 verified prebuilt `.tgz` installation/update/uninstall without end-user `npm install`, two-tier plugin discovery (`resources/bundled-plugins/` for the 4 default-bundled plugins + `~/.cobyte/plugins/` user installs & overrides), and Windows `EBUSY`-safe deferred cleanup / `relaunchApp` prompts.
- `cobyte-plugin-extension-registries`: Four open runtime extension registries — Provider Driver Registry (4 built-in Core providers + dynamic plugins), SCM Adapter Registry (local Git Core + dynamic GitHub/GitLab plugins), Frontend Lazy UI Module Loader, and Desktop Main-Process Plugin Bridge.

### Modified Capabilities

- `plugin-config-hot-reload`: Extend existing canonical specification in `openspec/specs/plugin-config-hot-reload/spec.md` to support two-tier (`resources/bundled-plugins/` + `~/.cobyte/plugins/`) discovery with default-enabled bundled plugins, prebuilt `dist/server.cjs` fast zero-compile loading alongside dev source `esbuild` hot-reload, and honest restart/child-process semantics for native/Electron plugins.

## Impact

- **受影响包与路径**：
  - 删除：`apps/mobile/`、`apps/marketing/`、`packages/source-control-{azure-devops,bitbucket,forgejo,gitcafe,tanstack-source,cursor-origin}/`、`packages/issue-tracker-linear/`、`apps/server/src/{cloud,guest,feedback,device}/`、`apps/web/src/components/{clerk,cloud,device}/`、`apps/desktop/src/app/DesktopClerk.ts` 及对应旧脚本与测试；
  - 修改：`package.json`、`pnpm-workspace.yaml`、`knip.jsonc`、`seam-ledger.json`、`scripts/check-seams.ts`、`scripts/build-desktop-artifact.ts`、`scripts/i18n-check.ts`、`.github/workflows/*`；
  - 修改/新增：`packages/plugin-sdk`、`packages/plugin-kernel`、`packages/contracts`、`packages/provider-core`、`packages/source-control-core`、`apps/server/src/{persistence,provider,sourceControl,plugins,ws.ts,server.ts}`、`apps/desktop/src/{main.ts,preload.ts,ipc}`、`apps/web/src/components/plugin/` 与 `apps/web/src/i18n/translations/*.json`；
  - 文档同步：`docs/cobyte/14-modular-core-and-plugin-distribution-policy.md`（及 `.zh-CN.md`）、`docs/cobyte/README.md`、`docs/cobyte/DEVELOPMENT_STATUS.md`、`AGENTS.md`。
- **绝对保护清单（严禁误删或误改）**：
  - `docs/cobyte/10-remote-client-and-relay-architecture.md` 与 `docs/cobyte/12-pc-and-mobile-joint-integration-plan.md`；
  - `~/.bytedock/`、`~/.t3/`、`~/.t3-plus/` 及同工作区其他历史仓库（`bytedock-repo`、`t3code`）。
- **非目标（留待第二期 Wave 3 独立 OpenSpec）**：
  - 本变更**暂不执行**将 Office WASM（98 MB）、语音 `transcribe-cpp`（53 MB）、7 个非主力 Provider（含 `@cursor/sdk`）、Bots 6 通道、Legacy Importer、Token X-Ray 以及 4 个预装插件（`GitHub`/`GitLab`/`Preview`/`SnapShot`）的完整业务代码迁出主体工程（Wave 2 仅完成其安装/预装目录、注册表契约与端到端冒烟验证，真实业务大迁移在 Wave 3 独立推进）；
  - 本变更不更换 Electron / Node / React 技术栈，不发布公开 GitHub Release 或 npm 包（需人工另行确认）。
