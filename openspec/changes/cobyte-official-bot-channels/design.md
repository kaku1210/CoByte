# Design: Pluggable Official Bot Channels, Default-Off NapCatQQ & Quick Setup

## Context

CoByte 在上一阶段已交付：

- `BotsCoreService`（`<stateDir>/bots/` 隔离持久化、确定性 `SOUL.md` 前缀、`MEMORY.md`、Bot Decision Gates、`agent.turn.before` / `agent.compact.before` hooks）
- `NapCatChannelService` + `PluginWebhookHttp`（已通过既有 `// cobyte-seam:kernel-mount` 挂载，且 `PluginControlPlane.layer` 已显式注入 `ServerSecretStore.layer`）
- `PluginControlPlane`（`plugins.yml` 热更新、`~/.cobyte/plugins/` 扫描、提权审批与 `builtin.control-plane/events` 实时推送）
- 9 个固定 `cobyte_*` MCP 工具与 Control Center UI

本机核查事实（只读、未回显明文密钥）：

- `D:\Project\AgentLearn\DeskCourier\.local\qq-official.credentials.json` 存在有效 QQ 官方机器人凭证（`appId: "1906342119"`，32 字符 `clientSecret`）；
- `D:\Project\AgentLearn\DeskCourier\.local\qq-official\access.json` 已绑定对应 `appId` 的 1 个私聊管理员 OpenID 与 1 个群 OpenID；
- 当前无正在运行的 `DeskCourier` 进程占用该 WebSocket 会话，因此 CoByte 可通过宿主机只读导入直接复用，无需修改任何 DeskCourier 文件。

## Goals / Non-Goals

- **Goals**:
  1. 将 `community.napcat-qq` 改为默认关闭（`enabled: false`），完整保留其所有功能并纳入统一的 Bot Channel 插件模型。
  2. 抽取通用 `BotChannelRouter`，避免 6 个通道重复实现白名单、一次性配对码、指令解析、线程桥接、Decision Gate 隔离、密钥脱敏与 Egress 审计。
  3. 用 Node 原生 `fetch` + 原生 `WebSocket` + `node:crypto`（零新增 npm 依赖）落地 5 个官方零封号通道：QQ 官方、飞书/Lark、钉钉、Telegram、企业微信。
  4. 零新增上游 seam（保持 14 seams / 0 violations）、零新增 MCP 工具（保持 9 个）、零明文密钥落盘、零 URL/日志密钥泄露、零遥测违规。
  5. 在 Control Center 提供统一、清晰的 **Bots & Channels** 引导式快捷配置面板（含未启用态下的宿主机离线配置、本机 QQ 官方配置一键检测/导入与一次性配对码绑定）。
- **Non-Goals**:
  1. 不引入第三方 IM SDK npm 包（避免重型依赖链、潜在遥测与 `knip` 漂移）。
  2. 不实现富媒体语音转码/视频流发送（聚焦文字对话、命令、Decision Gate 与状态反馈，保持最小高可靠闭环）。
  3. 不修改 `DeskCourier`、`cobyte`、`~/.cobyte`、`~/.cobyte` 目录。

## Decisions

### Decision 1: Default-Disabled Channel Plugins & Offline Host-Client Setup Semantics

- 在 `apps/server/src/plugins/PluginControlPlane.ts` 引入 `DEFAULT_DISABLED_BUILTIN_IDS`：
  - `"community.napcat-qq"`、`"builtin.channel-qq-official"`、`"builtin.channel-feishu"`、`"builtin.channel-dingtalk"`、`"builtin.channel-telegram"`、`"builtin.channel-wecom"`。
- 统一通过 `getDefaultPluginEnabled(pluginId)` 取代 `PluginControlPlane.ts` 内全部 8 处硬编码 builtin 默认启用判断（`buildDefaultState`、`syncRuntimeEffects`、`buildPluginEntries`、`reloadUnlocked`、`applyPersistedMutationUnlocked` 两处、`setPluginEnabled`、`isPluginEnabled`）。
- **禁用态下的离线配置权限拆分（消除 UI 快捷配置死锁）**：
  - 在 `BuiltinPluginRuntime.ts` 中，当通道插件 `enabled === false` 时：
    - 仅当 `callerKind === "host-client"` 时放行离线配置/只读方法：`status`、`setSecrets`、`clearSecrets`、`setTokenSecret`、`clearTokenSecret`、`detectLocalConfig`、`importLocalConfig`（让用户可在启用前完成检测导入与密钥保存）；
    - 强制拒绝所有运行时/外联/触发方法：`connect`、`disconnect`、`testConnection`、`startPairing`、`simulateInbound`、`sendReply`；
    - `HostControlService.ts` 对禁用插件的所有 MCP 调用一律继续返回 `plugin_disabled`；
    - `PluginWebhookHttp.ts` 对禁用插件的所有 Webhook 一律返回 `503` 且不消耗限流配额。
