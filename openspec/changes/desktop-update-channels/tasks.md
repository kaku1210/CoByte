# 桌面自动更新频道实现任务

基线：`feat/complete-desktop-update-channels`（延续 `feat/update-channels-stable-beta-internal`）。

> 状态标注约定：`verified`（已实现并通过本分支验证）、`implemented`（仓库内代码已落地，待端到端/外部环境验证）、`partial`（仓库内部分完成，存在外部部署依赖）、`blocked`（受外部基础设施部署阻塞：公网 HTTPS/DNS 运维部署、GitHub Environments/Variables/Secrets 或商业代码签名）。

## 1. 契约扩展

- [x] 1.1 `[verified]` 扩展 `packages/contracts/src/ipc.ts`：`DesktopBuildChannel` 收口为 `stable | beta | internal`（已剔除上游遗留 `nightly` 频道），保留 `latest` → `stable` 兼容映射助手（`normalizeDesktopUpdateChannel`、`desktopUpdaterChannel`），并在 `DesktopBridge` 中暴露 `getInternalDeviceRegistration` / `registerInternalDevice` / `clearInternalDeviceRegistration`；`effect-tsgo tsrs --noEmit` 通过。
- [x] 1.2 `[verified]` 扩展 `packages/contracts/src/desktopUpdateCenter.ts`：`DesktopBuildInfo` 增加 `channel`、`channelVisibility`、`buildTimestamp`；`isReleaseBuild` 改为显式构建参数；补齐设备登记契约边界（`InternalDeviceRegistrationMetadata`、`InternalDeviceEnrollmentInput`、`InternalDeviceRegistrationState`、`InternalDeviceRegistrationRequest`、`InternalDeviceRegistrationResponse`、`InternalDeviceRegistrationBoundary`，`implementationStatus: "implemented"`）。
- [x] 1.3 `[verified]` 契约与 UI i18n 检查：更新 `apps/web` 与 `apps/desktop` 的英文 source strings 并同步全部 10 种语言目录，运行 `node scripts/i18n-check.ts` 通过。

## 2. 构建元数据

- [x] 2.1 `[verified]` `scripts/build-desktop-artifact.ts` 增加 `--channel`、`--source-branch`、`desktop-build-info.json`（含从 `apps/server/src/persistence/Migrations.ts` 计算的 `databaseMigration`）、非 Preview 全频道（含 `--channel internal`）强校验更新发布配置与 `owner/repo` 格式 `stableUpdateRepository`（`preflightDesktopUpdatePublishConfig` / `MissingDesktopUpdatePublishConfigError`）与 `resolveAppUpdateFeedUrls`，并在 `scripts/prepare-server-compile-cache.cjs` 中向 `app-update.yml` 注入 `betaUpdateFeedUrl` / `internalUpdateFeedUrl` / `stableUpdateRepository`（非 `github` provider 缺少 `COBYTE_APP_UPDATE_STABLE_REPOSITORY` 时 fail-fast，Preview 构建不生成 `app-update.yml`）；`scripts/build-desktop-artifact.test.ts` 与 `scripts/merge-release-update-manifests.test.ts` 全部通过。
- [x] 2.2 `[verified]` `.github/workflows/release.yml` 与 `.github/workflows/release-desktop.yml` 已在仓库侧完成四类发布路径、受信任分支（`main` / `develop` / `release/*`）与 `publish_feed` 门控隔离（非受信任分支或 `publish_feed=false` 走无 `environment`、无签名密钥、无 OIDC 的隔离无签名构建，不推送在线 feed；`publish_feed=true` 强制 Windows Azure Trusted Signing / macOS Developer ID 签名与 `Get-AuthenticodeSignature` + `publisherName` 强校验）、`Stable` Windows x64 原生 `windows-2025` 构建与 Authenticode 校验、`databaseMigration` 透传至 `beta.json` 与 Internal promote、OIDC staging/promote 对接（含每目标 `desktop-build-info.json` 必传校验）以及 `COBYTE_DESKTOP_BETA_UPDATE_URL` / `COBYTE_DESKTOP_INTERNAL_UPDATE_URL` / `COBYTE_DESKTOP_INTERNAL_UPDATE_FEED_URL` 变量透传（注：GitHub Environment `desktop-beta-build` 已就绪；线上 `desktop-internal-build` / `desktop-internal-publish` Environments、外部 Relay URL 变量与商业签名证书归属运维部署项）。
- [ ] 2.3 `[blocked]` 真实商业签名安装包在生产环境的发布签发与外部安装验证：受外部商业代码签名证书与生产发布流程阻塞（仓库内 `scripts/build-desktop-artifact.test.ts` 与 `scripts/merge-release-update-manifests.test.ts` 已完整覆盖打包配置、`local-package.json` 与 `app-update.yml` 注入单测）。

