# CoByte 首期立项、实机验收与工程避坑归档（2026-11-26 ~ 2026-11-30）

> 本文档收拢 CoByte 首期从可行性分析、内核落地到桌面端实机验收（共 63 轮会话）中**尚未覆盖于 `01`–`12` 架构文档或仅散落于历史对话的关键工程决策、实机审计证据、iOS 过渡预检基线、实测发现的既有缺陷与 Windows 运维避坑指南**。
>
> - **仓内外档案边界**：仓库外的本地归档目录（`CoByte/`）保留首期早期（R01–R12）的无损对话原文、4 轮 Fable 5.2 原始评审记录与离线图文参考；本仓库 `docs/cobyte/` 仅保留脱敏、零密钥、零遥测的长期工程真源。
> - **状态真源**：当前分支进度、发布包台账与 OpenSpec 活动状态以 [DEVELOPMENT_STATUS.md](./DEVELOPMENT_STATUS.md) 为准。

---

## 一、关键产品与工程决策补录

以下决策在首期迭代中形成共识并已指导代码落地，集中留档以避免后续会话重复讨论或误偏：

| 主题                                              | 最终决策与落地依据                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **微内核 + 薄接缝演进策略**                       | 不对上游 140 万行代码做推倒重写，而是采用 **Additive Thin-Seam（增量薄接缝）**：上游主体保持同构保护区，仅在 [seam-ledger.json](../../seam-ledger.json) 注册的 14 处缝隙中接入 `@cobyte/plugin-kernel`、`@cobyte/plugin-sdk` 与 `@cobyte/plugin-ui-renderer`，80% 差异化功能下沉到可热更插件层。                                                                                                                                                                                      |
| **上游同步双模式（`cherry-pick` + `idea-sync`）** | 除对无冲突底层修复直接 `cherry-pick` 外，将 **`idea-sync`（只吸收思路、由 AI 按 CoByte 架构原生重写）** 确立为一等公民同步模式，不因迎合上游合并路径而束缚 CoByte 独立架构演进（详见 [05-upstream-radar-workflow.md](./05-upstream-radar-workflow.md)）。                                                                                                                                                                                                                             |
| **AI 自我控制面三合一闭环**                       | 确立「声明式配置真源（`~/.cobyte/userdata/plugins.yml`）+ 文件监听实时热更 + 经 `mcp-dynamic-bridge` 延迟发现的 9 个内置 `cobyte_*` MCP 工具」三合一架构；高风险变更（防火墙、高风险设置、Provider、数据导入、存储/数据库清理、隧道与终端）严格限定**仅本机活跃主会话可发起**并强制人工审批与哈希链审计。                                                                                                                                                                             |
| **Bot 通道零封号与默认关闭治理**                  | 鉴于个人 QQ 非官方协议（`NapCatQQ` / OneBot v11）存在封号风控，产品方向切换为 **5 大零封号官方 IM 通道**（QQ 官方 v2、飞书/Lark、钉钉、Telegram、企业微信），同时将全部 6 个通道插件设为**默认关闭**；保留 `community.napcat-qq` 作为可选社区插件，豁免真机登录、以本地回环 OneBot v11 全链路自动化测试完成验收并归档。                                                                                                                                                               |
| **品牌演进与移动端过渡策略**                      | 首期以 **`CoByte`**（`cobyte.didyou.eat`）独立隔离并完成桌面版落地；远期更名 **`CoByte`**（[11-cobyte-rebrand-plan.md](./11-cobyte-rebrand-plan.md)）与极轻远程客户端/零知识中转架构（[10-remote-client-and-relay-architecture.md](./10-remote-client-and-relay-architecture.md)、[12-pc-and-mobile-joint-integration-plan.md](./12-pc-and-mobile-joint-integration-plan.md)）均**规划定稿、暂不开工**。过渡期对现有 `apps/mobile/` 保持零侵入，直至新版远程端通过四维真机退役 Gate。 |
| **T3 / T3 Plus 数据隔离语义**                     | `~/.cobyte/` 与 `~/.cobyte/`、`~/.cobyte/` 完全隔离；`builtin.legacy-importer` 严格执行**只读扫描 + 快照复制**（不写源目录、不做后台双向实时同步），重复拉取新会话时按需勾选增量类别即可。                                                                                                                                                                                                                                                                                            |

---

## 二、桌面端实机全链路验收与配置还原审计记录（2026-11-29 ~ 2026-11-30）

### 2.1 实机运行环境

