# 远程连接、LAN 直连与 APNs 推送实现任务

基线：`feat/remote-connectivity-openspec`，起点 `origin/develop`（`7ab3d02b`，已包含 `ios/` Phase 0 与 `desktop-update-channels`）。

> 实施轨道约定：**Track 0（契约与跨语言黄金向量）** 先在 `develop` 锁死；随后优先实施 **Track 1（iOS Phase 1 真连网，`ios/`）** 以最快闭环真机远控，或在契约锁死后将 **Track 1（`ios/`）** 与 **Track 2（PC 宿主 APNs + LAN 直连，`packages/contracts` / `plugins/plugin-remote-gateway` / `apps/server` / `apps/web`）** 拆成两条独立 worktree 并行推进，最后在 **Track 3** 合流联调与验收。

## Track 0：Wire 契约与跨语言黄金向量（前置锁定）

- [x] 0.1 在 `packages/contracts` 补齐 `remote-session` / `remote-push`（token 登记/撤销 RPC、事件信封类型）/ `lan-direct`（60s 候选交换 schema）wire contract，并通过 `effect-tsgo tsrs --noEmit`。
- [x] 0.2 以 `packages/surface-bridge/src/{remote.ts,transport.ts}` 为真源，导出覆盖 `cobyte.pair.v1`（`request` / `reply` / `sas`）、`cobyte.req.v1`、`cobyte.reply.v1`、ECDSA-P256 64B raw PoP 与 `0xc1`/`0xc2` 帧的跨语言黄金测试向量（供 TS 与 Swift 共同校验）。

## Track 1：iOS 原生 Phase 1 — 对接现有 Relay 跑通真连网（独立 worktree，改动 `ios/`）

- [x] 1.1 在 `ios/Sources/CoByteCore/Crypto/` 替换 Phase 0 占位 AAD，实现与 `packages/surface-bridge/src/remote.ts` 逐字节兼容的 `beginPair`、双向密钥派生、`sealRequest`/`openReply` 与 IEEE P1363 64B `rawRepresentation` PoP，并在 `ios/Tests/CoByteCoreTests` 跑通 Track 0 黄金测试向量。
- [x] 1.2 在 `ios/Sources/CoByteCore/Transport/` 补齐与 `packages/surface-bridge/src/transport.ts` 兼容的 `0xc1`/`0xc2` 帧编解码，以及对接现有 Relay（`/v1/remote/exchange` + `/v1/remote/events`）的 `RelayClientConnector`（心跳、指数退避重连、Outbox 幂等 `requestId`、`resumeFrom` 增量恢复）。
- [x] 1.3 在 `ios/Sources/CoByteUI/` 与 `ios/Sources/CoByteApp/` 补齐最小闭环 UI：扫码/粘贴邀请链接配对（6 位 SAS 核对）、Keychain 持久化会话密钥、项目与线程列表、消息流查看与基础发送/审批操作。
- [x] 1.4 推送 `ios-swiftpm.yml` 验证 `swift build --package-path ios` 与 `swift test --package-path ios` 全绿（已修复 `Transport/Types.swift` → `Transport/TransportTypes.swift` 模块目标文件重名冲突；真机云服务器 Relay 冒烟待用户在 iOS 真机执行）。

## Track 2：PC 宿主 APNs 推送与 LAN 直连（可与 Track 1 双 worktree 并行，不改 `ios/`）

- [x] 2.1 **APNs 宿主侧凭据与登记**：在 `plugins/plugin-remote-gateway/src/` 与 `apps/server/src/plugins/RemoteGatewayHttp.ts` 接入 OS Keyring 持久化已配对设备的 APNs device token 及用户 Apple `.p8` 推送凭据，实现 E2EE 通道内的 `push.register` / `push.revoke` / `push.action.consume` RPC，踢出设备时同步清理 token。
- [x] 2.2 **PC 直连 APNs 投递与脱敏审计**：实现 PC 宿主直连 Apple APNs HTTP/2 客户端（`plugins/plugin-remote-gateway/src/apns.ts`，严格遵循 Egress Guard 出站域名白名单与拒绝 `3xx` 重定向），构造仅含脱敏事件描述明文与 `c.d`（AES-256-GCM）密文的推送载荷；处理 `410`/`403` 自动清理并置 `push_token_invalid`；审计日志严禁落盘明文 token、`.p8` 私钥、`c.d` 或 `actionToken`。
- [x] 2.3 **LAN 候选交换与网关路由**：在 `plugins/plugin-remote-gateway/src/lan.ts` 扩展 60s 限时私网 LAN 候选交换与 SHA-256 指纹 + `lan.probe` 接纳门禁，复用完整 E2EE + PoP 与一键踢单设备/暂停全局远控控制面。
- [x] 2.4 **客户端共享状态机与设置 UI**：在 `packages/surface-bridge/src/client.ts` 实现 LAN 直连探测（最多重试 3 次）、直连失败 ≤5s 自动回退 Relay（保留 Outbox 与 `afterSequence`）及手动关闭立即清缓存；在 `apps/web/src/components/plugin/RemoteControlPanel.tsx` 与 10 语言 i18n 目录暴露 LAN 直连开关与 Apple `.p8` 配置表单。

## Track 3：iOS 推送闭环、LAN 真机联调与最终门禁（Track 1 + Track 2 合流后）

