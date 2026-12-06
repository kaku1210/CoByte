# 桌面更新 Feed 规格

## Scope

本规格覆盖 Stable / Beta / Nightly / Internal 四类 feed 地址、manifest 结构、校验与回退规则，以及任意分支构建元数据如何进入 feed。

## Definitions

| Term               | Definition                                                         |
| ------------------ | ------------------------------------------------------------------ |
| Channel Feed       | 单个频道可用的更新 manifest 地址；不得将不同频道 manifest 混排。   |
| Channel Visibility | `public` 或 `protected`；决定 feed 是否需要设备鉴权。              |
| Compatible Path    | Stable 继续映射到历史 `latest`；Nightly 继续映射到历史 `nightly`。 |
| Downgrade Gate     | 用户允许从高版本切到低版本前的显式确认边界。                       |

## Requirements

1. Stable 公开 manifest 保留 `latest` 兼容路径；Nightly 保留 `nightly.json` 兼容路径。
2. Beta 和 Internal 必须提供独立 manifest；Beta 可公开但标记为 pre-release，Internal 标记为 protected。
3. Feed 元数据至少包含 `channel`、`version`、`sourceBranch`、`buildTimestamp`、`artifacts`、`sha256`、`channelVisibility`。
4. 下载前校验 manifest 与包体摘要，失败进入重试并最终进入不可恢复错误态，不得直接安装。
5. 频道切换失败、网络失败或签名失败均保留上一有效版本；降级必须二次确认。
6. GitHub release workflow 允许通过显式输入产出 Beta / Internal 包；打包脚本接受 `--channel` 与 `--source-branch`。

## Acceptance Criteria

- Beta / Internal manifest 可从独立路径获取，且含频道元数据。
- Stable / Nightly 兼容路径在新旧版本上均返回有效 manifest。
- 摘要不匹配时更新流程终止，不安装。
