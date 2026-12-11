# 架构选型与决策记录：Client/Server 物理拆分与轻量桌面壳对比

> 英文主文档：[shell-and-decoupling-decision.md](./shell-and-decoupling-decision.md) · 关联 OpenSpec：[proposal.md](./proposal.md) · [design.md](./design.md) · [tasks.md](./tasks.md)

## 1. 背景与外部方案调研（N3 Code / Vercel `scriptc`）

围绕 `feat/web-ui-v2-reboot` 分支上的新版客户端重构，我们对社区热议的「去 Electron / Rust 重写 / `scriptc` 原生壳」方案做了源码级核验与 CoByte 自身体量评估。

### 1.1 `jasonkneen/n3code` + Vercel `scriptc` 源码实测拆解

直接核验 `github.com/jasonkneen/n3code` 仓库与 Releases 产物后，结论如下：

- **桌面壳本质**：约 165 KB 的手写 Objective-C Cocoa + macOS `WKWebView` 单平台外壳（`apps/desktop/macos/main.m`）。
- **`scriptc` 的真实角色**：Vercel Labs 的实验性 TS→原生静态库编译器（`--node-islands=off`）仅编译了一个不到 5 KB 的纯同步状态小模块（`apps/desktop/core/src/index.ts`），链接成 `core.host.lib.a`；**并没有也不可能编译前端 React 或 Effect/Node 后端**。
- **服务端 `n3-server` 本质**：极薄的原生引导器，通过 `dlopen` 加载打包进 `.app` 的 `libnode.137.dylib`，依然运行原版 `apps/server/dist/*.mjs`。
- **体积口径核对**：
  - 推文宣传的 `2.4 MB` 仅是不含服务端与运行时的裸壳二进制；
  - GitHub Releases 实测完整独立 macOS `arm64` 安装包（`N3Code-...-darwin-arm64.dmg`）为 **142.13 MB**（`.zip` 为 **122.61 MB**），与 CoByte 当前 Windows x64 Electron NSIS 全量包（约 **143 MB**）几乎持平。
- **核心启发**：不要照抄 `scriptc` 或手写双端原生壳；真正带来轻量收益的只有两件事——**① 去掉内嵌 Chromium**、**② 将 Client 与 Server 的生命周期和分发彻底解耦**。

---

## 2. CoByte 代码体量盘点与重写 ROI 评估

对当前 `feat/web-ui-v2-reboot` 分支（不含测试代码与 `node_modules`）实测盘点：

