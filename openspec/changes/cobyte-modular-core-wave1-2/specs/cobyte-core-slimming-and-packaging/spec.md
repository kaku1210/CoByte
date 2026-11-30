# cobyte-core-slimming-and-packaging Specification

## Purpose

定义 CoByte 第一期（Wave 1）核心仓库物理裁剪、桌面端打包纯净度与去重、macOS 按架构独立分发（禁止 `universal` 胖包）、随包预装 4 个默认官方插件的打包槽位，以及 `~/.cobyte/userdata` 运行时存储上限治理的外部可观察行为与验收门禁。

## ADDED Requirements

### Requirement: 源码物理裁剪与新移动端文档保护

CoByte 独立仓库 SHALL 从工作区中物理移除旧版 React Native 移动端（`apps/mobile` 及对应旧移动端脚本与 `file:` tarball）、官网（`apps/marketing`）、桌面/Web/打包链路中的商业云认证残留（`@clerk/clerk-js`、`@clerk/electron`、`@clerk/electron-passkeys`、`@clerk/react`、`DesktopClerk` 与托管认证 UI，同时保留 `apps/server/src/cloud/` 下供本地 CLI、SSH 与 Relay 身份使用的 `pinnedRuntime`、`serviceProtocol`、`environmentKeys` 等核心工具）、6 个非默认源码托管平台包（`azure-devops`/`bitbucket`/`forgejo`/`gitcafe`/`tanstack-source`/`cursor-origin`）、`packages/issue-tracker-linear`（保留供 GitHub/GitLab 共用的 `apps/server/src/issue/` 服务与 RPC）及模拟器与 3D 资产（`device` 模块、Three.js 依赖及 `.glb` 模型），并 MUST 完整保留新移动端与轻网页版规划文档（`docs/cobyte/10-remote-client-and-relay-architecture.md` 与 `docs/cobyte/12-pc-and-mobile-joint-integration-plan.md`）及既有本地 SQLite 历史事件重放兼容性（不破坏历史 `guest`/`feedback` 事件库打开）。（注：`@statsig/js-client` 系待 Wave 3 抽离插件化的 `@cursor/sdk` 传递依赖，Wave 1 保持零遥测门禁并在 Wave 3 随 Cursor 插件化彻底移出默认主包。）

#### Scenario: 裁剪后全仓门禁通过且无商业认证/旧移动端残留

- **WHEN** 在完成 Wave 1 裁剪后的仓库中执行依赖检索、`vp run typecheck`、`vp run knip:check`、`node scripts/i18n-check.ts` 与 `node scripts/check-zero-telemetry.ts`
- **THEN** 仓库中不存在 `apps/mobile`、`apps/marketing`、桌面/Web 的 `@clerk/*` 依赖或 `.glb` 模型文件，共享 `apps/server/src/issue/` 与本地 CLI/SSH 核心工具完好可用，且上述所有静态与类型门禁均返回 0 错误

#### Scenario: 新移动端架构规划文档保持完好

- **WHEN** 完成旧 `apps/mobile` 与旧 `mobile:*` 脚本清理后检查 `docs/cobyte/`
- **THEN** `docs/cobyte/10-remote-client-and-relay-architecture.md` 与 `docs/cobyte/12-pc-and-mobile-joint-integration-plan.md` 均原样存在且内容未被破坏

### Requirement: 桌面安装包纯净度、原生依赖去重与默认插件预装槽位

桌面构建脚本（`scripts/build-desktop-artifact.ts`）SHALL 在 staging `pnpm install` 完成后、ASAR 打包前过滤所有非运行期打包泄漏文件（包括 `patches/**/*.patch` 与 `**/*.pdb` 调试符号），SHALL 将 `playwright-core`、`@napi-rs/keyring`、`OpenConsole.exe` 与 `cobyte-resource-monitor` 去重至单份，且 SHALL 在打包产物中预留只读目录 `resources/bundled-plugins/` 以随安装包预装 4 个默认开启官方插件（`official.scm-github`、`official.scm-gitlab`、`official.preview`、`official.snapshot`）。

