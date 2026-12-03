# 合入与工程交接说明 — 上游 T3 遗留模块瘦身与归档（`chore/prune-t3-legacy`）

> 英文主文档（遵循仓库 English-First 规范）：[t3-legacy-pruning-handoff.md](./t3-legacy-pruning-handoff.md)

## 1. 分支与改动总览

- **云端来源分支**：`origin/chore/prune-t3-legacy`（基于 `develop` 的 `e34de73` 切出）
- **目标合入分支**：`develop`（严禁直接合入 `main`）
- **提交组织方式**：18 个独立通过门禁的原子化代码提交（`e13679a` .. `ec8e541`）+ 本交接说明文档提交
- **代码净减规模**：`1,235 files changed, 4,658 insertions(+), 155,046 deletions(-)`（**净精简 150,388 行**遗留代码）
- **与当前 `develop`（`e34de73`）预合并检查**：**0 冲突**（`git merge-tree --write-tree develop origin/chore/prune-t3-legacy` 只读预合并完全干净）
- **14 个核心微内核接缝（`seam-ledger.json`）**：**全部通过**（`node scripts/check-seams.ts --base develop` 校验 616 个变更文件 0 违规）
- **零遥测门禁（Zero-Telemetry Gate）**：**通过**（`node scripts/check-zero-telemetry.ts` 0 违规）
- **SQLite 数据库兼容性**：`apps/server/src/persistence/Migrations/*` **零删改**，现有用户库 `statev2.sqlite` 可无缝启动与升级

---

## 2. 开发原因（为什么要做本次大规模裁剪）

1. **落地 CoByte 模块化核心与分发策略（[文档 14](./14-modular-core-and-plugin-distribution-policy.zh-CN.md)）**：
   - 按照 `安全性 > 性能与空间 > 易用性 > 便利性 > 美观性` 的产品优先级，CoByte 核心宿主聚焦于 **4 个一等内置 Provider**（`Codex`、`Claude Agent`、`Antigravity`、`ACP Registry`）与 **14 接缝插件微内核**。
   - 仓库中残留的约 15 万行上游 `t3code` 历史功能显著增加了攻击面、服务端冷启动模块加载耗时、Electron 安装包体积、`effect-tsgo` 类型检查与 `knip` 扫描开销，以及日常维护的心智负担。
2. **彻底剥离上游商业 SaaS、企业级管控（MDM）与外部 CLI 强耦合**：
   - 上游遗留的 T3 Cloud/Connect 云端桩代码、Guest Sharing 访客分享、Official Feedback Report 官方反馈上报、T3 Triage、Enterprise MDM 企业托管策略、1Password 外部密钥库 CLI 调用、以及 OpenVSX 主题市场抓取，均依赖外部商业服务或偏离 CoByte 本地优先与零遥测原则。
3. **剥离重型非核心语音栈与非核心 Provider 运行时依赖**：
   - 下线重型本地/服务端语音识别与后处理栈（`@handy-computer/models`、`native/apple-speech`、`plugin-speech-native`），并将 7 个非核心 Provider 包（`fx`、`kiro`、`grok`、`muse`、`pi`、`opencode`、`cursor` 及 `@cursor/sdk`、`@opencode-ai/sdk`）移出主工作区，显著简化服务端打包、原生二进制校验与 CI 测试负担。

---

## 3. 核心开发选择与架构取舍（为什么这样改）

### 3.1 「归档保留（`archive/`）」与「彻底移除（`git rm`）」双轨策略

- **采用 `git mv` 归档至 `archive/`（100% 保留 Git 历史与完整源码，供日后拆分为独立插件或移动端参考）**：
  - `archive/devices-settings/`：旧版 Devices 移动设备宿主设置页（`EasDeviceHost` / `SimlockDeviceHost` 面板）。
  - `archive/providers/provider-{fx,kiro,grok,muse,pi,opencode,cursor}`：7 个非核心 Provider 完整源码包。
  - 在 Batch 0（`e13679a`）中统一将 `archive/**` 从 `pnpm-workspace.yaml`、`vite.config.ts`（fmt/lint/test）、`tsconfig`、`knip` 及桌面端打包卫生检查中排除，做到**源码可查、零构建成本、零打包含量**。
