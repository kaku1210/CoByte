# 合入与审核交接说明 — 轨道 6：Dockview 多面板工作台外壳 + Pinned 快捷命令

> 英文主文档：[workspace-dockview-handoff.md](./workspace-dockview-handoff.md)

## 1. 分支与改动总览

- **功能分支**：`feat/workspace-dockview-pinned`（基于 `addc3ad` 切出）
- **核心代码提交**：`66f13de`（`feat(web): add Dockview multi-pane workspace shell and Pinned Quick Commands`）
- **目标合入分支**：`develop`（请勿直接合入 `main`）
- **新增第三方依赖**：**无**（未修改 `pnpm-lock.yaml`，遵守“轨 3：第一方编译期 React 壳”原则）
- **严格接缝保护（`seam-ledger.json`）**：**零修改**（`ChatView.tsx`、`RightPanelSurfaceContent.tsx`、`SettingsSidebarNav.tsx`、`MessagesTimeline.tsx` 均未触碰）
- **并行开发边界**：严格未修改 `CoordinatorModeControl.tsx`、`apps/web/src/components/usage/`、`apps/server/`、`plugins/`、`infra/` 以及 `docs/cobyte/DEVELOPMENT_STATUS.md`。

### 交付能力清单

1. **Dockview 可停靠多面板外壳**
   - 纯状态分屏引擎位于 `packages/client-runtime/src/state/workspaceLayout.ts`（导出为 `@cobyte/client-runtime/state/workspace-layout`）：支持左右/上下分屏、五区拖拽停靠（`left`/`right`/`top`/`bottom`/`center`）、标签页排序、最小 15% 比例限制的分隔条缩放、4 套预设布局（单栏 / 右侧插件 / 底部停靠 / 三栏）、持久化容错解码与一键重置。
   - Web 适配层与工作台外壳位于 `apps/web/src/components/workspace/DockviewAdapter.tsx` 与 `WorkspaceDockShell.tsx`，挂载在 `apps/web/src/routes/_chat.tsx`。
   - 复用了现有 `PluginDockPanelHost`（`dockPanel` 插件容器），并新增 3 个内置可停靠面板：`WorkspaceScratchpadPane`（草稿便签）、`QuickCommandsDockPane`（快捷命令面板）与 `WorkspaceInspectorPane`（布局检查器）。
2. **Pinned Quick Commands（底部置顶快捷命令）**
   - 纯数据模型位于 `packages/client-runtime/src/state/pinnedQuickCommands.ts`（导出为 `@cobyte/client-runtime/state/pinned-quick-commands`）：支持 `prompt`（提示词填入/追加）、`workspace-action`（工作区动作）与 `palette-query`（命令面板搜索）三种类型，支持增删改、置顶/取消置顶、排序与恢复默认，内置 8 个常用起步命令。
   - 底部可折叠快捷栏（`PinnedQuickCommandsBar.tsx`，支持 `@dnd-kit/sortable` 横向拖拽排序、布局预设菜单与一键重置按钮）、管理弹窗（`PinnedQuickCommandDialog.tsx`）与执行 Hook（`useQuickCommandExecutor.ts`，支持 16 种工作区动作）。
3. **10 国语言完整同步**
   - 已同步翻译 `apps/web/src/i18n/translations/*.json` 全部 10 个语言目录（`en`, `de`, `es`, `fr`, `ja`, `ko`, `pt-BR`, `ru`, `sv`, `zh`），新增 144 条文案、0 删除。

---

## 2. 审核重点与关键架构不变量

1. **分屏/拖拽不卸载 `ChatView`（Portal 保活机制）**
   - `DockviewAdapter.tsx` 通过 `DockPanelHostSlot`（`useLayoutEffect` + `useStableCallback`）与 `React.createPortal` 将各面板挂载到稳定的宿主容器上。
   - 进行分屏、跨组拖拽、最大化/还原、切换预设或重置布局时，**不会卸载 `ThreadRouteView` / `ChatView`**，正在生成的流式回复与输入框草稿均保持原样。
