# Specification: CoByte Official IM Bot Channels

## Purpose

定义 CoByte 5 个官方零封号机器人通道插件（QQ 官方、飞书/Lark、钉钉、Telegram、企业微信）的官方鉴权、入站传输（长连接/轮询/加密回调）、严格出站主机锁定与密钥脱敏、以及本机既有 QQ 官方机器人配置只读探测与安全导入契约。

## ADDED Requirements

### Requirement: QQ Official Bot Channel and Local Config Read-Only Reuse (`builtin.channel-qq-official`)

CoByte SHALL provide `builtin.channel-qq-official` implementing Tencent QQ Open Platform official OAuth2 (`POST https://bots.qq.com/app/getAppAccessToken`), official Gateway WebSocket (`GET /gateway` on `api.sgroup.qq.com` or `sandbox.api.sgroup.qq.com` when `sandbox: true` -> `HELLO` -> `IDENTIFY`/`RESUME` -> `HEARTBEAT` with `HEARTBEAT_ACK` liveness tracking -> `C2C_MESSAGE_CREATE` & `GROUP_AT_MESSAGE_CREATE`), passive reply anchor tracking with atomic per-message `msg_seq` and validated OpenIDs (`/^[A-Za-z0-9_-]{1,128}$/`), and optional official Ed25519 Webhook verification (`POST /api/plugins/builtin.channel-qq-official/webhook`). Its `clientSecret` SHALL be stored exclusively in `ServerSecretStore` under namespace `cobyte.qq_official`.

- When `transportMode !== "webhook"`, the webhook route SHALL return HTTP `503` without consuming rate-limit quota.
- In `webhook` mode, `op=13` validation callbacks SHALL enforce `d.event_ts` matching `/^\d{9,13}$/` within `±300s` and `d.plain_token` matching `/^[A-Za-z0-9_-]{8,128}$/` (preventing Ed25519 signing-oracle attacks), and all non-`op=13` events SHALL enforce 128-hex `X-Signature-Ed25519` verification over `X-Signature-Timestamp + rawBody`, `±300s` freshness, and bounded replay protection.
- Host-client-only (`AuthOrchestrationOperateScope`) `detectLocalConfig` and `importLocalConfig` SHALL safely inspect existing local QQ official bot directories (rejecting symlinks via `lstatSync().isFile()`, capping files at 64 KiB, enforcing `realpathSync` containment and rejecting sensitive CLI/legacy directories without hardcoding personal absolute paths), returning only redacted non-secret metadata on detection and importing `clientSecret` into `ServerSecretStore` plus `appId`/OpenID allowlists into `plugins.yml` without modifying source files.

#### Scenario: Local QQ Official Bot configuration is detected and imported safely without secret leakage or symlink traversal

- **WHEN** a host UI client invokes `builtin.channel-qq-official.detectLocalConfig` followed by `importLocalConfig` against a directory containing valid `qq-official.credentials.json` and `qq-official/access.json`
- **THEN** `detectLocalConfig` returns `found: true`, `appId`, `hasClientSecret: true`, and bound private/group counts without containing plaintext `clientSecret`
- **AND** `importLocalConfig` persists `clientSecret` into `ServerSecretStore` (`cobyte.qq_official.client_secret`) and updates `appId`, `allowedUserIds`, and `allowedGroupIds` in `plugins.yml` while leaving source files untouched
- **AND** symlinked credential files or files larger than 64 KiB are rejected safely

#### Scenario: QQ Official Gateway WebSocket dispatches authorized C2C/group messages and replies with passive anchor

- **WHEN** `builtin.channel-qq-official` connects to the official Gateway WebSocket, receives `HELLO`, sends `IDENTIFY`, and receives a `C2C_MESSAGE_CREATE` or `GROUP_AT_MESSAGE_CREATE` event from an allowed OpenID
- **THEN** it routes the message through `BotChannelRouter` and sends the outbound reply to `/v2/users/{openid}/messages` or `/v2/groups/{group_openid}/messages` carrying `Authorization: QQBot <token>`, `msg_id`, and an atomically incremented `msg_seq`, audited by Egress Guard L1

#### Scenario: QQ Official Webhook blocks signing-oracle plain_token payloads and forged signatures

- **WHEN** an `op=13` webhook request supplies a `plain_token` containing JSON characters (such as `{` or `"`) or an out-of-window `event_ts`, or a dispatch event carries an invalid `X-Signature-Ed25519`
- **THEN** the server responds with HTTP `400` or `403` and `X-Frame-Options: DENY` without signing or dispatching the payload
- **AND** a valid `op=13` challenge with alphanumeric `plain_token` returns `{ plain_token, signature }`

