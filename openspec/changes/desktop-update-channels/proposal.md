# 桌面自动更新与 Stable / Beta / Internal 频道切换

## Why

CoByte 当前桌面端仅暴露 `latest` 与 `nightly` 两档更新频道，依赖 GitHub `releases/latest` 与 `nightly.json` 的公开 feed。随着内测包、授权客户私有包和按分支临时打测试包的需求出现，同一仓库和构建流水线需要支持 Stable、Beta、Nightly 及 Internal 四类发布结果，同时保留用户的本地数据、设置和回退能力。频道切换与更新下载还涉及受控 feed 鉴权、Electron 自定义请求头和跨平台安全存储；这些能力没有现成契约，需要先规格化再实现。

## What Changes

- 将现有二元频道模型扩展为 `stable | beta | nightly | internal`，保留 `latest` / `nightly` 历史兼容映射。
- 构建流水线允许按任意分支和显式参数产出 Stable、Beta、Nightly 或 Internal 包，不必与 Git 分支硬绑定。
- 桌面设置、共享契约和更新中心新增频道选择、Internal 设备登记、受保护 feed 鉴权与失败回退语义。
- Electron 更新下载走专用请求头与摘要校验，`safeStorage` 缓存敏感凭据；失败不回落到公开包。
- 服务端 / 反向代理提供设备级受保护下载路径，支持跨轨检查与降级门禁。
- 用户数据目录和设置迁移不受频道切换或手动换包影响。

## Capabilities

### New Capabilities

- `desktop-update-channels` 覆盖四档频道元数据、任意分支构建标注、频道切换与回退。
- `internal-build-auth` 覆盖设备登记、客户端令牌、受保护 feed 和下载鉴权。
- `desktop-update-feed` 覆盖 Stable / Beta / Nightly / Internal feed 地址、manifest 校验与回退规则。

### Modified Capabilities

现有 `DesktopUpdateChannel`、`DesktopBuildInfo`、桌面更新流程、`setFeedURL` 调用及 GitHub release workflow 均需扩展。

## Impact

涉及 `packages/contracts`、`apps/desktop`、`apps/server`、`packages/client-runtime`、`scripts/build-desktop-artifact.ts`、`.github/workflows/release.yml`，以及可能的 relay / 设备认证与 i18n。保留现有 Stable→`latest`、Nightly→`nightly` 兼容路径；Nightly 与 Preview 的历史区别继续遵守。

## Non-Goals

- 本次不引入移动端应用内更新界面；共享逻辑放在 `packages/client-runtime`，移动端复用但不新增原生 UI。
- 不自动发布内部包到公开 GitHub release；Internal feed 需单独受保护路径。
- 不迁移或触碰 `~/.bytedock/`、`~/.t3/`、`~/.t3-plus/` 或 legacy 数据。

## 评审与验收

以本变更的 `specs/desktop-update-channels/spec.md`、`specs/internal-build-auth/spec.md`、`design.md` 和 `tasks.md` 为准。关键验收点：四档频道均可切换与回退；Internal 鉴权失败不落到公开包；用户数据目录不变；seam / 零遥测 / i18n / typecheck 通过。
