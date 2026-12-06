# 桌面更新频道规格

## Scope

本规格覆盖桌面端更新频道的定义、持久化、切换与回退，以及构建元数据到频道值的传播。

## Definitions

| Term           | Definition                                                                |
| -------------- | ------------------------------------------------------------------------- |
| Stable         | 公开正式包；默认频道；对应上游 `releases/latest` 兼容路径。               |
| Beta           | 测试包；允许授权用户提前体验；对应 GitHub Pre-release 或受保护 manifest。 |
| Nightly        | 夜间构建；保留现有 `nightly` 兼容路径；与 Preview 历史语义一致。          |
| Internal       | 授权内测包；仅对登记设备可见；不暴露公开 download / release feed。        |
| sourceBranch   | 构建产物的 Git 分支或 Tag，不强制绑定运行时频道选择。                     |
| isReleaseBuild | 构建元数据；不再仅以 `main` 判断。                                        |

## Requirements

1. `DesktopUpdateChannel` 枚举在 `packages/contracts` 中扩展为 `stable | beta | nightly | internal`；提供历史 `latest` / `nightly` 兼容映射。
2. `DesktopBuildInfo` 至少增加 `channel`、`sourceBranch`、`buildTimestamp`、`channelVisibility`；`isReleaseBuild` 从显式构建参数读取。
3. 桌面设置持久化 `updateChannel`、`updateChannelConfiguredByUser`，并在频道切换失败时保留前一有效值。
4. 跨轨切换或 downgrade 需要显式用户确认；降级门禁不得静默覆盖。
5. 手动换包不修改用户数据目录；设置迁移失败只影响设置，不删除数据。
6. 频道切换与更新检查的 UI 状态必须可逆：每个入口都提供退出状态与错误原因。

## Acceptance Criteria

- 四档频道可在设置页切换，界面与契约一致。
- 已选频道重启后仍保留，配置损坏回退为 `stable`。
- `isReleaseBuild=false` 且 `channel=nightly` 的构建不被误标为稳定版。