## 3. 桌面设置与更新流程

- [x] 3.1 `[verified]` `apps/desktop/src/settings/DesktopAppSettings.ts` 新增 `internalDeviceId`、`internalDeviceToken`（safeStorage 密文）与 `internalDeviceRegistration` 非敏感元数据持久化及 `getOrCreateInternalDeviceId` / `setInternalDeviceRegistration` / `clearInternalDeviceRegistration` 边界；频道切换失败保留前一有效值；`DesktopAppSettings.test.ts` 通过。
- [x] 3.2 `[verified]` `apps/desktop/src/updates/DesktopUpdates.ts` 扩展三档频道 feed 映射、Beta / Internal JSON manifest 校验（含 `databaseMigration` 降级保护与内联 `releaseNotes`）、不可恢复错误态与瞬时网络可重试区分、跨重启 `updateReleaseFloor` 持久化、`relayOrigin` 同源绑定，以及设备登记/远程吊销逻辑；`DesktopUpdates.test.ts`、`DesktopRemoteUpdates.test.ts` 与 `DesktopInternalRelayE2E.test.ts` 全部通过。
- [x] 3.3 `[verified]` Web 桌面设置 UI 与切换逻辑完成收口：`apps/web/src/components/settings/SettingsPanels.tsx` 移除 Windows `!updateCenter?.supported` 隐藏门禁（Windows / macOS / Linux 统一展示在线频道检查/下载/安装按钮，Quick Local Update 保留在下方 `UpdateCenterSettings`），开放 `Stable` / `Beta` / `Internal` 三档下拉选择并修复 `unswitchedMachines` 三频道文案，内置按需展开的 **Internal Release Relay** 设备登记/状态/重登/断开面板（支持 `safeStorage` 不可用告警）；`UpdateTrackSwitchDialog.tsx` 与 `updateTrackSwitch.logic.ts` 支持 Beta / Internal 直连桌面 JSON feed 切换；`updateTrackSwitch.logic.test.ts`、`UpdateTrackSwitchDialog.browser.test.tsx` 与 `AboutVersionSection.browser.test.tsx` 全部通过。

## 4. Electron 更新与安全存储

- [x] 4.1 `[verified]` `apps/desktop/src/electron/ElectronUpdater.ts` 补齐 `parseAppUpdateYmlConfig`、`parseInternalRelayOrigin`、`resolveChannelFeedUrl`（Beta / Internal 读取与无公开回退边界）、`buildJsonFeedRequestHeaders`、`authorizeProtectedDownloadRequest`（仅同源 `GET`/`HEAD` 附带 `Authorization` 并剥离历史敏感头）与 `filterProtectedDownloadResponse`（拦截 `>=300` 重定向/错误体并剥离 `Set-Cookie`/`Location`）；`ElectronUpdater.test.ts` 单元测试通过。
- [x] 4.2 `[verified]` `apps/desktop/src/electron/ElectronSafeStorage.ts` 提供 `InternalDeviceTokenCiphertext` schema 与 `encryptInternalDeviceToken` / `decryptInternalDeviceToken` 加解密边界，拒绝无保护 Linux `basic_text` 后端且不落盘明文（已在 `ElectronUpdater.test.ts`、`DesktopAppSettings.test.ts`、`DesktopUpdates.test.ts` 与 `DesktopInternalRelayE2E.test.ts` 中验证）。
- [x] 4.3 `[verified]` 跨组件回环端到端联调已完成：`apps/desktop/src/updates/DesktopInternalRelayE2E.test.ts` 在本地 `127.0.0.1` 回环端口拉起真实 `infra/internal-release-relay/server.mjs`，串联设备登记、切换 `internal` 并校验 `/internal.json` 清单与 `releaseNotes`、受保护产物下载与 SHA-256 校验、以及断开连接远程吊销与回退 `stable` 全链路（注：真实商业签名安装包在公网 TLS 环境的实机冒烟仍归属运维上线验收项）。

## 5. 服务端受保护路径与设备授权（自托管 `infra/internal-release-relay`）