- **非阻塞生命周期联动（杜绝 `opGate` 阻塞与配对自中断死锁）**：
  - `syncRuntimeEffects` 绝不在 `opGate` 持锁期间阻塞等待远端网络建连；当通道 `enabled && autoConnect && credentialsReady`（且 `options.autoStartChannels !== false`）时，仅在 `serviceScope` 内 `Effect.forkIn` 异步启动连接监督 fiber。
  - 仅当 `enabled` 变为 `false` 或传输/凭据关键字段（`appId` / `clientId` / `domain` / `sandbox` / `transportMode` / `*Ref`）变化时才重启长连接；`allowedUserIds` / `allowedGroupIds` / `requireAtInGroup` 热更新仅刷新内存配置，不断开活跃连接。
  - 入站 WebSocket 消息处理全部通过有界 `Queue.bounded(256)` + `Queue.offerUnsafe` 投递给 `serviceScope` 内的独立 Effect 消费 fiber，**严禁在原生 WebSocket 回调中调用 `Effect.runPromise`**，也绝不使用裸 `setInterval`/`setTimeout`（一律使用 `Clock.currentTimeMillis` 与 `Effect.sleep`）。

### Decision 2: Shared `BotChannelRouter`, Hardened Pairing Codes & Secret Sanitization

- 新建 `apps/server/src/plugins/BotChannelRouter.ts`，承载（且在 `NapCatChannelService.ts` 直接迁移引用，不留无用 re-export shim 以满足 `knip:check`）：
  1. **`BotsThreadBridge`** 与服务级 `Scope` 有界并发派发（`Semaphore(4)` + `Effect.forkIn(serviceScope)` + 按 `runId` 精确回收 assistant 回复 + `MEMORY.md` 摘要追加）。
  2. **加固的一次性配对码引擎**：
     - 宿主机 UI 调用 `<channel>.startPairing({ scope: "private" | "group" })` 生成 6 字节随机 hex 一次性口令（`绑定 <12-hex>` / `绑定群 <12-hex>`，Telegram 同时接受 `/bind <12-hex>`），有效期 15 分钟。
     - 状态由 `Ref` + 通道级 `Semaphore(1)` 串行化，单通道同时仅保留 1 个有效口令（重新生成覆盖旧码，通道停用立即清空）；单码累计 **5 次校验失败自动作废** + 通道级 `5 次/分钟` 失败限流。
     - 在白名单判定与 Agent 派发**之前**，使用宽容正则 `^(?:绑定群?|\/bind(?:group)?(?:@[A-Za-z0-9_]+)?)(?:[\s\u3000]+.*)?$`（大小写不敏感）拦截所有配对消息（无论有效、错误还是过期），**绝不**透传至 LLM、**绝不**写入 `MEMORY.md`、**绝不**在活动流中记录口令原文。
     - 先校验 12 位 hex 格式再执行 `timingSafeEqual`；命中后通过 `PluginControlPlane` 内部 `bindChannelAllowlist`（在 `opGate` 内执行，遇 `stale_config` 自动重载并重合并重试一次）持久化白名单，成功后再清除口令并回发确认消息。
  3. **Fail-Closed 白名单与统一指令路由**：
     - `allowedUserIds.length === 0` 一律拒绝（`allowlist-empty`）；私聊校验 `allowedUserIds.includes(senderId)`；群聊校验 `allowedGroupIds.includes(groupId) && allowedUserIds.includes(senderId)` 且 `requireAtInGroup` 时要求精确命中机器人 `@` 提及。
     - 统一指令：`/status`、`状态`、`/状态`、`/gates`、`/pending`、`/approve <gateId> [note]`、`/reject <gateId> [note]`（阻断任何 `ControlPlaneApprovalRequest`）、`/memory <note>`、`/help`、`菜单`、`/菜单`。
  4. **统一脱敏与出站 Egress Guard 守卫**：
     - 提供 `sanitizeChannelText(text, activeSecrets)`：在写入活动流、错误消息或 RPC 返回前，强制剔除活跃密钥字面量、`/bot[^/\s?]+/` 及 `([?&](?:corpsecret|access_token|ticket|session|secret|token|client_secret)=)[^&\s]+`。
     - 传给 `PluginKernel.egress.evaluateRequest` 的 URL 必须是剥离密钥后的脱敏 URL（纯 `origin` + 模板路径），并同步修复 `packages/plugin-kernel/src/egressGuard.ts`：
       - 解析失败时记录 `host: "[invalid-url]"`（绝不落盘原始 `req.url`）；
       - `wss:` 默认端口修正为 `443`（原错误回落 `80`）；
       - 修复 `isPrivateOrLoopbackIp` 对十六进制 IPv4-mapped IPv6（如 `::ffff:7f00:1`）的解析与阻断。
     - 按用途精确锁定官方主机名（禁用宽泛 `*.qq.com` / `*.feishu.cn` / `*.dingtalk.com` 凭据请求），全部 `fetch` 强制 `redirect: "error"` 与 `AbortSignal.any([effectSignal, AbortSignal.timeout(...)])`。