- **采用 `git rm` 直接移除（需要时仍可从 Git 历史追溯）**：
  - 纯上游耦合或冗余功能：T3 Triage、Feedback Report、T3 Workflow Forge、独立 `/usage` 离线配额估算页、服务端 OTLP 遥测桩、Enterprise MDM 托管策略、Guest Sharing、遗留 Cloud/Connect 路由、Voice/Speech 全栈、1Password 外部密钥包与设置页、以及 Web 端遗留杂项组件。

### 3.2 外科手术式解耦 —— 严守 CoByte 自研与核心能力边界

每一批次在裁剪前均逐项核对调用链，确保 CoByte 全部能力完整保留：

| 领域                   | 本次移除 / 归档（上游 T3 遗留）                                                                                                                                                          | 完整保留（CoByte 核心能力）                                                                                                                                                                              |
| :--------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Provider 体系**      | 归档 `fx`/`kiro`/`grok`/`muse`/`pi`/`opencode`/`cursor`；移除 `scripts/build-provider-plugins.mjs` 与 `binMain.ts` 中的 `__cursor-sdk-worker`                                            | `apps/server/src/provider/builtInDrivers.ts` 中的 `Codex`、`Claude`、`Antigravity`、`ACP Registry` 四大核心驱动，以及动态插件驱动注册机制（`ProviderPluginDrivers.ts`）                                  |
| **工作流（Workflow）** | T3 Workflow Forge（`WorkflowService`、CLI、MCP 工具集、`/workflows` 页面）                                                                                                               | Claude 原生子代理/工作流控制（`cobyte_workflow_stop` MCP）与 GitHub Actions `WorkflowRun` CI 状态展示                                                                                                    |
| **用量统计与限额**     | 独立 `/usage` 仪表盘路由、图表与离线配额估算 UI                                                                                                                                          | `UsageService` 后端（支撑单会话成本卡片 `TaskAccountingCard`）、`UsageLimitSources`（`cliproxyApi`）、Codex Extra Credits、内联限额窗口/重置提示与限额重置自动恢复                                       |
| **遥测与监控**         | 服务端 T3 遥测桩代码与 OTLP 导出设置 UI                                                                                                                                                  | 桌面端本地 CPU/内存资源监控 IPC（`apps/desktop/src/telemetry/` + `cobyte-resource-monitor`）                                                                                                             |
| **远程连接与中继**     | 遗留 T3 Cloud/Connect SaaS 兼容桩与废弃路由                                                                                                                                              | `cloudflared` 隧道、`RelayClient`、DPoP 设备配对（`pair.tsx`、`connect-agent.tsx`）与 CoByte 自建 `plugin-remote-gateway`                                                                                |
| **密钥与凭据管理**     | `secret-provider-onepassword`、`secret-provider-definitions`、`SecretCheck` 服务及 `/settings/secrets` 页面                                                                              | `// cobyte-seam:secret-ns-broker` 接缝、`@cobyte/secret-provider-core`、`SecretResolver.ts`（`drivers: []` 保留扩展槽）、本地 `ServerSecretStore` 与 `request_secret` 私密输入卡片                       |
| **本地会话历史扫描**   | `@cobyte/provider-pi` 工作区包依赖                                                                                                                                                       | 在 `apps/server/src/project/AgentSessionScanner.ts` 内联 10 行 `piHome` / `resolvePiSessionsDir` 路径解析函数，零外部依赖保留 `.pi` 历史会话导入                                                         |
| **延后提醒与主题系统** | `CustomSnoozeDialog`（及 `@daypicker/react`、`ui/calendar.tsx`）、`SnoozePresetsSettings`、`openVsxThemes`、`vscodeThemeImport`（`jsonc-parser`）、`ThemeImportDialog`、`ThemeCssEditor` | 65 行轻量 `Sidebar.snooze.ts` 默认预设与 `cobyte_thread_organize(action:"snooze")` MCP；内置明暗主题、自定义调色板编辑器（编辑时保留已有 `css` 字段透传）与 `cobyte_theme_read` / `cobyte_theme_set` MCP |
| **聊天与工作台体验**   | `GitHubStarPrompt`（`canvas-confetti`）、`DevReplayHost`、`HistorySwipeNavigation`、`SavedViewsMenu`（及 Issue/PR 保存视图）                                                             | `NextPromptSuggestion`（下一条提示词建议）、`SnapShot` 截图流、AI Review 模型绑定与协调器角色模板                                                                                                        |

