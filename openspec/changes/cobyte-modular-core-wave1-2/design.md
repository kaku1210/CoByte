# Design: Modular Core Slimming, Per-Arch Packaging & Plugin Distribution Platform (Wave 1–2)

> **权威政策依据**：[14-modular-core-and-plugin-distribution-policy.md](../../../docs/cobyte/14-modular-core-and-plugin-distribution-policy.md)（[中文版](../../../docs/cobyte/14-modular-core-and-plugin-distribution-policy.zh-CN.md)）
> **实施优先级铁律**：`Security (L1) > Performance & Resource Budget (L2) > Ergonomics (L3) > Convenience (L4, Plugins) > Visuals (L5)`

---

## 1. 设计总览与边界演化

### 1.1 为什么分两期执行（Wave 1 + Wave 2 先行，Wave 3 独立拆业务）

当前仓库直接跳去拆 15+ 个业务插件风险极高，因为：

1. 仓内仍混杂 ~25 万行已决定废弃的旧代码（旧 RN `apps/mobile`、`apps/marketing`、`@clerk/*`、6 个冷门托管平台、`Linear`、`device`/`.glb`）与打包泄漏（`.patch`/`.pdb`/重复 `playwright-core`），会持续拖慢 `typecheck`/`knip`/打包验证；
2. 当前 `@cobyte/plugin-kernel` 只有开发态 `esbuild` 热编，缺少**安全安装器、预编译成品直载、只读预装目录（4 个默认插件）和 4 个开放扩展注册表**。

因此第一期（本 OpenSpec）聚焦两件事：

- **Wave 1**：完成无损可逆性最低风险的“源码物理大减法 + 打包去冗 + macOS 按架构独立打包规则 + `~/.cobyte/userdata` 容量上限治理”；
- **Wave 2**：补齐完整的“插件分发/安装/更新/卸载 + 双模热重载 + 4 个动态扩展注册表 + Control Center 管理 UI”，并用端到端夹具与 4 个默认预装插件清单槽位验证全链路闭环。

### 1.2 `seam-ledger.json` 边界演进

- `cobyte-repo` 已彻底脱离上游机械 `git merge`，改为内容级 `idea-sync`。
- 本变更将 [seam-ledger.json](../../../seam-ledger.json) 与 [scripts/check-seams.ts](../../../scripts/check-seams.ts) 的定位从「防上游 merge 冲突」升级为 **「Core 与 Plugin 架构边界守卫」**：
  - 允许合理调整/移除因删除旧模块（如废弃上游入口）产生的无效缝隙，同时注册 Wave 2 新增的 4 个标准宿主扩展点（Provider Registry、SCM Registry、Frontend UI Module Loader、Desktop Main Plugin Bridge），确保业务代码无法反向渗透 Core。

---

## 2. Wave 1 详细设计：裁剪、双端分架构打包与数据治理

### 2.1 源码物理裁剪与绝对保护清单

