# 11 · CoByte 品牌更名与全量去 T3 化归档方案

> **当前状态**：`ARCHIVED / PENDING EXECUTION`（已完成品牌定案、域名/仓库/撞车实测与全仓影响面盘点，**仅归档留存，暂不执行任何代码或图标改动**）  
> **归档日期**：2026-11-29  
> **决策结论**：项目正式更名为 **`CoByte`**（取代原名 `CoByte`），官网正式主站切至 **`https://cobyte.didyou.eat`**（保留 `https://cobyte.didyou.eat` 301 自动跳转），仓库沿用个人仓库 **`kaku1210/CoByte`**；实施时将仓库内所有 `CoByte` 与 `CoByte` 相关标识、包名及全套图标统一切换为 `CoByte`，仅豁免 `openspec/` 历史变更记录。

---

## 一、品牌定案：`CoByte`

### 1. 更名动因

- 原名 `CoByte` 在实际使用中存在明显记忆与认知摩擦：
  - 拼写与发音易串台（`Byte` ↔ `Bite`，`Dock` ↔ `Docker / Deck / Dash / Desk`，连读爆破音拗口，作者本人亦容易误拼为 `bytedosh`）；
  - 路人第一眼易联想到“字节跳动”或“Docker 容器工具”，无法直观感受到 **AI 编程 / 多 Agent 协同工作台** 定位。
- 新名 **`CoByte`**（6 字母，读音“科·拜特”）：
  - **`Co-`**：自然触发 **Collaborative（多 Agent 协同）/ Copilot（AI 结对）/ Code（代码）** 三重联想；
  - **`Byte`**：清晰锚定软件工程与代码领域，且把视觉重心前移到 `Co-`，显著弱化“字节跳动 / Docker”误解；
  - 形态上是浑然天成的 6 字母单一体品牌词，对标 `Cursor` / `Cline` / `Codex` / `Paradev` 的现代软件气质，易读、易记、防拼错。

### 2. 全网查重与资产可用性实测（2026-11-29）

| 检查项                                                         | 实测结果               | 备注                                                                                            |
| -------------------------------------------------------------- | ---------------------- | ----------------------------------------------------------------------------------------------- |
| **公网开发工具 / IDE / CLI / PyPI / Homebrew**                 | ✅ **0 撞车**          | 无主流或已知同名开源/商业开发工具（仅存在少数无关软件外包小站如 `cobyte01.com`、`cobyte.fi`）   |
| **GitHub 同名仓库（`cobyte in:name`）**                        | ✅ **0 AI 编程竞品**   | 全站仅 23 个仓库，最高仅 1★（物联网/扫雷等小项目）                                              |
| **npm 裸包 `cobyte`**                                          | ✅ **空闲（404）**     | 建议正式启用前尽早占位，支持 `npx cobyte`                                                       |
| **npm 关联包 `cobyte-cli` / `cobyte-code` / `cobyte-desktop`** | ✅ **全部空闲（404）** | —                                                                                               |
| **npm Scope `@cobyte/*`**                                      | ✅ **0 公开包**        | 私有 Org 占用需登录 npm 官网建 Org 实测                                                         |
| **GitHub `github.com/cobyte`**                                 | ❌ 已占用              | 2017 年个人号（12 个公开仓库）                                                                  |
| **GitHub 备选组织名**                                          | ✅ **全部空闲（404）** | `cobyte-dev`、`cobyte-ai`、`cobyte-app`、`cobyte-hq`、`getcobyte`、`cobyte-labs`、`cobyte-code` |

---

## 二、核心品牌资产与基础设施约定