### 3.3 保持数据库迁移、签名注册表与核心接缝零破坏

- **SQLite 历史迁移零改动**：保留全部 `Migrations/*` 脚本不动，避免任何老版本本地数据库升级校验失败。
- **插件签名注册表保持验签有效**：未手改带 Ed25519 签名的 `apps/desktop/bundled-plugins/registry.json`（手工改 JSON 会导致离线验签失败），留待下次执行 `vp run dist:plugins:sign` 发版流程时正规重签。
- **接缝合规标注**：对共享宿主文件（如 `ws.ts`、`server.ts`、`rpc.ts`、`SecretResolver.ts`、`SettingsSidebarNav.tsx`）中因移除遗留模块产生的删减行，统一标注 `// cobyte-idea-sync:prune-t3-legacy`，在不放宽 14 个核心接缝防线的前提下通过 `check-seams.ts` 审查。
- **按 Windows 命令长度上限拆分批次**：由于 `vp staged` 在 Windows 下通过 `cmd.exe`（8191 字符上限）传递暂存文件列表，将整体工作精细拆分为 18 个小步快跑的原子提交，每批独立通过 `vp fmt`、`vp lint` 与 `knip:check`。

---

## 4. 逐批次修改原因与 Commit 台账（共 18 个代码提交）

| 批次            | Commit    | 变更规模                     | 修改内容与原因                                                                                                                                                                                                                                       |
| :-------------- | :-------- | :--------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Batch 0**     | `e13679a` | 工作区与构建配置             | 配置 `archive/**` 在 pnpm workspace、Vite+、lint、tsconfig、knip 与打包检查中的排除规则，确保归档目录零编译/打包开销。                                                                                                                               |
| **Batch 1A+1B** | `fc7a609` | Devices 设置 + Triage        | 将旧版 Devices 设置页移入 `archive/devices-settings/` 留档；移除上游 T3 Triage 全链路代码。                                                                                                                                                          |
| **Batch 1C**    | `6933188` | Feedback Report              | 移除绑定上游官方接口的 Feedback Report 服务、CLI、MCP 工具集与前端弹窗。                                                                                                                                                                             |
| **Batch 2A**    | `faf33d6` | Workflow Forge               | 移除非核心 T3 Workflow Forge 编排引擎、CLI、MCP 与 `/workflows` 页面（保留 Claude 原生 workflow 与 GitHub CI `WorkflowRun`）。                                                                                                                       |
| **Batch 2B**    | `e1f09c6` | `/usage` 独立页              | 移除冗余独立 `/usage` 路由与离线配额估算器，保留单任务 `TaskAccountingCard`、`UsageLimitSources` 与 Codex Extra Credits。                                                                                                                            |
| **Batch 3A**    | `84a996d` | 服务端遥测                   | 移除服务端 T3 遥测桩与 OTLP 导出设置项，彻底落实零遥测原则（保留桌面端本地资源监控 IPC）。                                                                                                                                                           |
| **Batch 3B-1**  | `be50ef5` | MDM CLI 与桌面端             | 移除企业级 MDM 策略 CLI、系统策略模板与 Electron 桌面端策略读取逻辑。                                                                                                                                                                                |
| **Batch 3B-2**  | `2664591` | ManagedPolicy 核心           | 移除剩余 `ManagedPolicy` 契约、服务端策略拦截层与前端提示横幅。                                                                                                                                                                                      |
| **Batch 4A**    | `031757a` | 97 文件（`+82 / -7,708`）    | 移除依赖云端转发的 Guest Sharing 访客分享子系统（契约、服务端鉴权、Web 弹窗）。                                                                                                                                                                      |
| **Batch 4B**    | `062b00b` | 72 文件（`+86 / -1,929`）    | 清理残余 T3 Cloud/Connect 桩代码与废弃路由，保留 `cloudflared`、`RelayClient`、DPoP 配对与 `plugin-remote-gateway`。                                                                                                                                 |
| **Batch 5A-1**  | `844e6ee` | 111 文件（`+166 / -19,112`） | 移除客户端/桌面端语音输入 UI、`voice-input`、`AppleSpeech`/`ElectronAudio` IPC 与 `native/apple-speech`。                                                                                                                                            |
| **Batch 5A-2**  | `cb8ffe2` | 107 文件（`+43 / -12,169`）  | 移除服务端语音识别引擎、HTTP/流式端点、转写后处理、语音契约、`@handy-computer/models` 与 `plugin-speech-native`。                                                                                                                                    |
| **Batch 5B**    | `afe8ca0` | 70 文件（`+182 / -3,008`）   | 移除 1Password 外部密钥提供方包、`SecretCheck` 及 `/settings/secrets` 页面，完整保留 `secret-ns-broker` 接缝、`ServerSecretStore` 与 `request_secret`。                                                                                              |
| **Batch 6A**    | `15c63a9` | 177 文件（`+34 / -13,603`）  | 归档 `provider-fx`、`provider-kiro`、`provider-grok` 至 `archive/providers/`，解耦调用方并清理专属回放夹具。                                                                                                                                         |
| **Batch 6B**    | `979c320` | 118 文件（`+141 / -5,171`）  | 归档 `provider-muse`、`provider-pi` 至 `archive/providers/`，在 `AgentSessionScanner.ts` 内联 Pi 目录解析逻辑，清理专属夹具。                                                                                                                        |
| **Batch 6C**    | `cc09471` | 132 文件（`+22 / -14,991`）  | 归档 `provider-opencode` 至 `archive/providers/`，移除 `@opencode-ai/sdk` 依赖及 OpenCode/OpenCode2 专属测试与夹具。                                                                                                                                 |
| **Batch 6D**    | `9a35c13` | 89 文件（`+27 / -3,781`）    | 归档 `provider-cursor` 至 `archive/providers/`，移除 `@cursor/sdk`、`__cursor-sdk-worker` 分支与 `scripts/build-provider-plugins.mjs`。                                                                                                              |
| **Batch 7**     | `ec8e541` | 64 文件（`+85 / -9,498`）    | 清理 `CustomSnoozeDialog`、`SnoozePresetsSettings`、`SavedViewsMenu`、`GitHubStarPrompt`、`DevReplayHost`、`HistorySwipeNavigation`、OpenVSX/VSCode 主题导入、`ThemeCssEditor` 及未用依赖（`@daypicker/react`、`canvas-confetti`、`jsonc-parser`）。 |