| 操作类别                           | 精确范围                                                                                                                                                                                                                                                      | 同步联动清理                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **物理删除：旧移动端与官网**       | `apps/mobile/`、`apps/marketing/`                                                                                                                                                                                                                             | 更新 `pnpm-workspace.yaml`、`package.json`（移除 `mobile:*`/`lint:mobile`/`screenshots:mobile`/`icons:export:android`/`dev:marketing`/`build:marketing`/`start:marketing`）、`knip.jsonc`、`scripts/i18n-check.ts`、`.github/workflows/*`；**严格保护 `docs/cobyte/10-remote-client-and-relay-architecture.md` 与 `docs/cobyte/12-pc-and-mobile-joint-integration-plan.md` 零触碰** |
| **物理删除：商业云认证残留**       | `@clerk/clerk-js`、`@clerk/electron`、`@clerk/electron-passkeys`、`@clerk/react`、`apps/desktop/src/app/DesktopClerk.ts`、`apps/web/src/{cloud/managedAuth.tsx,components/clerk}` 及 `scripts/build-desktop-artifact.ts` 中 `stageClerkPasskeyNativeBinaries` | **保留 `apps/server/src/cloud/` 下供本地 CLI/SSH/Relay 身份使用的 `pinnedRuntime.ts`、`serviceProtocol.ts`、`environmentKeys.ts` 等核心工具**；保留 `guest`/`feedback` 历史事件重放兼容；`@statsig/*` 属待 Wave 3 插件化的 `@cursor/sdk` 传递依赖，在 Wave 3 随 Cursor 一起彻底清除                                                                                                 |
| **物理删除：冷门 SCM & Linear**    | `packages/source-control-{azure-devops,bitbucket,forgejo,gitcafe,tanstack-source,cursor-origin}`、`packages/issue-tracker-linear`                                                                                                                             | **保留共享 `apps/server/src/issue/`（供 GitHub/GitLab 共用）**；同步清理 `packages/client-runtime/src/issueLinks.ts` 的 Linear 引用与 `Orchestrator.ts` 的 `canonicalizeGitCafePullRequestUrl`                                                                                                                                                                                      |
| **物理删除：设备模拟器与 3D 模型** | `apps/server/src/device`、`apps/web/src/components/device`（含 5 个 `.glb` 共 11.5 MB）、`packages/client-runtime/src/device`（Three.js）                                                                                                                     | 同步移除 `WS_METHODS` 设备项、`McpHttpServer.layerDeviceToolkit`、`RightPanelSurfaceContent` 设备面板并更新 `AgentContextBudget.test.ts` 基线                                                                                                                                                                                                                                       |

### 2.2 双端打包纯净度与 macOS 分架构独立打包

改造 [scripts/build-desktop-artifact.ts](../../../scripts/build-desktop-artifact.ts)：

1. **生产打包黑名单与后置硬断言（防回归）**：
   - Staging 阶段强制排除 `patches/**/*.patch`（省 16.7 MB）、`**/*.pdb`（省 10.1 MB）、`**/*.map`、`**/*.glb`；
   - **消除 `playwright-core` 双份打包**：仅在服务端 sidecar 或单一共享路径保留 1 份，严禁 `app.asar` 与 `server.asar` 各打一份（省 11.1 MB）；
   - 去重原生二进制：`@napi-rs/keyring`、`OpenConsole.exe`（仅保留单份当前平台预编译）、`cobyte-resource-monitor`（消除 `resources/` 与 `prod-resources/` 重复拷贝）；
   - 新增自动化打包后置校验 `assertCleanPackagedArtifacts(...)`：扫描最终 `app.asar` / `server.asar` / `*.unpacked`，命中 `.patch`/`.pdb`/`.glb`/`@clerk`/`@statsig` 或双份 `playwright-core` 直接返回非零失败。
2. **macOS 分架构独立打包强制政策**：
   - 保留独立目标：`dist:desktop:dmg:arm64`（主推 Apple Silicon）与 `dist:desktop:dmg:x64`（兼容旧 Intel Mac）；
   - 在 `scripts/build-desktop-artifact.ts` 与 `.github/workflows/release-desktop.yml` 中**移除常规发布 `universal` 架构选项**（若显式传入 `--arch universal` 默认拒绝并打印指引，确保不会误产 210+ MB 胖包）；
   - 单架构校验：确认 `darwin-arm64` 产物中 0 个 `x64`-only Mach-O/prebuild，`darwin-x64` 产物中 0 个 `arm64`-only 文件；
   - `electron-updater` 自动更新清单分别产出 `latest-mac.yml` 对应架构条目，确保 M 芯片只收 `arm64`、Intel 只收 `x64`，未来随时可停更 `x64` 而不影响主线。
3. **预装默认插件打包槽位（`resources/bundled-plugins/`）**：
   - 在 `electron-builder` `extraResources` 中增加 `resources/bundled-plugins/` 只读目录映射，预留 4 个默认开启官方插件目录结构（`official.scm-github`、`official.scm-gitlab`、`official.preview`、`official.snapshot`），Wave 2 完成装载协议与清单登记，Wave 3 填充完整独立打包产物。

### 2.3 `~/.cobyte/userdata` 运行时存储上限治理

在 `apps/server/src/persistence/` 新增轻量 `StorageRetentionService`（复用既有 `HostControlService` 存储诊断与审批通道）：

