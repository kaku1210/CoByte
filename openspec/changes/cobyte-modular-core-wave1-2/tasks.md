# Tasks: Modular Core Slimming, Per-Arch Packaging & Plugin Distribution Platform (Wave 1–2)

> **当前状态**：`WAVE_0_1_2_BASE_CONSOLIDATED`（分支 `feat/cobyte-modular-core-slimming` 已完成 Wave 0 → Wave 1 → Wave 2 全部代码实现、自动化门禁与 Windows x64 NSIS 真机打包/离线首启验收 `5.3`，保护文档 `10-*` / `12-*` 零触碰；`5.4` macOS 真机分架构验收按用户决定标为 `DEFERRED` 延期至具备 macOS 环境后补验；Windows GUI 交互手感留待用户统一抽检）。
> **实施分支**：`feat/cobyte-modular-core-slimming`（基于 `develop` `2153c69`）。

---

## 0. Wave 0 · 基线冻结与边界准备

- [x] 0.1 冻结实施前性能与体积基线：已记录 `release/CoByte-0.1.0-x64.exe`（`220,721,255` B，解压 719.5 MB，39 `.patch` / 2 `.pdb` / 5 `.glb` / 双份 `playwright-core` / 3x `keyring`/`OpenConsole`/`resource-monitor`）与 `vp run test:perf:v2-wire` 基线（503/508，5 项为既有 rebrand 失败）；`node scripts/server-metrics.ts run --quick` 在本机因缺少 `claude` CLI 记为 `BLOCKED`。
- [x] 0.2 保留 14 处既有 `seam-ledger.json` 守卫（显式基于 `--base develop`），在 `scripts/check-seams.ts` 新增 R4 反向依赖规则（阻止 pruned 包/`@clerk/*`/Core 直连 `../plugins/*`/`plugin-ui-renderer` 引入 `effect`），`scripts/check-seams.test.ts`（9/9 PASS）与 `node scripts/check-seams.ts --base develop`（PASS，104 变更文件）通过。

## 1. Wave 1 · 源码物理裁剪（保护新移动端文档与共享基础模块）

- [x] 1.1 物理移除旧 React Native `apps/mobile/`、`apps/marketing/`、18 个移动端 `.patch` 与对应工作流/脚本/配置（`vite.config.ts`、`knip.jsonc`、`third-party-licenses`、`ci.yml`、`ci-changes.cjs` 等）；**已核验 `docs/cobyte/10-remote-client-and-relay-architecture.md` 与 `docs/cobyte/12-pc-and-mobile-joint-integration-plan.md` 存在且零修改**。
- [x] 1.2 物理剥离桌面/Web/打包链路中的 `@clerk/*` 与 `electron-store`（`DesktopClerk.ts`、`stageClerkPasskeyNativeBinaries`、`preload.ts`、`apps/web/src/components/clerk`、`apps/web/src/cloud/managedAuth.tsx` 改本地优先），**完整保留 `apps/server/src/cloud/` 供本地 CLI/SSH/Relay 使用的核心模块**（`@statsig/*` 归 Wave 3 随 `@cursor/sdk` 清除）。
- [x] 1.3 物理移除 6 个冷门源码托管包（`packages/source-control-{azure-devops,bitbucket,forgejo,gitcafe,tanstack-source,cursor-origin}`）与 `packages/issue-tracker-linear`，**保留共享 `apps/server/src/issue/` 供 GitHub/GitLab 共用**，清理 `issueLinks.ts` Linear 引用与 `Orchestrator.ts` `canonicalizeGitCafePullRequestUrl`。
- [x] 1.4 物理移除模拟器模块与 3D 资产（`apps/server/src/device`、`apps/web/src/components/device` 含 5 `.glb`、`packages/client-runtime/src/device`、Expo GraphQL、`McpHttpServer.layerDeviceToolkit`、设备面板），并将 `agentContextBudget.json` `mcpToolListJsonBytes` 从 `63,599` 降至 `62,175`（`AgentContextBudget.test.ts` 2/2 PASS）。
- [x] 1.5 验证 Wave 1 源码裁剪门禁：`vp install`（`+147 -337`，43 workspaces）、受影响 8 个 workspace `effect-tsgo`、10 语言 `node scripts/i18n-check.ts`、`node scripts/check-zero-telemetry.ts`、`vp run knip:check:files`（0 unused files / 0 unused deps；注：`knip:check:exports` 仍存在历史共享导出供后续 Wave 3 清理）均通过。

## 2. Wave 1 · 双端打包净化、macOS 分架构独立打包与运行数据上限治理

