# Specification: CoByte Bots & Channels Quick-Setup Control UI

## Purpose

定义 CoByte Control Center 升级后的 **Bots & Channels** 交互面板契约，包括官方通道与社区（NapCatQQ）通道分层呈现、引导式环境配置与官方登录流程、QQ 官方本机配置一键探测导入、一次性配对码绑定体验与全量 10 语言 i18n。

## ADDED Requirements

### Requirement: Bots & Channels Overview and Official vs Community Channel Cards

CoByte Control Center SHALL rename the `bots` tab label to **Bots & Channels** (keeping internal `tab: "bots"` compatible with `cobyte_ui_control` and status-bar deep links) and display a unified channel selector featuring all 5 official zero-ban channels (**QQ Official**, **Feishu / Lark**, **DingTalk**, **Telegram**, **WeCom**) alongside a clearly separated **Community / Optional** card for **NapCatQQ (Default Off)** carrying an explicit unofficial-protocol account-risk warning. Each card SHALL display live enabled, secret-readiness, and connection badges and allow one-click enable/disable via `builtin.control-plane.setEnabled`.

#### Scenario: Default-disabled channels display clear status and allow one-click activation

- **WHEN** a user opens Control Center -> **Bots & Channels** on a fresh CoByte instance
- **THEN** all 5 official channel cards and the separated NapCatQQ community card render as `Disabled` with distinct Official vs Community risk badges
- **AND** clicking Enable on any channel invokes `builtin.control-plane.setEnabled` and updates the live card state

### Requirement: Guided Quick-Setup Wizard, Local QQ Import, and One-Time Pairing UX

Selecting any channel card SHALL render a dedicated quick-setup section containing:

1. Official platform developer console link and concise transport/environment hint (highlighting zero-public-IP WebSocket/Long-Polling vs HTTPS callback requirements for WeCom).
2. For **QQ Official**, a **Detect / Import Existing Local QQ Config** action invoking host-only `detectLocalConfig` and `importLocalConfig`, showing non-secret metadata (`AppID`, bound counts, and warning not to run DeskCourier simultaneously) and importing into `ServerSecretStore` + `plugins.yml` without ever displaying plaintext secrets.
3. Masked password credential inputs persisted strictly through `ServerSecretStore` (`setSecrets`/`clearSecrets`), immediately clearing local input state after save.
4. Channel config inputs (`appId`/`clientId`/`corpId`/`agentId`/allowlists/`requireAtInGroup`) saved via `builtin.control-plane.patchConfig`, plus live **Test Auth / Connection**, **Connect / Disconnect** (for WS/Polling channels), **Generate One-Time Pairing Code** (displaying copyable `绑定 <12-hex>` / `绑定群 <12-hex>` code), **Local Simulator**, and sanitized recent activity.

#### Scenario: User detects and imports existing local QQ Official Bot configuration from Control Center

- **WHEN** the user selects the **QQ Official** channel card and clicks **Import Existing Local Config** after detection finds `AppID: 1906342119`
- **THEN** the UI invokes `builtin.channel-qq-official.importLocalConfig`, refreshes channel status to show `Secret Configured` and the imported `AppID`, and never displays the `clientSecret`

#### Scenario: User generates a one-time pairing code to bind an official channel allowlist

- **WHEN** the user clicks **Generate Pairing Code** on an enabled official channel card
- **THEN** the UI invokes `startPairing` and renders the copyable one-time pairing command (`绑定 <12-hex>`) with expiry hint

### Requirement: Preserved Bots Core Management and Full 10-Locale i18n

All existing `builtin.bots-core` UI capabilities (Bot profile selector/creator, thread binding, `SOUL.md` editor with SHA-256 fingerprint, append-only `MEMORY.md` viewer/appender, and Bot Decision Gates queue) SHALL remain intact inside the **Bots & Channels** tab. All user-visible strings across the upgraded UI SHALL be wrapped in `gt-react` (`<T>` / `gt`) and translated across all 10 `apps/web` locales (`en`, `zh`, `de`, `es`, `fr`, `ja`, `ko`, `pt-BR`, `ru`, `sv`) passing `node scripts/i18n-check.ts` with zero untranslated keys, zero em-dashes, and zero native `title` attributes.

#### Scenario: All 10 web locale catalogs pass strict i18n check after Bots & Channels UI additions

- **WHEN** `node scripts/i18n-check.ts` runs after updating `BotsNapCatPanel.tsx`, `BotChannelSetupCard.tsx`, and `CoByteControlCenterModal.tsx`
- **THEN** the script exits with code `0` and zero missing or untranslated keys
