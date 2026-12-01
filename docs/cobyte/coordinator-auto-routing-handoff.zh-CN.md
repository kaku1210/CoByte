# 总控自动路由与顶层任务核算 —— 审核与合入交接说明

> **分支**：`feat/coordinator-auto-routing`（基于 `develop` 的 `addc3ad` 切出）
> **状态**：功能已完整实现；6 个受影响包的 `effect-tsgo` 类型检查、`check-seams`、`check-zero-telemetry`、10 语言 `i18n-check`、`vp fmt`、`vp lint`、`vp run knip:check` 均已 0 错误通过。按并行开发约定，运行时测试套件留待合入审核阶段集中执行。

---

## 1. 本分支包含的提交

1. `5a48e2c` — `feat(coordinator): add auto routing, attempt model evidence, and task accounting`
   - **契约层（`packages/contracts/src/`）**：
     - `coordinator.ts`：新增 5 策略模型（`off` 普通对话、`auto` 自动、`model_relay` 模型接力、`background_split` 后台拆分、`split_and_relay` 拆分 + 接力）、4 条执行路线（`direct` / `model_relay` / `background_split` / `split_and_relay`）、运行中切换回执 `CoordinatorSwitchReceipt`、复核策略配置 `CoordinatorReviewSettings`（预留 `singleTurnModelSelection`、`deepReviewModelSelection`、`scope`、`reviewOnlyInstanceIds`）、`CoordinatorReviewRecord`、`CoordinatorRouteDecision`、单次尝试模型证据 `AttemptModelEvidence` 及旧版总控兼容辅助函数。
     - `usageAccounting.ts`：定义模型档位配置 `CoordinatorModelProfile`、账期订阅记录 `BillingCyclePlanRecord`、互斥 Token 通道 `ExclusiveTokenBreakdown`、账本 1 `TaskCostBreakdown`、账本 2 `BillingPeriodActualLedger`、端到端耗时 `TaskDurationMetrics`、任务账本 `TaskAccountingLedger` 及配对 A/B 对比契约。
     - 扩展 `usage.ts`、`settings.ts`、`orchestrationV2.ts`、`orchestratorMcp.ts`（仅扩展输出 schema，不增加工具输入上下文预算）、`familyCollaborationOverview.ts`。
   - **共享纯逻辑引擎（`packages/shared/src/`）**：
     - `coordinator.ts`：面板一致的目标解析 `resolveCoordinatorDelegationTarget` 与 `review_only` 隔离检查。
     - `coordinatorEvidence.ts`：保留原始模型标识的规范化、`isVerifiedModelObservationSource`、`buildAttemptModelEvidence`、`collectRunAttemptEvidence`。
     - `coordinatorAccounting.ts`：流式/终态去重、父汇总与子明细核销、互斥 Token 通道、调用时冻结档位分类、两本账成本拆分、短周期额度不乘月费护栏、多币种防混加、以及跨并行分支只计一次墙钟时间的端到端耗时计算。
     - `coordinatorComparison.ts`：配对 A/B 对比评估器（`evaluateTaskComparisonPair`、`aggregateTaskComparisonReports`）。
     - `coordinatorSwitchInstructions.ts` 与 `coordinatorCopy.ts`：10 语言运行中切换短指令与 UI 文案。
   - **服务端路由、证据与任务核算（`apps/server/src/`、`packages/provider-core/src/`）**：
     - `orchestration-v2/coordinatorRouting.ts` 与 `Orchestrator.ts`：顶层 `coordinatorTaskId` 分配/复用、运行中安全切换评估与直接调用 `liveSession.steerTurn`（若轮次恰已结束则平稳降级为 `saved_for_next_task`，绝不补发多余轮次）、阶段交接前磁盘文件路径核验（`verifyStageHandoffFiles`）、复核记录与版本去重。
     - `packages/provider-core/src/server/orchestrationInstructions.ts` 与 `ProviderTurnStartService.ts`：精简的 4 路线自动路由主会话指令（旧版总控会话保持不变；未修改 `COBYTE_ORCHESTRATION_SECTIONS`）。
     - `mcp/OrchestratorMcpService.ts`：面板一致的委派目标解析、`review_only` 拦截、固定档位不可用时显式报错、在 `task_status` / `thread_read` / `capabilities` 返回尝试级模型证据。
     - `mcp/toolkits/cobyteControl/tools.ts` 与 `handlers.ts`：新增 `cobyte_coordinator_route`（`select_route` / `handoff_stage` / `return_to_main` / `record_review`），挂载在 `CoByteControlToolkit` 下按需发现，不占用 `McpHttpServer.layerTools` 上下文预算。
     - `orchestration-v2/FamilyCollaborationOverviewService.ts`：在多智能体协作树节点中暴露 `coordinatorTaskId`、`activeRoute`、`attemptEvidence` 与模型不一致提示。
     - `usage/taskAccounting.ts` 与 `usage/UsageService.ts`：复用单次日志扫描聚合整棵线程家族的顶层任务账本、延迟用量回填模型证据、旧线程标记为 `thread_level` 覆盖范围、以及环境级账期实际支出统计。
   - **Web 界面、10 语言国际化与文档（`apps/web/src/`、`packages/client-runtime/src/`、`docs/user/`）**：
     - `CoordinatorModeControl.tsx` 与 `coordinatorModeControl.logic.ts`：全面迁移到 10 语言 `gt-react`，改为一键勾选 5 策略菜单 + 折叠的「高级（模板与层级模型）」区，区分常驻主会话模型与当前阶段执行器，展示实时切换回执状态。
     - `TaskAccountingCard.tsx`、`BillingActualsSection.tsx`、`ThreadUsageSummary.tsx`（新增「按任务」视图）、`UsagePage.tsx`（新增「账期实际支出」区块）、`FamilyCollaborationOverviewPanel.tsx`（展示当前路线、观测模型与不一致警告）。
     - 同步全部 10 种语言 Web 词条（新增 130 个 key）。
     - 更新用户文档：`docs/user/composer.md`、`docs/user/portable-handoffs.md`、`docs/user/usage.md`。
