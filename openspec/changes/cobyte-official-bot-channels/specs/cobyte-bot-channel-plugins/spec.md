# Specification: CoByte Pluggable Bot Channel Plugins

## Purpose

定义 CoByte 统一可插拔 Bot 通道插件机制：包含通道插件默认关闭策略（含将 `community.napcat-qq` 转为默认关闭的可选社区插件配置并完整保留其功能）、禁用态离线配置边界、通道目录聚合、共享 `BotChannelRouter` 契约（Fail-Closed 白名单、加固的一次性配对码绑定、统一指令、有界异步线程派发、Decision Gate 与特权审批隔离）及统一安全权限边界。

## ADDED Requirements

### Requirement: Default-Disabled Channel Plugins, Offline Host Setup, and Opt-In Activation

All built-in and community bot channel plugins (`community.napcat-qq`, `builtin.channel-qq-official`, `builtin.channel-feishu`, `builtin.channel-dingtalk`, `builtin.channel-telegram`, `builtin.channel-wecom`) SHALL default to `enabled: false` when absent from `plugins.yml`, while `builtin.bots-core` remains `enabled: true`. While a channel plugin is disabled:

- It MUST NOT maintain active outbound WebSocket/polling connections.
- It MUST reject inbound webhooks with HTTP `503` without consuming rate-limit tokens.
- It MUST reject all MCP invocations (`plugin_disabled`) and all runtime/network host invocations (`connect`, `disconnect`, `testConnection`, `startPairing`, `simulateInbound`, `sendReply`).
- Host UI clients (`callerKind === "host-client"`) SHALL remain permitted to invoke offline setup and read-only status methods (`status`, `setSecrets`, `clearSecrets`, `setTokenSecret`, `clearTokenSecret`, `detectLocalConfig`, `importLocalConfig`) so users can complete credential/import setup before enabling the channel.
  Existing `plugins.yml` entries that explicitly set `enabled: true` SHALL continue to be honored, and all existing `community.napcat-qq` capabilities SHALL remain fully functional when explicitly enabled.

#### Scenario: Fresh CoByte startup leaves all bot channel plugins disabled by default while allowing host offline setup

- **WHEN** `PluginControlPlane` boots without an existing `plugins.yml` (or without explicit `enabled: true` entries for bot channel plugins)
- **THEN** `builtin.bots-core` reports `enabled: true` (`status: "active"`)
- **AND** `community.napcat-qq` and all 5 official channel plugins report `enabled: false` (`status: "disabled"`) with zero active background sockets or polling loops
- **AND** a host UI client can call `status`, `detectLocalConfig`, `importLocalConfig`, or `setSecrets` on a disabled channel, while `connect`, `testConnection`, `startPairing`, `simulateInbound`, and any MCP invoke are rejected

#### Scenario: Enabling community.napcat-qq restores full existing OneBot v11 loop without regression

- **WHEN** a host user explicitly enables `community.napcat-qq` via `builtin.control-plane.setEnabled` (or `plugins.yml`)
- **THEN** its configured OneBot v11 loopback webhook, `ServerSecretStore` token resolution, Egress Guard loopback audit, and local simulator become active with zero lost functionality

#### Scenario: Disabling an active channel plugin immediately tears down live connections without blocking control-plane lock

- **WHEN** an active official channel plugin with an open WebSocket or Long Polling loop is disabled via `setEnabled(false)` or `plugins.yml` hot reload
- **THEN** its background connection fiber is interrupted cleanly, active one-time pairing codes are cleared, and its status reports disconnected and disabled without blocking control-plane operations

### Requirement: Unified Bot Channel Catalog and Shared Message Router

`builtin.bots-core` SHALL expose a read-only `listChannels` method returning the catalog of all registered official and community bot channel plugins (id, display name, official vs community classification, transport mode, enabled state, live connection state, secret readiness, allowlist readiness, official console URL, and local import capability). All channel plugins SHALL route authorized inbound messages through a shared `BotChannelRouter` supporting Fail-Closed allowlists, unified bot commands (`/status`, `状态`, `/gates`, `/approve <gateId>`, `/reject <gateId>`, `/memory <note>`, `/help`, `菜单`), bounded service-scoped thread dispatch (`Semaphore`, `Effect.forkIn(serviceScope)`), `MEMORY.md` summary appending, uniform secret/URL sanitization, and strict isolation from privileged `ControlPlaneApprovalRequest` approvals.

#### Scenario: Unified channel catalog distinguishes official zero-ban channels from opt-in community plugins