### Decision 3: Hardened Official Protocol Implementations (5 Channels, Zero Extra Dependencies)

1. **QQ 官方机器人 (`builtin.channel-qq-official`)**：
   - 精确主机白名单：Token 仅 `https://bots.qq.com/app/getAppAccessToken`；API 与 Gateway WS 仅 `api.sgroup.qq.com`（`sandbox: true` 时仅 `sandbox.api.sgroup.qq.com`，标准 443 端口）。
   - Gateway WebSocket：`HELLO(op=10)` -> `IDENTIFY(op=2, intents=1<<25)` / `RESUME(op=6)` -> Effect `HEARTBEAT(op=1)` 并跟踪 `HEARTBEAT_ACK(op=11)`（连续丢 ACK 主动重连）。
   - 被动回复锚点：按会话缓存 `msg_id`/`receivedAt`/`used`（C2C 60 分钟/4 次、群 5 分钟/5 次），并对同一 `msg_id` 的 `msg_seq` 内存原子递增防并发撞序列号；OpenID/Group OpenID 严格校验 `/^[A-Za-z0-9_-]{1,128}$/` 防路径穿越。
   - 可选官方 Ed25519 Webhook（仅 `transportMode === "webhook"` 时放行，否则 `503`）：
     - `op=13` 回调地址校验严格约束 `d.event_ts` 匹配 `/^\d{9,13}$/`（`±300s`）且 `d.plain_token` 匹配 `/^[A-Za-z0-9_-]{8,128}$/`（从数学上阻断签出 JSON 的签名预言机漏洞），如携带 `X-Signature-Ed25519` 也同步验签；
     - 非 `op=13` 事件强制验签 128 位 hex `X-Signature-Ed25519` 覆盖原始线字节 `Buffer.concat([Buffer.from(ts, "utf8"), rawBody])`、`±300s` 新鲜度与有界重放去重。
   - 宿主机只读本机配置探测与导入（`detectLocalConfig` / `importLocalConfig`，均为 `AuthOrchestrationOperateScope` + `host-client-only`）：
     - 生产代码不硬编码个人盘符路径，默认相对 `NodePath.resolve(process.cwd(), "..", "DeskCourier", ".local")` 及可选环境变量 `COBYTE_QQ_LOCAL_CONFIG_DIR` 或用户显式传入目录；
     - 采用目录隔离（解析 `realpathSync` 后拒绝包含 `.t3`、`.t3-plus`、`.claude`、`.codex`、`.ssh`、`.aws` 目录段，且源码不含 `check-zero-telemetry.ts` 敏感文件名字符串）+ 固定文件名白名单（`qq-official.credentials.json` 与 `qq-official/access.json`）+ `lstatSync().isFile()` 禁符号链接 + `<= 64 KiB` 上限 + `realpathSync` 目录边界校验。
2. **飞书 / Lark 官方机器人 (`builtin.channel-feishu`)**：
   - 精确主机白名单：`domain === "feishu"` 仅允许 HTTP `open.feishu.cn` + WS `msg-frontier.feishu.cn`；`domain === "lark"` 仅允许 HTTP `open.larksuite.com` + WS `msg-frontier.larksuite.com`。
   - Token：`POST /open-apis/auth/v3/tenant_access_token/internal`；探活：`GET /open-apis/bot/v3/info` 并缓存机器人 `open_id` 用于群聊精确 `@bot` 匹配。
   - 长连接 WebSocket：`POST /callback/ws/endpoint` -> 纯 TS `pbbp2.Frame` 编解码（限制单帧 `<= 2 MiB`、varint `<= 10` 字节与严格切片边界检查）-> `ping`/`pong` 与 `event` 3 秒内回 `{"code":200}` ACK。
   - 可选官方 Webhook（仅 `transportMode === "webhook"` 时放行，否则 `503`）：**强制**要求已在 `ServerSecretStore` 配置 `verificationToken`（缺失即 `503`，绝不 fail-open），用 `timingSafeEqual` 校验 token、核对 `header.app_id === config.appId`、`±300s` 新鲜度与有界 `event_id` 去重；若配置可选 `encryptKey`（`cobyte.feishu.encrypt_key`）则同步验 `X-Lark-Signature` 并做 AES-256-CBC 解密。
