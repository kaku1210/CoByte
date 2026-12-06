# 远程连接、LAN 直连与 APNs 推送设计

## Context

当前仓库在 `develop` 基线已具备：

- `infra/cobyte-relay/`：Go 反向 WebSocket + yamux 零知识盲转发；
- `plugins/plugin-remote-gateway/src/{index.ts,relay.ts,media.ts,modules.ts,diagnostics.ts}`：宿主远控网关、出站中继连接、分块媒体与诊断类型；
- `packages/surface-bridge/src/{remote.ts,transport.ts,client.ts}`：WebCrypto 应用层 E2EE/PoP（`cobyte.pair.v1` / `cobyte.req.v1` / `cobyte.reply.v1`）与 `0xc1`/`0xc2` 紧凑二进制帧；
- `ios/`（Phase 0 已合入 `develop` 并通过 `macos-latest` Swift 6.3.3 CI）：SwiftPM 四模块工程（`CoByteCore` / `CoByteUI` / `CoByteApp` / `CoBytePluginUI`）与 CryptoKit 基础测试（Phase 0 当前仍使用占位 AAD `cobyte-ios-phase0/request\0`，需在 Phase 1 对齐 `packages/surface-bridge` 真源）。

本设计把上述基础收敛为可落地的端到端契约，并明确 **iOS Phase 1（Relay 真连网）** 与 **PC 宿主端 APNs / LAN 直连** 的模块边界与实施顺序。

## Decisions（用户已拍板，全选 A）

### 1. 推送载荷元数据（A）

- APNs 通知明文仅暴露 `aps.alert.title`（事件类型）与 `aps.alert.body`（脱敏简短描述），使锁屏可见“审批请求 / 任务完成 / 运行出错”等提示。
- 业务详情 `c.d` 保持密文；iOS Notification Service Extension（NSE）用设备侧 Keychain 共享密钥本地解密，解密失败仍保留脱敏通知可读，不崩溃、不泄露明文错误。

### 2. 推送投递路径（A）

- **iOS 客户端**从 Apple 获取 APNs device token（`didRegisterForRemoteNotificationsWithDeviceToken`），在完成配对后**通过已建 E2EE 通道**登记到 PC 宿主。
- **PC 宿主端**加密持久化各已配对设备的 device token 及 Apple APNs `.p8` 推送凭据，**直连 Apple APNs（HTTP/2 TLS）** 投递推送。
- **Relay 保持零知识**：不解密业务体、不代投 APNs、不持久化 device token。

### 3. LAN 直连安全水位（A）

- 同局域网内允许 ≤ 60s 的受限候选交换（仅含 `hostId`、候选地址族、TLS/公钥指纹、nonce、过期时间；不含业务正文或凭据）。
- 连通探测通过后，业务通道继续走完整 E2EE + PoP，不因局域网直连而降级为仅 TLS；探测失败或断连自动回退 Relay。

### 4. 应用层 E2EE / PoP（严格以 `packages/surface-bridge/src/remote.ts` 为真源）

- 密钥交换：`ECDH P-256`，身份签名：`ECDSA-P256`（SHA-256，IEEE P1363 64 字节 `r||s` 原始签名），模块签名：`Ed25519`。
- 双向密钥派生：`HKDF-SHA256` 分别以 `info = "request"`、`info = "reply"` 派生 `toHost` / `toClient` 两把 AES-256-GCM 256-bit 密钥，以 `info = "sas"` 派生 6 位 SAS。
- Swift CryptoKit 端须将 Phase 0 占位 AAD 替换为与 `remote.ts` 逐字节一致的 JSON 编码 AAD 及 `rawRepresentation` 64 字节 ECDSA 签名，并以跨语言黄金测试向量验证。

## Architecture & Real Seam Mapping

> 仅引用 [seam-ledger.json](../../../seam-ledger.json) 中真实注册的宿主 seam，不新增未登记的宿主缝。

| 能力                          | 主要代码落点                                                                                           | 复用宿主 Seam / 架构边界                                                                                     |
| ----------------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| Relay 出站与远控路由          | `plugins/plugin-remote-gateway/src/{index.ts,relay.ts,diagnostics.ts}`                                 | `kernel-mount`、`rpc-plugins`、`plugins-rpc-handlers`、`outbox-notify`                                       |
| E2EE / PoP / `0xc1`·`0xc2` 帧 | `packages/surface-bridge/src/{remote.ts,transport.ts,client.ts}`                                       | 共享纯协议包（零宿主 seam 变更，输出黄金测试向量）                                                           |
| iOS 原生 Phase 1 & NSE        | `ios/Sources/{CoByteCore,CoByteUI,CoByteApp}`、`ios/Tests/CoByteCoreTests`                             | 独立 SwiftPM 工程（与 Node 核心完全隔离，`ios-swiftpm.yml` 验证）                                            |
| PC 宿主 APNs 凭据与推送       | `plugins/plugin-remote-gateway/src/` + `apps/server` 密钥存储                                          | `secret-ns-broker`（加密持久化 device token & `.p8` 凭据）、`egress-guard-mount`（出站 APNs HTTPS 策略放行） |
| 桌面侧远程/推送/LAN 设置      | `apps/desktop/src/settings/DesktopAppSettings.ts`（如需本机偏好）、`apps/web/src/components/settings/` | `ui-slots-v01`（插件设置入口）与既有 settings 契约                                                           |
| 客户端共享连接状态机          | `packages/client-runtime`、`packages/contracts`                                                        | 共享契约与状态机（跨 Web / Desktop 复用）                                                                    |