- [x] 3.1 在原生 `ios/Sources/CoByteCore/Push/` 补齐 APNs token 校验与注册上报（`PushRegistration.swift`，接入 `push.register`/`push.revoke`）、NSE E2EE 解密器（`APNsPayloadDecryptor.swift`，含 TS↔Swift 跨语言黄金向量与解密失败回退脱敏描述）以及锁屏快捷动作一次性 `actionToken` 校验闭环（`ActionTokenStore.swift`，接入 `push.action.consume`）。
- [x] 3.2 在 `ios/Sources/CoByteCore/Transport/LanDirectController.swift` 接入 60s LAN 候选校验、私网 IP 过滤、SHA-256 指纹固定、最多 3 次探测、无感回退 Relay 与关闭清缓存状态机（同局域网与弱网切回 Relay 的真机联调待用户在物理 iPhone 上验收）。
- [x] 3.3 仓库门禁收口：运行 `node scripts/check-seams.ts --base origin/main`、`node scripts/check-zero-telemetry.ts`、`node scripts/i18n-check.ts`、`vp fmt`、`vp lint --quiet`、`vp run knip:check`、受影响包 `effect-tsgo tsrs --noEmit`、定向单测及 GitHub Actions `CI`（17/17）+ `iOS SwiftPM`（macOS）全绿。

---

## 验证证据与状态台账

> 说明：实际证据命令、观察结果和失败归属在此记录；代码、单测与云端 CI 均已完成验证，物理 iPhone / Apple `.p8` 真机冒烟待人工验收。

| 验证项                                   | 状态          | 实际执行命令 / 依据                                                                                                                                                                                                                           | 观察结果与归属说明                                                                                                                                        |
| ---------------------------------------- | ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OpenSpec 文档门禁                        | `VERIFIED`    | `node scripts/check-zero-telemetry.ts` + `node scripts/check-seams.ts --base develop`                                                                                                                                                         | 0 violations，已对齐真实源码与 `seam-ledger.json`                                                                                                         |
| Track 0（0.1–0.2）契约与黄金向量         | `VERIFIED`    | `vp test run packages/surface-bridge/src/remote.test.ts` + `vp run --filter @cobyte/contracts --filter @cobyte/surface-bridge typecheck` + 仓库门禁                                                                                           | `remote.test.ts` 8/8 passed，`effect-tsgo tsrs --noEmit` 0 errors，seams/telemetry/fmt/lint/knip 全通过                                                   |
| Track 1（1.1–1.4）iOS Phase 1 Relay 连网 | `CI_VERIFIED` | 合并入 `develop` + 修复 `Transport/TransportTypes.swift` 冲突 + GitHub Actions `iOS SwiftPM`（`macos-latest` `swift build` + `swift test`）                                                                                                   | SwiftPM 编译与单测由 macOS CI 验收；真实云服务器 Relay 真机端到端配对冒烟待用户真机安装后人工验收                                                         |
| Track 2（2.1–2.4）PC APNs 与 LAN 网关    | `VERIFIED`    | `vp test run plugins/plugin-remote-gateway/src/apns.test.ts plugins/plugin-remote-gateway/src/lan.test.ts packages/surface-bridge/src/client.test.ts apps/server/src/plugins/RemoteGatewayHttp.integration.test.ts` + Browser test + 17/17 CI | 32/32 单测 + 浏览器测试 + 5 包 typecheck + 10 语言 i18n + GitHub Actions `CI` 17/17（`966995b7`）全绿；APNs 真实投递待用户填入个人 Apple `.p8` 后真机验证 |
| Track 3（3.1–3.3）iOS Push/LAN 与全门禁  | `CI_VERIFIED` | `APNsPayloadDecryptorTests.swift`（含 TS↔Swift 黄金向量）+ `LanDirectControllerTests.swift` + GitHub Actions `CI` (17/17) + `iOS SwiftPM`                                                                                                     | 代码/单测/全门禁由 CI 验证；真机 APNs 锁屏解密、真机 LAN 直连与弱网回退待人工验收                                                                         |

### Track 0 验证证据明细（2026-12-07，`feat/remote-phase1-ios`）

- **0.1 Wire Contracts**：
  - 产物文件：`packages/contracts/src/remoteSession.ts`、`packages/contracts/src/remotePush.ts`、`packages/contracts/src/lanDirect.ts`、`packages/contracts/src/index.ts`。
  - `vp run --filter @cobyte/contracts --filter @cobyte/surface-bridge typecheck`（含 `effect-tsgo tsrs --noEmit -p packages/contracts/tsconfig.json` 与 `-p packages/surface-bridge/tsconfig.json`）：PASS（exit 0，2/2 packages，新增文件 0 errors/suggestions；注：仓库根目录无 `tsconfig.json`，裸跑 `effect-tsgo tsrs --noEmit` 返回 usage exit 1）。
- **0.2 跨语言黄金向量**：
  - 产物文件：`packages/surface-bridge/src/remote.test.ts`（`GOLDEN_VECTOR`，覆盖 `cobyte.pair.v1` `request`/`reply`/`sas`、`cobyte.req.v1`、`cobyte.reply.v1`、ECDSA-P256 64B raw PoP 与 `0xc1`/`0xc2` 帧）。
  - `vp test run packages/surface-bridge/src/remote.test.ts`：PASS（exit 0，1 file / 8 tests passed）。
- **仓库级门禁**：
  - `node scripts/check-seams.ts --base develop`：PASS（exit 0，0 seam violations）。
  - `node scripts/check-zero-telemetry.ts`：PASS（exit 0，0 violations）。
  - `vp fmt --check`：PASS（exit 0，6024 files formatted）。
  - `vp lint --quiet`：PASS（exit 0，0 errors / 32 pre-existing warnings）。
  - `vp run knip:check`：PASS（exit 0，3/3 tasks passed）。