- [x] 5.1 `[verified]` 仓库内自托管 `infra/internal-release-relay/server.mjs` 实现零依赖 Node 22+ HTTP 服务：支持 GitHub Actions OIDC JWKS RS256 校验（`iss`/`aud`/`repository`/精确完整 `job_workflow_ref` 锚定默认分支/`run_id`/必选 40 位 `sha`（`workflowSha`，与检出分支 `sourceRevision` 解耦）/`environment`/`exp`/`nbf`）、按 `runId` 记录并强制校验 `.provenance.json`（`runId`/`repository`/`workflowSha`/`workflowRef`）与每个目标目录独立的 `desktop-build-info.json`（`channel`/`artifactVersion`/`sourceBranch`/`sourceRevision`/`platform`/`arch`/一致的正整数 `databaseMigration`，并直接从中派生 `internal.json` 的 `databaseMigration`）、部署配置全量改用 SHA-256 摘要（`INTERNAL_RELAY_*_SHA256*`，零明文凭据落盘）、`/v1/devices/register` 与 `/v1/devices/revoke` 设备令牌签发与吊销，以及仅哈希存储（`devices.json` / `audit.ndjson` 零明文令牌泄露）。
- [x] 5.2 `[verified]` `infra/internal-release-relay/server.mjs` 实现 `/staging/:runId/:target/:file`、`/promote/:runId`、`/internal.json` 与 `/downloads/:version/:target/:file` 代理路径，严格防路径穿越、拒绝查询串、返回 `Cache-Control: private, no-store` 与 `X-Content-Type-Options: nosniff`、无 `Location`/`Set-Cookie` 泄露，完整支持 `GET`/`HEAD`/`Range`（含 `206` 与 `416`）并输出真实 SHA-256 / SHA-512 摘要。
- [x] 5.3 `[verified]` `scripts/internal-release-relay.test.ts` 与 `apps/desktop/src/updates/DesktopInternalRelayE2E.test.ts` 端到端验证了 Internal 产物仅通过受保护下载代理访问、未授权与已吊销设备返回 `401`/`403`、以及 OIDC 负向用例拒绝；生产环境公网服务器部署、HTTPS/TLS 反向代理与域名配置留作运维部署项。

## 6. 数据保护与兼容

- [x] 6.1 `[verified]` 频道切换与设备凭据读写仅维护 `desktop-settings.json`，不触碰 `~/.cobyte/userdata`；损坏字段按 `optionalReadableKey` 隔离丢弃、整文件损坏回退默认设置且不覆盖原文件（`DesktopAppSettings.test.ts` 已验证）。
- [x] 6.2 `[verified]` Stable→`latest` 兼容路径在 contracts / desktop / web 全链路保留，旧 `nightly` 优雅回退默认频道，Preview 仍保持无 `app-update.yml` / 无公开 feed 语义。

## 7. 门禁

- [x] 7.1 `[verified]` 运行 `node scripts/check-seams.ts --base develop` 通过。
- [x] 7.2 `[verified]` 运行 `node scripts/check-zero-telemetry.ts` 通过。
- [x] 7.3 `[verified]` 运行 `node scripts/i18n-check.ts` 通过。
- [x] 7.4 `[verified]` 运行 `vp fmt`、`vp fmt --check`、`vp lint --quiet`、`vp run knip:check` 通过。
- [x] 7.5 `[verified]` 运行受影响包 `typecheck`（`@cobyte/contracts`、`@cobyte/shared`、`@cobyte/desktop`、`@cobyte/web`、`@cobyte/scripts`）及全部受影响测试套件通过。

---

## 外部运维部署待办（仓库外）

仓库内代码、UI、10 语言文案、自托管 `infra/internal-release-relay` 服务与回环端到端测试已全部收口；后续上线生产 Internal 渠道仅需运维完成以下外部部署配置：

1. 将 `infra/internal-release-relay` 部署至公网主机并配置 HTTPS/TLS 反向代理与域名（参考 `infra/internal-release-relay/README.md`）。
2. 在 GitHub 仓库配置 `desktop-internal-build` / `desktop-internal-publish` Environments、`COBYTE_DESKTOP_INTERNAL_UPDATE_URL` / `COBYTE_DESKTOP_INTERNAL_UPDATE_FEED_URL` 变量，以及 Windows/macOS 商业代码签名证书。
3. 使用真实签名安装包完成公网 TLS 环境的最终实机更新冒烟验收。
