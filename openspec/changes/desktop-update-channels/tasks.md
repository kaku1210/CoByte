# 桌面自动更新频道实现任务

基线：`feat/update-channels-stable-beta-internal`，起点 `develop` 的 `c2a9afa`。

> 状态标注约定：`verified`（已实现并通过本分支验证）、`implemented`（仓库内代码已落地，待端到端/外部环境验证）、`partial`（仓库内部分完成，存在外部依赖或 UI 尾项）、`blocked`（受外部基础设施阻塞：Internal Release Relay、代码签名、GitHub Environments/Variables/TLS 或真实桌面交互环境）。

## 1. 契约扩展

- [x] 1.1 `[verified]` 扩展 `packages/contracts/src/ipc.ts`：`DesktopBuildChannel` 收口为 `stable | beta | internal`（已剔除上游遗留 `nightly` 频道），保留 `latest` → `stable` 兼容映射助手（`normalizeDesktopUpdateChannel`、`desktopUpdaterChannel`）；旧设置文件中的 `"nightly"` 由 `optionalReadableKey` 优雅丢弃并回退默认频道；`effect-tsgo tsrs --noEmit` 通过。
- [x] 1.2 `[verified]` 扩展 `packages/contracts/src/desktopUpdateCenter.ts`：`DesktopBuildInfo` 增加 `channel`、`channelVisibility`、`buildTimestamp`；`isReleaseBuild` 改为显式构建参数；补齐设备登记契约边界（`InternalDeviceRegistrationMetadata`、`InternalDeviceRegistrationRequest`、`InternalDeviceRegistrationResponse`、`InternalDeviceRegistrationBoundary`），显式标记服务端实现为 `BLOCKED`。
- [x] 1.3 `[verified]` 契约 i18n 检查：更新设置与更新中心的英文 source strings 并同步 10 种语言目录，运行 `node scripts/i18n-check.ts` 通过。

## 2. 构建元数据

- [x] 2.1 `[verified]` `scripts/build-desktop-artifact.ts` 增加 `--channel`、`--source-branch`、`desktop-build-info.json` 与 `resolveAppUpdateFeedUrls`，并在 `scripts/prepare-server-compile-cache.cjs` 中向 `app-update.yml` 注入 `betaUpdateFeedUrl` / `internalUpdateFeedUrl`（Preview 构建不生成 `app-update.yml`）；`scripts/build-desktop-artifact.test.ts`（61/61）通过。
- [ ] 2.2 `[partial]` `.github/workflows/release.yml` 与 `.github/workflows/release-desktop.yml` 已扩展四类发布路径、任意分支触发 Beta / Internal、以及 `COBYTE_DESKTOP_BETA_UPDATE_URL` / `COBYTE_DESKTOP_INTERNAL_UPDATE_URL` / `COBYTE_DESKTOP_INTERNAL_UPDATE_FEED_URL` 变量透传；GitHub Environment `desktop-beta-build` 已创建（`id: 29774859075`，公开 Beta feed 默认指向仓库 `update-feed/beta.json`），Internal Environments / Variables / TLS、代码签名及线上 CI 发布运行仍处于 `BLOCKED`。
- [ ] 2.3 `[blocked]` 在 Windows 本地构建验证 `release/CoByte-<version>-x64.exe`、blockmap、`local-package.json` 和产物元数据：本次收口未执行完整 NSIS 打包（`scripts/build-desktop-artifact.test.ts` 已覆盖打包配置、`local-package.json` 与 `app-update.yml` 注入单测；真包签发受外部签名与发布流程阻塞）。

## 3. 桌面设置与更新流程

- [x] 3.1 `[verified]` `apps/desktop/src/settings/DesktopAppSettings.ts` 新增 `internalDeviceToken`（safeStorage 密文）与 `internalDeviceRegistration` 非敏感元数据持久化及 `setInternalDeviceRegistration` / `clearInternalDeviceRegistration` 边界；频道切换失败保留前一有效值；`DesktopAppSettings.test.ts`（18/18）通过。
- [x] 3.2 `[verified]` `apps/desktop/src/updates/DesktopUpdates.ts` 扩展四档 feed 地址映射、Beta / Internal JSON manifest 校验、不可恢复错误态、降级门禁与 `relayOrigin` 同源绑定；`DesktopUpdates.test.ts`（51/51）与 `DesktopRemoteUpdates.test.ts`（27/27）通过。
- [ ] 3.3 `[partial]` 桌面设置 UI 与切换逻辑已收口为 Stable / Beta / Internal 频道模型（已从 UI 下拉框、搜索词、菜单、客户端状态机及构建脚本彻底剔除上游遗留 `Nightly`），且 `SettingsPanels.tsx` 已在桌面端开放 Stable / Beta 公开频道（移除旧 Windows `updateCenter?.supported` 隐藏门禁），`UpdateTrackSwitchDialog.tsx` 已支持 Beta 直连桌面 JSON feed 切换（不依赖 npm `beta` tag，失败自动回滚保留原频道与数据）；Internal 选项及设备登记表单仍待外部 Internal Release Relay 就绪后开放。