| 资产项                       | 目标配置                                                                                           | 说明                                                                                                              |
| ---------------------------- | -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| **产品显示名**               | `CoByte`                                                                                           | 英文副标题参考：_CoByte — Open, zero-telemetry, multi-agent AI coding workspace_                                  |
| **正式主站域名**             | `https://cobyte.didyou.eat`                                                                        | 正式官网、下载页、文档站与客户端外链统一指向此域名                                                                |
| **旧域名兼容**               | `https://cobyte.didyou.eat` → **301 跳转至** `https://cobyte.didyou.eat`                           | 保留原 _bite, did you eat?_ 谐音彩蛋及历史外链兼容，不丢流量                                                      |
| **GitHub 仓库归属**          | `kaku1210/CoByte`（个人仓库）                                                                      | 先在个人账号下改名推进；未来若需多仓库/团队化，GitHub 支持一键 Transfer 到组织并自动保留旧 URL 重定向与全部 Stars |
| **npm 裸包 / CLI**           | `cobyte`（`npx cobyte`）                                                                           | 与 `@cobyte/*` 内部/SDK Scope 配套                                                                                |
| **本地运行时数据目录**       | `~/.cobyte/`                                                                                       | 取代 `~/.cobyte/`，与 `~/.cobyte/`、`~/.cobyte/` 严格隔离                                                         |
| **主目录环境变量**           | `COBYTE_HOME`                                                                                      | 取代 `COBYTE_HOME`                                                                                                |
| **自定义协议头**             | `cobyte://`                                                                                        | 取代 `cobyte://` 与 `cobyte://`                                                                                   |
| **Windows 应用标识 / AUMID** | `dev.cobyte.desktop`（开发态 `dev.cobyte.desktop.dev`）                                            | 取代 `dev.cobyte.desktop`                                                                                         |
| **插件清单文件名**           | `cobyte-plugin.json`                                                                               | 取代 `cobyte-plugin.json`                                                                                         |
| **工作区配方文件**           | `.cobyte/cobyte.recipe.yaml`                                                                       | 取代 `.cobyte/cobyte.recipe.yaml`                                                                                 |
| **MCP 内置控制面工具前缀**   | `cobyte_*`（目录 `apps/server/src/mcp/toolkits/cobyteControl/`）                                   | 取代 `cobyte_*` 与 `cobyteControl/`                                                                               |
| **缝隙校验标记**             | `cobyte-seam:<id>` / `end-cobyte-seam:<id>` / `cobyte-seam-import:<id>` / `cobyte-idea-sync:<ref>` | 同步更新 `scripts/check-seams.ts` 与测试                                                                          |

---

## 三、仓库归属对比记录（个人仓库 vs GitHub 组织）

当前决定**继续使用个人仓库 `kaku1210/CoByte`**，将两种模式的核心差异归档如下，供未来阶段升级时参考：

| 对比维度                 | 个人仓库（`kaku1210/CoByte`）                                                                                                                                                                                                                                              | 新建 GitHub 组织（如 `cobyte-dev/cobyte`）                                                    |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| **初期维护成本**         | **最低**：直接改名现有 `kaku1210/CoByte`，免去重新配置仓库权限、Secrets、CI/Release 流程与多账号切换                                                                                                                                                                       | 略高：需新建组织、设置头像简介、转移仓库并检查 Actions Secrets / 包发布权限                   |
| **个人品牌积累**         | Stars、动态与开源背书直接沉淀到个人主页，适合独立开发者早期冷启动与口碑传播                                                                                                                                                                                                | 品牌归属组织，项目看起来更像“独立开源团队/中立社区”，不易让人感觉是个人临时玩具               |
| **多仓库扩展性**         | 后续若拆出 `cobyte-relay`、`cobyte-plugins`、`cobyte-website`、`homebrew-cobyte` 等配套仓库，个人主页会略显杂乱                                                                                                                                                            | 天然适合放一整个生态家族仓库（`cobyte`、`plugins`、`relay`、`docs`），且可统一发包/授权协作者 |
| **包名/域名观感**        | `github.com/kaku1210/CoByte` 偏个人极客作品                                                                                                                                                                                                                                | `github.com/cobyte-dev/cobyte` 或 `github.com/cobyte-ai/cobyte` 偏正式产品与商业/社区级项目   |
| **演进成本（关键结论）** | **高度可逆**：现在先用 `kaku1210/CoByte`，等项目跑起来或生态仓库增多时，可随时通过 GitHub `Transfer repository` 一键迁入 `cobyte-dev` / `cobyte-ai`，**Stars、Issues、PR、Release 全保留，且旧链接自动重定向**（仅建议若有空，先提前把心仪的空闲组织名免费注册占住防抢注） | 一步到位，适合明确要多仓库并行或多人协同的阶段                                                |

---

## 四、全量改名影响面只读盘点（2026-11-29 仓库快照）

> 本次扫描基线为 `D:\Project\AgentLearn\cobyte-repo`（共 33,879 个非忽略文件，排除 `pnpm-lock.yaml` 与二进制文件）。

### 1. `CoByte` → `CoByte` 范围（181 个文件，1,777 处引用，49 个含 `cobyte` 路径）