- **默认软上限配置**（可在低风险设置中调整）：
  - `logs/`：默认保留最近 14 天且总计 ≤ 64 MB（按最旧文件自动轮转，**硬保护活跃 `control-plane-audit.jsonl` 哈希链当前段**）；
  - `attachments/`：默认缓存软上限 ≤ 256 MB（支持按最后访问时间裁剪孤儿附件，绝不误删活跃线程引用）；
  - `statev2.sqlite` / `usage-estimates.sqlite`：暴露实时文件大小与 WAL 体积，超过告警阈值（如 512 MB）时在 UI 提示并支持经既有主会话审批触发离线 `VACUUM` / 历史归档裁剪。

---

## 3. Wave 2 详细设计：插件安装器、双模热重载与 4 大扩展注册表

### 3.1 签名插件索引（`registry.json`）与双轨分发契约

- **用户端零 `npm install` 架构**：
  ```text
  GitHub Releases (kaku1210/cobyte-plugins) + 可选 CDN 镜像 (Cloudflare R2 / cobyte.didyou.eat)
     │
     ├─ registry.json + registry.json.sig (Ed25519 签名，公钥内置于 Core)
     │    └─ entries[]: { id, name, version, minApiVersion, runtimeKind, permissions,
     │                    assets: { "noarch" | "win32-x64" | "darwin-arm64" | "darwin-x64": { urls[], sha256, sizeBytes } } }
     └─ <pluginId>-<version>-<platform>.tgz (预编译自包含，零 node_modules，零 postinstall)
  ```
- **开发者 SDK 轨**：`@cobyte-dev/plugin-sdk` 与 `@cobyte-dev/plugin-ui-renderer` 仅作为开发期类型契约发至 npm，不参与用户端运行时安装。
- **Egress Guard 协同**：`PluginInstaller` 所有远程拉取严格经过既有 `outboundHttp` / `EgressGuard` 白名单（默认仅放行官方 `cobyte.didyou.eat` 与 GitHub Releases 域名，受审计日志全程记录）。

### 3.2 两层插件目录与 `PluginInstaller` 原子状态机

- **两层发现与优先级**：
  1. **只读随包预装层**：`<appResources>/bundled-plugins/<pluginId>/` —— 随安装包下发，存放 4 个默认开启官方插件（`official.scm-github`、`official.scm-gitlab`、`official.preview`、`official.snapshot`）。干净安装首次启动无 `plugins.yml` 时默认全部 `enabled: true`，离线可用。
  2. **用户可写层**：`~/.cobyte/plugins/<pluginId>/<version>/` —— 存放用户通过插件市场安装的按需插件、本地 `.tgz`/源码开发插件，以及对预装插件的独立升级覆盖版（激活版本号记录于 `plugins.yml` 或同级 `active.json`，用户层同 ID 版本优先于只读预装层，且支持一键恢复预装版）。
- **原子安装 / 更新流程**：
  1. 校验 `registry.json` Ed25519 签名（离线 `.tgz` 需用户本机主会话显式确认权限指纹）；
  2. 校验 `minApiVersion` 与当前核心版本兼容；
  3. 下载至 `~/.cobyte/caches/plugin-staging/<uuid>/`（实时推送下载进度至前端）；
  4. 流式校验 `.tgz` 整包 `sha256` + 防路径穿越解压校验（拒绝 `..`、绝对路径、逃逸符号链接）；
  5. 校验 `cobyte-plugin.json` Schema 与权限声明（高风险权限进入既有 `PluginApprovalStore` 人工审批）；
  6. 原子 `rename` 到 `~/.cobyte/plugins/<pluginId>/<version>/` → `mtimeMs` CAS 写入 `plugins.yml` → 触发热重载（或对 `desktop-main` 返回 `restart_required`）。