- [x] 2.1 在 `scripts/lib/packaged-artifact-hygiene.ts` 与 `scripts/build-desktop-artifact.ts` 落地 post-install/pre-ASAR 净化（`pruneStagedArtifactBloat` 过滤 `patches/`、`.pdb`、`.glb`、`.map`、`node-pty/third_party/conpty` 与冗余 prebuilds）、`playwright-core` 单份去重（移除 `apps/desktop` 重复份）、`cobyte-resource-monitor` 去重与 `assertCleanPackagedArtifacts`（5/5 单测 PASS）。
- [x] 2.2 落地 **macOS 按架构独立打包** 规范：`build-desktop-artifact.ts` 拒绝 macOS `universal`（仅 `arm64`/`x64`），`inspectMachOArchitectures` 校验 `darwin-arm64` 与 `darwin-x64` 单架构 Mach-O 纯净，`merge-release-update-manifests.ts` 新增 `--allow-mac-arm64-only`（默认严格配对不变，6/6 单测 PASS）。
- [x] 2.3 在 `apps/desktop/bundled-plugins/` 落地 4 个默认开启官方插件（`official.scm-github`、`official.scm-gitlab`、`official.preview`、`official.snapshot`）的 `cobyte-plugin.json` 与预编译 `dist/server.cjs`，接入 `DESKTOP_EXTRA_RESOURCES` 映射到 `resources/bundled-plugins/` 并纳入打包卫生校验。
- [x] 2.4 实现 `apps/server/src/persistence/StorageRetentionService.ts`（日志 14 天 / 64 MB 软上限并硬保护哈希链审计日志、孤儿附件 256 MB 软上限复用 `sweepStalePendingAttachments`、SQLite/WAL 体积诊断对接 `DatabaseStorage`），接入 `HostControlService`/`McpHttpServer`/`server.ts`，4/4 单测 PASS。

## 3. Wave 2 · 签名插件注册表、安装器与双模热重载 2.0

- [x] 3.1 扩展 `@cobyte/plugin-sdk`（`manifest.ts` 增补 `entryMode`/`runtimeKind`/`minApiVersion`/`defaultEnabled`/`description`/`clientAssets`，新增 `registry.ts` 签名目录契约）并在 `@cobyte/plugin-ui-renderer/src/moduleProtocol.ts` 锁定零 `effect` 跨端签名 ESM/WASM UI 模块协议（2/2 单测 PASS，R4 守卫已锁定零 `effect`）。
- [x] 3.2 在 `@cobyte/plugin-kernel` 实现 `tarExtract.ts`（防路径穿越/符号链接/限额纯 Node `.tgz` 解压）与 `installer.ts`（Ed25519 验签、`os/arch` + `minApiVersion` 筛选、`EgressGuard` + HTTPS 白名单与逐跳重定向校验、SHA-256 与权限扩张拦截、CAS `activeVersion` 切换/回滚、Windows `EBUSY` 延迟清理队列 `pending-plugin-cleanup.json` 与启动前安全清理），4/4 单测 PASS。
- [x] 3.3 在 `apps/server/src/plugins/PluginControlPlane.ts` 落地两层插件目录发现与优先级装载（只读 `resources/bundled-plugins/` 4 默认预装插件离线默认启用、尊重显式 `enabled: false`、兼容 `~/.cobyte/plugins/` 平铺与 `<id>/<version>/` 布局、未审批用户层不得静默覆盖预装版、支持 `revertBundledPlugin` 与 `uninstallPlugin`），`plugins.twoTier.test.ts` 2/2 PASS、`plugins.controlPlane.test.ts` 6/6 PASS、`plugins.fullControl.test.ts` 2/2 PASS。
- [x] 3.4 升级 `packages/plugin-kernel/src/hotReload.ts` 与 `PluginControlPlane.ts` 为双模热重载 2.0：支持 `prebuilt` 验哈希零 `esbuild` 直载与 `source` 热编回滚、修复启用集归零不发空 Revision 缺陷、按 `runtimeKind` 触发 `onBeforeSwapNative` 或标记 `restartRequiredPlugins`，`hotReload.prebuilt.test.ts` 2/2 PASS。

## 4. Wave 2 · 四个开放宿主扩展注册表、预装薄适配器与 Control Center UI

- [x] 4.1 实现 `apps/server/src/provider/ProviderDriverRegistry.ts`：显式区分 4 个永久核心驱动（`claudeAgent`、`codex`、`antigravity`、`acpRegistry`）与 7 个 Wave 3 待迁出过渡驱动（保留既有 11 驱动零破坏），支持运行时动态注册与 `Scope` 绑定注销，`ProviderDriverRegistry.test.ts` 2/2 PASS。
- [x] 4.2 扩展 `apps/server/src/sourceControl/SourceControlProviderRegistry.ts` 并新增 `apps/server/src/plugins/ScmPluginBridge.ts`：支持动态 `registerAdapter` 与 `official.scm-github`/`official.scm-gitlab` 启停门控（停用后对应托管能力优雅降级为 `unsupportedProvider`，本地 Git 完好），`SourceControlProviderRegistry.test.ts` 16/16 PASS。
- [x] 4.3 实现 `apps/server/src/plugins/PluginClientAssetsHttp.ts`（`GET /api/plugins/:pluginId/:version/client/*` 防穿越/版本匹配/启用门控/严格 MIME + `nosniff`，1/1 PASS）与 `apps/web/src/components/plugin/PluginModuleHost.tsx`（第一方 SHA-256 校验 ESM + `ErrorBoundary`，非信任社区模块严格路由到 opaque-origin `PluginSandboxFrame`，2/2 PASS）。
- [x] 4.4 实现 `apps/desktop/src/plugins/DesktopPluginBridge.ts`：复用 `DesktopIpc` 发送窗口校验与 `Scope` 回收，强制 `sandbox: true` / `contextIsolation: true` / `nodeIntegration: false` 与隔离 Session 强制注入 `EgressGuard` 代理，并用 `official.preview`/`official.snapshot` 能力门控贯通启停边界，`DesktopPluginBridge.test.ts` 2/2 PASS。
- [x] 4.5 升级 `CoByteControlCenterModal.tsx` 与 `PluginManagementSections.tsx`（3 分区「随包预装 · 默认开启」「已安装按需插件」「可安装目录」、Ed25519 验签/平台标记、覆盖态一键还原预装版、卸载含「同时删除插件数据」勾选与 `restart_required` 重启横幅），补齐全部 10 语言 i18n（`i18n-check.ts` PASS），`PluginManagementSections.test.tsx` 2/2 PASS 与 Chromium 真实浏览器测试 `CoByteControlCenterModal.browser.test.tsx` 5/5 PASS。