---

## 5. 合入 `develop` 操作指南、冲突处理与收尾清单

### 5.1 推荐合入命令

建议使用 `--no-ff` 保留 18 个原子提交（不建议 squash，以便后续 `git bisect` 排查以及 `git log --follow archive/...` 追溯归档包历史）：

```bash
git fetch origin
git checkout develop
git pull --ff-only origin develop
git merge --no-ff origin/chore/prune-t3-legacy

# 同步刷新 pnpm-lock.yaml（清理已从各 package.json 移除的工作区包与第三方依赖）
vp i

# 合入后快速门禁复核
node scripts/check-seams.ts --base origin/develop
node scripts/check-zero-telemetry.ts
node scripts/i18n-check.ts
vp run knip:check
```

### 5.2 若 `develop` 有并行新提交时的潜在冲突处理指南

| 潜在冲突文件                                                                     | 冲突原因                                                                                                                                                   | 推荐处理方式                                                                                                                                |
| :------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------ |
| `apps/web/src/i18n/translations/*.json`                                          | `develop` 新功能新增了翻译词条，本分支删除了废弃模块词条。                                                                                                 | 保留 `develop` 新增词条并剔除本分支删除模块的词条；执行 `vp run --filter ./apps/web i18n:generate` 并跑 `node scripts/i18n-check.ts` 验证。 |
| `apps/web/src/routeTree.gen.ts`                                                  | 本分支删除了 `/workflows`、`/usage`、`/settings/secrets`、`/settings/devices` 等路由。                                                                     | 保留 `develop` 新增路由、移除上述已删路由，运行 `vp run --filter ./apps/web typecheck` 或构建自动重生成。                                   |
| `packages/contracts/src/rpc.ts` 与 `apps/server/src/ws.ts`                       | 本分支清理了已下线模块的 RPC 定义与处理器挂载。                                                                                                            | 保留 `// cobyte-idea-sync:prune-t3-legacy` 注释标记，确保已删除的遗留 RPC 不被误恢复。                                                      |
| `apps/web/src/components/settings/SettingsPanels.tsx` / `SettingsSidebarNav.tsx` | `develop` 可能新增了设置项。                                                                                                                               | 保留 `develop` 新增的 CoByte 设置区块，保持 `Devices`、`Secrets`、`SnoozePresetsRow`、OTLP、MDM 等遗留区块处于移除状态。                    |
| `pnpm-lock.yaml`                                                                 | 本分支从 `package.json` 移除了 `@opencode-ai/sdk`、`@cursor/sdk`、`@handy-computer/models`、`@daypicker/react`、`canvas-confetti`、`jsonc-parser` 等依赖。 | 合入 `develop` 后执行一次 `vp i` 更新并提交 `pnpm-lock.yaml`。                                                                              |

