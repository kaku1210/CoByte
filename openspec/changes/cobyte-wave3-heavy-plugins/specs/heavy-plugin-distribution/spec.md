## ADDED Requirements

### Requirement: 重型组件按需分发

系统 SHALL 在常规发行包之外提供 Office、PDF、本地转写及七个非核心 Provider 的安装归档。

#### Scenario: 首次打开文档

- **WHEN** 文档插件缺失
- **THEN** 客户端显示对应安装入口，并保留当前工作区

#### Scenario: 安装官方能力

- **WHEN** 本机用户安装与平台兼容的官方插件
- **THEN** 宿主验证目录签名和归档摘要后暴露启用的能力，并按运行类型报告重启需求

#### Scenario: 渠道停用时配置和热切换

- **WHEN** 用户在未安装或停用传输模块时修改六个 Bot 渠道中的任一渠道
- **THEN** 宿主保管密钥与白名单，状态页可继续配置，渠道不连接外部服务
- **WHEN** 用户安装对应签名归档并启用渠道，随后停用或卸载
- **THEN** 只运行该渠道的传输，停用或卸载时关闭连接、Webhook 入口与轮询，并保留已有配置

#### Scenario: 验收桌面包

- **WHEN** 检查 Windows x64 发行资源
- **THEN** 四个离线预装插件可用且归档与散装资源中没有 Statsig SDK 或 Clerk SDK