## Wire Contracts（与 `packages/surface-bridge/src/remote.ts` 对齐）

### 1. 配对与双向会话密钥派生（`cobyte.pair.v1`）

- 60s 单次有效邀请码仅置于 URL fragment，前端读取后立即 `history.replaceState` 清除。
- `transcript = UTF8(JSON.stringify(["cobyte.pair.v1", invite.hostKey, invite.signingKey, hello.clientKey, hello.deviceKey, hello.deviceId]))`。
- `salt = SHA-256(UTF8(JSON.stringify([invite.code, base64url(SHA-256(transcript))])))`。
- `HKDF-SHA256(ikm = ECDH_P256_shared_secret, salt)`：
  - `info = "request"` → 256-bit `toHost`（客户端写 / 宿主读）
  - `info = "reply"` → 256-bit `toClient`（宿主写 / 客户端读）
  - `info = "sas"` → 32-bit big-endian uint `% 1_000_000`，左补零为 6 位 SAS。
- 客户端发送 28 字节 `proof = iv(12B) || AES-GCM-tag(16B)`（空明文、AAD=`transcript`、`key=toHost`）完成密钥确认。

### 2. 请求/回复加密与 PoP（`cobyte.req.v1` / `cobyte.reply.v1`）

- `header = ["cobyte.req.v1", wire.deviceId, wire.nonce, wire.time]`（`nonce` 为 12 字节随机 IV 的 base64url，`time` 为毫秒时间戳）。
- 请求加密：`AES-256-GCM(key = toHost, iv = fromBase64url(wire.nonce), AAD = UTF8(JSON.stringify(header)))`，明文为 `{ op, params }`。
- 请求 PoP：`ECDSA-P256-SHA256` 对 `UTF8(JSON.stringify([...header, body]))` 签名，编码为 64 字节 IEEE P1363 raw 签名（Swift CryptoKit 对应 `signature.rawRepresentation`）再 base64url。
- 回复加密：`AES-256-GCM(key = toClient, iv = fromBase64url(reply.iv), AAD = UTF8(JSON.stringify(["cobyte.reply.v1", ...header])))`。
- 二进制帧：`packages/surface-bridge/src/transport.ts` 定义的 `0xc1`（请求帧）与 `0xc2`（回复帧），Swift 端须逐字节一致。

### 3. 命令幂等与增量同步

- 每个写操作携带 `requestId`；宿主按 `(deviceId, requestId)` 去重，重复请求返回原结果快照。
- 断连或路径切换后按 `resumeFrom` / `afterSequence` 恢复事件流，Outbox 状态机维持 `🕒 → ✓ → ✓✓`。

### 4. LAN 候选交换

- 时间窗 ≤ 60s；候选字段仅允许 `hostId`、候选地址族、TLS/公钥指纹、nonce、过期时间；不含任何业务正文或凭据。
- 探测通过后建立直连通道并复用同一套 `cobyte.req.v1` / `cobyte.reply.v1` + PoP；探测超时、指纹不匹配或断连后 5 秒内自动回退 Relay（最多重试 3 次）。

### 5. APNs 推送协议

- **登记**：iOS 取得 Apple APNs device token 后，通过已建立的 E2EE `remote-session` 调用受保护 RPC 向 PC 宿主登记 `{ deviceId, apnsToken, apnsEnv: "production" | "sandbox", bundleId }`。
- **投递**：PC 宿主直连 Apple APNs HTTP/2 API，载荷结构：
  - `aps.alert.title`：事件类型（如审批请求 / 任务完成 / 运行出错）
  - `aps.alert.body`：脱敏简短描述
  - `aps["mutable-content"] = 1`（触发 iOS NSE）
  - `c.d`：AES-256-GCM 密文业务体
  - `c.eventId`：事件唯一标识
  - `c.actionToken`：可选一次性短时快捷动作令牌
- **反馈与失效**：APNs 返回 `410` / `403` 时标记该设备 `push_token_invalid`，清理无效 token 并提示客户端重登；不静默回退其他云推送。

## iOS Phase 1 vs PC 宿主 APNs 对比与推荐开工顺序

