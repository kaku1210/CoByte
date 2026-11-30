# Tasks: Pluggable Official Bot Channels, Default-Off NapCatQQ & Quick Setup

## 1. Plugin Kernel Hardening, Schemas & Default-Off Control Plane

- [x] 1.1 加固 `packages/plugin-kernel/src/egressGuard.ts` 与 `webhookGuard.ts`：修复 `wss:` 默认端口 `443`、解析失败记录 `"[invalid-url]"` 不泄露原始 URL、修复 `isPrivateOrLoopbackIp` 拦截十六进制 IPv4-mapped IPv6（`::ffff:7f00:1`），并为 `webhookGuard` 重放 Map 增设 `MAX_REPLAY_ENTRIES = 10_000` 容量上限
- [x] 1.2 扩展 `packages/plugin-kernel/src/pluginConfigSchemas.ts`：新增 5 个官方通道 Schema（QQ Official、Feishu/Lark、DingTalk、Telegram 锁定 `api.telegram.org`、WeCom 锁定 `qyapi.weixin.qq.com`）；升级 `findPlaintextSecretViolation` 支持 camelCase 密钥名、Telegram Bot Token 正则与 `*SecretRef`/`*TokenRef`/`*KeyRef` 引用格式强制校验；将全部 6 个通道插件的 `assessConfigPatchPrivilege` 设为 Fail-Closed 高危审批，并补充 `pluginConfigSchemas.test.ts`
- [x] 1.3 更新 `apps/server/src/plugins/BuiltinPluginManifests.ts`：注册 5 个官方通道插件清单（精确 `networkHosts`、独立 `secretNamespaces`、camelCase RPC 方法名、`detectLocalConfig` 要求 `AuthOrchestrationOperateScope`），保留 `community.napcat-qq` 完整清单并补充 `builtin.bots-core.listChannels`
- [x] 1.4 更新 `apps/server/src/plugins/PluginControlPlane.ts`：引入 `DEFAULT_DISABLED_BUILTIN_IDS` 并统一替换全部 8 处 builtin 默认启用判断；提供不阻塞 `opGate` 的异步连接联动、白名单变更不断连热更、`bindChannelAllowlist`（带 `stale_config` 重试一次）以及 `mcp-non-main` 禁启停 / `mcp-main-thread` 启用审批门禁

## 2. Shared BotChannelRouter & NapCatQQ Reuse

- [x] 2.1 新建 `apps/server/src/plugins/BotChannelRouter.ts`：抽取通道无关的 `BotsThreadBridge`、Fail-Closed 白名单、加固的 15 分钟一次性配对码（`Semaphore(1)` + 5 次失败自动作废 + 5 次/分钟限流 + 拦截 `/bind@Bot` 与全角空格 + 恒定时间比对 + 绝不透传/不落日志）、统一 Bot 指令路由（`/status`、`状态`、`/gates`、`/approve`、`/reject`、`/memory`、`/help`、`菜单`）、服务级 `Scope` 有界并发派发（`Semaphore(4)`）、`MEMORY.md` 摘要追加、统一 `sanitizeChannelText` 密钥脱敏与 Egress Guard 出站辅助
- [x] 2.2 重构 `apps/server/src/plugins/NapCatChannelService.ts` 复用 `BotChannelRouter`（零冗余 re-export shim，通过 `knip:check`），100% 保留原有回环守卫、OneBot v11 HMAC、SecretStore、模拟器与既有行为契约

## 3. Five Official Zero-Ban Bot Channel Services & Webhook Routes

- [x] 3.1 新建 `apps/server/src/plugins/channels/QqOfficialChannelService.ts`：腾讯官方 OAuth2、官方 Gateway WebSocket（`Queue.bounded` 桥接、Effect 心跳与 `HEARTBEAT_ACK` 僵尸重连、绝不 `Effect.runPromise`）、被动回复锚点（原子 `msg_seq` + OpenID 校验）、加固版 Ed25519 Webhook（非 webhook 模式 `503`、`op=13` `plain_token` 防签名预言机校验），以及宿主机只读本机配置探测与安全导入（相对路径/显式入参、禁 symlink、`<= 64 KiB`、`realpathSync` 边界、零 `check-zero-telemetry` 误报）
- [x] 3.2 新建 `apps/server/src/plugins/channels/FeishuChannelService.ts`：飞书/Lark 环境严格主机锁定、`tenant_access_token`、`/bot/v3/info` 探活与机器人 `open_id` 缓存、官方长连接 WebSocket（`/callback/ws/endpoint` + 边界校验纯 TS `pbbp2.Frame` 编解码 + `ping`/`pong` + `{"code":200}` ACK）、Fail-Closed Webhook（非 webhook 模式或未配 `verificationToken` 返回 `503`、`header.app_id` + `±300s` + 去重 + 可选 `encryptKey`）与 `im/v1/messages` 回发
- [x] 3.3 新建 `apps/server/src/plugins/channels/DingTalkChannelService.ts`：钉钉官方 OAuth2、官方 Stream 长连接（锁定 `wss-open-connection*.dingtalk.com`、脱敏审计、`SYSTEM/ping` & `CALLBACK /v1.0/im/bot/messages/get` ACK）与严格校验的 `sessionWebhook`（禁止带 OAuth 头、精确路径前缀 `/robot/sendBySession` 防 SSRF）及 OpenAPI 回发
- [x] 3.4 新建 `apps/server/src/plugins/channels/TelegramChannelService.ts`：锁定 `api.telegram.org`、正则校验 `@BotFather` Token、`getMe` 探活、可毫秒级中断的 Long Polling（`AbortSignal.any` + `409 Conflict` 退避）、`sendMessage` 与 Decision Gate 内联按钮（`callback_query` 强制先过 Fail-Closed 白名单与特权审批隔离）
- [x] 3.5 新建 `apps/server/src/plugins/channels/WeComChannelService.ts`：锁定 `qyapi.weixin.qq.com`、`URLSearchParams` 构造 query 并全链路脱敏、官方回调 Encrypt-then-MAC（`±300s` + SHA-1 `timingSafeEqual` + `setAutoPadding(false)` + 常量时间 **32 字节块 PKCS#7** 去填充 + `CorpID` 比对 + 统一 `403` + XXE 防护 XML 解析 + `text/plain; charset=utf-8` + `nosniff`）与 `cgi-bin/message/send` 回发
- [x] 3.6 新建 `apps/server/src/plugins/channels/OfficialBotChannelsManager.ts` 汇总 5 个官方通道，接入 `PluginControlPlane.ts`、`BuiltinPluginRuntime.ts`（区分禁用态宿主机离线配置与运行时拒绝）、`HostControlService.ts`（全部 6 通道 MCP 严格仅放行 `status` 白名单）与 `PluginWebhookHttp.ts`（在既有文件内挂载官方回调、预验签按来源限流、拒绝负数 `contentLength`、`nosniff`，保持 `seam-ledger.json` 14 seams / 0 违规）