- **干净卸载与 Windows `EBUSY` 延迟清理队列**：
  - 卸载顺序：停用插件（从注册表摘除、调用 `dispose()`）→ 若为 `child-process-native` 则终止子进程并等待退出 → 删除 `~/.cobyte/plugins/<pluginId>/` → 若用户勾选「同时清理数据」则删除 `plugins-data/<pluginId>.sqlite`；
  - 若 `rm` 命中 `EBUSY`/`EPERM`（Windows 原生模块锁），将目标路径持久化到 `~/.cobyte/userdata/pending-plugin-cleanup.json`，向前端返回 `restart_required` + 一键 `relaunchApp` 按钮；下次启动在加载任何插件之前优先清空该队列。

### 3.3 双模热重载 2.0（`packages/plugin-kernel/src/hotReload.ts`）

- 扩展 `CoBytePluginManifest` 字段：
  - `entryMode: "prebuilt" | "source"`（默认安装成品为 `prebuilt`，本地开发目录为 `source`）；
  - `runtimeKind: "pure-js" | "child-process-native" | "desktop-main"`。
- **预编译成品直载路径**：读取 `dist/server.cjs` → 计算 SHA-256 去重与完整性校验 → 直接送入既有 `loadCompiledPlugin`（`vm.compileFunction` + `HostModuleRegistry`），完全跳过 `esbuild` 编译；
- **开发源码热编路径**：保留既有 `compilePluginServer`（`esbuild` 白名单 + 禁止 TLA + `kept-previous-on-error` 错误回滚）；
- **Revision Pinning 零回退**：所有热切沿用既有 `RevisionManager` 与 `ThreadSessionGate`，确保在途 Agent 回合绝不被中途撕裂。

### 3.4 四个开放宿主扩展注册表

1. **Provider Driver Registry（`apps/server/src/provider/ProviderDriverRegistry.ts`）**
   - 用开放运行时注册表替换硬编码静态数组，将 `ProviderDriverKind` 校验从封闭静态联合调整为「4 个 Core 内置常量（`claude`、`codex`、`antigravity`、`acp`）+ 动态注册 `driverId`」；
   - 保留 `ClaudeDriver`、`CodexDriver`、`AntigravityDriver`、`AcpRegistryDriver` 为 Core 永久内置；Wave 2 阶段暂保留既有其他本地驱动的兼容挂载点，确保现有测试全绿，Wave 3 逐一迁出至按需插件。
2. **SCM Adapter Registry（`apps/server/src/sourceControl/ScmAdapterRegistry.ts`）**
   - Core 仅持有本地 Git 服务；PR/MR/Issue/CI 适配器改为向 `ScmAdapterRegistry` 注册/注销；
   - `official.scm-github` 与 `official.scm-gitlab` 在 Wave 2 对齐注册表契约（Wave 3 物理迁出至 `resources/bundled-plugins/`）。
3. **Frontend Lazy UI Module Loader（`apps/server/src/plugins/PluginClientAssetsHttp.ts` + `apps/web/src/components/plugin/PluginModuleHost.tsx`）**
   - 服务端按只读路径映射 `/api/plugins/:pluginId/:version/client/*`（强防路径穿越、校验插件已启用且版本匹配、返回严格 `Content-Type` 与不可变缓存头）；
   - 前端按清单记录的 `clientEntry.sha256`（及签名清单元数据）校验后加载懒模块，并包裹在独立 React `ErrorBoundary` 内，失败优雅回退错误卡而不拖垮主界面；
   - **跨端 `ui-modules` 协议前置对齐（为 Wave 0–2 后并行启动「Wave 3 + 移动端 Phase 1」打底）**：模块清单与导出格式采用框架无关的纯 ESM + 资源哈希清单规范（兼容未来 `packages/ui-modules/*`），且保持 `@cobyte/plugin-ui-renderer` **零 `effect` 运行时依赖**、`packages/contracts` 支持纯 `import type`，使后续 `apps/remote`（Preact ≤ 120 KB）与 `apps/web`（Wave 3 拆 Office/PDF）共用同一套按需模块加载契约，同时让 `plugin-remote-gateway` 可直接以 Wave 2 标准按需插件落地而零返工。
