# PC 桌面端双向 `cobyte-relay` 连接器 — 审核与合入交接说明

> **分支**：`feat/desktop-relay-connector`（基于 `develop` 提交 `addc3ad` 切出）
> **状态**：功能开发、格式化、Lint、14 处接缝检查、零遥测检查、10 语言 i18n 一致性检查全部完成。按照多轨道并行开发约定，本分支未执行测试套件，也未更新 `pnpm-lock.yaml`。

---

## 1. 本分支包含的提交

1. `eb856e9` — `refactor(server): extract shared service and update helpers from cloud directory`
   - 将 `apps/server/src/cloud/` 中被本地 CLI / SSH / 后台服务 / 自更新复用的 11 个共享 helper 及 9 个测试文件迁移到 `apps/server/src/service/`。
   - 更新了 35 处本地服务端调用方（`cli/*`、`environment/ServerEnvironment.ts`、`serverOwnership.ts`、`serverRuntimeStartup*`、`serviceLauncher*`、`triage/triageSession.ts`、`ws.test.ts`、`shardWeights.json`）。
   - 在 `apps/server/src/cloud/` 保留了 5 个极简重导出兼容垫片（`pinnedRuntime.ts`、`updateHandoff.ts`、`selfUpdate.ts`、`serviceLauncherClient.ts`、`npmRelease.ts`），确保不改动严格接缝文件（`server.ts`、`ws.ts`）和旧 `CloudLink.ts`。
2. `dc7d4bf` — `feat(desktop): add bidirectional cobyte-relay client connector and host gateway UI`
   - `packages/surface-bridge/`：新增零依赖 `RelayClientConnector`（通过 `./client` 导出）、严格配对链接解析（`parseRemoteInvitation` / `isAllowedRemoteOrigin`）、会话导出/导入（重导入时锁定 `extractable: false`）、紧凑二进制 E2EE+PoP RPC、加密 SSE 实时流、心跳保活、指数退避重连、吊销检测和幂等离线写队列。
   - `plugins/plugin-remote-gateway/` 与 `apps/server/src/plugins/`：新增 Relay 隧道状态回调、`stopRelay()`、`host.info`、受 `DispatchModeLimit` 保护的 `thread.create`、增强的配对链接元数据（`hostLabel`、`environmentId`），以及写入 `ServerSecretStore` 的 `action: "configure-relay"` 控制接口。
   - `packages/contracts/` 与 `apps/desktop/src/`：新增完整 Effect 契约（`desktopRelay.ts`、扩展 `remoteControl.ts` 与 `ipc.ts`）、桌面主进程 `DesktopRelayConnector` 服务（通过 `ElectronSafeStorage` 加密持久化到 `<stateDir>/relay-connections.json`）、15 个强类型 IPC 通道 + 实时事件推送、`DesktopApp.ts` 生命周期接入，以及 `RemoteControlTray.ts` 系统托盘 Relay 状态展示。
   - `apps/web/src/`：在 `RemoteControlPanel.tsx` 增加宿主 Relay 状态与安全配置表单；在 `AddEnvironmentDialog.tsx` 增加 `CoByte Relay` 接入模式；新增多宿主管理列表 `CoByteRelayConnectionsSection.tsx` 与双向加密会话弹窗 `CoByteRelayWorkspaceDialog.tsx`；接入 `ConnectionsSettings.tsx`；同步 `apps/desktop`（+3 条）和 `apps/web`（+83 条）全部 10 种语言词条。
3. 本交接文档（`docs/cobyte/desktop-relay-connector-handoff.md` 及本中文伴随文档）。

---

## 2. 严格遵守的并行边界

- **未改动任何并行冲突文件**：
  - `docs/cobyte/DEVELOPMENT_STATUS.md`
  - `CoordinatorModeControl.tsx`
  - `apps/server/src/usage/`
  - `apps/server/src/mcp/OrchestratorMcpService.ts`
  - `infra/cobyte-relay-cf/`
  - `apps/remote/`
  - `plugins/plugin-upstream-radar/`
- **旧云端 Relay 完整保留**：
  - `infra/relay/` 及所有旧云端连接路由（`CloudLink.ts`、`server.ts`、`ws.ts` 等）均未删除，已配对设备不会中断。
- **核心严格接缝文件零改动**：
  - 未改动 `apps/desktop/src/main.ts`、`apps/server/src/server.ts`、`apps/server/src/ws.ts`、`packages/contracts/src/rpc.ts`、`packages/contracts/src/environment.ts`。

---

## 3. 合入与冲突处理提示（给审核者）

1. **合入后需刷新依赖锁文件（`pnpm-lock.yaml`）**
   - `apps/desktop/package.json` 新增了 `"@cobyte/surface-bridge": "workspace:*"`。
   - 合入 `develop` 后请先执行一次 `vp i`（或 `pnpm install`），将工作区依赖写入 `pnpm-lock.yaml`，再运行类型检查与测试。
2. **10 语言 i18n JSON 合并冲突处理**
   - `apps/desktop/src/i18n/translations/*.json` 与 `apps/web/src/i18n/translations/*.json` 均在文件末尾追加了新 key。
   - 如果其他并行分支也往这些文件追加了词条，合入时保留双方词条并修正末尾逗号，然后执行 `node scripts/i18n-check.ts` 和 `vp fmt` 验证。
