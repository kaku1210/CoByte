# cobyte-plugin-installer-and-registry Specification

## Purpose

定义 CoByte 官方与本地插件的签名清单发现、预编译 `.tgz` 成品包安全安装/更新/卸载（严禁在用户端执行 `npm install`）、只读预装目录（承载 4 个默认开启官方插件）与用户可写插件目录的两层优先级装载，以及 Windows 文件锁安全清理行为。

## ADDED Requirements

### Requirement: 签名插件索引发现与跨平台精确匹配

系统 SHALL 通过静态 `registry.json` 索引获取可用插件目录，并在消费清单前使用内置固定 **Ed25519 公钥**校验 `registry.json` 原始字节签名；列表与安装解析 MUST 根据当前宿主机 `os` + `arch`（`win32-x64`、`darwin-arm64`、`darwin-x64`、`noarch`）与当前核心 `apiVersion` 过滤兼容包，且所有网络拉取及 HTTP 跳转目标 MUST 经过 `EgressGuard` 并叠加显式 HTTPS 来源白名单（不放任默认通配出站）。

#### Scenario: 拉取合法签名索引并按平台筛选资产

- **WHEN** 用户在 Control Center 打开插件目录或触发检查更新，客户端从配置的镜像/GitHub 源拉取 `registry.json`
- **THEN** 服务端校验 Ed25519 签名通过，仅返回与当前 `apiVersion` 兼容且匹配当前平台（或 `noarch`）的插件条目与预估下载体积

#### Scenario: 索引签名无效或被篡改

- **WHEN** 下载的 `registry.json` 缺失签名、签名与内置公钥不匹配或正文被篡改 1 字节
- **THEN** 系统立即拒绝加载该索引并返回明确的安全校验错误，保留已有本地插件状态不变，且记录审计日志

### Requirement: 预编译成品包安全安装与更新（严禁用户端 npm install）

系统 SHALL 仅以预编译自包含 `.tgz` 成品包形式安装或更新远程及离线插件：下载到隔离暂存区 → 校验 `sha256` 哈希与清单 `minApiVersion` → 经权限指纹确认（高风险权限需本机主会话人工审批）→ 原子解压并切换至 `~/.cobyte/plugins/<pluginId>/<version>/` → 经 `mtimeMs` CAS 更新 `plugins.yml`。安装全程 MUST NOT 调用 `npm install`、`pnpm` 或执行包内任何 `postinstall` 生命周期脚本。

#### Scenario: 在线安装官方按需插件成功

- **WHEN** 本机用户在 Control Center 点击安装一个校验通过的官方按需插件并确认其声明权限
- **THEN** 系统经 `EgressGuard` 下载对应平台 `.tgz` 并展示进度，校验 `sha256` 与 `cobyte-plugin.json` 通过后原子解压至 `~/.cobyte/plugins/<pluginId>/<version>/`，更新 `plugins.yml` 并触发加载，整个过程不依赖用户安装 Node/npm 且不执行任何包脚本

#### Scenario: 成品包哈希不匹配或包含路径穿越条目

- **WHEN** 下载或本地导入的 `.tgz` 实际 `sha256` 与清单不符，或压缩包内包含 `../`、绝对路径或符号链接逃逸条目
- **THEN** 系统中止安装、立即清理暂存目录、返回明确校验错误，且绝不向 `~/.cobyte/plugins/` 写入任何文件

### Requirement: 两层插件目录发现与 4 个默认预装插件生命周期

系统 SHALL 支持两层插件目录统一装载：只读预装层 `resources/bundled-plugins/`（随安装包承载 4 个默认开启官方插件：`official.scm-github`、`official.scm-gitlab`、`official.preview`、`official.snapshot`）与用户可写层 `~/.cobyte/plugins/`。首次启动时 4 个预装插件默认 `enabled: true` 且开箱离线可用；用户 SHALL 可停用任一预装插件，也可在 `~/.cobyte/plugins/` 安装更高版本覆盖预装版本（用户层优先于只读预装层）。

#### Scenario: 干净安装首次离线启动时 4 个默认插件即刻就绪

- **WHEN** 用户在无外网环境下首次启动全新安装的 CoByte 桌面端
- **THEN** 系统从 `resources/bundled-plugins/` 发现并默认启用 `official.scm-github`、`official.scm-gitlab`、`official.preview`、`official.snapshot` 四个预装插件，Control Center 明确标识其来源为「随包预装（默认开启）」

#### Scenario: 用户停用或独立升级预装插件

- **WHEN** 用户在 Control Center 将任一预装插件设为停用，或通过插件市场安装该插件的新版本到 `~/.cobyte/plugins/`
- **THEN** 停用后该插件状态立即记录为 `disabled`（写回 `plugins.yml`）；安装新版本后系统优先加载 `~/.cobyte/plugins/` 中的新版本而不修改只读的 `resources/bundled-plugins/`，且支持一键回退至随包预装版本

### Requirement: 干净卸载与原生文件锁延迟清理队列

系统 SHALL 支持彻底卸载用户安装在 `~/.cobyte/plugins/` 中的插件：先调用插件生命周期 `dispose()` 释放连接与监听，再删除对应版本代码目录，并提供可选的「同时清理插件专属数据（`plugins-data/<id>.sqlite`）」选项。若在 Windows 等平台上因原生 `.dll`/`.node` 句柄锁定导致删除返回 `EBUSY`/`EPERM`，系统 MUST 诚实写入待清理队列并提示用户一键重启（`relaunchApp`）后在启动早期自动完成清理，绝不静默假装卸载成功。

#### Scenario: 卸载纯 JS 用户插件立即清盘

- **WHEN** 用户卸载一个已安装的纯 JS 插件并勾选「同时清理插件数据」
- **THEN** 系统停用该插件、释放其 Hooks/RPC/路由、删除 `~/.cobyte/plugins/<pluginId>/` 及其专属数据文件并从 `plugins.yml` 移除启用态，磁盘零残留

#### Scenario: 卸载被原生文件锁占用的插件触发延迟清理

- **WHEN** Windows 上卸载含已加载原生 `.dll`/`.node` 的插件时目录删除命中 `EBUSY`
- **THEN** 系统立即停用该插件使其不再提供服务，将待删路径写入持久化待清理队列，向 UI 返回 `restart_required` 状态并提供一键重启按钮；应用重启早期自动删除队列目录并清除队列记录