- **品牌与路径真源**：
  - `packages/shared/src/cobytePaths.ts`（→ `cobytePaths.ts`）及 `cobytePaths.test.ts`
  - `apps/web/src/branding.ts`、`apps/web/index.html`、`apps/web/public/manifest.webmanifest`
  - `apps/desktop/package.json`（`productName`）及 `apps/desktop/src/app/` 下的 8 个身份/配置/启动路径文件
  - `scripts/build-desktop-artifact.ts`、`scripts/smoke-desktop-app.ts`
  - `COBYTE_*` 环境变量（涉及 9 个文件）
- **Workspace 包名与插件体系**：
  - `@cobyte/*` → `@cobyte/*`（涉及 **83 个文件**，覆盖 `packages/plugin-kernel`、`packages/plugin-sdk`、`packages/plugin-ui-renderer`、5 个内置插件、`apps/server`、`apps/web` 与 `pnpm-lock.yaml`）
  - 5 份内置插件清单 `plugins/*/cobyte-plugin.json` → `cobyte-plugin.json` 及加载校验代码
- **AI 控制面与 UI**：
  - `apps/server/src/mcp/toolkits/cobyteControl/{tools.ts,handlers.ts}` 及所有 `cobyte_*` 工具名（涉及 43 个文件）
  - `apps/web/src/components/plugin/CoByteControlCenterModal.tsx`（及浏览器测试）
- **上游缝隙标记与文档**：
  - `scripts/check-seams.ts`、`scripts/check-seams.test.ts` 与 16 个上游保护文件中的 `cobyte-seam:*` 标记（共 32 个文件）
  - 根目录 `AGENTS.md`、`README.md` 及 `docs/cobyte/`（9 个文件，目录改名为 `docs/cobyte/`）

### 2. `CoByte / @t3tools` → `CoByte` 全量去 T3 化范围

实测当前仓库中仍存在大量源自上游的 `t3` 标识（已排除 `openspec/` 与 `pnpm-lock.yaml`）：

- **`@cobyte/*` 内部包名引用**：**4,752 个文件**（含根目录 `package.json` 的 `@cobyte/monorepo`、各 `apps/*` / `packages/*` 的 `package.json` 与 `import`、以及 `oxlint-plugin-cobyte`）
- **`cobyte` / `CoByte` / `cobyte` 文本与代码引用**：**1,898 个文件**（含 10 语言 i18n 文案、UI 组件如 `CoByteWordmark`、帮助文案、脚本、测试、文档）
- **`COBYTE_*` / `T3_*` 环境变量**：**490 个文件**
- **协议头 `cobyte://`**：**3 个文件**
- **含 `t3*` 的文件/目录路径**：**276 个路径**，重点包括：
  - `cobyte.json`、`oxlint-plugin-cobyte/`、`native/resource-monitor`（产物 `cobyte-resource-monitor.exe`）
  - `apps/desktop/resources/linux/dev.cobyte.desktop.metainfo.xml`
  - `apps/mobile/modules/cobyte-agent-notifications/`、`cobyte-composer-editor/`、`cobyte-highlights/` 等原生模块与 Podspec/Android 包名
  - `apps/marketing/public/95/cobyte-concepts/` 等旧宣传图资源
  - MCP 工具名中源自上游的 `t3_*` 工具（开工前需确认是否同步重命名或保留别名以兼容外部 MCP 客户端提示词）

> **⚠️ 重要工程权衡提醒（开工前务必再确认一次）**：
>
> - 将用户可见文案、包发布名、CLI 命令、协议头、图标、数据目录、AppID、Desktop/Mobile 打包标识彻底去 T3 化，是 **TRADEMARK 合规与品牌独立的刚需**；
> - 但将全部 **4,752 个上游源码文件里的内部 `@cobyte/*` import 与 `COBYTE_*` 符号** 一次性全量替换后，**本仓库将彻底脱离“低冲突 `git merge upstream`”模式**（未来合并 `kaku1210/CoByte` / `cobyte-plus` 时几乎每个 PR 都会发生路径/包名冲突，需完全切换为基于 `Upstream Radar` 的 AI 语义移植工作流，且 `seam-ledger.json` 的上游 diff 校验策略需同步调整）。实施前可确认是**一步全量彻底脱钩**，还是**拆分为“对外全量去 T3 + 内部源码逐批脱钩”**。

### 3. 全套视觉与图标重设计清单（约 178 个资产/脚本路径待盘点与替换）

