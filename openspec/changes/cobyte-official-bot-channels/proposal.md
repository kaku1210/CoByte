# Proposal: Pluggable Official Bot Channels, Default-Off NapCatQQ & Quick Setup

## Why

CoByte 在上一阶段（`cobyte-bots-napcat-qq`）完成了 `builtin.bots-core` 与 `community.napcat-qq` 的端到端闭环，但存在三个需要立即补齐的产品与安全诉求：

1. **默认安全与插件化隔离**：`community.napcat-qq` 属于非官方 OneBot 协议，存在账号风控风险，当前默认处于 `enabled: true`。需要将其调整为**默认关闭（`enabled: false`）**并统一纳入可插拔的 **Bot Channel Plugin** 架构中（按 `plugins.yml` 配置与插件契约按需加载，完整保留既有 NapCatQQ 代码、Webhook、密钥隔离、模拟器与测试，零浪费）。
2. **官方合规多通道扩展**：用户希望将主流官方开放平台机器人（零封号风险、官方认证方式）统一以插件形式接入 CoByte，包括 **QQ 官方机器人**、**飞书 / Lark 官方机器人**、**钉钉官方机器人**、**Telegram 官方机器人** 与 **企业微信（WeCom）官方自建应用**。
3. **本机既有 QQ 官方机器人配置复用与快捷配置体验**：经只读核查，本机 `D:\Project\AgentLearn\DeskCourier\.local\qq-official.credentials.json` 与 `qq-official\access.json` 已存在配置完备的 QQ 官方机器人凭证（`AppID: 1906342119`，已绑定 1 个私聊管理员 OpenID 与 1 个群 OpenID，当前进程未占用）。CoByte 应提供宿主机只读探测与一键导入（明文密钥直接写入 CoByte `ServerSecretStore`，绝不修改原 DeskCourier 文件，也不回显明文），并为所有官方通道提供官方控制台直达、一键测试鉴权、长连接/轮询启停与**一次性配对码（`绑定 <12-hex>` / `绑定群 <12-hex>`）**快速绑定白名单，彻底降低环境配置与登录门槛。

本变更在不新增任何上游 seam（保持 `seam-ledger.json` 14 个 seam、0 违规）、不增加 MCP 工具数量（保持 9 个 `cobyte_*` 工具）、不新增外部 npm 依赖、不落盘明文密钥且保持零遥测的前提下，交付统一可插拔的 Bot 通道插件平台与 5 个官方通道插件。

## What Changes

- **统一可插拔 Bot Channel 架构与默认关闭策略**：
  - 在 `PluginControlPlane` 引入 `DEFAULT_DISABLED_BUILTIN_IDS`，使 `community.napcat-qq` 与全部 5 个官方通道插件在 `plugins.yml` 未显式开启时默认处于 `enabled: false`（零后台 socket、零外联、零活跃 Webhook）；`builtin.bots-core` 保持默认启用。
  - 从 `NapCatChannelService.ts` 抽取通道无关的 `BotChannelRouter`（`apps/server/src/plugins/BotChannelRouter.ts`），统一承接 `BotsThreadBridge`、Fail-Closed 白名单、**一次性官方配对码绑定**（15 分钟 TTL、单次消费、绝不透传给 Agent）、统一 Bot 指令（`/status`、`状态`、`/gates`、`/approve`、`/reject`、`/memory`、`/help`、`菜单`）、服务级 `Scope` 有界并发线程派发（`Semaphore(4)`）、`MEMORY.md` 摘要追加、统一出站主机白名单 + Egress Guard L1 审计辅助与脱敏活动流。
  - 在 `builtin.bots-core` 提供 `listChannels` 聚合目录接口，统一返回全部官方通道与社区通道（及后续 `~/.cobyte/plugins/` 外部通道）的启停态、连接态、传输方式、密钥就绪态与风控标签。