## 5. 验证、文档同步与双端验收门禁

- [x] 5.1 全量受影响门禁验证通过：`vp fmt`、`vp lint --quiet`（0 warnings / 0 errors，62 文件 / 206 规则）、`vp run knip:check:files`、`node scripts/i18n-check.ts`、`node scripts/check-zero-telemetry.ts`、`node scripts/check-seams.ts --base develop`、全部 8 个受影响 workspace `effect-tsgo` typecheck、`AgentContextBudget.test.ts`（2/2）、`McpHttpServer.test.ts`（40/40）、全部新增单元/集成测试与 Chromium 浏览器测试（5/5）均 PASS。
- [x] 5.2 同步文档：`AGENTS.md`（更新精简模块结构、macOS 分架构独立打包命令与 R4 seam 规则）与 `docs/cobyte/DEVELOPMENT_STATUS.md`（记录 Wave 0–2 里程碑与并行 Wave 3 / 移动端 Phase 1 就绪状态）。
- [x] 5.3 **[PASS · Windows x64 真机打包与首启验收]** 执行 `node scripts/build-desktop-artifact.ts --platform win --target nsis --arch x64 --build-version 0.1.0 --output-dir release/wave1-2-x64`（SHA-256 `D8BE7BCD...E216B284`，保留基线 `release/CoByte-0.1.0-x64.exe` 对比）：
  - **体积实测**：NSIS 安装包 `220,721,255 B (210.50 MB)` → `203,913,735 B (194.47 MB)`（`-16.03 MB / -7.61%`）；解压体积 `719.5 MB` → `648.45 MB`（`679,949,395 B`，`-71.05 MB / -9.88%`，68 文件，23 个 sidecar 原生文件；`app.asar` 缩至 `8.19 MB`）。
  - **产物卫生与 Statsig 核验**：`assertCleanPackagedArtifacts({ platform: "win", arch: "x64", expectBundledPlugins: true })` 与 `validateWindowsPackagedPayload`（含 `fff` 原生探针）均 PASS；全量解压与 ASAR 内容扫描（2,951 文本文件，0 解压错误）确认 `0 .patch`、`0 .pdb`、`0 .glb`、`0 .map`、`0 node_modules/@clerk/*`、`0 node_modules/@statsig/*`、单份 `playwright-core`（仅 `server.asar`）、单份 `cobyte-resource-monitor.exe`、单份 `OpenConsole.exe`；CoByte 自身桌面/服务端/前端代码零 Statsig（注：过渡驱动 `@cursor/sdk@1.5.0` 上游 webpack 内联片段与 `third-party-licenses.json` 仍随 `@cursor/sdk` 保留至 Wave 3 抽离）。
  - **离线首启与 `.tgz` 闭环**：在隔离临时 `COBYTE_HOME` 与禁用外网代理条件下启动真实打包 `server.asar/apps/server/dist/bin.mjs`（不传 `COBYTE_BUNDLED_PLUGINS_DIR`，验证 ASAR 同级目录自动发现并顺带修复了 `ELECTRON_RUN_AS_NODE=1` 路径解析及 `buildPluginEntries` `Schema.Json` `undefined` 序列化缺陷），实测 4 个默认预装插件（`official.preview`/`official.scm-github`/`official.scm-gitlab`/`official.snapshot`）全部 `bundled=true, enabled=true, status=active, overridden=false, entryMode=prebuilt`，禁用/启用持久化至 `plugins.yml` 通过，本地 `.tgz` 安装 → 预编译热重载（`rev 5 → 6, status=active`）→ `uninstallPlugin` 卸载移除闭环通过。
- [ ] 5.4 **[DEFERRED · macOS 真机/CI 分架构打包验收（已延期）]** 分别构建 `darwin-arm64` DMG 与 `darwin-x64` DMG（确认无 `universal` 胖包、单架构内无跨架构原生文件），在 Apple Silicon Mac 上实测安装、离线首启 4 默认插件与自动更新架构匹配。按用户决定暂不执行，待后续接入 macOS 实机或 CI Runner 时补验。