| 维度                 | 方向 1：iOS Phase 1（对齐 Relay + E2EE 真连网）                                                                                                               | 方向 2：PC 宿主端 APNs 接入（Token 管理 + 直连推送）                                                                                                                                       |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **核心产出**         | 在 `ios/Sources/CoByteCore` 实现与 `surface-bridge` 逐字节兼容的配对/加解密/PoP/`0xc1`·`0xc2` 帧及 `RelayClientConnector`，加上 `CoByteUI` 最小配对与会话列表 | 在 `packages/contracts`、`plugins/plugin-remote-gateway`、`apps/server`（`secret-ns-broker` / `egress-guard-mount`）与设置 UI 实现 device token 加密管理、Apple `.p8` 配置与直连 APNs 发送 |
| **改动目录**         | `ios/` + 少量跨语言黄金测试向量（`packages/surface-bridge` 只读/补测）                                                                                        | `packages/contracts`、`plugins/plugin-remote-gateway`、`apps/server`、`packages/client-runtime`、`apps/web` / `apps/desktop`（10 语言 i18n）                                               |
| **对现有 PC 端影响** | 几乎零影响（仅独立 SwiftPM 工程，不碰现有桌面/服务端主链路）                                                                                                  | 涉及服务端出站策略（`egress-guard` 放行 Apple APNs 域名）、密钥存储与设置项，需严格跑全量 seam/telemetry/i18n/server 门禁                                                                  |
| **端到端可验收性**   | **立即可闭环**：做完即可用 iOS 端经你现有云服务器 Relay 连上 PC 宿主收发会话与审批                                                                            | **强依赖方向 1**：iOS 端尚未连网登记 token 之前，只能完成服务端单测与 mock 负对照，无法在真机端到端收推/点开回跳                                                                           |
| **前置外部依赖**     | 仅需已部署的 CoByte Relay（已具备）与 GitHub Actions `macos-latest` SwiftPM CI（已跑通）                                                                      | 端到端真机验收需 Apple Developer 账号的 APNs `.p8` Key、Team ID、Key ID 与签名 Bundle ID                                                                                                   |

### 推荐开工顺序

1. **Step 0（本变更合入 `develop` + 锁死黄金向量）**：先将本 OpenSpec 合入 `develop`，并用 1 个极小提交产出 `packages/surface-bridge` 的 TS 跨语言黄金测试向量，作为 Swift 端和 PC 端共同基准。
2. **主线优先（串行最稳）**：**先做方向 1（iOS Phase 1）** → 让 iOS 真连上 Relay 跑通配对、会话与审批，再接 **方向 2（PC 宿主 APNs）** 与 **LAN 直连**，每步都能真机端到端闭环。
3. **提速方案（契约锁死后双 worktree 并行）**：因为方向 1 只改 `ios/`，方向 2 改 `packages/contracts` + `plugins/plugin-remote-gateway` + `apps/server` + `apps/web`，目录几乎零重叠；Step 0 锁死 `remote-push` token 登记 RPC 与黄金向量后，可开 **两条独立 worktree 并行实施**，最后合入 `develop` 在真机联调 APNs 推送与 NSE 解密。

## Failure Modes & Recovery

| 失败原因        | 客户端状态                          | 宿主/服务端行为                 | 恢复路径                       |
| --------------- | ----------------------------------- | ------------------------------- | ------------------------------ |
| E2EE 握手失败   | `remote_handshake_failed`           | 拒绝建立会话，保留审计          | 重新配对或切换 Relay           |
| PoP 校验失败    | `remote_auth_required`              | 拒绝写请求，记录审计            | 重新认证或踢出                 |
| 重放/超窗       | `remote_auth_required`              | 拒绝，保留审计                  | 重发带新 nonce/timestamp       |
| LAN 候选超时    | `lan_probe_timeout`                 | 停止探测                        | 5s 内自动回退 Relay            |
| APNs token 失效 | `push_token_invalid`                | APNs 返回 410/403，清理旧 token | iOS 重连后自动重新登记         |
| 推送解密失败    | `push_decryption_failed`            | N/A                             | NSE 仅展示脱敏描述             |
| 网络中断        | `remote_retrying` / `remote_failed` | 保留增量游标                    | Outbox 按 `requestId` 幂等补发 |

## Privacy & Telemetry

- Relay 全程不解密、不记录设备 token、不记录推送正文、不记录非脱敏事件详情；最小路由元数据保留于内存并随连接关闭回收。
- 客户端与宿主侧日志不得落盘明文 device token、`.p8` 私钥、nonce 历史或会话密文；审计日志仅保留事件类型、hostId 与结果状态。
- 不引入商业遥测 SDK、不新增外部 CLI 凭证读取、不修改系统代理。

## Implementation Boundaries

- 严守 [seam-ledger.json](../../../seam-ledger.json) 的 14 个核心缝及反向依赖规则，差异化远程网关与推送逻辑优先留在 `plugins/plugin-remote-gateway`。
- UI 文案遵守英语优先与 10 语言 i18n 同步（`node scripts/i18n-check.ts`）。
- 不触碰 `~/.bytedock/`、`~/.t3/`、`~/.t3-plus/` 或 legacy 数据。