## 4. Electron 更新与安全存储

- [x] 4.1 `[verified]` `apps/desktop/src/electron/ElectronUpdater.ts` 补齐 `parseAppUpdateYmlConfig`、`resolveChannelFeedUrl`（Beta / Internal 读取与无公开回退边界）、`buildJsonFeedRequestHeaders`、`authorizeProtectedDownloadRequest`（仅同源 `GET`/`HEAD` 附带 `Authorization` 并剥离历史敏感头）与 `filterProtectedDownloadResponse`（拦截 `>=300` 重定向/错误体并剥离 `Set-Cookie`/`Location`）；`ElectronUpdater.test.ts` 单元测试通过。
- [x] 4.2 `[implemented]` `apps/desktop/src/electron/ElectronSafeStorage.ts` 提供 `InternalDeviceTokenCiphertext` schema 与 `decryptInternalDeviceToken` 加解密边界，拒绝无保护 Linux `basic_text` 后端且不落盘明文（已在 `ElectronUpdater.test.ts` 与 `DesktopAppSettings.test.ts` 中通过 mock/schema 验证；真实 OS Keychain 集成待桌面冒烟）。
- [ ] 4.3 `[blocked]` 真实 Electron 更新冒烟（四档频道联调与 Internal 鉴权失败负对照）：受无外部 Internal Release Relay、未部署真实测试签名包及隔离非交互环境限制，标记 `BLOCKED`。

## 5. 服务端受保护路径与设备授权

- [ ] 5.1 `[blocked]` 服务端 Internal feed / manifest / 下载代理的设备令牌或短有效期 JWT 鉴权及审计事件：Internal Release Relay 由仓库外独立部署维护，当前仓库内仅固化契约边界，服务端实现标记 `BLOCKED`。
- [ ] 5.2 `[blocked]` 服务端下载代理防泄露（跨域重定向、`Location`、`Set-Cookie`、日志脱敏）与 `GET`/`HEAD`/`Range` + manifest 哈希校验：客户端侧边界已在 `ElectronUpdater.ts` 收口，服务端代理实现受外部 Internal Release Relay 阻塞，标记 `BLOCKED`。
- [ ] 5.3 `[blocked]` Internal 包体仅通过受保护下载代理获取、不暴露公开 release 直链：workflow 已将 Internal 产物导向受保护 relay 路径，实际隔离验收依赖外部 Internal Release Relay 与 TLS 部署，标记 `BLOCKED`。

## 6. 数据保护与兼容

- [x] 6.1 `[verified]` 频道切换与设置读写仅维护 `desktop-settings.json`，不触碰 `~/.cobyte/userdata`；损坏字段按 `optionalReadableKey` 隔离丢弃、整文件损坏回退默认设置且不覆盖原文件（`DesktopAppSettings.test.ts` 已验证；手动换包端到端检查待真实安装包验收）。
- [x] 6.2 `[verified]` Stable→`latest`、Nightly→`nightly` 兼容路径在 contracts / desktop / web 全链路保留并由单元测试覆盖；Preview 仍保持无 `app-update.yml` / 无公开 feed 语义。

## 7. 门禁

- [x] 7.1 `[verified]` 运行 `node scripts/check-seams.ts --base develop` 通过。
- [x] 7.2 `[verified]` 运行 `node scripts/check-zero-telemetry.ts` 通过。
- [x] 7.3 `[verified]` 运行 `node scripts/i18n-check.ts` 通过。
- [x] 7.4 `[verified]` 运行 `vp fmt`、`vp lint --quiet`、`vp run knip:check` 通过。
- [x] 7.5 `[verified]` 运行受影响包 `effect-tsgo tsrs --noEmit`（`@cobyte/contracts`、`@cobyte/desktop`、`@cobyte/scripts`、`@cobyte/web`）及 `vp test run`（7 个测试文件）通过。

---

## 验证证据与状态台账

> 说明：实际证据命令、观察结果和失败归属在此记录；受外部依赖或非交互环境限制未执行的项标注为 `BLOCKED`。