- **新增 5 个官方 Bot 通道插件（全部基于 Node 原生 `fetch` / `WebSocket` / `node:crypto`，零新增第三方依赖）**：
  - `builtin.channel-qq-official`（**QQ 官方机器人**）：腾讯开放平台 OAuth2（`POST https://bots.qq.com/app/getAppAccessToken`）+ 官方 Gateway WebSocket 长连接（零公网 IP，`HELLO`/`IDENTIFY`/`RESUME`/`HEARTBEAT`/`C2C_MESSAGE_CREATE`/`GROUP_AT_MESSAGE_CREATE` + 被动回复锚点追踪 `msg_id`/`msg_seq`）+ 可选官方 Ed25519 Webhook 回调（`/api/plugins/builtin.channel-qq-official/webhook`）+ **宿主机只读探测与一键导入既有本机 QQ 官方配置（如 DeskCourier）**。
  - `builtin.channel-feishu`（**飞书 / Lark 官方机器人**）：官方 `tenant_access_token` + 官方长连接 WebSocket（`POST /callback/ws/endpoint` + 轻量纯 TS `pbbp2.Frame` 编解码与 `{"code":200}` ACK，零公网 IP）+ 可选官方 Webhook 回调（`/api/plugins/builtin.channel-feishu/webhook`，含 `url_verification` 与 token 校验）+ `im/v1/messages` 回发与 `/bot/v3/info` 探活。
  - `builtin.channel-dingtalk`（**钉钉官方机器人**）：官方 OAuth2 + 官方 Stream 模式长连接（`POST /v1.0/gateway/connections/open` + `wss` JSON 协议 `SYSTEM/ping` & `CALLBACK /v1.0/im/bot/messages/get`，零公网 IP）+ 校验后的官方 `sessionWebhook` / OpenAPI 回发。
  - `builtin.channel-telegram`（**Telegram 官方机器人**）：`@BotFather` Token + 官方 Long Polling（`getUpdates`，零公网 IP）+ `getMe` 探活 + `sendMessage` 与 Decision Gate 内联按钮（`inline_keyboard` + `callback_query`）。
  - `builtin.channel-wecom`（**企业微信官方自建应用**）：官方 `gettoken` + 官方加密回调路由（`GET`/`POST /api/plugins/builtin.channel-wecom/webhook`，SHA-1 `msg_signature` + AES-256-CBC `EncodingAESKey` 解密与 `CorpID` 校验）+ `cgi-bin/message/send` 回发。
- **严格密钥命名空间、Schema 校验与权限边界**：
  - 在 `packages/plugin-kernel/src/pluginConfigSchemas.ts` 新增 5 套严格配置 Schema 与语义校验（官方域名白名单、独立密钥命名空间 `cobyte.qq_official` / `cobyte.feishu` / `cobyte.dingtalk` / `cobyte.telegram` / `cobyte.wecom`、禁止明文密钥、禁止 URL 内嵌凭证）。
  - 扩展 `assessConfigPatchPrivilege` 与 `PluginControlPlane.setPluginEnabled`：通过 MCP 启用任意通道插件、修改官方 API 地址/回调路由/SecretRef、修改白名单或关闭群 `@bot` 均为 `high` 风险（需主会话 + 人类审批）。
  - 所有通道的写密钥（`setSecrets`/`clearSecrets`）、本地导入（`detectLocalConfig`/`importLocalConfig`）、生成配对码（`startPairing`）、启停连接（`connect`/`disconnect`）、模拟入站（`simulateInbound`）与直接发信（`sendReply`）均为 **host-client-only**，严禁 MCP 调用。
- **Control Center 「Bots & Channels」快捷配置与引导 UI + 全量 10 语言 i18n**：
  - 升级 Control Center 的 `bots` 标签页为 **Bots & Channels**（兼容既有 `tab: "bots"`），按通道卡片展示 5 个官方零封号通道与默认折叠/关闭的 **Community / Optional（NapCatQQ）** 通道。
  - 为每个通道提供引导式快捷配置卡片：官方平台直达链接、QQ 官方一键检测并导入本机已有配置、掩码密钥录入（写 `ServerSecretStore`）、一键测试鉴权、一键连接/断开长连接、一键生成 15 分钟一次性配对码、本地消息模拟器与脱敏活动流。
  - 同步更新 `apps/web` 全量 10 语言翻译并通过 `i18n-check`。

## Capabilities

### New Capabilities

