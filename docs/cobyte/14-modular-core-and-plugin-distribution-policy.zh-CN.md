# 14 · CoByte 模块化精简核心、双端分架构打包与插件分发规范

> **状态**：已确认架构规范（2026-11-30） · **主文档**：[English Primary](./14-modular-core-and-plugin-distribution-policy.md)
>
> 本文档沉淀独立仓库 **CoByte**（`kaku1210/CoByte`）的长期工程优先级、核心与插件边界、Windows/macOS 分架构打包纪律、插件托管/安装/热重载标准及运行时磁盘上限规范。

---

## 一、工程优先级总纲

CoByte 的所有架构、打包与功能决策必须严格服从以下层级（上层拥有一票否决权）：

1. **L1 · 安全与最小攻击面**
   - 零商业遥测（`check-zero-telemetry.ts`）、默认回环监听、`EgressGuard` 出站拦截 + Electron 强制代理、高风险人工审批 + 哈希链审计、明文密钥零落盘、最小第三方依赖。
   - **砍掉无关第三方包与冗余二进制本身就是安全底线**（最小依赖 = 最小攻击面）。
2. **L2 · 性能与资源预算（含安装包体积与运行时磁盘上限）**
   - 冷启速度、UI 帧率、CPU/内存占用、安装包体量与 `~/.cobyte/userdata` 磁盘上限同属硬红线；运行数据必须具备明确保留上限、轮转与一键回收机制。
3. **L3 · 操作舒适**
   - 核心编码流顺滑稳定、状态诚实透明、热更不打断在途会话、Windows 与 macOS 体验一致。
4. **L4 · 便捷与扩展能力（统一沉入插件层）**
   - 基础核心以外的一切扩展能力，均以可启停、可独立更新/卸载的插件形态提供。
5. **L5 · 画面表达**
   - 干净克制、层级清晰即可；严禁为视觉装饰塞入重型资产（如 3D `.glb` 模型、多套内置 CJK 文档字体、常驻重绘 GPU 动效）。

---

## 二、技术栈与独立分支策略

- **保留现有双端技术栈**：继续沿用 **Electron + Node.js/TypeScript（Effect 4）+ React/Vite** 覆盖 **Windows** 与 **macOS**（保障双端一致的代理安全边界与渲染一致性、复用成熟 `orchestration-v2` 与 Provider 恢复能力、降低插件 TS 开发门槛）。
- **独立仓库演进**：不走机械 `git merge upstream`，有价值的上游改进一律以内容级 `idea-sync` 吸收并登记到 [upstream-ledger.jsonl](./upstream-ledger.jsonl)。
- **缝隙台账转型**：[seam-ledger.json](../../seam-ledger.json) 从“上游防合并冲突约束”演进为 **Core 与 Plugin 架构边界守卫**。

---

## 三、四层能力边界清单

### 1. Core（极薄核心，永远随主包，不可卸载）

- **安全与控制内核**：`builtin.egress-guard`、`PluginApprovalStore`、哈希链审计、`SecretResolver`、`RpcAuthorization`、默认回环守卫与零遥测门禁。
- **核心编排与开发底座**：`orchestration-v2`、SQLite 持久化与 Checkpointing、项目/Worktree/工作区管理、**本地 Git**（Diff/Branch/Commit）、PTY 终端、动态 MCP 桥。
- **内置 Provider（仅 4 个）**：`Claude`、`Codex`、`Antigravity`、通用 `ACP`（`provider-acp` / `provider-acp-registry`）。
- **插件运行时与 UI 宿主**：`@cobyte/plugin-kernel`、`@cobyte/plugin-sdk`、`@cobyte/plugin-ui-renderer`、`PluginInstaller`、双模热重载、4 个开放扩展注册表、UI 槽位与沙箱。
- **运行数据治理**：`~/.cobyte/userdata` 磁盘软上限、日志/附件轮转与 SQLite 离线/定时回收。

### 2. 随包预装且默认开启的官方插件（4 个）

打包在只读目录 `resources/bundled-plugins/` 下随安装包下发，首次启动默认 `enabled: true`（开箱零等待、离线可用），同时遵循真实插件生命周期（可一键停用、可被 `~/.cobyte/plugins/` 独立升级覆盖）：

