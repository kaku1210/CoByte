# 远程推送规格

## Scope

本规格覆盖 iOS 端 APNs device token 获取与加密登记、PC 宿主直连 Apple APNs 投递、通知载荷脱敏、iOS Notification Service Extension（NSE）端内解密与锁屏快捷动作。Relay 全程零知识，不解密、不代投 APNs、不持久化设备 token。

## Definitions

| Term                     | Definition                                                                                                                                          |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Device Token             | Apple 向 iOS 设备颁发的 APNs device token；经已建 E2EE 会话登记至 PC 宿主后，在宿主侧仅以加密形式保存于 `ServerSecretStore`（或等效 OS 安全存储）。 |
| APNs Provider Key        | 用户配置于 PC 宿主本地的 Apple APNs `.p8` 签名私钥、Key ID、Team ID 与 Bundle ID；严禁明文入库或经 Relay 传输。                                     |
| Push Envelope            | 由宿主构造并直连发往 APNs 的推送载荷；明文仅含事件类型与简短描述，`c.d` 为密文业务体，附带 `eventId` 与可选 `actionToken`。                         |
| NSE                      | iOS Notification Service Extension（位于原生 `ios/` 工程）；负责在本地用 Keychain 共享密钥解密 `c.d` 并更新通知展示。                               |
| Short-Lived Action Token | 一次性短时令牌；用于锁屏快捷审批/回复，防止重放与伪造。                                                                                             |

## Requirements

1. **登记流向**：iOS 客户端在获得用户通知授权后从 Apple 获取 APNs device token，并在已配对的 E2EE `remote-session` 通道内向 PC 宿主登记 `{ deviceId, apnsToken, apnsEnv, bundleId }`；token 轮换时自动覆盖更新，注销或踢出设备时宿主立即清除对应 token。
2. **宿主直连与零知识 Relay**：PC 宿主使用本地加密存储的 Apple APNs 凭据与 device token 直连 Apple APNs（HTTPS HTTP/2，遵循 `egress-guard-mount` 出站白名单）；Relay 不参与 APNs 代投、不解密推送正文、不持久化 device token。
3. **最小元数据与密文正文**：APNs 载荷明文 MUST 只暴露 `aps.alert.title`（事件类型）+ `aps.alert.body`（脱敏简短描述）；业务体 `c.d` MUST 为密文，仅可在设备侧 NSE 用共享密钥解密。
4. **NSE 失败安全**：NSE 使用设备侧 Keychain 共享密钥解密 `c.d`；解密失败、密钥缺失或超时时，通知 MUST 保持原始脱敏标题与描述展示，不得崩溃或泄露内部错误堆栈。
5. **快捷动作防重放**：锁屏快捷回复/审批动作 MUST 携带一次性 `actionToken` + `eventId`（经 E2EE 通道回传宿主）；宿主校验有效且未消费后方可执行并写入审计日志。
6. **失效检测与恢复**：APNs 反馈 `410`（Unregistered）或 `403` 时，宿主 MUST 立即清理失效 token 并标记该设备为 `push_token_invalid`，客户端收到状态后引导重新登记；不得静默回退到第三方商业推送服务。
7. **防泄露与日志脱敏**：device token、`.p8` 私钥、`c.d` 与 `actionToken` 不得在跨域重定向、`Location`、`Set-Cookie` 或任何日志中明文出现；审计日志仅保留事件类型、`hostId`、`deviceId` 与投递结果状态码。

## Acceptance Criteria

- 未配对或已踢出设备无法登记 token，也无法收到 APNs 推送；token 失效后重新登记可立即恢复。
- 截获 APNs 推送 payload 只能看到事件类型 + 简短描述；`c.d` 在设备侧 NSE 外始终为密文。
- 快捷动作仅对当前事件单次有效；重放旧 `actionToken` 被宿主拒绝。
- Relay 日志与宿主日志均不含明文 device token、`.p8` 私钥或密文业务体原文。