2. 本交接说明文档（`docs/cobyte/coordinator-auto-routing-handoff.md` 及 `.zh-CN.md`）。

---

## 2. 严格保留的边界隔离

- **未修改文件（避免并行分支冲突）**：
  - `docs/cobyte/DEVELOPMENT_STATUS.md`
  - `openspec/*`（含 `openspec/changes/add-coordinator-auto-routing/tasks.md`）
  - `plugins/*`、`infra/*`、`apps/remote/`、`apps/server/src/cloud/`
  - `seam-ledger.json` 中的全部 16 个核心接缝文件（如 `McpHttpServer.ts`、`RunExecutionService.ts`、`ChatView.tsx`、`rpc.ts`、`ws.ts`、`server.ts` 等均零改动）。
- **与 Track 3a / 3b（AI 复核独立按钮与 `$ai-review` Skill）的清晰边界**：
  - 本分支刻意不包含输入框独立圆形「AI 复核」按钮、设置页首屏复核模型绑定界面及 `$ai-review` Skill。
  - 已在契约与服务端预埋好全部底层挂钩（`CoordinatorReviewSettings` 的单轮/深度复核模型与范围、`resolveCoordinatorDelegationTarget` 复核角色、`cobyte_coordinator_route` 的 `record_review`），方便 Track 3a/3b 直接对接。

---

## 3. 合入与冲突处理指南

1. **Web 10 语言翻译文件（`apps/web/src/i18n/translations/*.json`）**
   - 本分支新增 130 个 key；若与其他并行分支（如 `feat/desktop-relay-connector`、`feat/workspace-dockview-pinned`）在同文件产生冲突，保留双方新增 key 后运行 `node scripts/i18n-check.ts` 与 `vp fmt` 验证即可。
2. **`packages/shared/package.json`**
   - 新增 5 个子路径导出（`./coordinatorAccounting`、`./coordinatorComparison`、`./coordinatorCopy`、`./coordinatorEvidence`、`./coordinatorSwitchInstructions`），合并冲突时保留双方导出项。
3. **`packages/contracts/src/settings.ts` 与 `packages/shared/src/serverSettings.ts`**
   - 新增 3 个向后兼容的可选配置项（`coordinatorModelProfiles`、`coordinatorReviewDefaults`、`usageBillingPlans`），均有空对象默认值。
4. **`UsageSummary` 向后兼容**
   - 未提升 `USAGE_CONTRACT_VERSION`，`taskAccounting` 与 `coordinatorTaskId` / `includeTaskAccounting` 均为可选字段，不会破坏新旧端互通。
5. **合入后收尾**
   - 合入 `develop` 并跑通测试后，再统一更新 `openspec/changes/add-coordinator-auto-routing/tasks.md` 与 `docs/cobyte/DEVELOPMENT_STATUS.md`。

---

## 4. 审核者验证清单

合入后在已安装依赖（`vp i`）的工作区中建议执行：