### 5.3 合入后收尾事项（非合入阻塞）

1. **刷新锁文件**：合入 `develop` 后执行 `vp i`，将已移除的依赖从 `pnpm-lock.yaml` 彻底清理。
2. **登记状态台账**：在 [DEVELOPMENT_STATUS.md](./DEVELOPMENT_STATUS.md) 与 [upstream-ledger.jsonl](./upstream-ledger.jsonl) 记录本次 `prune-t3-legacy` 合入 Commit SHA。
3. **下次插件目录重签**：下次执行 `vp run dist:plugins:build && vp run dist:plugins:sign` 发布官方插件目录时，同步更新 `apps/desktop/bundled-plugins/registry.json` 与 `scripts/verify-offline-bundled.mjs` 中的插件列表断言。
4. **验证期间记录到的既有无关测试项**（合入前已存在于 `develop`，源自 Wave-1 Bitbucket/GitCafe 裁剪及 Windows 非管理员符号链接权限）：
   - `apps/server/src/sourceControl/sourceControlHostSecrets.test.ts` 与 `apps/server/src/serverSettings.test.ts` 中的少量 `bitbucket` / `gitcafe` 旧夹具字段；
   - `apps/web/src/hooks/useThreadActionMenu.test.ts` 中本地 `./useThreadActions` mock 缺少 `listMoveThreadInFamilyTargets` 导出。

---

## 6. 本分支已完成并通过的验证记录

在 `ec8e541` 上已完成全套门禁与核心回归套件验证：

- [x] `node scripts/check-seams.ts --base develop` — **通过**（616 个变更文件通过 14 个核心接缝与反向依赖检查）
- [x] `node scripts/check-zero-telemetry.ts` — **通过**（`apps/`、`packages/`、`plugins/`、`scripts/` 0 违规）
- [x] `node scripts/i18n-check.ts` — **通过**（`apps/web` 与 `apps/desktop` 10 语言词条与 `en` 源文案完全一致）
- [x] 7 包全量 `typecheck`（`@cobyte/contracts`、`@cobyte/shared`、`@cobyte/provider-core`、`@cobyte/client-runtime`、`cobyte` 服务端、`@cobyte/web`、`@cobyte/desktop`）— **全部 0 错误通过**
- [x] `vp run knip:check`（未用文件、未用依赖、未用导出）— **3/3 全部通过**
- [x] 全部 18 个提交均通过真实 `vp staged`（`vp fmt` + `vp lint`）钩子 — **0 警告、0 错误**
- [x] **11 组核心回归测试套件（283 passed / 0 failed）**：
  - `apps/server/src/provider/AgentContextBudget.test.ts`（2 passed）
  - `apps/server/src/mcp/McpHttpServer.test.ts`（39 passed）
  - `apps/server/src/plugins.controlPlane.test.ts`（7 passed）
  - `apps/server/src/plugins.fullControl.test.ts`（2 passed）
  - `apps/server/src/ws.test.ts`（38 passed）
  - `apps/server/src/provider/ProviderRegistry.test.ts`（110 passed）
  - `apps/server/src/provider/ProviderInstanceRegistry.test.ts`（31 passed）
  - `apps/server/src/usage/UsageLimitSources.test.ts`（20 passed）
  - `apps/server/src/usage/taskAccounting.test.ts`（5 passed）
  - `apps/web/src/components/threadActionMenu.logic.test.ts`（10 passed）
  - `apps/web/src/themePalette.test.ts`（23 passed）