#### Scenario: 检查 Windows 桌面打包产物无泄漏与重复项

- **WHEN** 执行 `node scripts/build-desktop-artifact.ts --platform win --target nsis --arch x64` 并扫描生成的 `server.asar`（排除 `unpacked` 重复计数）、`server.asar.unpacked`、`app.asar`、`app.asar.unpacked` 与 `Resources`
- **THEN** 产物中不包含任何 `.patch`、`.pdb`、`.glb` 或 `@clerk/*` 文件，`playwright-core` 仅保留单份（不再同时存在于 `app.asar` 与 `server.asar`），且产物包含 `resources/bundled-plugins/` 中的 4 个默认预装插件清单

#### Scenario: 构建校验发现未授权大体积泄漏文件时阻断出包

- **WHEN** 打包后置校验检测到生产 ASAR 中混入禁止的 `.patch`/`.pdb`/`.glb`/`@clerk` 文件或重复的 `playwright-core` 副本
- **THEN** 构建脚本以非零退出码明确失败并输出违规文件路径列表，不静默产出臃肿安装包

### Requirement: macOS 按架构独立打包策略（禁止常规 universal 胖包）

macOS 桌面构建与发布流程 SHALL 按芯片架构完全拆开独立打包：产出主推的 **`darwin-arm64` DMG** 与独立兼容旧 Intel Mac 的 **`darwin-x64` DMG**；标准发布构建与 CI 流水线 MUST NOT 产出 `universal`（`arm64 + x64` 合并）胖包，且每个单架构包内 MUST NOT 混入另一架构的原生二进制文件，以便未来平滑停止 `x64` 维护而不影响 `arm64`。

#### Scenario: macOS arm64 构建仅包含 Apple Silicon 二进制

- **WHEN** 执行 `vp run dist:desktop:dmg:arm64` 构建 macOS 主推安装包
- **THEN** 产出独立命名的 `arm64` DMG 产物与匹配架构的更新元数据，包内所有原生 `.node` 与可执行文件均为 `arm64` 架构，不含任何 `x64`-only 二进制

#### Scenario: macOS x64 构建独立产出且默认发布拒绝 universal

- **WHEN** 执行 `vp run dist:desktop:dmg:x64` 或在常规发布流程中尝试请求 `--arch universal`
- **THEN** `x64` 构建独立产出对应 Intel DMG 产物；常规发布入口拒绝 `universal` 架构并返回明确的策略提示（引导分别构建 `arm64` 与 `x64`）

### Requirement: 运行时数据目录（~/.cobyte/userdata）容量上限与生命周期治理

CoByte 服务端 SHALL 为 `~/.cobyte/userdata` 下的日志（`logs/`）、附件（`attachments/`）与 SQLite 历史/估算库建立可配置的容量软上限、自动轮转清理策略与状态查询接口，并支持经既有高风险权限门禁触发的离线压缩与空间回收，避免用户磁盘无限膨胀。

#### Scenario: 日志与过期临时缓存超过软上限时自动轮转裁剪

- **WHEN** `~/.cobyte/userdata/logs/` 或临时缓存超过配置的默认软上限（如日志总额度或保留天数）
- **THEN** 后台维护任务按最旧优先原则自动裁剪超出部分（绝不删除当前活跃审计哈希链尾文件或用户显式置顶数据），并在状态接口中如实汇报回收字节数

#### Scenario: 空间占用接近软上限时向用户展示可操作清理入口

- **WHEN** `~/.cobyte/userdata` 总体或子目录占用超过告警阈值
- **THEN** 系统在存储诊断状态中清晰列出分项体积（`statev2.sqlite`、`usage-estimates.sqlite`、`attachments`、`logs`、`plugins`）并提供受主会话与人工审批保护的清理/压缩入口，绝不静默删库或损坏在用数据
