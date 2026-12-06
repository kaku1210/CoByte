# LAN 直连规格

## Scope

本规格覆盖局域网内候选发现、连通探测、直连切换、E2EE/PoP 恢复与 Relay 回退，以及断开后的安全清理。LAN 直连只缩短传输路径，不降低安全水位。

## Definitions

| Term | Definition |
| --- | --- |
| Candidate | 局域网内可尝试的直连地址，含 hostId、地址族、TLS 公钥指纹/证书摘要、过期时间与 nonce。 |
| Probe | 双方使用候选信息发起的短时连通性验证；不传输业务消息。 |
| Direct Session | 通过 LAN 直连建立的 E2EE + PoP 会话；与 Relay 会话共享同一套 wire contract。 |
| Fallback | 直连探测失败或中断后自动切回 Relay；不向用户暴露内部候选失败详情。 |

## Requirements

1. LAN 候选交换 MUST 限制在 60s 窗口内；候选字段只允许 `hostId`、地址族、TLS 公钥指纹/证书摘要、nonce 与过期时间。
2. 候选交换过程中不得包含用户消息、代码片段、会话正文、设备 token 或私钥材料。
3. 直连建立后，MUST 复用与 Relay 一致的 `0xc1/0xc2` 帧、E2EE 会话密钥协商、PoP 签名、时间窗与 nonce 防重放；不得降级为仅 TLS 或跳过应用层验证。
4. 连通探测失败、超时或 TLS 指纹不匹配时，客户端 MUST 立即回退 Relay，并在 UI 展示「直连不可用，已切换中继」；不得重试超过 3 次或阻塞用户操作。
5. 直连中断后，客户端 MUST 在 5 秒内完成 Relay 回退，并通过 `resumeFrom` / `afterSequence` 恢复增量同步；Outbox 按幂等 `requestId` 自动补发。
6. 直连会话中的 PoP 验证、审计日志、高危控制面门禁与 Relay 会话保持一致；不允许因路径变化而放宽。
7. 用户手动关闭 LAN 直连时，客户端 MUST 立即终止直连会话、清除候选缓存并回退 Relay；不得残留临时密钥或监听端口。

## Acceptance Criteria

- 同一局域网内存在可用直连路径时，客户端在 3 秒内完成探测并建立 E2EE 直连会话；
- 直连路径被防火墙阻断或主机休眠时，客户端自动回退 Relay 并恢复业务同步，无数据丢失；
- 直连路径下 E2EE + PoP 与 Relay 路径下等价；篡改、重放、超窗请求均被 100% 拒绝；
- 日志不含明文候选内容、业务消息或私钥；仅记录连接模式切换结果。