| 模块                          | 文件数 | 非测试代码行数 | 职责                                                                       | 改造结论                                                                                                                                                                                                                       |
| :---------------------------- | -----: | -------------: | :------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/server/src`             |    900 |       ~339,753 | Effect 事件溯源编排、多 Provider 协议、MCP 动态桥、插件微内核、SQLite 投影 | **不重写为 Rust。** 耗时 95% 在 LLM/子进程/Git，换 Rust 无体感提速且会破坏 JS/TS 插件生态与 `@anthropic-ai/claude-agent-sdk`；延续**局部热点 Rust 化**（`@ff-labs/fff-node`、`@napi-rs/keyring`、`native/resource-monitor`）。 |
| `apps/web/src`                |  1,439 |       ~354,860 | 旧版 V1 前端（目前 V2 约 10 个干净文件暂时寄养在 `src/v2/` 下）            | **不重写为 Rust GUI。** 趁现在 V2 只有 ~10 个文件，**立即物理拆出为独立包 `apps/web-v2`**，彻底摆脱旧版 1,400+ 组件包袱。                                                                                                      |
| `apps/desktop/src`            |    188 |        ~53,472 | 旧版 Electron 壳（`DesktopBackendManager.ts` 单文件即 1,390 行）           | **旧壳冻结不动；Phase 4 通过 `V2HostBridge` 换轻壳**。                                                                                                                                                                         |
| `packages/client-runtime/src` |    258 |        ~60,153 | 跨端连接、重连与状态同步核心                                               | `apps/web-v2` **直接复用**。                                                                                                                                                                                                   |
| `packages/contracts/src`      |     96 |        ~31,662 | 前后端共享契约与 RPC 协议                                                  | **直接复用**，仅做向后兼容的可选字段扩展。                                                                                                                                                                                     |
| `packages/plugin-kernel/src`  |     18 |         ~5,704 | 插件微内核                                                                 | 独立服务端**直接复用**。                                                                                                                                                                                                       |

### 为什么“拆服务端”和“拆出 `apps/web-v2`”要一起做？

1. **服务端无需重写，但必须解耦生命周期**：`apps/server` 已内置 `build:exe`（Node SEA 单文件）、`__service-launcher`（`serviceLauncher.ts`）、`cli/service.ts`（`install/update/restart/status`）以及状态目录锁（`SERVER_EXIT_CODE_STATE_DIR_OWNED`）。拆开后支持「附着已有后台服务 / 按需拉起（可选关窗常驻）/ 纯远程零本地进程」，新客户端无需背负 1,390 行进程托管包袱，日常更新包可从 143 MB 降到 3–8 MB。
2. **现在是拆出 `apps/web-v2` 的黄金窗口**：目前 `apps/web/src/v2/*` 仅存在 4 处对旧 `apps/web` 的轻量导入（`~/state/environments`、`~/state/entities`、`~/connection/onboarding`、`~/components/settings/ConnectionsSettings.logic`），底层引擎全部已在 `@cobyte/client-runtime` 中。

---

## 3. 五套桌面壳候选全方位对比（Windows + macOS 双端并行）

围绕 **Windows + macOS 一套代码并行维护、极致轻量、高刷流畅、兑现 Web UI V2 原生光学材质（Win11 Mica + macOS Vibrancy + 无顶栏）** 评估 5 个候选方案：

| 候选方案                                                     | Win + macOS 双端并行度                         | 纯客户端壳体积           | 常驻内存                                          | 冷启动速度                    | V2 原生材质（Mica / Vibrancy / 无顶栏）                           | 核心优势                                                                                                                     | 核心短板与风险                                                                                                                                                  |
| :----------------------------------------------------------- | :--------------------------------------------- | :----------------------- | :------------------------------------------------ | :---------------------------- | :---------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. Tauri 2**（Rust + WebView2 / WKWebView）                | **高**（一套 Rust 壳 + 统一官方插件与 CI）     | **~3–15 MB**             | **~60–150 MB**                                    | **0.2–0.8s**                  | **完整原生支持**（Win11 DWM Mica + macOS `under-window` 毛玻璃）  | 真正独立 `.exe`/`.app`；无浏览器标题栏与扩展污染；独占快捷键（`Ctrl+W`/`Ctrl+B`）；原生拖拽真实路径、托盘、Keyring、自动更新 | 双引擎（Win=Chromium WebView2，Mac=Safari WKWebView）需在 Mac 测 CSS/IME 细节；Mac WKWebView 缺原生 CDP，AI 浏览器预览应改为 Server 侧 CDP 接管本机 Chrome/Edge |
| **2. 极简托盘 Daemon（Rust/Go）+ Chrome/Edge `--app` / PWA** | **最高**（零 WebView 代码，双端同为 Chromium） | **~3–6 MB**（前端 0 MB） | 共享 ~80–150 MB（隔离 Profile 会飙回 300–500 MB） | 热启 0.1–0.3s / 冷启 0.8–1.5s | **不支持**（强带 32–40px 浏览器标题栏，无原生 Mica 与透底毛玻璃） | 维护成本最低，双端 100% Chromium 一致，零 WebKit 兼容坑                                                                      | 严重折损 V2 颜值；受浏览器插件污染（翻译/Dark Reader/Vimium）；`Ctrl+W`/`Cmd+Q` 抢键误关；浏览器沙箱拖文件拿不到真实磁盘路径；依赖用户本机装有 Chrome/Edge      |
| **3. 瘦身版 Electron**（剥离 Server）                        | **高**（全平台同版本 Chromium）                | **~90–110 MB**           | **~250–350 MB**                                   | 1.5–3s                        | **完整支持**                                                      | 渲染 100% 确定；保留完整 `WebContentsView` + CDP 内嵌预览                                                                    | 体积、内存、冷启动下限卡死，仍背负重打包链（asar / V8 cache / Defender 锁文件）                                                                                 |
| **4. 手写原生壳**（ObjC + Win32 C++，N3 Code 路线）          | **极差**（两套语言、两套原生工程）             | **~3–8 MB**              | **~60–150 MB**                                    | 0.2–0.6s                      | 支持（但双端分别手写）                                            | 极致贴近系统 API                                                                                                             | 双倍维护成本，最不适合 Win + macOS 并行                                                                                                                         |
| **5. 全量 Rust 原生 GUI**（GPUI / Iced / egui）              | 中                                             | ~10–25 MB                | ~40–100 MB                                        | <0.2s                         | 需完全自绘                                                        | 性能极致                                                                                                                     | 丧失 `apps/web-v2`、Web/手机远程访问与插件 UI 生态复用，重写成本极高                                                                                            |

### 3.1 Tauri 2 本机实测验证（Windows 11 x64 PoC）

为验证 Tauri 2 并非「浏览器开 HTML」，我们在本机（Windows 11 x64、Rust `1.99.1`、`tauri 2.13.0`、`window-vibrancy 0.6`、系统 WebView2 `158.0.4370.61`）编译了零 Server 的独立 PoC（`cobyte-tauri2-demo.exe`）：

- **实测独立可执行文件体积**：**`3.18 MB`**（单文件已内嵌前端页面与图标，无外部依赖、无浏览器壳痕迹）；
- **已验证效果**：完全无边框窗口 + 自定义玻璃窗口按钮 + 顶栏拖拽 + 实时切换 Windows 11 原生 `DWM Mica 暗色` / `Mica 亮色` / `Acrylic 磨砂` 透底折射 + 应用独占 `Ctrl+B` 快捷键 + 毫秒级冷启动。

---

## 4. 为什么主流大厂仍普遍用 Electron，而 CoByte V2 反而适合 Tauri 2？

### 主流大厂（VS Code / Cursor / Slack / Discord / Notion / Figma / Obsidian）选 Electron 的 6 个现实原因

1. **历史时间线**：绝大多数立项于 2014–2020 年，而 Tauri 2.0 直到 2024 年底才正式发布，百万行存量代码与插件生态迁移成本过高。
2. **100% 确定性渲染省 QA 人力**：锁死同一版 Chromium，规避老版本 macOS Safari WebKit 和 Linux WebKitGTK 的引擎碎片化。
3. **内置 Node.js 插件运行时**：IDE / 笔记软件强依赖在宿主内直接运行海量第三方 JS/TS 与原生插件。
4. **深度操控浏览器内核**：WebRTC 底层编解码、复杂 WebGL、以及在主窗口内嵌无 CORS/CSP 限制的第三方页面（`WebContentsView` + CDP）在苹果 `WKWebView` 上受限。
5. **纯 JS/TS 团队栈统一**：避免传统前端团队维护 Rust 系统层。
6. **商业风险权重不同**：现代机器多 150MB 体积不易流失客户，但系统 WebView 兼容性故障会直接引发线上投诉。

### 为什么 CoByte V2 的局面完全不同？

1. **C/S 拆分直接消除了 Tauri 最大的短板（无 Node.js）**：`apps/server` 独立运行，Tauri 2 只需做 500–1,500 行 Rust 极薄窗口壳，同时保留完整 Node/TS 服务端与插件微内核。
2. **从零构建的 `apps/web-v2`**：没有 35 万行历史 CSS 债，可从第一天按现代 WebView2 + WKWebView 规范编写。
3. **AI 极大降低了薄 Rust 壳的维护门槛**：双端窗口、托盘、材质、发现/拉起 Server 胶水代码量极小且稳定。
4. **`V2HostBridge` 实现零锁定**：Phase 1–3 完成 `apps/web-v2` 后，浏览器 / `--app` / PWA 形态天然免费可用；Phase 4 再套上 **Tauri 2（首选候选）** 无需重写任何 UI 代码。

---

## 5. 已拍板的推进决策

1. **分支策略**：直接在当前 `feat/web-ui-v2-reboot` 分支上推进，不另拉新分支；旧版 `apps/web` 与旧版 `apps/desktop` 冻结不动。
2. **兼容边界（不做旧客户端包袱）**：
   - 旧 Client：冻结不管，不新增兼容代码；
   - 新 Client（`apps/web-v2` + 未来轻壳）：同时支持连**旧 Server（已有）**与**新独立 Server（本次落地）**。
3. **分阶段节奏**：
   - **Phase 1**：补齐 `apps/server` 独立发现文件（`~/.cobyte/userdata/server-runtime.json`，零明文密钥）、`ExecutionEnvironmentDescriptor` 可选能力字段、后台守护 CLI 体验与 `serviceLauncher.ts` 残留 `"t3"` 文件名清理；
   - **Phase 2**：将 `apps/web/src/v2/*` 物理独立拆出为 `@cobyte/web-v2`（`apps/web-v2`），落地 `V2HostBridge`，切断全部对旧 `apps/web` 的导入；
   - **Phase 3**：新客户端接入三模式连接器（自动附着本机后台 Server / 可选按需拉起并保持后台常驻 / 纯远程零本地进程）与版本不匹配提示；
   - **Phase 4（Phase 1–3 完成后推进）**：接入轻量跨平台桌面壳（**Tauri 2** 为首选主推形态，同时保留纯浏览器/PWA 免费入口）。

---

## 6. 跨设备续接清单：已核验代码索引、PoC 复现配方与待拍板问题

本节汇总了所有不依赖原聊天记录即可在另一台设备（Windows / macOS）无缝继续分析或直接开工的精确信息。

### 6.1 CoByte 代码现状精确索引（基于 `feat/web-ui-v2-reboot` @ `6d6189a2`）

- **服务端已具备的独立运行底座**：
  - `apps/server/package.json`：已有 `bin.cobyte = "./dist/bin.mjs"`、`build:exe`（Node SEA 构建）、Node `>=22.16` 约束及核心依赖（`@anthropic-ai/claude-agent-sdk`、`@cobyte/plugin-kernel`、`playwright-core`、`effect`、`node-pty`、`sharp`、`@ff-labs/fff-node`、`@napi-rs/keyring`）。
  - `apps/server/src/bin.ts`：已支持 `NodeSea.isSea()`、`__service-launcher`、`__process-launcher`。
  - `apps/server/src/binCli.ts`：已内置 `start`、`serve`、`up`、`status`、`service`、`update`、`install`、`uninstall`、`pair`、`auth`、`doctor`。
  - `apps/server/src/cli/service.ts`：已内置 `install`、`update`、`restart`、`uninstall`、`status`、`protect`。
  - `apps/server/src/serviceLauncher.ts`（1,670 行）：已实现多版本守护、锁机制与 `STATE_DIR_OWNED_EXIT_CODE = 78`。**已发现的待修清理项**：第 80 行仍写着 `process.platform === "win32" ? "cobyte.exe" : "t3"`，Phase 1 需改为 `"cobyte"`。
- **前后端共享契约**：
  - `packages/contracts/src/environment.ts`（第 237–247 行）：`ExecutionEnvironmentDescriptor` 已有 `environmentId`、`label`、`platform`、`serverVersion`、`orchestrationProtocolVersion`、`databaseMigration`、`capabilities`（含 `// cobyte-seam:capability-plugins`）。Phase 1 仅需追加可选字段 `runtimeMode` 与 `minV2ClientVersion`，即可零破坏兼容旧 V1 Server。
- **Web UI V2 当前文件清单与 Phase 2 需切断的 4 处旧耦合**：
  - 当前 V2 全部源码位于 `apps/web/src/v2/`：`shell/V2RootApp.tsx`、`shell/V2RootApp.browser.test.tsx`、`composer/V2Composer.tsx`、`directory/V2DirectoryPane.tsx`、`session/V2MessageStream.tsx`、`session/V2SessionHeader.tsx`、`data/useV2WorkspaceData.ts`、`data/showcaseData.ts`、`state/appearanceStore.ts`、`state/popoverStore.ts`、`styles/v2.css`。
  - 当前挂在旧版 `apps/web/src/routes/__root.tsx` 中。
  - Phase 2 需要抽离/替换的全部旧 `apps/web` 导入（共 5 处，底层引擎均已在 `@cobyte/client-runtime` 中）：
    1. `~/state/environments`（`useEnvironments`）
    2. `~/state/entities`（`useProjects`、`useVisibleThreadShells`、`useThreadVisibleTurnItems`）
    3. `~/connection/onboarding`（`connectPairing`）与 `~/state/use-atom-command`
    4. `~/components/settings/ConnectionsSettings.logic`（`parsePairingUrlFields`）
    5. `~/env`（`isElectron`）→ 统一收口到 `V2HostBridge`。
  - Workspace 配置：`pnpm-workspace.yaml` 已包含 `apps/*`，新建 `apps/web-v2` 会自动注册为 `@cobyte/web-v2`。
- **旧版 Electron 壳现状（冻结参考）**：
  - `apps/desktop/src/` 包含 18 个子目录（`app`、`backend`、`electron`、`i18n`、`ipc`、`permissions`、`plugins`、`preview`、`relay`、`settings`、`shell`、`snapShot`、`ssh`、`telemetry`、`updates`、`window`、`wsl`），其中 `backend/DesktopBackendManager.ts` 单文件 1,390 行（健康探针 `/.well-known/cobyte/environment`）。
  - 当前 `release/` 中 Windows x64 NSIS 安装包约 `143.16 MB`。

### 6.2 Tauri 2 实测 PoC 复现配方（Windows 11 x64 实测 `3.18 MB`）

本机已实测通过的极简验证配方（Windows 11 x64、`rustc 1.99.1`、`tauri 2.13.0`、`window-vibrancy 0.6`、WebView2 `158.0.4370.61`；本机未入库临时 Demo 曾建在 `.cobyte/tauri2-demo/`）：

- `Cargo.toml`：`tauri = "2"`、`window-vibrancy = "0.6"`、`serde`、`serde_json`、`[build-dependencies] tauri-build = "2"`；release 优化项 `lto = true`、`opt-level = "s"`、`strip = true`、`codegen-units = 1`、`panic = "abort"`。
- `tauri.conf.json`：`app.withGlobalTauri = true`，主窗口配置 `decorations = false`、`transparent = true`、`shadow = true`，`build.frontendDist = "./dist"`。
- 双端原生透底材质调用：
  - Windows 11：`window_vibrancy::apply_mica(&window, Some(true | false))`，Win10 回退 `apply_acrylic`；
  - macOS：`window_vibrancy::apply_vibrancy(&window, NSVisualEffectMaterial::UnderWindowBackground, None, Some(14.0))`。
- 国内网络编译提速：在局部 `.cargo/config.toml` 配置 `rsproxy-sparse`（`sparse+https://rsproxy.cn/index/`）替换 `crates-io`。

### 6.3 在其他设备上继续分析/拍板的 4 个待定项

1. **macOS WKWebView 视觉实测（锁定 Phase 4 前必做）**：在 macOS 机器上用 Safari / Tauri 2 PoC 实测 V2 的 `obsidian-aurora` / `daylight-ice`、`T0/T1/T2` 毛玻璃分级、中文 IME 输入法与容器查询，量化 WebKit 与 Chromium 的真实差异。
2. **内置浏览器预览（Preview）架构**：确认 Phase 4 切 Tauri 2 后，AI 浏览器自动化（`official.preview` / `playwright-core`）是否统一改为 Server 侧通过 CDP 接管本机 Chrome/Edge，还是额外保留只读轻量内嵌子视图。
3. **独立 `cobyte-server` 默认分发策略**：配合 ~10 MB 新客户端时，服务端默认采用：① 复用本机 Node `>=22`（仅 ~10–15 MB，最轻）、② 按需下载 Node SEA 单文件到 `~/.cobyte/bin/`（~45–60 MB，零 Node 门槛）、还是 ③ 自动探测两者并存。
4. **启动 Phase 1 编码时机**：在任意设备审阅完本组文档后，直接按 `tasks.md` 的 `1.1–1.5` 在 `feat/web-ui-v2-reboot` 启动实施。