| 插件 ID               | 职责                    | 打包与架构要求                                                                                       |
| --------------------- | ----------------------- | ---------------------------------------------------------------------------------------------------- |
| `official.scm-github` | GitHub PR/Issue/CI 集成 | 随包预装、默认开启、可停用/独立更新                                                                  |
| `official.scm-gitlab` | GitLab MR/Issue/CI 集成 | 随包预装、默认开启、可停用/独立更新                                                                  |
| `official.preview`    | 内置浏览器预览与自动化  | 随包预装、默认开启；**必须消除 `playwright-core` 双份打包**（`app.asar` + `server.asar` 去重为单份） |
| `official.snapshot`   | 内置截图标注工作流      | 随包预装、默认开启；通过 Desktop 主进程插件桥解耦                                                    |

### 3. 按需下载插件（不进默认安装包，用时拉取、不用零占地）

- **非主力 Provider（7 个）**：`Cursor`（连同 `@cursor/sdk` 30.7 MB 移出主包）、`OpenCode`、`Grok`、`Kiro`、`Muse`、`Pi`、`Fx`。
- **重型文档与语音扩展**：Office/PDF 预览（`@betteroffice/*` WASM + CJK 字体、`pdfjs-dist`、`sql.js`）、本地语音转写（`transcribe-cpp`）。
- **效率与远控扩展**：重型用量账单与 `Token X-Ray`、`Bots Core` + 6 个独立 IM 通道（QQ 官方/飞书/钉钉/Telegram/企微/NapCatQQ）、一次性历史迁移器（`LegacyWorkspaceImporter`）、后续 `Remote Gateway`。

### 4. 从 `cobyte-repo` 物理裁剪

- **旧移动端与官网**：删除旧 React Native `apps/mobile`（及旧 `mobile:*` 脚本/原生检查）与 `apps/marketing`（官网另行独立维护）。
  - **强制保留红线**：新移动端与轻网页版架构设计文档 [10-remote-client-and-relay-architecture.md](./10-remote-client-and-relay-architecture.md) 与 [12-pc-and-mobile-joint-integration-plan.md](./12-pc-and-mobile-joint-integration-plan.md) **严禁误删**，后续按此单独重做。
- **商业云与遥测残留**：`@clerk/*`、`@statsig/*`、`apps/server/src/cloud`、`guest`、`feedback`。
- **冷门托管平台与追踪器**：`source-control-{azure-devops,bitbucket,forgejo,gitcafe,tanstack-source,cursor-origin}` 与 `issue-tracker-linear`。
- **模拟器与 3D 模型**：`apps/server/src/device`、`apps/web/src/components/device` 及 5 个 `.glb` 3D 手机/平板模型（11.5 MB）。
- **打包泄漏与重复原生库**：`.patch`（16.7 MB）、`.pdb`（10.1 MB）、重复 `playwright-core`、重复 `@napi-rs/keyring`、重复 `OpenConsole.exe`、重复 `cobyte-resource-monitor`。
- **零引用死原型**：Wave 3 替换为真实插件后清理旧 `plugins/` 原型目录。

---

## 四、Windows 与 macOS 分架构独立打包规范

- **Windows**：主发 `win32-x64` NSIS 安装包（`--platform win --target nsis --arch x64`），按需独立构建 `win32-arm64`。
- **macOS（强制按架构拆开独立打包，禁止 `universal` 胖包）**：
  - **主推包**：`darwin-arm64` DMG（Apple Silicon M 系列芯片，`dist:desktop:dmg:arm64`）。
  - **兼容旧机独立包**：`darwin-x64` DMG（老款 Intel Mac，`dist:desktop:dmg:x64`），**完全拆开独立产出**，方便后续择机平滑淘汰旧版 Intel Mac 而不影响 Apple Silicon。
  - **明确禁止常规发布打 `universal` 胖包**：避免 Electron Framework 与原生库双份存储（少 ~85–105 MB 下载与更新体积）、避免双重公证耗时、避免新版 macOS 对跨架构夹带二进制的警告。
  - `electron-updater` 自动更新按宿主机芯片自动匹配 `arm64` / `x64`。