- `cobyte-bot-channel-plugins`: Unified pluggable bot channel registry, default-disabled channel plugin lifecycle (including default-off `community.napcat-qq` preserving all existing functionality), shared `BotChannelRouter` (commands, fail-closed allowlist, one-time pairing codes, bounded thread dispatch, Decision Gate separation), and uniform secret/egress/privilege governance.
- `cobyte-official-im-channels`: Five official, zero-ban-risk IM channel plugins (`builtin.channel-qq-official`, `builtin.channel-feishu`, `builtin.channel-dingtalk`, `builtin.channel-telegram`, `builtin.channel-wecom`) using official vendor OAuth/WebSocket/Stream/Long-Polling/encrypted-Webhook protocols, plus read-only local QQ Official Bot configuration detection and import into `ServerSecretStore`.
- `cobyte-bots-quick-setup-ui`: Upgraded CoByte Control Center **Bots & Channels** experience with channel selector cards, risk badges separating official vs opt-in community plugins, guided official credential/login quick setup, one-click local QQ official import, one-time pairing code UX, live connection/auth probing, and 10-locale translations.

### Modified Capabilities

- None（所有既有能力保持向后兼容；`community.napcat-qq` 默认启用状态调整与插件化收口由 `cobyte-bot-channel-plugins` 明确定义，既有单测按新契约同步更新）。

## Impact

- **受影响包与模块**：
  - `packages/plugin-kernel`: `src/pluginConfigSchemas.ts`、`src/pluginConfigSchemas.test.ts`
  - `apps/server`: 新增 `src/plugins/BotChannelRouter.ts`、`src/plugins/channels/QqOfficialChannelService.ts`、`src/plugins/channels/FeishuChannelService.ts`、`src/plugins/channels/DingTalkChannelService.ts`、`src/plugins/channels/TelegramChannelService.ts`、`src/plugins/channels/WeComChannelService.ts`、`src/plugins/channels/OfficialBotChannelsManager.ts`、`src/plugins/channels/OfficialBotChannels.test.ts`；重构 `src/plugins/NapCatChannelService.ts` 复用 `BotChannelRouter`；更新 `src/plugins/BuiltinPluginManifests.ts`、`src/plugins/BuiltinPluginRuntime.ts`、`src/plugins/PluginControlPlane.ts`、`src/plugins/PluginWebhookHttp.ts`、`src/plugins/HostControlService.ts`、`src/plugins.controlPlane.test.ts`、`src/plugins.fullControl.test.ts`、`src/plugins/BotsNapCatBridge.test.ts`
  - `apps/web`: 拆分新增 `src/components/plugin/BotChannelSetupCard.tsx`、`src/components/plugin/BotsChannelsPanel.browser.test.tsx`，升级 `src/components/plugin/BotsNapCatPanel.tsx`、`src/components/plugin/CoByteControlCenterModal.tsx`、`src/components/plugin/PluginSlotStore.ts`、`src/i18n/translations/*.json`
  - `docs/cobyte/DEVELOPMENT_STATUS.md`
- **架构与安全底线**：
  - `seam-ledger.json` 保持 **14 个 seam、0 违规**（零改动 `apps/server/src/server.ts`，新增官方 Webhook 路由全部内聚在既有 `PluginWebhookHttp.ts` 中）。
  - MCP 工具数保持 **9 个 `cobyte_*` 工具**，`AgentContextBudget.test.ts` 保持通过。
  - 零新增第三方 npm 依赖，零新增遥测，`check-zero-telemetry.ts` 保持 0 违规。
  - 绝不修改 `D:\Project\AgentLearn\DeskCourier`、`D:\Project\AgentLearn\cobyte`、`~/.cobyte`、`~/.cobyte` 或用户工作区既有文档。
- **非目标（本变更不包含）**：
  - 不在自动化测试中连接真实腾讯/飞书/钉钉/Telegram/企业微信生产服务器或依赖个人账号真机联调（所有协议端到端链路使用本地真实 HTTP/WebSocket mock 服务器验证；真机实测列为明确 `NOT_RUN` 人工验收项）。
  - 不允许任何 IM 通道或 MCP 调用方直接批准宿主机特权审批（`ControlPlaneApprovalRequest` 仍仅限宿主机 Control Center 人工审批）。
  - 不自动改动或接管外部 `DeskCourier` 进程状态；当用户选择导入本机 QQ 官方配置时，明确提示不要与 `DeskCourier` 同时启动同一 AppID 的单分片 WebSocket。