3. **钉钉官方机器人 (`builtin.channel-dingtalk`)**：
   - 精确主机白名单：HTTP `api.dingtalk.com` / `oapi.dingtalk.com`；Stream WS 仅 `wss-open-connection.dingtalk.com` 或 `wss-open-connection-*.dingtalk.com`。
   - Stream 模式：`POST /v1.0/gateway/connections/open`（订阅 `/v1.0/im/bot/messages/get`）-> `wss` 仅向 Egress 传入脱敏 URL（不含 `?ticket=...`）-> 处理 `SYSTEM`（`ping` 回 `200`、`disconnect` 重连）与 `CALLBACK`（立回 `200` ACK + 投递 `Queue`）。
   - `sessionWebhook` 严格校验：`https:`、默认 443 端口、无 userinfo、精确主机 `oapi.dingtalk.com` 或 `api.dingtalk.com`、pathname 前缀 `/robot/sendBySession` 且无 `..`、未超过 `sessionWebhookExpiredTime`，且回发时**绝不携带 OAuth access token 头**；过期或无效时回退官方 OpenAPI。
4. **Telegram 官方机器人 (`builtin.channel-telegram`)**：
   - 生产 Schema 锁死官方域名 `https://api.telegram.org`（测试经依赖注入 `fetchImpl` 隔离）；保存 `botToken` 时严格校验 `/^\d{5,20}:[A-Za-z0-9_-]{20,128}$/`。
   - 探活：`getMe` 缓存 `botUsername`；Long Polling：`POST /bot<token>/getUpdates` 使用 `Effect.tryPromise((signal) => fetchFn(..., { signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) }))` 保证停用毫秒级中断，遇 `409 Conflict` 指数退避。
   - `callback_query`（`bdgate:approve:<gateId>` / `bdgate:reject:<gateId>`）：**强制先过 Fail-Closed 白名单校验**（未授权回复 `answerCallbackQuery(show_alert: true)` 拒绝）与 `hasControlPlaneApproval` 拦截，再调 `BotsCoreService.resolveGate`。
5. **企业微信官方自建应用 (`builtin.channel-wecom`)**：
   - 生产 Schema 锁死官方域名 `https://qyapi.weixin.qq.com`（所有 query 用 `URLSearchParams` 构造，日志/Egress 严格脱敏）。
   - 加密回调（`GET` & `POST /api/plugins/builtin.channel-wecom/*`）：
     - 保存 `EncodingAESKey` 时严格校验 `/^[A-Za-z0-9+/]{43}$/`（Base64 解码严格 32 字节）；
     - **严格 Encrypt-then-MAC**：先验 `timestamp`（`±300s`）与 SHA-1 `msg_signature`（`timingSafeEqual`）；
     - 使用 `createDecipheriv("aes-256-cbc", key, key.subarray(0, 16))` 并 `setAutoPadding(false)`，以常量时间校验企微 **32 字节块 PKCS#7 填充（`1..32`）**，检查边界后拆包 `[16B random][4B uint32BE len][msg][receiveId]` 并 `timingSafeEqual(receiveId, config.corpId)`；任何失败统一返回模糊 `HTTP 403`（零 Padding Oracle 信息泄露）；
     - XML 解析拒绝 `<!DOCTYPE`/`<!ENTITY`，兼容 CDATA 与纯文本标签；`GET` 响应 `echostr` 限长 `<= 4096` 并附 `Content-Type: text/plain; charset=utf-8` + `X-Content-Type-Options: nosniff` + `X-Frame-Options: DENY` + `Cache-Control: no-store`。

### Decision 4: Zero-New-Seam HTTP Routing, Bounded Replay & Fail-Closed MCP Governance

