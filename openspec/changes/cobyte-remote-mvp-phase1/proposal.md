## Why

让用户从自己配对的手机或浏览器接续 PC 会话，保留本机紧急撤销权，并使中转只能观察路由元数据。

## What Changes

- 新增自托管 Go 中转、默认关闭的宿主网关、零 Effect surface bridge 与独立 Preact PWA。
- 远端复用宿主的会话投影、命令回执和事件序列。控制中心及托盘提供配对与撤销入口。

## Capabilities

### New Capabilities

- `remote-session`：配对、最小权限、有界同步、媒体及插件展示。

## Impact

涉及独立工作区、桌面控制入口、服务器路由与安全审计。沿用架构文档 10、12，原生壳和商店分发留待后续。