- **安装形态**：Windows x64 自定义目录安装 `D:\AI Program Files\CoByte\CoByte.exe`
- **隔离数据目录**：`~/.cobyte/userdata/`（`plugins.yml`、`settings.json`、`legacy-import-receipt.json`、`logs/control-plane-audit.jsonl`）
- **前置实机验收**：首次空工作区自动弹出迁移向导 → 一键只读导入 CoByte 双库（`statev2.sqlite` + `usage-estimates.sqlite`）、设置/快捷键/附件/密钥与 Antigravity ACP（`acpRuntime`）→ 自动重启复核通过。

### 2.2 AI 控制面 9 工具活体实测矩阵

| 类别                             | 实测工具与操作                                                                                                                                                                                                          | 实测结论                                                                                                                                                                                                                                                                                |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **配置与能力只读探测**           | `cobyte_config_read`、`cobyte_capabilities_catalog`、`cobyte_settings_control(read)`、`cobyte_system_control(status)`                                                                                                   | 准确返回 10 个内置插件（6 通道默认关闭）、脱敏宿主设置与全部 AI 控制域风险分层，无明文密钥泄露。                                                                                                                                                                                        |
| **防火墙与导入动作**             | `cobyte_plugin_action(egress_proof / egress_audit / legacy_scan / invoke)`                                                                                                                                              | 双段 `EgressProof`、审计读取、`~/.cobyte` 只读扫描与非特权 RPC 调用均实机通过。                                                                                                                                                                                                         |
| **低风险实时热更**               | `cobyte_plugin_config_patch`（`builtin.token-optimizer`）、`cobyte_plugin_set_enabled`（`builtin.legacy-importer`）、`cobyte_settings_control(patch_settings)`（`sidebarAutoSettleAfterDays`）、`cobyte_plugins_reload` | 立即写入并触发磁盘热更，审计日志连续记账，随后均已恢复原值（`seq 1..11`）。                                                                                                                                                                                                             |
| **实时 UI 控制总线**             | `cobyte_ui_control`（`notify`、`open_dock_panel`、`close_dock_panel`、`open_control_center`、`close_control_center`）                                                                                                   | 桌面端实时响应通知横幅、右侧 Dock 面板与 Control Center 弹窗开关（`seq 6, 14–15, 21–23, 26, 31, 36–37, 42–43, 48–49`）。注：`open_dock_panel` 严格校验冻结 12 原语 `{ t, p, c }` 结构（见 [protocol.ts](../../packages/plugin-ui-renderer/src/protocol.ts)），非 `{ type, children }`。 |
| **高风险人工审批与防篡改哈希链** | `builtin.egress-guard` 回环白名单变更 + `host.settings` 高风险项 `enableProviderUpdateChecks`                                                                                                                           | 均被拦截返回 `approval_required` 并写入统一审批队列；批准后原子生效并落盘哈希链审计日志。                                                                                                                                                                                               |

### 2.3 高风险审批测试、TTL 超期保护与还原闭环（`control-plane-audit.jsonl` `seq 1..54`）

1. **测试期高风险审批通过（2026-11-29，`seq 12..20`）**：
   - `f73e1264-b2c9-403c-ab69-89c82cbcc321`（`builtin.egress-guard`）：测试向 `allowLoopbackHosts` 追加 `"127.0.0.2"`，经 Control Center 人工批准生效并热重载（`seq 18–20`）。
   - `28537af1-cd38-410b-a66a-4a0a5c29a51b`（`host.settings`）：测试将 `enableProviderUpdateChecks` 由 `true` 改为 `false`，经人工批准原子生效（`seq 16–17`）。
2. **10 分钟审批 TTL 自动失效保护实测（2026-11-29，`seq 24..45`）**：
   - 发起还原审批后若超出 10 分钟未操作，服务端自动标记 `status: "expired"`（`resolutionNote: "Expired before human review."`）并写入 `approval_expired` 审计事件（`seq 27–28, 32–33, 38–39, 44–45`），配置保持原状不会静默应用。
3. **测试配置最终还原核验（2026-11-30 `05:39:51–05:39:54 +08:00`，`seq 46..54`）**：
   - `83dae3da-c090-45c5-9f84-c0304a58e056`（`host.settings`）：人工批准生效（`seq 50–51`），`cobyte_settings_control(read)` 实核 `enableProviderUpdateChecks === true`。
   - `7b22c3ab-c33f-4077-9fba-84b1ca439499`（`builtin.egress-guard`）：人工批准并触发 `reload_from_disk`（`seq 52–54`），`cobyte_config_read` 实核 `allowLoopbackHosts === ["127.0.0.1", "localhost", "::1"]`（测试项 `127.0.0.2` 已彻底清除）。