- **WHEN** a client calls `builtin.bots-core.listChannels`
- **THEN** the response includes all 5 official channels (`official: true`) and `community.napcat-qq` (`official: false`, `riskNotice` present) with accurate live enabled/configured/connected flags and zero secret material

#### Scenario: Any channel command cannot approve privileged host Control Plane approvals

- **WHEN** an authorized user on any official or community channel sends `/approve <controlPlaneApprovalId>`
- **THEN** `BotChannelRouter` refuses to resolve the privileged host approval and replies instructing the user to review it inside CoByte Control Center

### Requirement: Hardened One-Time Official Pairing Code Binding

Each official bot channel plugin SHALL support host-client-only `startPairing({ scope: "private" | "group" })` issuing a single active random 12-hex single-use pairing code (`绑定 <12-hex>` / `绑定群 <12-hex>`, plus `/bind <12-hex>` on Telegram) valid for 15 minutes, serialized by a channel-level lock with at most 5 failed attempts before auto-invalidation and per-minute rate limiting. Inbound messages matching pairing command syntax (including `/bind@BotName` and fullwidth whitespace variants) SHALL be intercepted BEFORE allowlist checks and agent dispatch so pairing codes (valid, wrong, or expired) NEVER reach an agent thread, `MEMORY.md`, or activity logs. Valid constant-time matches SHALL persist the captured sender ID (and group ID for group pairing) into `plugins.yml` (retrying once on `stale_config` without tearing down the live channel connection), immediately invalidate the code, and reply confirming binding.

#### Scenario: User binds private allowlist via one-time pairing code without interrupting live connection

- **WHEN** a host user calls `startPairing({ scope: "private" })` on an enabled official channel and sends the exact one-time code from their IM account
- **THEN** the channel adds that sender ID to `allowedUserIds` in `plugins.yml` without disconnecting the active socket/polling session, clears the active pairing code, replies confirming binding, and never forwards the code to an agent thread or records the code plaintext in activity logs

#### Scenario: Expired, wrong, or brute-forced pairing codes are rejected and auto-invalidated

- **WHEN** senders submit 5 invalid pairing code attempts or submit an expired/replayed pairing code (including `/bind@MyBot <hex>`)
- **THEN** the active pairing code is auto-invalidated after 5 failed attempts, `plugins.yml` is unchanged, and no pairing text reaches any agent thread

### Requirement: Uniform Fail-Closed MCP Governance, Secret Validation, and Host-Client Boundaries

Every channel plugin SHALL enforce strict `ServerSecretStore` namespace isolation (`assertPluginSecretRefAllowed`), reject plaintext secrets in `plugins.yml` (including camelCase secret keys such as `clientSecret`, `appSecret`, `corpSecret`, `botToken`, `verificationToken`, `encodingAesKey`, and Telegram token value patterns, allowing `*SecretRef`/`*TokenRef`/`*KeyRef` only when formatted as a valid secret reference), restrict MCP `invoke` calls on all 6 channel plugins to an explicit allowlist containing only `status` (rejecting all other methods with `host_client_required`), prohibit `mcp-non-main` sessions from toggling any channel plugin, and classify MCP main-session enablement or ANY config patch on any of the 6 channel plugins as `high` risk requiring human approval.

#### Scenario: MCP caller is restricted to read-only status on all bot channel plugins

- **WHEN** an MCP agent invokes any method other than `status` (such as `testConnection`, `setSecrets`, `detectLocalConfig`, `importLocalConfig`, `startPairing`, `connect`, `simulateInbound`, or `sendReply`) on any bot channel plugin
- **THEN** `HostControlService` rejects the call with `host_client_required`

#### Scenario: MCP enabling or patching any config field on a bot channel plugin requires human approval and subagents cannot disable channels

- **WHEN** an MCP main-thread session enables a disabled channel plugin or patches any config field (such as `autoConnect`, `sandbox`, `allowedUserIds`, or `rateLimitPerMin`)
- **THEN** `PluginControlPlane` returns `approval_required` instead of applying immediately
- **AND** a non-main MCP subagent attempting to toggle any channel plugin is rejected with `main_session_required`

#### Scenario: Plaintext camelCase secrets or inline tokens in secretRef fields are rejected by schema validation

- **WHEN** a `plugins.yml` patch supplies `clientSecret: "abc"`, `botToken: "123456:ABC..."`, or sets `clientSecretRef` to a raw secret not matching the plugin's declared `cobyte.<ns>.<key>` format
- **THEN** `validatePluginConfig` rejects the patch without writing disk