---

## 五、插件托管、安装与热重载规范

### 1. 双轨分发（严禁用户端 `npm install`）

- **用户端成品分发**：官方插件以预编译自包含 `.tgz` 发布至 **GitHub Releases**（如 `kaku1210/cobyte-plugins`），配合 Cloudflare R2 / `cobyte.didyou.eat` 镜像加速；通过带 **Ed25519 签名 + `sha256` + `os/arch` + `minApiVersion`** 的静态 `registry.json` 发现与校验。
  - **安全红线**：绝不在用户本机执行 `npm install` / `pnpm add` 或任何 `postinstall` 脚本；全部下载流量经 `EgressGuard` 管控。
- **开发者 SDK 分发**：`npm`（`@cobyte-dev/*`）仅用于发布 `@cobyte-dev/plugin-sdk`、`@cobyte-dev/plugin-ui-renderer` 与脚手架/打包 CLI。

### 2. 两层插件目录与原子生命周期

- **只读预装层**：`resources/bundled-plugins/<pluginId>/`（存放 4 个随包默认开启插件）。
- **用户可写层**：`~/.cobyte/plugins/<pluginId>/<version>/`（存放按需下载插件、本地开发插件及对预装插件的独立版本覆盖）。
- **原子安装与干净卸载**：下载到暂存目录 → Ed25519 + SHA-256 双验签 → 校验 `minApiVersion` 与权限审批 → 原子切换版本并 CAS 更新 `plugins.yml` → 触发热加载；卸载时调用 `dispose()`、删除代码目录，并允许用户勾选同步清理插件专属数据。

### 3. 双模热重载与诚实生命周期边界

- **生产成品直载**：带预编译 `dist/server.cjs` 的已安装插件验哈希后直接载入 `vm.compileFunction` + `HostModuleRegistry`（毫秒级生效，零 `esbuild` 编译开销）。
- **开发源码热编**：`~/.cobyte/plugins/` 下的本地源码插件继续走 `esbuild` 白名单热编 + 失败回滚 `kept-previous-on-error` + Revision Pinning。
- **诚实区分原生边界**：纯 JS/TS 后端插件与版本化前端懒加载 UI 模块支持**零重启真热重载**；含原生 `.dll`/`.node` 的重插件优先隔离在子进程释放文件锁（规避 Windows `EBUSY`）；挂入 Electron 主进程或被 OS 锁定的原生文件更新/卸载走待清理队列并提示一键 `relaunchApp` 重启生效。

### 4. 四个开放扩展注册表

1. **Provider Driver Registry**（Core 内置 4 个主力驱动，外置 Provider 动态注册）
2. **SCM Adapter Registry**（Core 留本地 Git，GitHub/GitLab 等插件动态注册）
3. **Frontend UI Module Loader**（在 12 原语之外，安全加载版本化前端懒加载模块）
4. **Desktop Main-Process Plugin Bridge**（承载 `official.preview`、`official.snapshot` 等主进程插件生命周期）

---

## 六、分阶段实施路线与 Wave 0–2 后的双线并行策略

- **第一期（OpenSpec：`cobyte-modular-core-wave1-2` · 先把核心与底座打牢）**：
  - **Wave 0**：冻结启动/线协议/包体基线，将 `seam-ledger.json` 演进为 Core 与 Plugin 架构边界守卫。
  - **Wave 1**：源码物理裁剪（严格保护 `10-*` 与 `12-*` 新移动端文档）、打包泄漏清理与 `playwright-core` 去重、macOS 按架构独立打包强制规则（`arm64` / `x64`，禁止 `universal`）、`~/.cobyte/userdata` 磁盘上限治理。
  - **Wave 2**：签名 `registry.json` + `PluginInstaller` + 两层插件目录（随包预装 4 默认插件规格落位）+ 成品直载/源码热编双模热重载 + 4 个开放扩展注册表 + Control Center 插件安装/更新/卸载 UI。
  - **为后续「Wave 3 + 移动端」同步推进预留的 3 项底座硬保障**：
    1. **跨端统一按需前端模块协议**：Wave 2 的 Frontend Lazy UI Module Loader 一次性锁死带 SHA-256 / 签名校验的 ESM/WASM 懒加载清单与导出契约，使 PC 端（Wave 3 拆 Office/PDF）与移动端（`apps/remote` 的 `packages/ui-modules/*`）共用同一套模块规范、零返工。
    2. **零 `effect` 泄漏与标准插件对接**：保持 `@cobyte/plugin-ui-renderer` 零运行期 `effect` 依赖、`packages/contracts` 支持纯 `import type`，确保 `apps/remote`（Preact ≤ 120 KB Core）与 `plugin-remote-gateway`（标准按需插件）直接无缝挂载在 Wave 2 底座上。
    3. **根配置收敛**：在 Wave 1–2 收敛 `pnpm-workspace.yaml`、`knip.jsonc`、`package.json`、`seam-ledger.json`，为后续双 worktree 并行扫清共享文件冲突。
