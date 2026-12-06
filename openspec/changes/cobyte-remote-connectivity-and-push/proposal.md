# 远程连接、LAN 直连与 APNs 推送变更提案

## Why

CoByte 需要让用户从远程设备（iOS 原生端、浏览器、另一台 PC）接续同一套宿主会话，同时保持远控安全优先、后台仍能被唤醒、弱网下无感重连。当前仓库已具备 `infra/cobyte-relay` 零知识盲转发、`plugins/plugin-remote-gateway` 宿主网关、`packages/surface-bridge` 的应用层 E2EE/PoP 与 `0xc1`/`0xc2` 紧凑帧，以及已合入 `develop` 的 `ios/` Phase 0 SwiftPM + CryptoKit 基础；缺少的是把这些能力收敛成可投产的端到端契约：iOS Phase 1 对齐既有 Relay/E2EE 协议、PC 宿主直连 APNs 完成后台推送、局域网内安全切换 LAN 直连并自动回退 Relay。

## What Changes

- **Wire 契约对齐（以 `packages/surface-bridge` 源码为真源）**：在 `packages/contracts` 补齐 remote-session / remote-push / lan-direct 契约定义，并产出 TS ↔ Swift 跨语言黄金向量，约束 `cobyte.pair.v1` / `cobyte.req.v1` / `cobyte.reply.v1`、`0xc1`/`0xc2` 帧、ECDH P-256 + HKDF-SHA256 + AES-256-GCM、ECDSA-P256 PoP（IEEE P1363 64B）签名、±30s 时间窗与 nonce 防重放。
- **iOS Phase 1 真连网接入（`ios/`）**：在原生 SwiftPM 包 `ios/Sources/CoByteCore` 中把 Phase 0 占位信封升级为与 `packages/surface-bridge` 逐字节兼容的配对/加密/帧编解码和 `RelayClientConnector`，在 `ios/Sources/CoByteUI` 与 `CoByteApp` 补齐最小配对、会话列表与审批流。
- **PC 宿主直连 APNs 后台推送**：iOS 端从 Apple 获取 APNs device token 后通过已建 E2EE 通道向 PC 宿主登记；PC 宿主通过 `ServerSecretStore`（`secret-ns-broker`）加密保存 device token 与 Apple `.p8` 推送凭据，直连 Apple APNs 发推送；Relay 全程盲转发，不解密、不代投、不持久化设备 token。
- **LAN 同局域网直连与无感回退**：新增 60s 限时 LAN 候选交换与连通探测契约，业务通道继续完整 E2EE + PoP 不降级，失败或断连自动回退 Relay 并按幂等 Outbox 续传。
- **共享状态机与设置入口**：`packages/client-runtime`、`apps/web` 与 `apps/desktop` 暴露连接模式、通知授权和 LAN 直连开关及 10 语言 i18n。

## Impact

涉及 `packages/contracts`、`packages/surface-bridge`、`packages/client-runtime`、`plugins/plugin-remote-gateway`、`apps/server`、`apps/desktop`、`apps/web`、`ios/`、`.github/workflows/ios-swiftpm.yml` 与 10 语言 i18n。注：历史 React Native `apps/mobile` 已在 Wave 1 移除；遗留 Capacitor `mobile-shell/` 不作为本次原生 iOS 目标；`desktop-update-channels` 不纳入本次变更。新增能力不引入商业云或遥测 SDK、不依赖 Tailscale/Scaletail 账号、不改系统代理、不建 TUN/TAP、不影响非 CoByte 流量。

## Non-Goals

- 不引入移动端应用内更新界面、不开自建 STUN/TURN/ICE、不自建云 NAT 打洞；
- 不把 Relay 变成存储型服务；不解密业务体、不代投 APNs、不记录明文推送正文或 device token；
- 不改动 `~/.bytedock/`、`~/.t3/`、`~/.t3-plus/` 或 legacy 数据；
- 不在遗留 Capacitor `mobile-shell/` 中重复实现原生壳功能；
- `desktop-update-channels` 维持现状，不引用也不修改。

## Capabilities

### New Capabilities

- `remote-session`：覆盖远端会话配对、E2EE 双向会话密钥派生、PoP 认证、幂等命令、增量同步、SSE 活跃流、断点续传与撤销。
- `remote-push`：覆盖 iOS 获取并经 E2EE 向 PC 宿主登记 APNs device token、PC 宿主直连 Apple APNs、通知载荷脱敏、iOS NSE 端内解密与快捷动作。
- `lan-direct`：覆盖局域网候选交换、连通探测、直连切换、E2EE/PoP 恢复与 Relay 无感回退。

### Modified Capabilities

现有 `packages/surface-bridge`（跨语言黄金向量对齐）、`plugins/plugin-remote-gateway`、`apps/server` 密钥存储、`packages/client-runtime` 连接状态机、设置 UI 与 `ios/` 原生 SwiftPM 工程均需扩展。

## 验收标准

- iOS 原生端与浏览器在 Relay、LAN 直连路径下均可完成 6 位 SAS 配对并建立与 `packages/surface-bridge` 逐字节兼容的 E2EE 会话；
- 篡改载荷、重放旧 nonce、超 ±30s 时间窗或无 PoP 签名的写请求被宿主 100% 拒绝；
- APNs 通知仅暴露事件类型 + 简短描述，业务体 `c.d` 保持密文；Relay 不可见设备 token 或业务明文；
- LAN 探测仅在 60s 窗口内交换候选元数据，业务通道仍走完整 E2EE + PoP；
- 断网或 LAN 失败后客户端在无用户手动干预下自动回退 Relay，Outbox 按幂等 `requestId` 补发；
- `check-seams`、`check-zero-telemetry`、`i18n-check`、受影响包 typecheck、单测与 `swift test --package-path ios` 全绿。
