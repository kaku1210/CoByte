# plugin-config-hot-reload Delta Specification

## Purpose

扩展既有的 `plugin-config-hot-reload` 规范，以支持 Wave 2 的两层插件目录发现（`resources/bundled-plugins/` 预装 4 默认插件 + `~/.cobyte/plugins/` 用户安装/覆盖）、生产成品 `dist/server.cjs` 零编译快速直载与本地源码 `esbuild` 开发热编双模加载，以及对含原生二进制/Electron 主进程插件的诚实重启边界。

## MODIFIED Requirements

### Requirement: 默认路径真源与启动加载

系统 SHALL 以当前 CoByte 状态目录下的 `plugins.yml`（默认 `~/.cobyte/userdata/plugins.yml`，开发模式跟随实际 `stateDir`）作为插件启停、激活覆盖版本（`activeVersion`）与声明式配置的唯一持久化真源，并以两层受控目录作为插件扫描源：显式传入的只读随包预装目录（`resources/bundled-plugins/`，承载 4 个默认开启官方插件）与默认用户可写目录 `~/.cobyte/plugins/`（同时兼容旧平铺开发目录 `<id>/cobyte-plugin.json` 与版本化安装目录 `<id>/<version>/cobyte-plugin.json`）。首次启动且 `plugins.yml` 尚未存在时，系统 SHALL 按内置与随包预装默认配置正常启动而不报错，且严格尊重用户显式写入的 `enabled: false`；仅经校验并批准的用户层版本可覆盖同 ID 预装插件；系统 MUST NOT 接受或回显明文密钥字段，所有敏感凭证引用 MUST 仅以安全引用形式表达。

#### Scenario: 首次启动无配置文件

- **WHEN** CoByte 在干净的 `~/.cobyte` 目录首次启动且 `plugins.yml` 不存在
- **THEN** 系统自动创建默认插件目录 `~/.cobyte/plugins/`（若不存在），以默认启停与默认参数加载所有内置插件与 4 个随包预装默认开启插件并正常就绪

#### Scenario: 配置文件包含疑似明文密钥字段

- **WHEN** 配置更新或磁盘 `plugins.yml` 在插件配置中直接写入受保护的明文凭据键（例如 `token`、`apiKey`、`password`、`secret` 的非引用明文值）
- **THEN** 系统拒绝应用该配置变更，返回明确的 Schema/安全校验错误，保留当前生效配置不变，且不在日志或查询结果中回显该明文值

### Requirement: 默认目录本地插件热重载与错误诊断

系统 SHALL 同时扫描只读预装目录 `resources/bundled-plugins/` 与默认用户可写目录 `~/.cobyte/plugins/`（用户层经验证且批准的 `activeVersion` 优先于只读预装层，不引入任意外部路径映射），并在检测到清单/产物变更、启用集变化（包括启用集归零时发布空贡献 Revision）或收到显式重载指令时执行内容哈希去重与双模隔离加载：

1. **生产成品直载模式**：当插件包已提供预编译入口（如 `dist/server.cjs`）且清单声明为 `prebuilt` 时，系统 MUST 直接校验文件哈希并经 `vm.compileFunction` + `HostModuleRegistry` 载入，**零 `esbuild` 编译开销**；
2. **本地源码开发热编模式**：当 `~/.cobyte/plugins/<plugin-id>/` 下为本地源码入口时，继续通过 `esbuild` 白名单编译与隔离加载。

任何插件编译或加载失败时，系统 MUST 保留当前活动 Revision 不受影响并暴露包含 `pluginId`、`file`、`line`、`column` 与错误摘要的结构化诊断信息。

#### Scenario: 启用集归零时发布空贡献 Revision

- **WHEN** 最后一个已启用的外部或预编译插件被停用，导致当前活跃启用集为空
- **THEN** 系统安装一个新的空贡献 Revision 以清空旧插件 Hooks 与动态注册项，在途旧会话按 Revision 排空，新请求不再触发已停用插件逻辑

#### Scenario: 预编译成品插件零编译毫秒级热重载

- **WHEN** `PluginInstaller` 在 `~/.cobyte/plugins/<plugin-id>/<version>/` 安装或更新了一个带预编译 `dist/server.cjs` 的纯 JS 插件并触发热重载
- **THEN** 系统跳过 `esbuild` 编译阶段，直接校验内容哈希、经 `HostModuleRegistry` 载入新 Revision，在途旧会话继续钉住旧 Revision 排空，新请求立即路由至新版本

#### Scenario: 默认目录插件源码热重载成功

- **WHEN** 默认目录 `~/.cobyte/plugins/<plugin-id>/` 下已获批准的本地插件源码发生有效改动并触发热重载
- **THEN** 系统编译并安装新的活动 Revision，原有会话保持旧 Revision 排空语义，新请求按新 Revision 执行

#### Scenario: 本地插件源码存在语法错误

- **WHEN** 默认目录下的本地插件源码存在编译错误或非法顶层 await 并触发热重载
- **THEN** 系统返回 `kept-previous-on-error`，当前活动 Revision 保持不变，且诊断信息包含 `pluginId`、`file`、`line`、`column` 与错误摘要

#### Scenario: 预编译成品引用非白名单模块加载失败

- **WHEN** 预编译 `dist/server.cjs` 成品插件尝试加载不在 `HostModuleRegistry` 白名单内的宿主模块并触发热重载
- **THEN** 系统返回 `kept-previous-on-error`，当前活动 Revision 保持不变，且诊断信息包含 `pluginId`、`file`、`line`、`column` 与具体失败原因

## ADDED Requirements

### Requirement: 含原生二进制或 Electron 主进程插件的诚实热重载边界

系统 SHALL 在插件清单（`cobyte-plugin.json`）中显式声明插件的运行时形态（`pure-js`、`child-process-native`、`desktop-main`），并据此诚实执行热重载或重启提示：纯 JS/TS 服务端插件与版本化前端懒加载 UI 模块支持零重启实时热重载；`child-process-native` 插件停用/升级时先优雅终止子进程释放原生文件句柄再切换；`desktop-main` 插件或被 OS 锁定的原生库发生版本切换或卸载时，系统 MUST 显式返回 `restart_required` 状态并引导用户通过既有 `relaunchApp` 通道重启生效，不得静默忽略加载冲突。

#### Scenario: 子进程隔离原生插件停用后无锁热切换

- **WHEN** 一个声明为 `child-process-native` 的插件被停用或升级
- **THEN** 宿主先终止其子进程并等待进程退出释放 `.dll`/`.node` 句柄，随后无缝加载新版本或删除旧目录，无需重启 CoByte 主进程

#### Scenario: Desktop 主进程插件升级触发明确重启提示

- **WHEN** 声明为 `desktop-main` 的预装插件（如 `official.preview` 或 `official.snapshot`）安装了新的用户覆盖版本
- **THEN** 系统完成新版本落盘与校验，向 Control Center 广播 `restart_required` 状态并提供一键重启按钮，重启后加载新版本主进程插件