## 4. Control Center "Bots & Channels" Quick-Setup UI & 10-Locale i18n

- [x] 4.1 更新 `apps/web/src/components/plugin/PluginSlotStore.ts`、`PluginUiSlots.tsx` 与 `CoByteControlCenterModal.tsx`：监听 `channel-event` 实时更新，将 Tab 与入口文案升级为 **Bots & Channels**（保持 `tab: "bots"` 兼容）
- [x] 4.2 新建 `apps/web/src/components/plugin/BotChannelSetupCard.tsx` 并升级 `BotsNapCatPanel.tsx`：落地 5 个官方零封号通道卡片 + 默认关闭且带风控提示的 Community/NapCatQQ 卡片、引导式快捷配置（官方控制台直达、QQ 官方一键探测/导入本机既有配置、禁用态可先录密钥/导入再启用、测试鉴权、长连接启停、15 分钟一次性配对码、本地模拟器与脱敏活动流），同时完整保留 Bot 档案 / `SOUL.md` / `MEMORY.md` / Decision Gates
- [x] 4.3 运行 `npx gt generate` 并补齐 `apps/web/src/i18n/translations/` 全部 10 套语言翻译，通过 `node scripts/i18n-check.ts`

## 5. Automated Verification & Security Review

- [x] 5.1 编写 `apps/server/src/plugins/channels/OfficialBotChannels.test.ts`：覆盖 6 通道默认关闭与禁用态宿主机离线配置、本机 QQ 官方只读探测/导入（无明文泄露、禁 symlink、不改源文件）、一次性配对码绑定/5 次失败作废/不断连、本地 mock HTTP/WebSocket 端到端协议闭环（QQ Gateway WS + Ed25519 Webhook 防签名预言机、Feishu PBBP2 WS + Fail-Closed Webhook、DingTalk Stream WS + `sessionWebhook` SSRF 拦截、Telegram Long Polling + 群按钮未授权拦截、WeCom 32 字节 PKCS#7 AES-256-CBC 加密回调）与 MCP 白名单边界拦截
- [x] 5.2 同步更新既有测试（`plugins.controlPlane.test.ts`、`plugins.fullControl.test.ts`、`BotsNapCatBridge.test.ts`、`BotsNapCatPanel.browser.test.tsx`）并覆盖 **Bots & Channels** Chromium 浏览器交互测试
- [x] 5.3 执行独立只读代码安全审查并修复所有 P0/P1/P2 问题
- [x] 5.4 运行全量门禁：`vp fmt --check`、`vp lint --quiet`、三包 `typecheck`、`knip:check`、`node scripts/i18n-check.ts`、`node scripts/check-seams.ts --base upstream-cobyte-base`（14 seams / 0 violations）、`node scripts/check-zero-telemetry.ts`（0 violations）、`AgentContextBudget.test.ts`（9 tools）及全部相关单测/浏览器测试
- [x] 5.5 同步更新 `docs/cobyte/DEVELOPMENT_STATUS.md`（不触碰用户工作区既有 `docs/cobyte/README.md` 与 `docs/cobyte/10-remote-client-and-relay-architecture.md`）

## 6. Real Vendor Account Walkthrough (Manual Acceptance)

- [ ] 6.1 `[NOT_RUN - Manual Official IM Walkthrough]` 在真实 CoByte 桌面端中，通过 **Bots & Channels -> QQ Official** 一键导入本机 `AppID: 1906342119`（确认已停止 DeskCourier），启用并连接官方 WebSocket，用手机 QQ 私聊及群 `@机器人` 实测 `/status`、任务派发与 Decision Gate `/approve`；按需补充飞书/钉钉/Telegram/企业微信真机联调
