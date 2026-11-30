# cobyte-plugin-extension-registries Specification

## Purpose

定义 CoByte Wave 2 在插件内核中新增的 4 个开放动态扩展注册表（Provider Driver Registry、SCM Adapter Registry、Frontend Lazy UI Module Loader 与 Desktop Main-Process Plugin Bridge）的外部可观察契约，使核心保持极简并支撑 Wave 3 完整拆出 4 个随包默认插件与全部按需扩展插件。

## ADDED Requirements

### Requirement: 开放 Provider 驱动注册表与 4 个核心内置驱动

服务端 SHALL 提供开放的运行时 Provider 驱动注册表（接入 `ProviderInstanceRegistryHydration`、`ProviderInstanceRegistry` 与 `BUILT_IN_USAGE_DRIVERS`），明确区分 Core 永久内置的 **4 个主力驱动**（`claude`、`codex`、`antigravity` 与 `acpRegistry`）与待 Wave 3 迁出的过渡驱动（兼容保留既有用户实例），并允许已启用插件按唯一 `driverId` 动态注册或注销外部 Provider 驱动；新注册驱动 SHALL 在不重编核心的前提下可被会话创建、模型列表与配置校验路径识别，停用或卸载对应插件时 MUST 干净注销且不影响已钉住旧 Revision 的在途会话。

#### Scenario: 核心启动区分 4 个永久内置核心 Provider 驱动并保留既有实例

- **WHEN** CoByte 启动初始化 `ProviderDriverRegistry`
- **THEN** 驱动目录明确标识 `claude`、`codex`、`antigravity` 与 `acpRegistry` 为 Core 内置核心驱动，外部插件可无需重编核心动态注册新 `driverId`，既有已配置 Provider 实例保持完整可恢复

#### Scenario: 外部 Provider 插件动态注册与注销

- **WHEN** 一个已获批准的外部 Provider 插件被启用并向注册表注册新驱动（如 `driverId: "example-agent"`），随后再被停用
- **THEN** 启用后驱动目录接口立即可见该驱动并可创建会话；停用后新会话创建拒绝该驱动并返回明确不可用错误，在途旧会话按 Revision 排空而不崩溃

### Requirement: 开放源码托管（SCM）适配器注册表

Core SHALL 仅将 **本地 Git**（分支、Worktree、Diff、Commit）保留在核心层，并提供开放的 SCM 适配器注册表供源码托管平台插件（包括随包预装默认开启的 `official.scm-github` 与 `official.scm-gitlab`）按协议/远端主机动态注册 PR/MR、Issue 与 CI 能力。

#### Scenario: 随包预装的 GitHub 与 GitLab 适配器注册与停用

- **WHEN** 系统启动加载默认开启的 `official.scm-github` 与 `official.scm-gitlab` 注册项，随后用户停用 `official.scm-gitlab`
- **THEN** 启动后 GitHub 与 GitLab 仓库均可正常识别对应 PR/MR 能力；停用 `official.scm-gitlab` 后本地 Git 基础操作（Diff/Commit/Worktree）完全不受影响，GitLab 专属能力优雅降级为「插件已停用」提示

### Requirement: 版本化前端懒加载 UI 模块加载器

在继续保留 12 冻结声明式原语与 `PluginSandboxFrame`（且保持 `@cobyte/plugin-ui-renderer` 零运行期 `effect` 依赖）的同时，宿主 SHALL 提供框架无关、可跨 PC Web 与未来轻量化远程客户端共用的版本化前端懒加载 UI 模块协议（`/api/plugins/<pluginId>/<version>/client/*`），强制校验内容 `sha256`、受控 CSP 与插件启停状态，允许复杂插件界面（如文档预览、Bots 引导面板、插件专属设置页）按需加载并随插件版本热替换，无需静态编入 `apps/web` 主包。

#### Scenario: 前端按需加载已验证的插件 UI 模块

- **WHEN** 用户打开某已启用插件注册的前端视图槽位
- **THEN** Web 宿主请求对应版本化只读入口资源，经 `sha256` 与启用态校验通过后按需加载渲染；插件未启用或哈希不匹配时拒绝加载并在槽位展示结构化错误卡片而不白屏

#### Scenario: 禁止路径穿越或加载未启用插件前端资源

- **WHEN** 请求 `/api/plugins/<pluginId>/<version>/client/../../secret` 或请求已停用插件的前端模块
- **THEN** 服务端直接返回 `400` / `403` / `404` 拒绝访问，不泄露插件目录外文件

### Requirement: Desktop 主进程插件桥（承载 Preview 与 SnapShot）

`apps/desktop` SHALL 暴露受控的 Desktop 主进程插件桥（窗口创建策略、受限 IPC 通道命名空间、`session.setProxy` 强制安全继承与 `dispose()` 资源回收），用于承载 `official.preview` 与 `official.snapshot` 两类桌面主进程插件；任何经主进程插件桥创建的渲染视图 MUST 自动继承 CoByte 的 `sandbox: true`、`contextIsolation: true`、`nodeIntegration: false` 与 `EgressGuard` 代理规则，不得绕过主安全边界。

#### Scenario: 主进程插件注册并自动继承安全护栏

- **WHEN** `official.preview` 或 `official.snapshot` 通过 Desktop 主进程插件桥注册其 IPC 处理器并打开受控视图
- **THEN** 桥接层将其 IPC 严格限定在声明的插件命名空间内，新创建的窗口/视图自动启用 `sandbox`、`contextIsolation` 与 Egress 强制代理；停用该插件时所有注册的 IPC 处理器与受控窗口均被回收