- **第二期（Wave 0–2 稳固合入 `develop` 后，双线并行推进）**：
  - **并行线 A · Wave 3（`feat/cobyte-wave3-plugins`）**：先拆服务端与桌面主进程插件（4 个预装插件 `GitHub`/`GitLab`/`Preview`/`SnapShot` 拆入 `resources/bundled-plugins/`，以及 7 个非主力 Provider、Bots 6 通道、语音、迁移器、Token X-Ray），再按对齐后的跨端 `ui-modules` 协议拆出 Office/PDF 并清理旧 `plugins/` 原型。
  - **并行线 B · 移动端 Phase 1（`feat/cobyte-remote-mvp`）**：按 [10-remote-client-and-relay-architecture.md](./10-remote-client-and-relay-architecture.md) 与 [12-pc-and-mobile-joint-integration-plan.md](./12-pc-and-mobile-joint-integration-plan.md) 同步推进全平台轻网页/PWA 闭环（`infra/cobyte-relay` 纯 Go 中转 + `plugins/plugin-remote-gateway` 按需插件 + `apps/remote` Preact ≤ 120 KB Core + `packages/surface-bridge`）；对 `packages/contracts` 仅做 `import type`。
- **第三期（移动端 Phase 1 真机验收通过 + Wave 3 核心打包验收完成后）**：
  - **移动端 Phase 2（`mobile-shell/`）**：套 Capacitor 极薄原生壳（Secure Enclave / StrongBox 硬件私钥、APNs/FCM 推送、锁屏快捷回复、灵动岛、桌面小组件），避免前期与桌面发包抢重构建链。

## 构建与签名官方插件目录

在目标平台安装仓库依赖后，执行 `vp run dist:plugins:build`。文档查看器、本地转写、七个 Provider、六个 Bot 渠道、旧数据迁移器和 Context X-Ray 会分别输出至 `release/plugins/`。本地转写和 Cursor 的归档按平台区分。每个发行版本使用独立的干净目录，签名前核对归档。

执行 `node scripts/sign-plugin-catalog.ts release/plugins <HTTPS 下载地址前缀> <Ed25519 私钥文件>` 后，在发布时将归档上传到该前缀。目录签名覆盖归档和解包文件树的摘要。桌面构建默认使用 `apps/desktop/bundled-plugins/` 中取自已发布 `v0.1.0-preview.2` 安装包的签名目录和公钥。从干净检出构建的更新也能离线识别已安装的插件。`release/plugins/` 中的目录或 `COBYTE_PLUGIN_REGISTRY_DIR` 显式指定的目录可覆盖这两个文件。打包时会验证成品中的签名。私钥应保存在源码与分发目录之外。

隔离验收使用 `--local-test` 替代私钥路径，生成一次性测试密钥。运行测试服务器时可用 `COBYTE_PLUGIN_ARCHIVE_MIRROR` 指向本地归档，签名和摘要校验仍然有效。正式分发使用发行私钥和已上传的 HTTPS 归档。

六个 Bot 渠道沿用原配置 ID。停用期间可由宿主保存密钥和白名单。每个渠道使用独立的签名传输插件，停用或卸载时关闭该渠道的连接、轮询和 Webhook 处理器。
