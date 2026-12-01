## 设计

核心按现有扩展点发现已启用的实现。Office/PDF 模块使用 moduleProtocol、PluginClientAssetsHttp 和 PluginModuleHost；语音按平台携带原生库；每个非核心 Provider 独立打包。归档中的依赖由插件构建步骤解析，宿主生产依赖不得把它们拉回主包。

## 安装与信任

安装操作由本机已认证 UI 发起。目录签名覆盖平台、版本和归档摘要，加载特权原生及 UI 实现须验证安装来源。缺失、签名失败、下载失败和需要重启分别反馈。目录不可用时保持离线核心功能。

## 迁移与验证

保留用户显式启停设置和 Provider 实例记录。通过差异检查、受影响 workspace 的类型检查、归档内容检查及独立 COBYTE_HOME 实测验收。发布签名及远程分发属于维护者发行环节。

## 六个 Bot 渠道的配置与运行

保留 QQ 官方、飞书、钉钉、Telegram、企业微信及 NapCat 的配置 ID、审批主体和 Webhook 路径。宿主管理停用时的配置、脱敏状态、凭据和本地导入。六个独立签名传输包沿用渠道声明的网络主机范围，分别获得 cobyte.qq_official、cobyte.feishu、cobyte.dingtalk、cobyte.telegram、cobyte.wecom、cobyte.napcat 的凭据权限。目录安装后，渠道启用操作仍沿用原审批流程。宿主为每个启用版本创建独立 Scope，停用、替换和卸载时关闭入口，终止连接并等待在途任务退出。