### Requirement: Feishu / Lark Official Bot Channel (`builtin.channel-feishu`)

CoByte SHALL provide `builtin.channel-feishu` supporting Feishu CN (`open.feishu.cn` / `msg-frontier.feishu.cn`) and Lark International (`open.larksuite.com` / `msg-frontier.larksuite.com`) with strict per-environment host pinning, official `tenant_access_token` auth (`cobyte.feishu` secret namespace), `/open-apis/bot/v3/info` connection probe (caching the bot's `open_id` for accurate group `@bot` matching), official WebSocket Long Connection (`POST /callback/ws/endpoint` + bounds-checked binary `pbbp2.Frame` codec with `<= 2 MiB` frame limit handling `ping`/`pong`, `im.message.receive_v1` dispatch, and `{"code":200}` ACK frames), optional official Webhook callback (`POST /api/plugins/builtin.channel-feishu/webhook`), and `/open-apis/im/v1/messages` outbound replies audited by Egress Guard L1.

- When `transportMode !== "webhook"` or when `verificationToken` is not configured in `ServerSecretStore`, the Feishu webhook route SHALL return HTTP `503` (never fail-open).
- In `webhook` mode, all `url_verification` and event payloads SHALL pass constant-time `verificationToken` comparison, `header.app_id === config.appId` matching, `±300s` freshness, and bounded `event_id` deduplication (plus `X-Lark-Signature` + AES-256-CBC decryption when optional `encryptKey` is configured).

#### Scenario: Feishu Long Connection receives binary PBBP2 event frame, ACKs with 200, and sends reply

- **WHEN** `builtin.channel-feishu` establishes a long connection and receives a PBBP2 `event` frame containing `im.message.receive_v1` from an allowed user
- **THEN** it immediately replies with a PBBP2 ACK frame carrying `{"code":200}`, routes the message via `BotChannelRouter`, and delivers the reply via `/open-apis/im/v1/messages` with `tenant_access_token`

#### Scenario: Feishu Webhook fails closed when verificationToken is unconfigured or mismatched

- **WHEN** a request hits `/api/plugins/builtin.channel-feishu/webhook` while `transportMode !== "webhook"` or without a configured `verificationToken` in `ServerSecretStore`
- **THEN** the server responds with HTTP `503`
- **AND** in `webhook` mode with a configured token, a mismatched token returns HTTP `403` while a valid `url_verification` payload returns HTTP `200` with `{ challenge }`

### Requirement: DingTalk Official Bot Channel (`builtin.channel-dingtalk`)

CoByte SHALL provide `builtin.channel-dingtalk` implementing official DingTalk OAuth2 (`POST https://api.dingtalk.com/v1.0/oauth2/accessToken`, secret namespace `cobyte.dingtalk`), official Stream Mode (`POST https://api.dingtalk.com/v1.0/gateway/connections/open` with topic `/v1.0/im/bot/messages/get`, connecting only to `wss-open-connection.dingtalk.com` / `wss-open-connection-*.dingtalk.com`, handling `SYSTEM/ping` ACK and `CALLBACK` message ACK `{"code":200}`), and Egress-Guard-audited outbound replies via validated DingTalk `sessionWebhook` (`https:` default port 443, no userinfo, exact host `oapi.dingtalk.com` or `api.dingtalk.com`, pathname prefix `/robot/sendBySession` without `..`, unexpired, and NEVER carrying OAuth access tokens) or official DingTalk robot OpenAPI.

#### Scenario: DingTalk Stream receives callback message, ACKs, and replies via validated sessionWebhook

- **WHEN** `builtin.channel-dingtalk` receives a Stream `CALLBACK` frame for `/v1.0/im/bot/messages/get` from an allowed `senderStaffId`
- **THEN** it acknowledges the WebSocket frame with `code: 200` and delivers the router reply to the validated DingTalk `sessionWebhook` without attaching OAuth headers and with sanitized Egress Guard auditing

#### Scenario: Non-DingTalk or invalid-path sessionWebhook URL is rejected to prevent SSRF

- **WHEN** a Stream callback payload supplies a `sessionWebhook` pointing outside `oapi.dingtalk.com` / `api.dingtalk.com` or outside `/robot/sendBySession`
- **THEN** the channel refuses to post to that URL and records a sanitized outbound denial in channel activity

### Requirement: Telegram Official Bot Channel (`builtin.channel-telegram`)

CoByte SHALL provide `builtin.channel-telegram` pinned strictly to `https://api.telegram.org`, implementing validated `@BotFather` Bot Token storage (`/^\d{5,20}:[A-Za-z0-9_-]{20,128}$/`, `cobyte.telegram` secret namespace, NEVER echoed in logs, Egress audits, URLs, or status), `getMe` connection probe, interruptible official Long Polling (`POST /bot<token>/getUpdates` handling `message`, `callback_query`, and `409 Conflict` backoff), and `sendMessage` replies including inline keyboard buttons (`Approve` / `Reject`) for Bot Decision Gates. `callback_query` actions SHALL enforce the same Fail-Closed allowlist check and privileged Control Plane approval separation before calling `BotsCoreService.resolveGate` and `answerCallbackQuery`.

#### Scenario: Telegram Long Polling resolves a pending Bot Decision Gate for allowed users and rejects unauthorized group button clicks

- **WHEN** `builtin.channel-telegram` receives a `callback_query` with data `bdgate:approve:<gateId>` from an unauthorized user in an allowed group
- **THEN** the channel rejects the click via `answerCallbackQuery` without resolving `<gateId>`
- **AND** when an allowed user clicks `bdgate:approve:<gateId>`, `BotsCoreService` resolves `<gateId>` as `approved` with `resolvedVia: "builtin.channel-telegram"`, calls `answerCallbackQuery`, and never leaks the bot token in activity logs or Egress audit events

### Requirement: WeCom Official App Channel (`builtin.channel-wecom`)

CoByte SHALL provide `builtin.channel-wecom` pinned strictly to `https://qyapi.weixin.qq.com`, implementing official WeCom `gettoken` (`cobyte.wecom` secret namespace, query params built via `URLSearchParams` and strictly redacted in logs/audits), official encrypted callback verification and decryption (`GET` and `POST /api/plugins/builtin.channel-wecom/*`), and `POST /cgi-bin/message/send` outbound replies audited by Egress Guard L1. Callback handling SHALL strictly execute Encrypt-then-MAC (`timestamp` `±300s` + constant-time SHA-1 `msg_signature`), AES-256-CBC decryption with `setAutoPadding(false)` and constant-time **32-byte block PKCS#7 unpadding (`1..32`)**, bounds-checked `[16B random][4B uint32BE len][msg][receiveId]` parsing with `timingSafeEqual(receiveId, config.corpId)`, XXE-safe XML extraction, uniform HTTP `403` on any auth/padding/`CorpID` failure, and `text/plain; charset=utf-8` + `X-Content-Type-Options: nosniff` + `X-Frame-Options: DENY` + `Cache-Control: no-store` headers on `GET` `echostr` responses (`<= 4096` bytes).

#### Scenario: WeCom callback verifies GET echostr and decrypts 32-byte-padded POST XML message

- **WHEN** WeCom sends a signed `GET` verification request with valid `msg_signature`, `timestamp`, `nonce`, and 32-byte PKCS#7 AES-256-CBC encrypted `echostr`
- **THEN** CoByte returns HTTP `200` (`text/plain; charset=utf-8`, `X-Content-Type-Options: nosniff`) with the decrypted `echostr`
- **AND** a subsequent signed encrypted `POST` XML text message from an allowed WeCom user decrypts cleanly, passes replay protection, dispatches via `BotChannelRouter`, and sends the reply via `/cgi-bin/message/send`

#### Scenario: Forged WeCom signature, invalid padding, or mismatched CorpID returns uniform 403

- **WHEN** a callback request arrives with an invalid `msg_signature`, corrupted PKCS#7 padding, or a decrypted `receiveId` not matching `config.corpId`
- **THEN** the server responds with a uniform opaque HTTP `403` without revealing which check failed and without executing any bot action

### Requirement: Strict Outbound Host Pinning, Secret-Free Auditing, and Egress Guard Hardening

Every official bot channel plugin SHALL validate outbound HTTP and WebSocket URLs against its exact official vendor hostname allowlist (rejecting credentials-in-URL, non-HTTPS/WSS schemes, and non-vendor hosts), SHALL pass only secret-stripped URLs to `PluginKernel.egress.evaluateRequest` and `PluginKernel.hooks.runEgressBefore` with `redirect: "error"` and cancellable timeouts, and `@cobyte/plugin-kernel`'s `EgressGuard` SHALL treat `wss:` default port as `443`, never log raw invalid URLs into audit `host`, and detect hex-encoded IPv4-mapped IPv6 private/loopback literals (`::ffff:7f00:1`).

#### Scenario: Outbound request denied by Egress Guard is aborted and secret tokens never enter audit logs

- **WHEN** Egress Guard policy denies a channel's target domain in `strict` mode, or when Telegram/WeCom/DingTalk performs an audited API/Stream call
- **THEN** denied calls abort before `fetch` or `WebSocket` executes
- **AND** Egress Guard audit events and channel activity logs contain only redacted URLs with zero bot tokens, client secrets, `corpsecret`, `access_token`, `ticket`, or `session` query values
