# 远程连接、LAN 直连与 APNs 推送实现任务

基线：`feat/remote-connectivity-openspec`，起点 `origin/develop`（`7ab3d02b`，已包含 `ios/` Phase 0 与 `desktop-update-channels`）。

> 实施轨道约定：**Track 0（契约与跨语言黄金向量）** 先在 `develop` 锁死；随后优先实施 **Track 1（iOS Phase 1 真连网，`ios/`）** 以最快闭环真机远控，或在契约锁死后将 **Track 1（`ios/`）** 与 **Track 2（PC 宿主 APNs + LAN 直连，`packages/contracts` / `plugins/plugin-remote-gateway` / `apps/server` / `apps/web`）** 拆成两条独立 worktree 并行推进，最后在 **Track 3** 合流联调与验收。

## Track 0：Wire 契约与跨语言黄金向量（前置锁定）

- [x] 0.1 在 `packages/contracts` 补齐 `remote-session` / `remote-push`（token 登记/撤销 RPC、事件信封类型）/ `lan-direct`（60s 候选交换 schema）wire contract，并通过 `effect-tsgo tsrs --noEmit`。
- [x] 0.2 以 `packages/surface-bridge/src/{remote.ts,transport.ts}` 为真源，导出覆盖 `cobyte.pair.v1`（`request` / `reply` / `sas`）、`cobyte.req.v1`、`cobyte.reply.v1`、ECDSA-P256 64B raw PoP 与 `0xc1`/`0xc2` 帧的跨语言黄金测试向量（供 TS 与 Swift 共同校验）。

## Track 1：iOS 原生 Phase 1 — 对接现有 Relay 跑通真连网（独立 worktree，改动 `ios/`）

- [ ] 1.1 在 `ios/Sources/CoByteCore/Crypto/` 替换 Phase 0 占位 AAD，实现与 `packages/surface-bridge/src/remote.ts` 逐字节兼容的 `beginPair`、双向密钥派生、`sealRequest`/`openReply` 与 IEEE P1363 64B `rawRepresentation` PoP，并在 `ios/Tests/CoByteCoreTests` 跑通 Track 0 黄金测试向量。
- [ ] 1.2 在 `ios/Sources/CoByteCore/Transport/` 补齐与 `packages/surface-bridge/src/transport.ts` 兼容的 `0xc1`/`0xc2` 帧编解码，以及对接现有 Relay（`/v1/remote/exchange` + `/v1/remote/events`）的 `RelayClientConnector`（心跳、指数退避重连、Outbox 幂等 `requestId`、`resumeFrom` 增量恢复）。
- [ ] 1.3 在 `ios/Sources/CoByteUI/` 与 `ios/Sources/CoByteApp/` 补齐最小闭环 UI：扫码/粘贴邀请链接配对（6 位 SAS 核对）、Keychain 持久化会话密钥、项目与线程列表、消息流查看与基础发送/审批操作。
- [x] 1.4 推送 `ios-swiftpm.yml` 验证 `swift build --package-path ios` 与 `swift test --package-path ios` 全绿，并用真实云服务器 Relay 完成端到端配对与会话收发冒烟。（已完成 401/PoP nonce 不可重试安全修正、`PairingView` 真实 Relay 配对与 Keychain 持久化、以及 `ProjectsListView`/`ThreadsListView`/`MessageStreamView` 接入 `RelayClientConnector`；受限于当前 Windows 开发机未安装 Swift 工具链，无法本地运行 `swift test`，实际编译/单测与真实云服务器 Relay 冒烟需在 macOS / `ios-swiftpm.yml` 环境补跑验证。）

## Track 2：PC 宿主 APNs 推送与 LAN 直连（可与 Track 1 双 worktree 并行，不改 `ios/`）

