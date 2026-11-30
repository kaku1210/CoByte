# CoByte 架构设计与开发文档索引

本目录收录 **CoByte** 的长期核心架构设计、插件平台规范、ADR 决策台账、上游同步工作流与持续演进的开发进度总账，供开发者与 AI 代理在任意工作区直接查阅。

> **真源优先级说明**：当早期蓝图文档中的部分文件名、接口草案或阶段规划与仓库最新实现存在演进差异时，以**当前仓库代码**、[seam-ledger.json](../../seam-ledger.json)、[openspec/changes/](../../openspec/changes/) 及 [DEVELOPMENT_STATUS.md](./DEVELOPMENT_STATUS.md) 为最高真源。

## 文档导航

| 文档                                                                                               | 核心内容                                                                                                                                                                                                                  | 适用场景                                                                      |
| -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| [DEVELOPMENT_STATUS.md](./DEVELOPMENT_STATUS.md)                                                   | **开发进度与发布总账**：已完成阶段 0–3、AI 控制面、Token Optimizer UI、Bots 6 通道、T3 一键迁移/可选目录向导、三份待实施规划、OpenSpec 归档与活动状态及自动化/人工验证总账                                                | 新会话启动、了解现状、核对验证与规划下一步工作                                |
| [01-brand-and-positioning.md](./01-brand-and-positioning.md)                                       | 品牌独立定位、`~/.cobyte` 目录边界与去商标耦合清单                                                                                                                                                                        | 涉及品牌文案、路径、图标或发布配置                                            |
| [03-plugin-platform-spec.md](./03-plugin-platform-spec.md)                                         | 插件内核包拓扑、4 级权限模型、Revision Pinning、12 冻结声明式 UI 原语与热重载防坑铁律                                                                                                                                     | 开发/修改 `@cobyte/plugin-kernel`、插件 SDK 或前端 UI 渲染器                  |
| [04-product-features-and-roadmap.md](./04-product-features-and-roadmap.md)                         | CoByte 特色矩阵、4 大旗舰插件族（安全与省 Token、多 Agent 工程控制、自有订阅 Bots、动态 Provider）与分阶段路线图                                                                                                          | 规划下一阶段特性（如 Dockview 分屏、Token X-Ray 面板、Bots UI、Colab 算力舱） |
| [05-upstream-radar-workflow.md](./05-upstream-radar-workflow.md)                                   | AI 上游追踪与选择性吸收流水线（A/B/C/D 分诊、`idea-sync` 标记规范与纪律）                                                                                                                                                 | 同步 `cobyte-plus` 或官方 `kaku1210/CoByte` 上游改动                          |
| [07-redteam-review-synthesis-and-adrs.md](./07-redteam-review-synthesis-and-adrs.md)               | 架构红队评审综合裁决与 **ADR-01 ~ ADR-12** 封板记录                                                                                                                                                                       | 理解架构边界与关键取舍原因，避免重复踩坑                                      |
| [09-final-architecture-and-dev-blueprint.md](./09-final-architecture-and-dev-blueprint.md)         | 终版 10 章研发施工总蓝图（总架构、内核契约、缝隙手术卡、Egress Guard、UI 渲染与验收矩阵）                                                                                                                                 | 深入查阅插件内核与各子系统详细设计                                            |
| [10-remote-client-and-relay-architecture.md](./10-remote-client-and-relay-architecture.md)         | **规划定稿（暂不开工）**：`CoByte` 全平台极轻远程客户端（Preact ≤ 120 KB Core + 极薄壳）、首轮零信任 E2EE/PoP 安全、移动端 60/120fps 性能红线、零知识 Go 中转（`infra/cobyte-relay`）、跨端插件复用与 Telegram 式 UI 规格 | 评审与实施新远程客户端、按需模块体系与自建中转（保留旧 `apps/mobile` 过渡）   |
| [11-cobyte-rebrand-plan.md](./11-cobyte-rebrand-plan.md)                                           | **规划归档（暂不实施）**：`CoByte` 品牌更名与全量去 T3 化归档方案（`CoByte` 定名实测、域名跳转、`kaku1210/CoByte` 仓库对比、`CoByte` + `CoByte` + 图标全量影响面清账与开工波次）                                          | 后续启动 `CoByte` 品牌重塑、图标重设计与去 T3 化改造时直接按此执行            |
| [12-pc-and-mobile-joint-integration-plan.md](./12-pc-and-mobile-joint-integration-plan.md)         | **规划定稿（暂不开工）**：PC 端与移动端统一「安全与性能优先」策略、Wave 0–4 首轮联调对齐计划，以及远控安全 / 操作延迟 / 帧率 / 功耗与内存 30 项真机量化验收标准                                                           | 统筹 PC 端安全性能优先项、执行双端首轮联调与真机签收验收                      |
| [13-session-decisions-and-acceptance-archive.md](./13-session-decisions-and-acceptance-archive.md) | **首期会话归档（2026-11-26 ~ 2026-11-30）**：立项与产品决策补录、桌面端 9 工具活体实测与 `seq 1..54` 审批/TTL/配置还原审计、iOS 过渡期复刻预检基线、实机发现的 3 项既有缺陷与 Windows 打包运维避坑清单                    | 追溯首期决策上下文、复现/修复实机已知问题、规避 Windows 打包与重装坑点        |

## 相关规范与规格入口

- AI 协作与工程门禁规范：[AGENTS.md](../../AGENTS.md)
- 上游 14 处严格缝隙台账：[seam-ledger.json](../../seam-ledger.json)
- 自动化校验脚本：[scripts/check-seams.ts](../../scripts/check-seams.ts) · [scripts/check-zero-telemetry.ts](../../scripts/check-zero-telemetry.ts)
- 已归档 OpenSpec 主规格库：[openspec/specs/](../../openspec/specs/)（已合入 10 份主规格 / 40 条正式需求）：
  - AI 控制面一期（`ARCHIVED`）：[2026-11-29-cobyte-ai-control-plane](../../openspec/changes/archive/2026-11-29-cobyte-ai-control-plane/proposal.md)（`15/15`，桌面端实机审批闭环通过）
  - AI 全面控制面二期（`ARCHIVED`）：[2026-11-29-cobyte-full-ai-control](../../openspec/changes/archive/2026-11-29-cobyte-full-ai-control/proposal.md)（`10/10`，桌面端 UI 总线与高风险设置审批闭环通过）
  - Bots Core & NapCatQQ（`ARCHIVED`）：[2026-11-29-cobyte-bots-napcat-qq](../../openspec/changes/archive/2026-11-29-cobyte-bots-napcat-qq/proposal.md)（`22/22`，因 QQ 风控策略豁免真机登录，以本地回环全链路自动化测试验收）
- 活动态 OpenSpec 变更（待人工实机验收通过后归档）：
  - 官方零封号 5 通道插件化：[openspec/changes/cobyte-official-bot-channels/](../../openspec/changes/cobyte-official-bot-channels/proposal.md)（`20/21`，缺 `6.1` QQ 官方通道真机收发走查）