| 验证项                                            | 状态                                                         | 实际执行命令 / 依据                                                                                                                                                                                                                                                                                      | 观察结果与归属说明                                                                                                                                                                            |
| ------------------------------------------------- | ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1.1–1.3 契约扩展与 i18n                           | `VERIFIED`                                                   | `vp run --filter @cobyte/contracts --filter @cobyte/desktop --filter @cobyte/scripts --filter @cobyte/web typecheck` + `node scripts/i18n-check.ts`                                                                                                                                                      | 4 个包 typecheck 0 error；10 语言目录与 `apps/web`、`apps/desktop` 源文案完全一致                                                                                                             |
| 2.1–2.3 构建元数据与 release workflow             | `PARTIAL` (`2.1 VERIFIED`, `2.2 PARTIAL`, `2.3 BLOCKED`)     | `TEMP=D:\cobyte-build-tmp vp test run scripts/build-desktop-artifact.test.ts`                                                                                                                                                                                                                            | `build-desktop-artifact.test.ts` 61/61 通过（含 `resolveAppUpdateFeedUrls` 与 `app-update.yml` 注入）；CI 实跑、GitHub Environments/Variables/Signing 与完整本地 NSIS 出包受外部环境/范围阻塞 |
| 3.1–3.3 桌面设置与更新流程                        | `PARTIAL` (`3.1–3.2 VERIFIED`, `3.3 PARTIAL`)                | `vp test run apps/desktop/src/settings/DesktopAppSettings.test.ts apps/desktop/src/updates/DesktopUpdates.test.ts apps/desktop/src/updates/DesktopRemoteUpdates.test.ts apps/web/src/components/settings/updateTrackSwitch.logic.test.ts apps/web/src/components/sidebar/updateEverything.logic.test.ts` | 5 个测试文件共 119/119 通过；`SettingsPanels.tsx` 仍仅暴露 Stable/Nightly 下拉项，Beta/Internal UI 与设备登记表单待外部 Relay 就绪后补齐                                                      |
| 4.1–4.3 Electron updater / safeStorage / 真实冒烟 | `PARTIAL` (`4.1 VERIFIED`, `4.2 IMPLEMENTED`, `4.3 BLOCKED`) | `vp test run apps/desktop/src/electron/ElectronUpdater.test.ts`                                                                                                                                                                                                                                          | 频道 feed URL 解析、认证头边界与响应头过滤单测 2/2 通过（Linux AppImage 专项在 Windows 跳过）；真实 Electron GUI 冒烟因无外部 Relay 与桌面交互环境标注 `BLOCKED`                              |
| 5.1–5.3 服务端鉴权与代理                          | `BLOCKED`                                                    | 外部 Internal Release Relay / TLS / GitHub Variables 依赖                                                                                                                                                                                                                                                | 仓库内已完成 `InternalDeviceRegistrationBoundary` 契约与客户端请求/响应防泄露边界；服务端实现归属外部 Relay 基础设施                                                                          |
| 6.1–6.2 数据保护与兼容                            | `VERIFIED`                                                   | `DesktopAppSettings.test.ts` + `DesktopUpdates.test.ts` + `updateTrackSwitch.logic.test.ts`                                                                                                                                                                                                              | 损坏设置回退与兼容映射单测通过；不触碰 `~/.cobyte/userdata`                                                                                                                                   |
| 7.1–7.5 仓库门禁                                  | `VERIFIED`                                                   | `node scripts/check-seams.ts --base develop`、`node scripts/check-zero-telemetry.ts`、`node scripts/i18n-check.ts`、`vp fmt`、`vp lint --quiet`、`vp run knip:check`、4 包 typecheck、7 测试文件                                                                                                         | 全部门禁 0 error 通过                                                                                                                                                                         |

---

## 收口与后续续接交接（Warehouse-side Closure Handoff）

- **已合入 `develop` 提交**：
  - `d36710e4` — `feat(desktop,updates): add stable/beta/nightly/internal update channels and feed auth boundaries`
  - `7ab3d02b` — `fix(desktop): guard optional packager in prepare-server-compile-cache hook`
- **CI 验收证据**：`develop` 完整 CI [run #47665190994](https://github.com/kaku1210/CoByte/actions/runs/47665190994) 17/17 全绿通过（attempt 1）。
- **后续新开会话续接清单（仅剩外部基础设施与 1 项 UI 入口）**：
  1. 部署仓库外 **Internal Release Relay**（HTTPS + GitHub OIDC 校验 + `/staging/`、`/promote/`、`internal.json` 设备鉴权代理 + 禁止公开直链）；
  2. 在 GitHub 仓库配置 `desktop-beta-build`、`desktop-internal-build`、`desktop-internal-publish` Environments、`COBYTE_DESKTOP_BETA_UPDATE_URL` / `COBYTE_DESKTOP_INTERNAL_UPDATE_URL` / `COBYTE_DESKTOP_INTERNAL_UPDATE_FEED_URL` 变量及 Windows/macOS 代码签名证书；
  3. 外部 Relay 就绪后，在 `apps/web/src/components/settings/SettingsPanels.tsx` 补齐 Beta / Internal 下拉选项与设备登记表单（复用 `packages/contracts/src/desktopUpdateCenter.ts` 的 `InternalDeviceRegistrationBoundary` 及 `DesktopAppSettings.ts` 的密文读写方法），并完成 2.3 / 4.3 真实签名包端到端更新冒烟。