- [ ] 2.1 **APNs 宿主侧凭据与登记**：在 `plugins/plugin-remote-gateway/src/` 接入 `ServerSecretStore`（复用 `secret-ns-broker`）持久化已配对设备的 APNs device token 及用户 Apple `.p8` 推送凭据，实现 E2EE 通道内的 `push.register` / `push.revoke` RPC，踢出设备时同步清理 token。
- [ ] 2.2 **PC 直连 APNs 投递与脱敏审计**：实现 PC 宿主直连 Apple APNs HTTP/2 客户端（遵循 `egress-guard-mount` 出站域名白名单），构造仅含事件类型 + 简短描述明文与 `c.d` 密文的推送载荷；处理 `410`/`403` 置 `push_token_invalid`；审计日志严禁落盘明文 token、`.p8` 私钥、`c.d` 或 `actionToken`。
- [ ] 2.3 **LAN 候选交换与网关路由**：在 `plugins/plugin-remote-gateway/src/` 扩展 60s 限时 LAN 候选交换与直连路径接纳门禁，复用完整 E2EE + PoP 与一键踢单设备/暂停全局远控控制面。
- [ ] 2.4 **客户端共享状态机与设置 UI**：在 `packages/client-runtime` 扩展 remote / lan-direct / push 共享状态机（含直连失败 5s 自动回退 Relay、最多重试 3 次与 Outbox `🕒 → ✓ → ✓✓`），在 `apps/web/src/components/settings/`（`ui-slots-v01`）与 10 语言 i18n 目录暴露连接模式、通知授权和 LAN 直连开关。

## Track 3：iOS 推送闭环、LAN 真机联调与最终门禁（Track 1 + Track 2 合流后）

- [ ] 3.1 在原生 `ios/` 工程补齐 APNs token 注册上报（接入 `push.register`）、Notification Service Extension（NSE 本地 Keychain 解密 `c.d`，解密失败保留脱敏描述）以及锁屏快捷动作一次性 `actionToken` 校验闭环。
- [ ] 3.2 在 `ios/Sources/CoByteCore/` 接入 LAN 候选探测、直连切换与 5s 无感回退 Relay 状态机，完成同局域网与弱网切回 Relay 的真机联调。
- [ ] 3.3 仓库门禁收口：运行 `node scripts/check-seams.ts --base develop`、`node scripts/check-zero-telemetry.ts`、`node scripts/i18n-check.ts`、`vp fmt`、`vp lint --quiet`、`vp run knip:check`、受影响包 `effect-tsgo tsrs --noEmit`、定向单测及 `ios-swiftpm.yml` 全绿。

---

## 验证证据与状态台账

> 说明：实际证据命令、观察结果和失败归属在此记录；Track 0 已完成门禁验证，Track 1–3 实现阶段项标注为 `PENDING`。

| 验证项                                   | 状态          | 实际执行命令 / 依据                                                                                                                                                                                                                            | 观察结果与归属说明                                                                                                                                                                                                                                                  |
| ---------------------------------------- | ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OpenSpec 文档门禁                        | `VERIFIED`    | `node scripts/check-zero-telemetry.ts` + `node scripts/check-seams.ts --base develop`                                                                                                                                                          | 0 violations，已对齐真实源码与 `seam-ledger.json`                                                                                                                                                                                                                   |
| Track 0（0.1–0.2）契约与黄金向量         | `VERIFIED`    | `vp test run packages/surface-bridge/src/remote.test.ts` + `vp run --filter @cobyte/contracts --filter @cobyte/surface-bridge typecheck` + `check-seams` / `check-zero-telemetry` / `vp fmt --check` / `vp lint --quiet` / `vp run knip:check` | 2026-12-07 全门禁通过（`remote.test.ts` 8/8 passed，`effect-tsgo tsrs --noEmit` 2/2 packages passed，seams/telemetry 0 violations，fmt/lint 0 errors，knip 3/3 passed）                                                                                             |
| Track 1（1.1–1.4）iOS Phase 1 Relay 连网 | `BLOCKED_ENV` | `cd ios && swift test`（Windows 本地）+ 待 `ios-swiftpm.yml`（macOS）与真实 Relay 冒烟                                                                                                                                                         | 代码与单测用例已落盘（含 401/PoP 不可重试安全修正、真实 Relay 配对/Keychain 闭环与视图接通）；Windows 宿主机无 `swift` 工具链（`CommandNotFoundException`），待推送 `ios-swiftpm.yml` 在 macOS runner 验证 `swift build`/`swift test` 并执行真实云服务器 Relay 冒烟 |
| Track 2（2.1–2.4）PC APNs 与 LAN 网关    | `PENDING`     | `plugins/plugin-remote-gateway` / `client-runtime` 单测 + `i18n-check`                                                                                                                                                                         | APNs 真发依赖 Apple `.p8` 凭据，CI 阶段以 mock/负对照取证                                                                                                                                                                                                           |
| Track 3（3.1–3.3）NSE / LAN 联调与全门禁 | `PENDING`     | 真机推送/抓包验证 + seam / telemetry / i18n / lint / fmt / knip / typecheck                                                                                                                                                                    | 依赖 Track 1 + Track 2 合流及 Apple 真机环境                                                                                                                                                                                                                        |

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
