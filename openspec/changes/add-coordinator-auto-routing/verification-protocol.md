# 总控自动路由实测配对协议与 Fable 5.2 常驻总控评估方案

> **当前真实实测状态**：`NOT_RUN`（按协作边界，未在未经授权的情况下调用付费/真实外部模型或启动桌面端 `CoByte.exe`；待 Track 3b 与 Task 4 合并且落实渠道、预算与实测授权后按本协议执行。）

---

## 1. 真实供应商配对对照协议（对应 `tasks.md` 4.3）

### 1.1 执行前冻结清单（Freeze Checklist）

执行任何真实 A/B 配对前，必须先冻结并记录以下参数；若两侧存在任意差异，须由 `evaluateTaskComparisonPair` 标为 `incomparable` 且不计入同质量收益汇总：

| 冻结项                                              | A 组（高级主模型直做）                                 | B 组（同主模型开启「自动」）                                         |
| --------------------------------------------------- | ------------------------------------------------------ | -------------------------------------------------------------------- |
| 代码起点 (`startingCommitOrHash`)                   | 同一 commit SHA 与干净独立 worktree                    | 与 A 完全相同的 commit SHA 与独立 worktree（防后做侧读取先做侧产物） |
| 主聊模型 (`residentMainModelSelection`)             | 选定高级常驻主模型（例如 Fable 5.2）                   | 与 A 完全相同                                                        |
| 协作策略 (`strategy`)                               | `off`（普通聊天，直做）                                | `auto`（主会话在原回合自主选路）                                     |
| 必过检查 (`requiredChecks`)                         | 按案例冻结命令清单                                     | 与 A 完全一致，缺项即判 `regression`                                 |
| 审核策略 (`reviewPolicySignature`)                  | 按案例冻结（例如 `plan=off,delivery=single_turn`）     | 与 A 完全一致                                                        |
| 缓存条件 (`cacheCondition`)                         | `cold`（新会话冷启动）                                 | `cold`（新会话冷启动）                                               |
| 渠道与计费口径 (`channelSignature`)                 | 冻结 `coordinatorModelProfiles` 与 `usageBillingPlans` | 与 A 共享同一份 `usageBillingPlans` 与同版本费率快照                 |
| 重复次数与误差带 (`durationMarginMs`)               | 每案例 `N >= 3` 次重复配对；耗时误差带 `max(15s, 10%)` | 与 A 相同，误差带内标 `unproven_within_margin`                       |
| 硬上限 (`hardCashBudgetAmount` / `hardTimeLimitMs`) | 执行前声明单任务新增现金上限与时限                     | 越限单独记 `hardCapFailureCount`，不计入收益样本                     |

### 1.2 五类必测案例与冻结权重

| 案例 ID                          | 场景                 | 冻结权重 | 预期观测重点                                                                                                                 |
| -------------------------------- | -------------------- | -------: | ---------------------------------------------------------------------------------------------------------------------------- |
| `case-1-single-copy-fix`         | 单处文案修复         |   `0.15` | B 应选 `direct`：`subtaskCount = 0`、`modelSwitchCount = 0`、`extraRoutingCallCount = 0`                                     |
| `case-2-structured-export`       | 按已定格式导出       |   `0.25` | B 选 `model_relay`：强模型定方案，经济模型顺序实施与验证；省略目标走面板钉选模型；主聊模型保持/自动恢复                      |
| `case-3-settings-and-dispatch`   | 设置页与派单后台     |   `0.25` | B 选 `background_split`：无重叠 `plannedPaths`、两份子结果 + 1 次整合验收；另跑 1 组 `follow_current` 负对照核验真实高级消耗 |
| `case-4-legacy-migration-and-ui` | 旧存档迁移与界面     |   `0.20` | B 选 `split_and_relay`：仅迁移分支接力；A/B 遵循同一独立审核要求，单轮审核各只计费一次（未改动版本复用）                     |
| `case-5-export-rework`           | 导出实施出现关键错误 |   `0.15` | 经济模型交还并由高级模型返工；保留首次失败尝试；最终验证通过前不得宣告完成；全部失败与返工计入用量/成本/耗时                 |

### 1.3 真实运行与结果汇总步骤

1. 为 A、B 分别准备独立 worktree（基于同一合并后 `develop` SHA），确认 `git status --short` 均为空。
2. 在测试环境的独立 userdata 目录配置 `settings.json`（见第 2 节模板），冻结 `coordinatorModelProfiles` 与 `usageBillingPlans`。
3. 按案例顺序交替执行 A/B（或每案例冷启动独立线程），保存每侧：
   - 实际选路与理由（`thread.coordinatorMode.routeHistory`，即使实测偏离预期也原样保留）
   - `UsageSummary.taskAccounting.tasks[0]`（完整 `TaskAccountingLedger`，含 `attempts`、`premiumTokens`、`cost`、`duration`）
   - 实际运行的验收命令输出、产物路径、质量结果（`passedChecks` / `failedChecks` / `missedChecks`）及失败原因
4. 使用 `@cobyte/shared/coordinatorComparison` 的 `evaluateTaskComparisonPair`（`evidenceKind: "live_paired"`）逐对判定，再用 `aggregateTaskComparisonReports` 汇总：
   - **独立输出四项结论**：高级额度（`weightedPremiumTokensDelta`）、任务资源成本（`weightedTaskResourceCostDelta`）、新增现金（`weightedIncrementalCashDelta`）、端到端速度（`weightedEndToEndDurationDelta`）。
   - **严禁混算**：若存在任一 `controlled_replay` 样本，聚合器会自动降级为 `liveEvidenceStatus: "NOT_RUN"`；若存在质量回归或越过硬上限，则 `liveEvidenceStatus: "FAIL"` 且该样本不计入同质量收益。