2. **默认单栏零侵入 & 标题栏 / Electron WCO 兼容**
   - 默认布局为单栏 `workspace-main` 且 `showSinglePaneHeader: false`，底部快捷命令栏放在最下方（`h-9`），不会挤占顶部 `52px` 标题栏空间（不遮挡 `SidebarControl`、`ChatHeader`、macOS 红绿灯与 Windows WCO）。
   - 多面板或开启单栏标题栏时，`DockviewAdapter.tsx` 会为右上角面板组预留 WCO 内边距。
   - `ThreadRouteView` 新增了向后兼容的可选属性 `embeddedInDockShell?: boolean`（默认 `false`），确保在 `_chat.tsx` 中只由外层 `WorkspaceDockShell` 渲染一次 `<SidebarInset>`，避免嵌套双层 `h-dvh`。
3. **与接缝 11a（`RightPanelSurfaceContent.tsx`）的共存策略**
   - 为严格保护 `RightPanelSurfaceContent.tsx` 接缝文件，本分支未改动该文件；改为在 `PluginDockPanelHost` 上新增向后兼容属性 `variant?: "right-panel" | "dockview"`（默认 `"right-panel"`）。
   - 当插件或 MCP `cobyte_ui_control` 向 `PluginSlotStore` 推送 `dockPanel` 内容时，`WorkspaceDockShell` 会自动打开并聚焦 Dockview 中的 `plugin-dock` 面板；关闭该面板时自动调用 `clearActivePluginDockPanel()`。
   - 常规交互下 `RightPanelSurfaceContent` 仅在 `rightPanelOpen === true && surface === null` 时才会渲染兜底的 `PluginDockPanelHost`，不会与 Dockview 双重展示。若后续决定彻底下线旧版右侧兜底插槽，请在修改 `RightPanelSurfaceContent.tsx` 时同步评估 `seam-ledger.json`。
4. **内置快捷命令文案随语言动态切换**
   - 内置命令持久化时故意保留 `label: ""` + `builtinKey`，展示时由 `resolveQuickCommandLabel(...)` 实时取当前语言翻译，避免用户切换中/英文后旧语言文案被写死在 `localStorage` 中。
5. **本地存储 Key（均带容错解码）**
   - `cobyte:workspace-dock-layout:v1`（Dockview 布局状态）
   - `cobyte:pinned-quick-commands:v1`（置顶快捷命令列表）
   - `cobyte:workspace-scratchpad:v1`（草稿便签内容）
   - 损坏或版本不匹配的旧数据会自动安全回退到默认状态。

---

## 3. 合入冲突注意点与合入后收尾事项

### 当前与 `develop` 的预合并检查

- 已对当前 `develop`（`85c7920`）执行只读预合并模拟（`git merge-tree --write-tree develop HEAD`），**结果为 0 冲突**（`zh.json` 与 `develop` 上的 `9023cd6` 可干净自动合并）。

### 与其他并行分支共同合入时的潜在冲突点

