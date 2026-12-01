## ADDED Requirements

### Requirement: 宿主授权与撤销

系统 SHALL 要求限时一次性配对及双端 SAS 确认，验证设备 PoP、时间窗和 nonce，拒绝高危控制操作。中转仅处理密文和必要路由元数据。

#### Scenario: 本机撤销

- **WHEN** 用户在 PC 踢出设备或暂停远控
- **THEN** 宿主在 1 秒内切断对应活跃流，并拒绝后续请求和记录审计

### Requirement: 权威事件同步

系统 SHALL 复用 Orchestrator-v2 处理写请求和 PC、手机、网页登录会话的投影。

#### Scenario: 弱网重发

- **WHEN** 手机重发同一 commandId
- **THEN** PC、手机和网页各显示一条消息，卡片按宿主终态更新

### Requirement: 极轻客户端

系统 SHALL 提供可无痕使用的 PWA、经签名验证的按需模块，以及不超过 120 KB gzip 的零 Effect Core。

#### Scenario: 切到后台

- **WHEN** 页面进入后台
- **THEN** 释放活跃流并停止心跳；回到前台后按游标恢复