- **零新 seam**：全部官方回调路由挂载在既有 `apps/server/src/plugins/PluginWebhookHttp.ts` 中，不修改 `apps/server/src/server.ts`、`ws.ts`、`SecretResolver.ts` 或 `McpHttpServer.ts`，保持 **14 seams / 0 violations** 与 **9 个 MCP 工具**。
- **Webhook 抗 DoS 与内存上限**：
  - `packages/plugin-kernel/src/webhookGuard.ts` 为 `seenKeys` 重放 Map 增加上限（`MAX_REPLAY_ENTRIES = 10_000`，溢出淘汰最旧键）；
  - 公网官方回调按来源键（有限 LRU Map）做预验签限流，避免未认证洪水耗尽全局配额；`PluginWebhookHttp.ts` 拒绝负数 `contentLength` 并统一返回 `X-Content-Type-Options: nosniff`。
- **MCP 严格白名单与 Fail-Closed 提权审批**：
  - `HostControlService.ts` + `BuiltinPluginRuntime.ts`：对全部 6 个通道插件，MCP `invoke` 仅允许白名单 `status`（`MCP_ALLOWED_CHANNEL_METHODS = new Set(["status"])`），其余一切方法均返回 `host_client_required`；所有方法名遵守 `RPC_NAMESPACE_PATTERN`（camelCase，无下划线/连字符）。
  - `PluginControlPlane.setPluginEnabled`：`mcp-non-main` 禁止启停任何通道插件；`mcp-main-thread` 启用任意通道插件须经人工审批。
  - `packages/plugin-kernel/src/pluginConfigSchemas.ts`：
    - `assessConfigPatchPrivilege` 对全部 6 个通道插件采用 Fail-Closed：任意字段变更（含 `autoConnect`、`sandbox`、`rateLimitPerMin`、`appId`、白名单、`*Ref` 等）均判为 `high` 风险（需主会话 + 人类审批）；
    - `findPlaintextSecretViolation` 升级支持 camelCase 密钥名识别（`clientSecret`/`appSecret`/`corpSecret`/`botToken`/`verificationToken`/`encodingAesKey`/`callbackToken`）与 Telegram Bot Token 值正则，且 `*SecretRef`/`*TokenRef`/`*KeyRef` 仅当值符合合法命名空间引用格式时才放行。

### Decision 5: Modular Frontend Architecture (`apps/web`)

- 新增 `apps/web/src/components/plugin/BotChannelSetupCard.tsx`（选中通道的引导式快捷配置卡片：官方平台入口、QQ 官方本机只读探测/一键导入、掩码 `ServerSecretStore` 表单、配置保存、测试鉴权、长连接启停、15 分钟配对码、本地模拟器与脱敏活动流）。
- 升级 `apps/web/src/components/plugin/BotsNapCatPanel.tsx` 为 **Bots & Channels** 主视图（5 官方通道卡片 + 独立风控提示的默认关闭 Community/NapCatQQ 卡片 + 选中通道配置区 + 既有 Bot 档案/`SOUL.md`/`MEMORY.md`/Decision Gates）。
- 更新 `CoByteControlCenterModal.tsx`、`PluginUiSlots.tsx`（文案 `Bots & Channels`，保持 `tab: "bots"` 兼容）与 `PluginSlotStore.ts`（监听 `channel-event`）。

## Risks / Trade-offs

- **风险 1：真实公网平台线上联调无法在隔离 CI 中运行**
  - 缓解：使用本地真实 HTTP / WebSocket mock 服务器端到端验证 5 个官方协议（含 QQ Gateway WS + Ed25519 Webhook、飞书 PBBP2 二进制帧 WS + Webhook、钉钉 Stream WS + `sessionWebhook` SSRF 拦截、Telegram Long Polling + Decision Gate Callback、企微 32B PKCS#7 AES-256-CBC 加密回调）；真机实测诚实标记 `NOT_RUN`。
- **风险 2：本机同时运行 `DeskCourier --qq-official` 与 CoByte `builtin.channel-qq-official`**
  - 缓解：UI 与探测摘要显式提示先停用 DeskCourier 的 QQ 官方实例再连接 CoByte，且 CoByte 严格只读不修改 DeskCourier 目录。
- **风险 3：企业微信要求公网 HTTPS 回调与固定出口 IP**
  - 缓解：WeCom 卡片明确说明该前置条件并提供可复制回调路径与外部隧道/中继配合指引。

## Migration Plan

- `plugins.yml` 若已显式配置 `community.napcat-qq.enabled: true`，继续尊重该显式配置；缺失该项或全新环境默认 `enabled: false`。
- `<stateDir>/bots/` 与 `tab: "bots"` 100% 向后兼容。