4. **Desktop Main-Process Plugin Bridge（`apps/desktop/src/plugins/DesktopPluginBridge.ts`）**
   - 定义受控桌面插件注册接口：`registerIpcHandler(namespace, channel, handler)`、`createManagedView(opts)`（强制注入 `sandbox: true`、`contextIsolation: true`、`nodeIntegration: false` 与 `EgressGuard` 代理配置）与 `dispose()` 统一回收；
   - Wave 2 建立桥接层与契约测试，Wave 3 将 `apps/desktop/src/preview` 与 `apps/desktop/src/snapShot` 迁入 `official.preview` / `official.snapshot` 预装插件。

### 3.5 Control Center 插件管理 UI 升级

- 扩展既有 `CoByteControlCenterModal` 的 `plugins` 标签页，新增分区展示：
  - **预装默认插件**（清晰标记 `Bundled · Default On`，显示是否已有用户覆盖更新版本、支持开关与一键回退预装版）；
  - **已安装按需插件**（显示版本、运行时类型、占用磁盘体积、更新/卸载/清理数据按钮）；
  - **可安装目录（Registry）**（展示签名状态、平台兼容、下载体积、权限摘要、安装进度条）；
  - 全部新增 UI 文案以 `en` 为主源并同步 10 语言 `apps/web/src/i18n/translations/*.json`。

---

## 4. 风险、取舍与迁移兼容性

| 风险点                                                                                 | 缓解与底线策略                                                                                                                                              |
| -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 删旧 `apps/mobile` 时误伤 `docs/cobyte/10-*` / `12-*` 或共享 `packages/client-runtime` | 删除任务显式白名单保护 `docs/cobyte/10-*` 与 `12-*`；`packages/client-runtime` 为 Web 共用核心，仅删 mobile-only 死代码并经 `knip:check` + `typecheck` 验证 |
| 移除 `@clerk/*` 影响本地登录或远控认证                                                 | CoByte 本地运行与规划中的零信任远控（`10-*`）均不依赖 Clerk；仅彻底移除 T3 Connect 商业云认证壳，保留本地 Owner Token、`RpcAuthorization` 与 DPoP           |
| 预装 `resources/bundled-plugins/` 与旧 `~/.cobyte/userdata/plugins.yml` 升级兼容       | 老用户升级后，若 `plugins.yml` 未显式记录 4 个默认预装插件条目，默认视为 `enabled: true`；若用户曾显式设为 `false`，严格尊重用户既有选择                    |
| 离线环境或国内网络拉取 GitHub Releases 缓慢                                            | 预装 4 默认插件 100% 离线可用；按需插件 `registry.json` 支持多镜像 URL（主 CDN + GitHub 备用）与本地 `.tgz` 离线导入                                        |
| Windows 原生模块卸载锁文件（`EBUSY`）                                                  | 绝不静默忽略或强杀主进程；优先子进程隔离原生库，剩余锁定项统一进 `pending-plugin-cleanup.json` 并由 `relaunchApp` 闭环清理                                  |

---

## 5. 文档同步与验证矩阵

- 规范文档已沉淀于 [14-modular-core-and-plugin-distribution-policy.md](../../../docs/cobyte/14-modular-core-and-plugin-distribution-policy.md) 与中文伴读版；
- Wave 1 与 Wave 2 实施完成后须同步更新 `AGENTS.md`（精简已删模块描述、更新 macOS 分架构打包命令与 `seam-ledger.json` 新定位）、`docs/cobyte/DEVELOPMENT_STATUS.md` 与受影响 OpenSpec 主规格。
- 核心验证门禁：
  - 静态与类型：`vp fmt --check`、`vp lint --quiet`、`vp run knip:check`、`node scripts/i18n-check.ts`、`node scripts/check-zero-telemetry.ts`、`node scripts/check-seams.ts`、受影响包 `typecheck`；
  - 自动化单测与集成：`AgentContextBudget.test.ts`、打包产物纯净度测试、`StorageRetentionService` 单测、`PluginInstaller`（Ed25519 验签/篡改拒收/路径穿越拒收/两层发现/`EBUSY` 队列）单测、双模 `hotReload` 单测、4 大扩展注册表契约单测与 Control Center 浏览器测试；
  - 实机打包验收：Windows x64 NSIS 与 macOS `arm64`/`x64` DMG 产物实测体积与首启检查（当前阶段标注 `NOT_RUN`，实施完成后逐项实测留证）。