需要围绕 **`CoByte`**（延续深灰底 + 高辨识度柑橘橙 `#f97316` 视觉基因，设计原创双字节协同几何 Logo 与 `CoByte` Wordmark）重做并重新导出整套图标：

- 图标源文件与导出管线：`assets/`、`scripts/export-brand-icons.ts`、`scripts/export-android-icons.ts`（验收：`vp run icons:check`）
- Web 端：`apps/web/public/`（Favicon、Apple Touch Icon、PWA Manifest 图标）与前端 Wordmark 组件（彻底移除 `CoByteWordmark`）
- Desktop 端：`apps/desktop/resources/`（Windows `.ico` / NSIS `installer.nsh` 侧边图、macOS `.icns` & `dmg-background-latest.svg` / `dmg-background-nightly.svg`、Linux 图标与 `.metainfo.xml`）
- Mobile 端：`apps/mobile/assets/`（`android-icon-*`、`android-splash-icon-*`、iOS AppIcon）及 `apps/marketing/` 中旧 `cobyte-concepts` 图片清理/替换

### 4. 明确豁免与保留边界

1. **`openspec/changes/cobyte-*`（4 个历史变更目录、26 个文件）**：**允许不修改**，完整保留历史设计、规格与验收审计痕迹。
2. **只读历史导入器（`LegacyWorkspaceImporter`）**：导入界面与文案切换为 `CoByte`，但**保留对老用户本机 `~/.cobyte` / `~/.cobyte`（及可选 `~/.cobyte`）的只读导入发现逻辑**，避免破坏老数据迁移能力。
3. **开源许可与起源声明**：保留 `LICENSE`（MIT）与 README 中客观、中立的起源说明（明确声明独立开源项目，与 T3 Tools, Inc. 无隶属关系）。

---

## 五、本机目录与远端现状快照（2026-11-29）

| 路径 / 远端                                  | 当前状态                    | 改名时处理建议                                                                                                                                            |
| -------------------------------------------- | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `C:\Users\gh\.cobyte`                        | ❌ 不存在                   | 零用户数据迁移负担，直接启用 `~/.cobyte`                                                                                                                  |
| `C:\Users\gh\AppData\{Roaming,Local}\CoByte` | ❌ 不存在                   | 无需清理旧 Electron 数据目录                                                                                                                              |
| `D:\cobyte-build-tmp`                        | ✅ 存在（打包临时缓存）     | 后续可改名/重建为 `D:\cobyte-build-tmp`                                                                                                                   |
| `D:\Project\AgentLearn\CoByte`               | ✅ 存在（早期规划归档资料） | 独立资料目录，按需改名或作为前期归档保留                                                                                                                  |
| `D:\Project\AgentLearn\cobyte-repo`          | ✅ 主 Git 仓库              | 远端 `origin` 为 `https://github.com/kaku1210/CoByte.git`；GitHub 改名后同步 `git remote set-url origin` 并在空闲时决定是否重命名本地目录为 `cobyte-repo` |

---

## 六、后续开工建议执行波次（待指令启动）

1. **Wave 1 · 视觉与图标重设计**：产出 `CoByte` Logo SVG 与 Wordmark，经 `export-brand-icons.ts` / `export-android-icons.ts` 生成全端图标并通过 `icons:check`。
2. **Wave 2 · `CoByte` → `CoByte` 全量切换**：切换 `cobytePaths.ts`、`~/.cobyte`、`COBYTE_HOME`、`cobyte://`、`dev.cobyte.desktop`、`@cobyte/*`、`cobyte-plugin.json`、`cobyte_*` MCP 工具、`cobyte-seam:` 标记、`docs/cobyte/`、`AGENTS.md`、`README.md` 与 10 语言 i18n。
3. **Wave 3 · `CoByte` / `@t3tools` 全量去 T3 化**：按确认后的脱钩粒度，清理剩余 `cobyte` / `@t3tools` / `COBYTE_*` / 原生模块与打包元数据，重跑 `pnpm install` 刷新锁文件。
4. **Wave 4 · 门禁与实机验收**：依次通过 `check-seams.ts`（或新版台账）、`check-zero-telemetry.ts`、`icons:check`、`i18n:check`、`knip:check`、类型检查、核心单测与 Windows NSIS 安装包构建冒烟，并在 GitHub 完成仓库改名与 `cobyte.didyou.eat` → `cobyte.didyou.eat` 301 跳转配置。