---

## 三、T3 / T3 Plus 迁移实机演进记录（`cobyte.3` → `cobyte.4`）

`v0.1.0-cobyte.3` 首次在 Windows 真机导入 `~/.cobyte` 时暴露了 4 个真实体验与平台问题，均已在提交 `0f01eee544` 闭环修复并通过 `cobyte.4` 实机复核：

1. **`usage-estimates.sqlite` Windows 文件锁冲突**：原导入器仅对 `statev2.sqlite` 做了 `.pending-import` 启动前安全切换，直写 `usage-estimates.sqlite` 在 Windows 运行期会撞锁；现已统一为双库 `.pending-import` 延迟安全切换。
2. **Antigravity ACP 二进制目录缺失与防符号链接约束**：[AntigravityInstallation.ts](../../apps/server/src/provider/AntigravityInstallation.ts) L304–L313 明确禁止符号链接，且内部无 `.t3-plus` 硬编码路径；现已在 `LegacyWorkspaceImporter` 新增 `acpRuntime` 类别，采用只读实体复制迁移 `~/.cobyte/tools/antigravity-acp/`。
3. **导入后缺少一键重启闭环**：新增桌面端 `desktop:relaunch-app` IPC 与共用 `LegacyMigrationPanel` / 首次空工作区自动弹窗 `LegacyMigrationStartupPrompt`，一键完成双库与 ACP 迁移并重启生效。
4. **NSIS 静默覆盖至默认目录**：原 `scripts/build-desktop-artifact.ts` 沿用上游 `oneClick` 静默装入 `%LOCALAPPDATA%\Programs\cobyte-plus`；已修正为 `oneClick: false`、`allowToChangeInstallationDirectory: true` 且默认目录名改为 `cobyte`，支持自由选择安装路径（如 `D:\AI Program Files\CoByte`）。

---

## 四、iOS 过渡期复刻出包预检基线（2026-11-27）

在远期 `CoByte` 远程客户端（`10` / `12` 规划）动工前，CoByte 对 `apps/mobile/` 保持零侵入，可直接沿用现有 iOS App 身份进行云 Mac 归档与 TestFlight 分发：

- **冻结预检基线**：`main` 提交 `182c52cf16`（与 `cobyte-plus/develop` `534f28eb75` 在 `apps/mobile/` 与 `packages/client-runtime/` 保持 **0 行差异**）。
- **身份配置真源**：原样保留 [apps/mobile/ios-release.json](../../apps/mobile/ios-release.json) 与 [apps/mobile/app.config.ts](../../apps/mobile/app.config.ts)，可直接覆盖现有 TestFlight 组。
- **双端互通性**：该基线产物可同时无缝连接家里的 CoByte 宿主与 CoByte 宿主（CoByte 仅在 `packages/contracts` 增量追加可选插件 RPC，向后兼容）。
- **本机自动化预检结果（PASS）**：
  - `apps/mobile` `effect-tsgo` 类型检查：0 error；
  - 单元测试：`app.config.test.ts`（6/6）、`dependency-graph.test.ts`（2/2）、`reactCompilerCoverage.test.ts`（1,184/1,184）全部通过；
  - `apps/mobile` `i18n:check`：0 缺漏；
  - 生产 JS Bundle 预编译：`APP_VARIANT=production npx expo export --platform ios` Hermes 打包零报错通过。

---

## 五、实机走查发现的既有缺陷与待修复清单（Known Issues）

以下 3 项为 2026-11-29 ~ 2026-11-30 桌面端实机走查中定位到的真实缺陷或体验痛点（暂未改源码，留待下一轮小修统一处理）：

1. **QQ Official 本地探测始终误报 DeskCourier 正在运行（UI 误报）**
   - **定位**：[QqOfficialChannelService.ts](../../apps/server/src/plugins/channels/QqOfficialChannelService.ts) L444–L445 始终在探测结果中返回静态防冲突提醒字符串 `CONFLICT_WARNING`；但前端 [BotChannelSetupCard.tsx](../../apps/web/src/components/plugin/BotChannelSetupCard.tsx) L745–L755 忽略了后端实际文案，只要 `localDetection.conflictWarning` 非空即硬编码渲染 `"DeskCourier appears to be running..."`。
   - **影响**：即使本机未运行 DeskCourier，界面仍显示正在运行的警告；实际并不阻塞导入。
   - **建议修复**：后端区分真实进程探测与静态提示字段，或前端改为渲染准确的非误导性防双登提醒。