```bash
# 1. 静态门禁（本分支已全部通过）
node scripts/check-seams.ts --base develop
node scripts/check-zero-telemetry.ts
node scripts/i18n-check.ts
vp fmt --check
vp lint --quiet
vp run knip:check

# 2. 6 个受影响包类型检查（本分支已 6/6 通过）
vp run --filter @cobyte/contracts --filter @cobyte/shared --filter @cobyte/provider-core --filter @cobyte/client-runtime --filter cobyte --filter @cobyte/web typecheck

# 3. 建议补跑的单元测试与上下文预算测试
vp test run apps/server/src/provider/AgentContextBudget.test.ts
vp test run apps/server/src/mcp/McpHttpServer.test.ts
vp test run apps/server/src/plugins.controlPlane.test.ts apps/server/src/plugins.fullControl.test.ts
vp test run apps/server/src/mcp/OrchestratorMcpService.test.ts
vp test run apps/server/src/usage/
vp test run packages/shared/src/coordinator.test.ts
vp test run apps/web/src/components/chat/CoordinatorModeControl.test.tsx apps/web/src/components/chat/coordinatorModeControl.logic.test.ts
vp test run apps/web/src/components/chat/ThreadUsageSummary.test.tsx
vp test run apps/web/src/reactCompilerCoverage.test.ts
```

### 建议手工冒烟点

1. **输入框协作菜单**：新建会话默认应为「普通对话」；一键切换「自动 / 模型接力 / 后台拆分 / 拆分 + 接力」；展开「高级（模板与层级模型）」可固定 L1/L2 模型并调整方案/交付复核模式。
2. **运行中切换**：任务运行中切换策略时，不打断正在执行的工具调用；菜单展示「待生效 / 已送达 / 已生效 / 已保存至下一任务」回执；在轮次刚好结束瞬间切换不会额外触发新轮次。
3. **目标一致性与模型证据**：固定低价 L1/L2 模型后发起省略目标的委派，应派发到固定档位而非悄悄沿用昂贵主模型；若固定档位不可用应显式报错；在「会话用量 → 按任务」和「多智能体协作树」中核对预期/下发/观测模型及不一致告警。
4. **顶层任务核算与账期实际支出**：
   - 在「会话详情 → 会话用量 → 按任务」核对互斥 Token 通道、高价/标准/经济模型分档、任务资源成本 vs 公开 API 等效估值、端到端交付耗时及包含失败/重试在内的全部尝试证据。
   - 打开升级前的旧会话，确认显示「会话级覆盖」，不把历史旧对话错误归到最新任务。
   - 打开「用量」页面，确认「账期实际支出」与公开 API 等效估值严格分开展示。

---

## 5. 审核重点不变量

- **零上下文预算回归**：`cobyte_coordinator_route` 位于按需加载的 `CoByteControlToolkit`，`COBYTE_ORCHESTRATION_SECTIONS` 未改动，`orchestratorMcp.ts` 仅扩展输出字段。
- **杜绝“面板选了便宜模型、实际悄悄跑贵模型”**：省略 `target` 时服务端按面板固定档位解析，不可用直接报错，绝不静默回退到昂贵主模型。
- **常驻主会话模型强保护**：在 `background_split`（以及 `off`/`legacy`）策略下，服务端硬拒绝 `cobyte_coordinator_route(handoff_stage)` 与接力路线切换，确保主会话绝不换模型；在 `auto` / `model_relay` / `split_and_relay` 下，若阶段接力轮次结束、报错、取消或中断且未续接下一阶段或调用 `return_to_main`，`Orchestrator.restoreResidentMainAfterStageRelay` 会自动将 `thread.modelSelection` 恢复为 `residentMainModelSelection` 并清空 `stageModelSelection`（用户主动在输入框改选模型时会同步更新 `residentMainModelSelection`）。
- **`review_only` 模型严格隔离**：标记为仅限复核的模型禁止参与常规执行与阶段接力。
- **诚实的模型证据**：仅请求回显（`provider_request_echo`）不会被当成已验证的实际执行模型；保留原始模型 ID 与规范名；所有失败与重试尝试均保留；延迟用量日志可回填并标注 `backfilled`。
- **两本账与防重复计费**：互斥 Token 通道（推理仅作明细不重复计入）；5 小时/周等短周期额度绝不直接乘以月费；未提供显式汇率快照时不混加多币种；账期订阅费按账期仅计一次且与 API 估值严格隔离。
- **零遥测、零明文密钥**：已通过 `check-zero-telemetry.ts`。