| 文件                                                     | 冲突原因                                       | 推荐处理方式                                                                                                                                                |
| -------------------------------------------------------- | ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/web/src/i18n/translations/*.json`                  | 其他并行轨道也会向 10 国翻译文件新增文案 key。 | 合并保留双方新增 key，必要时执行 `gt generate`，最后跑 `node scripts/i18n-check.ts` 校验。                                                                  |
| `packages/client-runtime/package.json`                   | 其他并行轨道可能新增 `"exports"` 子路径导出。  | 叠加保留 `./state/workspace-layout` 与 `./state/pinned-quick-commands`。                                                                                    |
| `apps/web/src/routes/_chat.tsx` 与 `ThreadRouteView.tsx` | 其他并行轨道可能调整路由浮层或参数。           | 保留 `<WorkspaceDockShell target={shownTarget} background={modalOpen}>` 包裹 `<ThreadRouteView ... embeddedInDockShell />`，避免重复嵌套 `<SidebarInset>`。 |
| `apps/web/src/components/plugin/PluginUiSlots.tsx`       | 插件槽位可能有并行更新。                       | 保留 `PluginDockPanelHost` 的 `variant?: "right-panel"                                                                                                      | "dockview"`与`data-cobyte-dock-host={variant}` 属性。 |

### 合入 `develop` 后的收尾动作（由合入人统一处理）

- 在 `docs/cobyte/DEVELOPMENT_STATUS.md` 中登记轨道 6 已合入及最终 Commit SHA（本分支按并行边界未修改该文件）。
- 可按需在 `docs/cobyte/README.md` 索引本文档，或在轨道 6 稳定合入 `develop` 后归档清理。

---

## 4. 验证状态与合入前必做检查清单

### 本分支已完成并通过的静态门禁

- [x] `vp run --filter @cobyte/client-runtime typecheck` — 通过
- [x] `apps/web` `effect-tsgo tsrs --noEmit` — 通过
- [x] `vp lint --report-unused-disable-directives`（全部 16 个新增/修改源码文件）— 通过（0 error, 0 warning）
- [x] React Compiler（`oxc-transform-react`）编译校验（全部 14 个 `apps/web/src` 文件）— 通过（14/14）
- [x] `node scripts/i18n-check.ts`（10 国语言）— 通过
- [x] `knip`（`apps/web` + `packages/client-runtime`）— 通过
- [x] `node scripts/check-seams.ts --base develop` — 通过
- [x] `node scripts/check-zero-telemetry.ts` — 通过

### 本分支按并行要求跳过、合入前需由审核者/CI 补跑的验证

> 按本次多会话并行开发要求，开发阶段未运行 `vp test` / 浏览器测试 / E2E。合入 `develop` 前请执行以下检查：

1. **自动化测试与变更检查**
   ```bash
   vp run check:changed
   vp test run packages/client-runtime apps/web
   ```
2. **人工页面与桌面端冒烟验收清单**
   - [ ] **分屏与拖拽停靠**：打开一个会话并在输入框打一段草稿，依次测试向右/向下分屏、拖拽面板到 5 个落点（左/右/上/下/中间）、标签切换、分隔条拖拽（鼠标 + 方向键 + 双击均分）、最大化/还原，确认聊天流不刷新、输入框草稿不丢失。
   - [ ] **持久化与一键重置**：刷新页面确认布局、便签和快捷命令均保留；点击“重置布局”确认恢复单栏默认状态并弹出提示。
   - [ ] **插件停靠区联动**：通过 Control Center 或 MCP `cobyte_ui_control` 触发 `open_dock_panel`，确认 `plugin-dock` 面板自动打开并渲染 `PluginNodeRenderer`，关闭后清理状态且不会在聊天右侧栏重复渲染。
   - [ ] **置顶快捷命令栏**：测试展开/收起底部栏、拖拽调整置顶按钮顺序、触发三类命令（提示词 / 工作区动作 / 命令面板搜索）、在管理弹窗里新增/编辑/置顶/删除自定义命令，以及切换中英文验证内置按钮文案实时更新。
   - [ ] **桌面端窗口栏与窄屏适配**：在 Electron 桌面端检查默认单栏与多面板模式下，右上角控件是否与 Windows WCO 或 macOS 窗口按钮重叠；检查窄窗口下布局不溢出。

---

## 5. 后续可迭代项（非本次合入阻塞）

- 为 `packages/client-runtime/src/state/workspaceLayout.ts` 和 `pinnedQuickCommands.ts` 补齐 Vitest 单元测试，并新增覆盖 Dockview 分屏不卸载 `ChatView` 的浏览器回归测试。
- 后续可为分屏/重置布局补充专属快捷键与命令面板入口。