2. **独立安装包形态下 QQ Official 自动探测默认路径未命中**
   - **定位**：[QqOfficialChannelService.ts](../../apps/server/src/plugins/channels/QqOfficialChannelService.ts) L320–L326 仅探测 `COBYTE_QQ_LOCAL_CONFIG_DIR`、`process.cwd()/../DeskCourier/.local` 与 `../../DeskCourier/.local`。
   - **影响**：当 CoByte 通过安装包运行于 `D:\AI Program Files\CoByte\` 时，`process.cwd()` 不在项目父目录内，自动探测返回未命中；用户须在输入框手动填写目录路径（如 `D:\Project\AgentLearn\DeskCourier\.local`，**不可包含文件名**）或配置环境变量。
   - **建议修复**：前端输入框增加「选择目录」按钮及「填目录路径、勿带文件名」占位说明，并可选探测已知工作区根目录。

3. **Control Center 高风险审批面板缺少实时推送刷新与 10 分钟 TTL 倒计时**
   - **现象**：2026-11-29 ~ 2026-11-30 实机审批还原期间，若 Control Center → Plugins 面板在发起审批前已打开，或用户在 10 分钟 TTL 到期后才查看，待审卡片不会主动提示已过期，且需要关闭重开或手动刷新才能看到新发起的审批单。
   - **建议修复**：订阅审批创建/变更事件实现面板自动刷新，并在审批卡片显示剩余有效期倒计时与过期记录可见区。

---

## 六、Windows 构建、打包与干净重装运维避坑清单

1. **`@electron/asar` 含点目录与祖先 `node_modules` 隔离校验**：
   - 当打包会话的 `TEMP`/`TMP` 落在含点目录（例如 `~/.cobyte/...`）下时，`@electron/asar` 的原生二进制解包通配符会匹配失败；同时若暂存路径存在祖先 `node_modules`，自包含隔离校验也会报错。
   - **做法**：打包前将 `TEMP`/`TMP` 指向无点号短路径且无祖先 `node_modules` 的目录（如 `D:\cobyte-build-tmp`）。
2. **Windows Defender（`MsMpEng`）锁死 `afterSign` V8 字节码缓存预热**：
   - 构建期 `afterSign` 会在暂存目录拉起未签名 `CoByte.exe` 预热 V8 字节码缓存，Windows Defender 实时扫描可能锁死退出句柄导致打包卡死。
   - **做法**：若复现卡死，设置 `$env:COBYTE_DESKTOP_UNTRUSTED_BUNDLE = "true"`（仅跳过构建期缓存预热，完整保留 109 文件 / 27 原生依赖校验；应用首次启动会自动生成缓存）。
3. **Windows PowerShell pre-commit `vp` 与打包 `pnpm` PATH**：
   - `.vite-hooks/pre-commit` 会执行 `vp staged`；未全局暴露 `vp` 的 PowerShell 会话需先将 `<repo>\node_modules\.bin` 前置进 `$env:PATH`。
   - 打包 staging 阶段若找不到全局 `pnpm`，可注入 Vite+ 托管的 `pnpm` 路径，或使用短路径 `corepack pnpm` shim（详见 [AGENTS.md](../../AGENTS.md) 第 6 节）。
4. **桌面端干净卸载重装核查清单（零影响 CoByte / CoByte）**：
   - 完整重装测试新版本时，仅清理 CoByte 自有位置：旧安装目录（如早期 `%LOCALAPPDATA%\Programs\cobyte-plus` 或自定义目录）、对应注册表卸载项、桌面/开始菜单快捷方式、`~/.cobyte` 与 `%APPDATA%\cobyte`；严禁触碰 `~/.cobyte`、`~/.cobyte` 或原有 CoByte 安装目录。
5. **实时 Dock 面板 `JsonNode` 协议格式**：
   - 调用 `cobyte_ui_control({ action: "open_dock_panel", pluginId, node })` 时，`node` 必须使用冻结的 12 原语紧凑结构 `{ t, p, c }`（定义于 [packages/plugin-ui-renderer/src/protocol.ts](../../packages/plugin-ui-renderer/src/protocol.ts)），传入 `{ type, children }` 会被 Schema 校验拒绝。