3. **检查其他分支对 `apps/server/src/cloud/` 的新增引用**
   - 若其他并行分支新增了对已迁移文件（`bootService`、`serviceProtocol`、`serviceProtection`、`servicePreflight`、`serviceSelectionLock`、`userManagerOom`）的引用，请改为从 `apps/server/src/service/` 导入。
   - 保留在 `apps/server/src/cloud/` 的 5 个重导出垫片可保证 `server.ts`、`ws.ts`、`CloudLink.ts` 零报错。
4. **与 `feat/cf-workers-relay` 联调说明**
   - 宿主网关与桌面端连接器完全遵循零知识 `/v1/remote/exchange` + `/v1/remote/events` + `Authorization: Bearer <routeToken>` + `X-CoByte-Device` 协议，无需修改协议即可同时对接自建 Go 版 `infra/cobyte-relay/` 和 Cloudflare Workers 版 `infra/cobyte-relay-cf/`。
5. **更新状态文档**
   - 合入 `develop` 且验证通过后，请统一在 `docs/cobyte/DEVELOPMENT_STATUS.md` 中将 Phase 2.5 标记为已完成。

---

## 4. 建议审核者执行的验证清单

在已安装 `node_modules` 的集成工作区中运行：

```bash
# 1. 链接新增加的工作区依赖（apps/desktop -> @cobyte/surface-bridge）
vp i

# 2. 静态与仓库门禁检查
node scripts/check-zero-telemetry.ts
node scripts/check-seams.ts --base develop
node scripts/i18n-check.ts
vp fmt --check
vp lint --quiet
vp run knip:check

# 3. 相关包类型检查
vp run --filter @cobyte/surface-bridge --filter @cobyte/contracts --filter @cobyte/plugin-remote-gateway typecheck
vp run --filter @cobyte/desktop --filter @cobyte/server --filter @cobyte/web typecheck

# 4. 针对性单测与浏览器测试
vp test run packages/surface-bridge/ plugins/plugin-remote-gateway/
vp test run apps/server/src/service/ apps/server/src/plugins/RemoteGatewayHttp.test.ts apps/server/src/plugins/RemoteOrchestration.test.ts
vp test run apps/desktop/src/app/DesktopApp.test.ts apps/desktop/src/window/RemoteControlTray.test.ts
vp test run apps/web/src/components/plugin/RemoteControlPanel.browser.test.tsx apps/web/src/reactCompilerCoverage.test.ts
```

### 建议手工联调步骤

1. 启动一台 `cobyte-relay`（Go 或 Cloudflare Workers 版），配置好宿主机运维令牌（host token）。
2. 在**家里宿主 PC** 打开 **设置 → 共享与访问 → CoByte Relay 宿主网关**（或控制中心），点击 **配置 Relay**，填写 Relay WSS 地址与宿主机运维令牌并保存。
3. 点击 **启用远程访问**，确认状态标签变为 **Relay 已连接**，且系统托盘菜单显示对应状态。
4. 点击 **配对设备**，复制生成的 60 秒有效 E2EE 配对链接。
5. 在**远程办公 PC 的 CoByte 桌面端**，打开 **设置 → 环境 → CoByte Relay 连接**（或 **添加环境 → CoByte Relay**），粘贴链接并点击 **开始 E2EE 配对**。
6. 核对两台 PC 上显示的 6 位安全指纹（SAS），先在宿主 PC 点击 **验证码一致**，再在远程 PC 点击 **完成配对**。
7. 点击 **打开会话**，验证：项目筛选、线程列表同步、新建远程会话、端到端加密消息收发、运行中实时 SSE 流更新、审批/问答卡片交互、断开/重连，以及重启远程桌面端后通过 `ElectronSafeStorage` 自动无感恢复连接。

---

## 5. 重点安全不变量审核项

- **零明文密钥**：
  - 宿主侧 `relayUrl` 与 `hostToken` 仅保存在 `ServerSecretStore`，绝不出现在 `/api/remote/control` 响应 JSON、`plugins.yml` 或配对链接中。
  - 客户端 E2EE/PoP 会话密钥经 `ElectronSafeStorage` 加密后原子写入 `<stateDir>/relay-connections.json`；若系统不支持加密存储，则自动退化为仅内存会话，绝不落盘明文。
  - 持久化完成及重启恢复时，通过 `replaceSession()` 将运行时 `CryptoKey` 重新导入为 `extractable: false`。
- **来源与 URL 校验**：
  - 宿主 Relay 地址仅允许 `wss:`（或回环 `ws:`），路径限定 `/` 或 `/v1/host/connect`，拒绝携带账号密码、查询参数或片段。
  - 客户端配对链接仅允许 `https:`（或回环 `http:`），拒绝内嵌凭据，严格校验 `routeToken` 与字段长度。
- **权限与出站控制**：
  - 宿主连接 Relay 仍受 `egress-guard` 出站策略审查；远程 `thread.create` 与 `message.send` 强制受 `DispatchModeLimit` 约束（`approval-required` / `default`），远端无法越权提权。

---

## 6. 后续彻底退役旧 `infra/relay` 的收尾步骤

待现有已配对用户迁移完成、在后续独立 PR 中退役旧云端 Relay 时：

1. 将 `apps/server/src/server.ts` 与 `apps/server/src/ws.ts` 中指向 `./cloud/{pinnedRuntime,updateHandoff,selfUpdate,serviceLauncherClient,npmRelease}.ts` 的导入改为 `./service/...`。
2. 删除 `apps/server/src/cloud/` 中的 5 个重导出垫片、清理旧 `CloudLink.ts` 与旧云端连接路由/界面，并移除 `infra/relay/`。
