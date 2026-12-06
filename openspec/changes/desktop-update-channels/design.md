# 桌面自动更新频道设计

## Context

对照 `develop` 基线 `c2a9afa`。现有能力与本变更的接入位置如下。

| 现有能力                                                                                                                             | 要补的行为                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| `packages/contracts/src/ipc.ts` 已定义 `DesktopUpdateChannel(latest \| nightly)`，但仅两档且无可扩展设备授权。                       | 扩展为四档枚举，并在 UI / server / client-runtime 统一来源。                                 |
| `packages/contracts/src/desktopUpdateCenter.ts` 已有 `DesktopBuildInfo.sourceBranch` 等构建元数据，`isReleaseBuild` 以 `main` 判断。 | 把 `isReleaseBuild` 改为显式构建参数，补 `channelVisibility`、`buildTimestamp`。             |
| `apps/desktop/src/settings/DesktopAppSettings.ts` 已保存 `updateChannel` 与 `updateChannelConfiguredByUser`。                        | 新增 Internal 设备令牌缓存的占位设置，以及在切换失败时保留旧值的语义。                       |
| `apps/desktop/src/updates/DesktopUpdates.ts` 已有频道切换、受控 downgrade 与更新流程。                                               | 扩展切换边界、四档 feed 地址映射、Beta / Internal manifest 解析和不可恢复错误态。            |
| `apps/desktop/src/electron/ElectronUpdater.ts` 封装 `setFeedURL`，但未暴露专用请求头能力。                                           | 增加频道与设备令牌专用请求头能力，保持 `safeStorage` 加解密边界。                            |
| `apps/desktop/src/electron/ElectronSafeStorage.ts` 已有加密存储基础。                                                                | 用于设备令牌加密缓存；敏感值不得落盘明文。                                                   |
| `scripts/build-desktop-artifact.ts` 是打包入口。                                                                                     | 增加 `--channel` 与 `--source-branch`，并在产物元数据中写入频道与可见性。                    |
| `.github/workflows/release.yml` 处理发布。                                                                                           | 扩展为 Stable / Beta / Nightly / Internal 四类发布 job，并允许任意分支触发 Beta / Internal。 |

## Decisions

### 频道与兼容路径

| 用户可见频道 | 兼容路径                    | 默认 | 可见性    |
| ------------ | --------------------------- | ---- | --------- |
| Stable       | `releases/latest`           | 是   | public    |
| Beta         | `update-feed/beta.json`     | 否   | public    |
| Nightly      | `update-feed/nightly.json`  | 否   | public    |
| Internal     | `update-feed/internal.json` | 否   | protected |

历史 `latest` 与 `nightly` 继续工作；内部包不得通过公开 feed 索引。

### 任意分支构建

打包脚本接受 `--channel` 和 `--source-branch`。构建元数据必须精确记录来源分支与频道；运行时频道选择不依赖 Git 分支名。临时分支可产出 Beta 或 Internal 包，但必须显式声明频道和可见性。

### 下载鉴权

- Internal 模式下客户端只使用 `safeStorage` 缓存的设备令牌；缺失或失效时停止下载并提示重新登记。
- 服务端 / 反向代理对 Internal feed 与下载代理鉴权；拒绝时返回 `401` / `403`。
- 未授权失败不得静默落到 Stable / Beta / Nightly；必须明确告警并终止。

### 数据保护

- 频道切换与手动换包不得触碰 `~/.cobyte/userdata` 或其他运行时数据目录。
- 设置损坏或迁移失败回退为 `stable`，并保留旧值用于修复或还原。
- 下载代理与更新中心均不记录设备令牌明文。

### 降级门禁

- 用户从高版本切换到低版本或降级安装时需要二次确认。
- 失败重试边界内不安装；重试耗尽后进入不可恢复错误态，保留上一有效版本。

## 设备授权与首次安装下载

首次安装不在自动更新流程内，但 Internal 包首次安装可通过设备登记页或设置页单独发起。登记记录与服务端设备存储绑定；客户端只保存加密令牌。丢失令牌时可通过重新登记恢复，无需重装。

## 更新文件全链路鉴权

1. 客户端请求 feed manifest。
2. manifest 返回频道、版本、artifacts、sha256。
3. 客户端对 package / blockmap / nupkg 按 manifest 摘要校验。
4. 下载前校验失败进入重试，重试失败终止并报错。
5. Internal 链路额外携带设备令牌；代理层鉴权后返回字节流。

## 跨轨 Downgrade 门禁

Electron updater 现有受控 downgrade 语义继续保留。跨轨或跨频道降级时增加显式确认；如果用户取消则回退到当前已安装版本并终止。

## 失败状态

| 失败原因            | 客户端状态                          | 服务端行为              |
| ------------------- | ----------------------------------- | ----------------------- |
| 设备令牌缺失 / 失效 | `internal_auth_required`            | 拒绝访问，不返回包体    |
| manifest 不匹配     | `update_failed`                     | 记录异常，不继续安装    |
| 摘要校验失败        | `update_failed`                     | 终止，保留旧版本        |
| 网络超时            | `update_retrying` / `update_failed` | 不永久缓存失败 manifest |
| 降级被取消          | `update_cancelled`                  | 回退当前版本            |

## 实现边界

- 契约变更只做最小必要扩展；避免引入新的 Effect 服务，除非 server / client-runtime 需要共享能力。
- 桌面 UI 使用现有 i18n 目录；英文为主，中文可伴随后补。
- server 侧受保护下载代理先复用现有 relay / egress 边界，不引入新的第三方遥测。
- 不触碰 `~/.bytedock/`、`~/.t3/`、`~/.t3-plus/` 或 legacy 数据。
