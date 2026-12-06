# 远程会话规格

## Scope

本规格覆盖远端设备（iOS 原生客户端 `ios/`、浏览器、远端桌面）与 PC 宿主之间的会话生命周期：配对、E2EE 双向会话密钥派生、PoP 认证、命令/事件/流式传输、撤销与断点续传。协议细节严格以 `packages/surface-bridge/src/{remote.ts,transport.ts,client.ts}` 为真源，不约束具体 UI 布局。

## Definitions

| Term             | Definition                                                                                                                                     |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Host             | 用户日常使用的 PC 宿主，运行 CoByte Server 与 `plugins/plugin-remote-gateway`。                                                                |
| Remote           | iOS 原生客户端（`ios/`）、手机/远程浏览器，作为控制端接入宿主会话。                                                                            |
| SAS              | 6 位配对指纹，由双方对相同握手 transcript 经 HKDF-SHA256(`info="sas"`) 分别计算后人工核对。                                                    |
| PoP              | 设备不可导出 ECDSA-P256 私钥签名（IEEE P1363 64 字节 raw 表示）；证明请求来自已配对设备且未被重放。                                            |
| Directional Keys | 由 ECDH P-256 共享 secret 经 HKDF-SHA256 分别以 `info="request"` / `info="reply"` 派生的 `toHost` / `toClient` 两把 AES-256-GCM 256-bit 密钥。 |
| RequestId        | 客户端生成的幂等写命令标识。                                                                                                                   |

## Requirements

1. 远端设备 MUST 通过 60s 单次有效配对码 + 6 位 SAS 完成首次配对；Web 侧配对码仅存于 URL fragment，进入页面后立即 `history.replaceState` 清除。
2. 设备侧生成不可导出 ECDSA-P256 私钥（iOS 存 Keychain / Secure Enclave，Web 存 non-extractable WebCrypto）；公钥与 `deviceId` 在宿主侧写入认证缓存。丢失私钥 MUST 通过重新配对恢复，不依赖重装。
3. 配对密钥派生 MUST 与 `packages/surface-bridge/src/remote.ts` 逐字节一致：
   - `transcript = UTF8(JSON.stringify(["cobyte.pair.v1", invite.hostKey, invite.signingKey, hello.clientKey, hello.deviceKey, hello.deviceId]))`
   - `salt = SHA-256(UTF8(JSON.stringify([invite.code, base64url(SHA-256(transcript))])))`
   - `HKDF-SHA256` 分别以 `info = "request"`（`toHost`）、`info = "reply"`（`toClient`）、`info = "sas"`（6 位 SAS）派生。
4. 所有请求 MUST 携带 `{ kind: "req", deviceId, nonce, time, body, proof }`，满足：
   - `header = ["cobyte.req.v1", deviceId, nonce, time]`，`nonce` 为 12 字节随机 IV 的 base64url；
   - `body` 为 `AES-256-GCM(key = toHost, iv = fromBase64url(nonce), AAD = UTF8(JSON.stringify(header)))` 对 `{ op, params }` 加密后的密文；
   - `proof` 为 `ECDSA-P256-SHA256`（64 字节 IEEE P1363 raw）对 `UTF8(JSON.stringify([...header, body]))` 的签名；
   - 回复 MUST 使用 `AES-256-GCM(key = toClient, iv = fromBase64url(reply.iv), AAD = UTF8(JSON.stringify(["cobyte.reply.v1", ...header])))`。
5. iOS 原生端（`ios/Sources/CoByteCore`）在 Phase 1 MUST 替换 Phase 0 占位 AAD（`cobyte-ios-phase0/request\0`），以 TS ↔ Swift 跨语言黄金向量验证完全互操作。
6. 宿主 MUST 校验 PoP 签名、±30s 时间窗和 `nonce` 去重；不满足任一条件 MUST 拒绝并记录审计事件。
7. 每帧使用 `0xc1` 作为请求 tag、`0xc2` 作为回复 tag；二进制帧编码与 `packages/surface-bridge/src/transport.ts` 逐字节一致。
8. 媒体资源 MUST 走 64 KB 分块 AEAD；每块独立派生 nonce，AAD 绑定流标识、块序号与终止标志。
9. 活跃会话支持按需加密 SSE 增量流，带 `afterSeq`；离开会话超过 15 秒或回合结束后自动关闭流并退回静默态。
10. 宿主 MUST 支持毫秒级踢单设备 / 暂停全局远控；切断后 MUST 在 1 秒内拒绝后续请求并写入审计日志。
11. 重连或切网后，客户端 MUST 支持通过 `resumeFrom` / `historyCursor` / `afterSequence` 恢复增量同步，不重发已完成命令。

## Acceptance Criteria

- iOS 原生端与浏览器在 Relay、LAN 路径下均能完成 6 位 SAS 配对并建立 E2EE 会话；
- TS（`packages/surface-bridge`）与 Swift（`ios/Sources/CoByteCore`）双向跨语言黄金测试向量 100% 通过；
- 篡改载荷、重放旧 nonce、超 ±30s 时间窗或无 PoP 签名的写请求 100% 被宿主拒绝；
- 64 KB 分块媒体在丢包、乱序和 HTTP `Range` 跳转下可正确重组解密；
- 宿主一键踢单设备后，被踢设备在 1 秒内收到明确终止状态并无法继续发送有效请求；
- Outbox 支持 `🕒 → ✓ → ✓✓` 状态，并在网络恢复后按幂等 `requestId` 自动补发。