---

## 2. Fable 5.2 常驻总控角色模板与计费配置片段（`settings.json`）

将以下片段合并到测试环境 `userdata/settings.json`（请将 `<provider-instance-id>`、模型 slug 与账期实付金额替换为已授权的真实连接值；**切勿写入任何明文密钥**）：

```json
{
  "defaultCoordinatorRoleTemplateId": "fable-5-2-resident-auto",
  "coordinatorRoleTemplates": {
    "fable-5-2-resident-auto": {
      "name": "Fable 5.2 Resident Auto-Coordinator",
      "description": "Use Fable 5.2 as resident L0 coordinator for planning, trade-offs, and final verification; delegate or relay bounded routine execution to pinned economy tiers.",
      "mode": "code",
      "preferDelegation": false,
      "delegationStrategy": "tiered",
      "tierModels": {
        "L0": {
          "instanceId": "<fable-provider-instance-id>",
          "model": "fable-5.2"
        },
        "L1": {
          "instanceId": "<economy-provider-instance-id>",
          "model": "<economy-l1-model-slug>"
        },
        "L2": {
          "instanceId": "<economy-provider-instance-id>",
          "model": "<economy-l2-model-slug>"
        }
      },
      "instructions": "Keep small or tightly coupled changes direct in the resident main session. Use model_relay only at clean stage boundaries with verified file references, and background_split only for independently verifiable non-overlapping paths. Escalate cross-module conflicts back to L0 and never claim completion before required checks pass."
    }
  },
  "coordinatorModelProfiles": {
    "<fable-provider-instance-id>:fable-5.2": {
      "providerInstanceId": "<fable-provider-instance-id>",
      "model": "fable-5.2",
      "tierClass": "premium",
      "allowedRoles": ["plan", "execute", "review"],
      "reviewOnly": false,
      "billingMode": "subscription",
      "billingAccountId": "acct-fable-sub"
    },
    "<economy-provider-instance-id>:<economy-l2-model-slug>": {
      "providerInstanceId": "<economy-provider-instance-id>",
      "model": "<economy-l2-model-slug>",
      "tierClass": "economy",
      "allowedRoles": ["execute"],
      "reviewOnly": false,
      "billingMode": "pay_as_you_go",
      "billingAccountId": "acct-economy-api",
      "rate": {
        "currency": "USD",
        "inputCostPerMillionTokens": 0.25,
        "outputCostPerMillionTokens": 2.0,
        "cacheReadCostPerMillionTokens": 0.025,
        "cacheWriteCostPerMillionTokens": 0.3125,
        "rateVersion": "economy-channel-2026-q4"
      }
    },
    "<review-provider-instance-id>:<review-model-slug>": {
      "providerInstanceId": "<review-provider-instance-id>",
      "model": "<review-model-slug>",
      "tierClass": "standard",
      "allowedRoles": ["review_only"],
      "reviewOnly": true,
      "billingMode": "pay_as_you_go",
      "billingAccountId": "acct-review-api"
    }
  },
  "coordinatorReviewDefaults": {
    "planReview": "auto",
    "deliveryReview": "single_turn",
    "scope": "task",
    "singleTurnModelSelection": {
      "instanceId": "<review-provider-instance-id>",
      "model": "<review-model-slug>"
    },
    "reviewOnlyInstanceIds": ["<review-provider-instance-id>"]
  },
  "usageBillingPlans": {
    "plan-fable-current-cycle": {
      "planRecordId": "plan-fable-current-cycle",
      "billingAccountId": "acct-fable-sub",
      "providerInstanceIds": ["<fable-provider-instance-id>"],
      "planLabel": "Fable 5.2 Subscription Plan",
      "periodStart": "2026-12-01T00:00:00.000Z",
      "periodEnd": "2026-12-31T23:59:59.000Z",
      "currency": "CNY",
      "paidAmount": 200,
      "status": "verified",
      "source": "manual_backfill",
      "note": "Replace with verified billing-cycle invoice before live paired run."
    }
  }
}
```

### 2.1 Fable 5.2 常驻总控实测观察清单

正式开展 Fable 5.2 常驻总控评估时，逐项记录实际证据并填入 `tasks.md`：

1. **小任务直做**：开启「自动」发送单处文案修复，核实顶部/输入框显示「自动 · 主会话处理」，且 `subtaskCount = 0`、`modelSwitchCount = 0`、`extraRoutingCallCount = 0`。
2. **阶段接力与常驻恢复**：在多步实施任务触发 `handoff_stage`，核实面板区分「常驻主聊（Fable 5.2）」与「当前阶段执行模型」，阶段结束或中断后主聊模型自动恢复为 Fable 5.2。
3. **目标一致性与负对照**：省略 `target` 派发子任务，核实实际派发命中已钉选经济层（无静默继承高级主模型）；再测 1 组显式 `follow_current` 负对照，核实真实高级 token 如实计入 `premiumTokens`。
4. **审核专用隔离与单次计费**：核实常规执行无法选中 `reviewOnly` 连接，单轮交付审核对同一 `artifactVersion` 仅调用一次并可复用。
5. **两本账核对**：在 **Thread usage → By task** 核对互斥 token、API/超额、订阅分摊、任务资源成本、新增现金与端到端耗时；在 **Usage → Billing-period actual spend** 核对套餐周期实付仅计一次且不与公开 API 等价估价混淆。
