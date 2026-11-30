# 10 · CoByte 全平台轻量化远程客户端、插件复用与极简中转架构设计

> **文档状态**：架构、极致安全与移动端性能红线、Telegram 式 UI 规格与分步实施计划已定稿（**已拍板：第一要素 = 极致远控安全与移动端性能流畅 + 首轮强制零信任 E2EE/PoP + Preact ≤ 120 KB Core + 方案 B 新目录/UI 直用 `CoByte` + 2A 垂直闭环 + Telegram 基线；当前仅封板文档，暂不开工写代码**）
> **过渡红线**：在新版全平台客户端通过真机日常验收并稳定替代前，**原封不动保留现有 [`apps/mobile`](../../apps/mobile) 及其 iOS TestFlight 出包路径**，确保日常使用零中断。
> **核心真源对齐**：严格遵守 [AGENTS.md](../../AGENTS.md)、[seam-ledger.json](../../seam-ledger.json)（14 处上游保护缝隙零破坏）、零遥测门禁（[`scripts/check-zero-telemetry.ts`](../../scripts/check-zero-telemetry.ts)）、既有的插件协议（[`packages/plugin-sdk`](../../packages/plugin-sdk)、[`packages/plugin-ui-renderer`](../../packages/plugin-ui-renderer)）以及 [11-cobyte-rebrand-plan.md](./11-cobyte-rebrand-plan.md) 的 `CoByte` 品牌过渡边界。

---

## 一、背景、定位与总体设计原则

### 1.1 为什么要重做，而不是继续背旧 `apps/mobile` 或硬改 `apps/web`？

基于当前仓库实测基线（2026-11-28）：

| 现状资产                                | 实测体量与复杂度                                                                                                                                                 | 面向移动/远程场景的根本瓶颈                                                                                                              |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| 现有 [`apps/mobile`](../../apps/mobile) | **82.87 MB**（不含 `node_modules`）、1,954 个跟踪文件、12 个原生模块（含 47 MB `GhosttyKit.xcframework`）、148 个原生代码文件、全仓 39 个 patch 中独占 **18 个** | 重度绑定 Expo SDK 58 / RN 0.88 / Clerk / EAS / 云 Mac 近 10 GiB 编译缓存；定位是商业云全功能移动 IDE，与 CoByte 轻量零遥测插件化理念错位 |
| 现有 [`apps/web`](../../apps/web)       | 构建产物 `apps/web/dist` 高达 **275.91 MB**（含 docx/xlsx/pptx WASM、11 MB 字体、pdfjs、Ghostty WASM 与完整桌面工作台）                                          | 面向本地 Electron 桌面重度工作台设计，难以同时兼顾手机首屏秒开与弱网极低流量                                                             |
| 现有连接模型                            | [`packages/client-runtime`](../../packages/client-runtime) 偏向桌面常驻 WebSocket，切网/锁屏/短断易触发连续重连与全量状态焦虑                                    | 手机切 Wi-Fi/5G、锁屏挂起、远程弱网下体验割裂、耗电且打扰用户                                                                            |

### 1.2 第一要素与六条核心架构原则

> **最高设计准则（第一要素）**：本项目远程客户端与中转体系的**不可妥协第一要素是「极致的安全（远控安全）」与「极致的性能（移动端性能、60/120fps 流畅度与低功耗）」**。  
> **让路原则**：一切便利性、舒适度与视觉美观**必须服从并服务于第一要素**——**安全 > 便利**（绝不为了少点一次确认而放宽配对指纹、设备私钥签名或高危远控门禁）、**流畅 > 视觉炫技**（绝不为了动效华丽而引入掉帧毛玻璃、常驻重绘动画或膨胀运行时）。

1. **一源四端、免装可用**：同一套极轻前端代码（`apps/remote`）同时服务 **手机纯 HTML/PWA（免安装）**、**远程 PC 浏览器 HTML（免安装）**、**iOS App** 与 **Android App**。
2. **核心极限瘦身、按需下载**：禁用重型前端全家桶与 `effect` 运行时，采用 **Preact（~3 KB）+ 细粒度信号 + Web Worker 卸载**，将 Core JS+CSS 首包硬压至 **≤ 120 KB gzip（硬顶 150 KB gzip）**；所有重型视图/工具能力做成可选模块，**用啥开啥、开啥下啥、关了可清缓存**。
3. **跨端插件不双写**：业务插件跑在宿主 Server，UI 走统一的 12 冻结声明式原语与响应式 `sandboxHtml`，共享重型前端模块走统一 Web ESM/WASM 包，PC 与移动端共享同一套扩展生态。
4. **游戏化低扰动通信**：彻底抛弃「断 1 秒就疯狗式重连」模型；**没事静默待机、主动操作走幂等签名 `Req/Resp`、外部变化靠轻量心跳摘要同步（晚几秒无妨）、仅在看运行中会话时按需开流、后台靠推送唤醒**。
5. **分级懒加载 + 60/120fps 流畅渲染 + 可选本地缓存**：首屏只拉会话列表与状态 → 点开才分页拉正文 → 媒体先缩略图/视频封面、点开或空闲再拉原件；叠加 Worker 卸载、流式 `rAF` 批合并、Markdown 块冻结与虚拟滚动，用户可选 **无痕不落盘 / 本地增量缓存**。
6. **首轮零信任 E2EE + 极简盲转发中转 + 零遥测**：首轮即落地客户端↔宿主应用层 **E2EE + 设备不可导出私钥签名（PoP）**；单二进制 Go 中转（`infra/cobyte-relay`，RSS < 25 MB、单跳延迟 < 2ms、零解密能力、零落盘、零 Clerk/Cloudflare 依赖），仅作二进制多路复用哑管道与脱敏推送中继。

---

## 二、仓内独立目录拓扑、方案 B 命名策略与工程隔离

结合既有 [`pnpm-workspace.yaml`](../../pnpm-workspace.yaml)（`apps/*`、`packages/*`、`plugins/*`、`infra/*`）与 [`knip.jsonc`](../../knip.jsonc)，所有新增能力按**「契约共享、构建隔离、原生壳外置、零重运行时污染」**落位，**不污染 PC 桌面打包、不破坏现有 `apps/mobile`、不新增上游保护区缝隙**；命名采用已拍板的 **方案 B**：**所有新建目录、新包名与对外 UI/PWA/App 展示直接采用 `CoByte` 命名**，仅对接当前仓库存量内核的边界（插件清单文件名、宿主数据路径、内核 SDK 依赖）暂沿用 `@cobyte/*` / `~/.cobyte/`，待 [11-cobyte-rebrand-plan.md](./11-cobyte-rebrand-plan.md) Wave 2 执行全仓更名时统一切换。

```text
cobyte-repo/
├─ apps/
│  ├─ desktop/                # 既有：PC Electron 桌面壳（不变）
│  ├─ web/                    # 既有：PC 桌面工作台（不变；中期逐步共享 packages/ui-modules）
│  ├─ server/                 # 既有：核心服务端（复用 OrchestrationV2 Shell/Thread 增量协议）
│  ├─ mobile/                 # 既有：★ 原封不动保留，继续供当前 iOS TestFlight 日常使用直至 Phase 4 退役
│  └─ remote/                 # ★ 新增（@cobyte/remote，进 pnpm workspace）：CoByte 全平台轻量前端（HTML/PWA + 模块装载器）
│                             #   技术栈：Preact (~3 KB) + 细粒度信号 + 专用 Web Worker + 纯 CSS 变量（Core ≤ 120 KB gzip）
│                             #   运行时仅依赖 0 依赖的 @cobyte/plugin-ui-renderer 与 @cobyte/surface-bridge
│                             #   ★ 严禁运行时引入 @cobyte/contracts（其依赖 effect 运行时），仅允许 import type；
│                             #     严禁引入 React 19 全家桶 / Electron / Clerk / Expo / RN / Office WASM 等重依赖
├─ mobile-shell/              # ★ 新增（刻意置于 apps/* 之外，独立 package.json，不进根 lockfile）：
│                             #   CoByte Capacitor 极薄 iOS / Android 原生壳（dev.cobyte.mobile / cobyte://）
│                             #   内置 Secure Enclave / StrongBox 密钥桥与 ~1–2 MB 通用原生系统扩展
│                             #   构建时直接打包 apps/remote/dist，PC 桌面构建零感知
├─ infra/
│  ├─ relay/                  # 既有：上游 Cloudflare/Clerk relay（不变）
│  └─ cobyte-relay/           # ★ 新增（纯 Go 模块，零 CGO，无 package.json，pnpm 完全忽略）：
│                             #   单二进制零知识盲转发中转（WS+yamux 零分配隧道 + 限流熔断 + 脱敏推送中继 + 可选静态托管）
├─ packages/
│  ├─ contracts/              # 既有：含 effect 依赖，仅允许 apps/remote 做 import type 编译期复用
│  ├─ plugin-sdk/             # 既有：插件清单与服务端上下文契约（暂沿用 @cobyte/plugin-sdk）
│  ├─ plugin-ui-renderer/     # 既有（实测 0 运行时依赖）：12 冻结声明式原语协议 + iframe 沙箱桥
│  ├─ surface-bridge/         # ★ 新增（@cobyte/surface-bridge，0 重依赖）：通知/快捷回复/实时状态/小组件/分享统一契约
│  └─ ui-modules/             # ★ 新增（@cobyte/ui-* 标准 Web ESM+WASM 按需功能包，PC 与 apps/remote 共用）：
│     ├─ diff-viewer/         #   精细代码 Diff 与文件树审阅
│     ├─ terminal-lite/       #   轻量 Web 终端
│     ├─ doc-preview/         #   PDF / docx / xlsx / pptx（各自拆独立子包）
│     ├─ math-mermaid/        #   KaTeX 公式与 Mermaid 图表
│     ├─ voice-studio/        #   语音输入 / 朗读
│     └─ quick-commands/      #   快捷指令与模板面板
└─ plugins/
   └─ plugin-remote-gateway/  # ★ 新增（@cobyte/plugin-remote-gateway，插件 ID：builtin.remote-gateway）：
                              #   过渡期清单暂用 cobyte-plugin.json，缓存目录暂用 getCoBytePaths() 下的 cache/thumbs/
                              #   ① 宿主出站长连 cobyte-relay（带一键急停/踢设备控制面）
                              #   ② 应用层 E2EE 会话引擎（ECDH P-256 + HKDF-SHA256 + AES-256-GCM + 64KB 分块媒体加密）
                              #      与设备不可导出私钥 PoP 验签 + ±30s/nonce 防重放 + 6 位 SAS 配对指纹
                              #   ③ 极简游戏化协议网关（hb / sync / cmd / stream 适配既有 Orchestrator-v2）
                              #   ④ 基于根目录已装 sharp 的缩略图/视频封面按需生成与本地 LRU 缓存
                              #   ⑤ 按需前端模块清单与静态 chunk 托管（宿主私钥签名 + SHA-256 双校验）
                              #   ⑥ 推送事件路由与锁屏快捷回复安全验签入口
```

**门禁与依赖实测兼容说明**：

- 经实测仓库包依赖：[packages/contracts/package.json](../../packages/contracts/package.json) 显式依赖 `effect` 运行时，而 [packages/plugin-ui-renderer/package.json](../../packages/plugin-ui-renderer/package.json) 为 **0 运行时依赖**；因此 `apps/remote` 构建配置必须强制拦截 `effect` 进入客户端 bundle，仅允许编译期 `import type` 复用契约类型；
- 开工后仅需在 `knip.jsonc`（及 `scripts/knip-schemas.test.ts`）登记 `apps/remote`、`packages/surface-bridge`、`packages/ui-modules/*`，在 `apps/web/gt.config.json` 的 `ignore` 中排除新包；
- `mobile-shell/` 与 `infra/cobyte-relay/` 不在 pnpm workspace 内，不影响根依赖安装、桌面端 `build-desktop-artifact.ts` 与现有 CI；
- `plugins/plugin-remote-gateway` 复用现有 `kernel-mount` 下的插件挂载面（若需开放远程网关路由 `/api/plugins/builtin.remote-gateway/*`，仅在 `apps/server/src/plugins/` 自主插件目录内扩展，不改动上游保护区核心状态机）。

---

## 三、总体架构全景

```mermaid
flowchart TB
  subgraph Clients["CoByte 全平台极轻前端 (apps/remote · Preact Core ≤ 120KB gzip · Web Worker 卸载)"]
    W1["手机浏览器 HTML / PWA<br/>(免安装 · WebCrypto 非导出私钥)"]
    W2["远程 PC 浏览器 HTML<br/>(免安装 · 无痕自动锁屏清密钥)"]
    N1["iOS / Android 新原生壳<br/>(mobile-shell Capacitor + Secure Enclave/StrongBox)"]
  end

  subgraph Reuse["跨端统一复用层 (0 重运行时依赖)"]
    U1["12 原语声明式渲染器 + 硬隔离 sandboxHtml"]
    U2["按需前端模块 (packages/ui-modules/* · 签名+SHA256双验)"]
    U3["Surface Capability Bridge (@cobyte/surface-bridge)"]
  end

  subgraph Net["游戏化低扰动 + 首轮零信任 E2EE 通信层"]
    P1["空闲静默 + 低频加密心跳摘要 (10-15s · ~100B)"]
    P2["主动操作 Req/Resp (ECDSA-P256 PoP 签名 + 防重放)"]
    P3["活跃会话按需流 (rAF批合并 · 跑完即退静默)"]
  end

  subgraph Relay["极简零知识盲转发中转 (infra/cobyte-relay · Go 单二进制 RSS<25MB)"]
    R1["WS + yamux 零分配二进制隧道 (限流/熔断 · 0解密)"]
    R2["脱敏推送中继 (APNs / FCM / WebPush)"]
    R3["可选静态托管 apps/remote/dist"]
  end

  subgraph Host["本地 PC 宿主 (Server + builtin.remote-gateway)"]
    H1["既有 OrchestrationV2<br/>ShellStream / ThreadStream / BoundedPaging"]
    H2["插件内核与审批审计总线<br/>(所有业务插件只写一份 · 高危远控默认封禁)"]
    H3["builtin.remote-gateway<br/>(出站隧道 / E2EE+PoP验签 / 一键急停 / sharp缩略图 / 签名模块托管)"]
  end

  W1 & W2 & N1 --> Reuse --> Net
  Net -->|"局域网 / Tailscale 直连 (E2EE + PoP)"| H3
  Net -->|"远程中转 (TLS + 应用层 E2EE 盲转发)"| R1
  R1 <-->|"宿主 PC 主动出站长连 (免公网IP)"| H3
  H3 -->|"后台/锁屏脱敏或端内加密事件"| R2
  R2 -->|"APNs / FCM / LiveActivity"| N1
  R2 -->|"WebPush"| W1
  N1 -.->|"锁屏通知栏快捷回复 (一次性 actionToken)"| R1
  H3 <--> H1 & H2
```

---

## 四、能力总对照表：Web/PWA vs 现有 iOS (`apps/mobile`) vs 新原生壳 (`mobile-shell`)

> 图例：`✅` 原生/完整支持 · `🟡` 部分支持或按平台能力降级 · `❌` 平台物理限制不支持或未提供

| 能力维度                      | 现有 iOS (`apps/mobile` · RN/Expo)                                                 | 新版 Web / PWA (`apps/remote` · 手机 & 远程 PC HTML)                           | 新版原生壳 (`mobile-shell` · iOS & Android)                                                      | 关键取舍与边界说明                                           |
| ----------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------ |
| **仓库与包体重量**            | ❌ 极重（源码 82.87 MB、12 原生模块、18 个 pnpm patch、近 10 GiB 云 Mac 构建缓存） | ✅ **极限轻量**（Preact Core **≤ 120 KB gzip**，0 `effect`/原生编译）          | ✅ **轻量**（纯 Web 壳 + 极薄系统扩展，IPA/APK 目标 < 8–12 MB，0 RN patch）                      | 彻底摆脱 Expo/RN 补丁地狱、47 MB Ghostty 与重型前端运行时    |
| **免安装直接使用**            | ❌ 必须 TestFlight / 签名安装                                                      | ✅ **打开网址/扫码即用**（手机 Safari/Chrome + 远程 PC 浏览器通吃）            | 🟡 需安装一次壳（内含锁定版轻前端，避免公网静态源篡改风险）                                      | 外出借别人电脑或临时手机可直接跑 HTML 无痕模式               |
| **远程 PC 宽屏适配**          | ❌ 仅移动端                                                                        | ✅ **自动响应为多栏工作台**（列表 + 对话 + 右侧 Diff/插件面板）                | 🟡 iPad / 安卓平板自动双栏                                                                       | 同一套响应式布局覆盖手机、平板、远程 PC                      |
| **后台消息推送**              | ✅ APNs（依赖 Clerk/T3 云中继体系）                                                | 🟡 **Web Push**（Android Chrome 直接支持；iOS 16.4+ 需「添加到主屏幕」后可用） | ✅ **APNs（iOS）+ FCM / 自建长连保活（Android 无 GMS 机型）**，走自建 `cobyte-relay`             | 彻底脱离第三方商业云与 Clerk                                 |
| **通知栏快捷回复 / 直接审批** | 🟡 受限于既有实现与云通道                                                          | ❌ 浏览器规范不支持通知栏内联打字回复（仅支持点击跳回页面）                    | ✅ **iOS `UNTextInputNotificationAction` + Android `RemoteInput`**，锁屏直接回消息或点安全审批   | 高风险控制面审批仍受设备密钥 + 生物识别门禁保护              |
| **灵动岛 / 锁屏实时进度**     | ✅ 已有 Live Activity（重绑定原生模块）                                            | ❌ 浏览器无锁屏常驻 API（仅前景标签页红点/标题闪烁）                           | ✅ **iOS Live Activity 灵动岛 + Android 常驻进度通知条**（由通用极薄壳承接，插件驱动开关与文案） | 关掉对应插件即 0 推送、0 电量消耗                            |
| **桌面小组件（桌面提示）**    | ✅ 已有 Widget（紧耦合原工程）                                                     | ❌ 仅支持主屏快捷图标（无动态卡片）                                            | ✅ **iOS WidgetKit + Android AppWidget**（待审批数、运行状态、一键语音/新任务）                  | 通用数据槽模板，插件可喂数据                                 |
| **开屏提示 / 系统快捷入口**   | ✅ Quick Actions / Sharing Extension                                               | 🟡 URL Deep Link 直达指定线程/审批页；无系统共享面板扩展                       | ✅ **图标长按快捷菜单、系统分享接收（微信/相册图文直派 Agent）、Deep Link、Siri 快捷指令**       | 极薄原生入口直接路由进轻前端对应视图                         |
| **通信连接与弱网表现**        | ❌ 强依赖常驻 WS，切网/锁屏易频繁触发重连提示                                      | ✅ **游戏化静默待机 + 签名 `Req/Resp` + 低频心跳摘要**，切网无感、不疯狂重连   | ✅ **同左 + 前后台自动休眠（后台 0 心跳，全靠推送唤醒）**                                        | 彻底解决 CoByte 稍断就一直重连的痛点                         |
| **分级同步与媒体懒加载**      | 🟡 已有 Shell/Thread 分离，无服务端 WebP 缩略图分级与用户可选无痕开关              | ✅ **列表→正文→缩略图→原件 4 级调度 + 虚拟滚动 + 3 档本地存储（含无痕）**      | ✅ **同左 + 原生沙箱磁盘 LRU 缓存（离线秒开更稳）**                                              | 360px WebP (~10–25 KB) 端到端加密传输，视频走 64KB 分块 AEAD |
| **跨端插件与按需下载**        | ❌ v0.1/v0.2 仅只读 outbox，原生插件 UI 遥遥无期                                   | ✅ **原生支持 12 原语 JSON + 硬隔离 `sandboxHtml` + 签名按需模块下载/清理**    | ✅ **与 Web/PWA 100% 同源复用**，开啥下啥、关了清缓存                                            | 所有业务插件与 PC 桌面端写一份即全端生效                     |
| **远控安全与密钥硬件隔离**    | ✅ 原生 Keychain（但强绑第三方云中继）                                             | ✅ **首轮 E2EE + WebCrypto 不可导出私钥 PoP 签名 + 无痕 15min 自动锁屏清内存** | ✅ **首轮 E2EE + Secure Enclave/StrongBox 硬件私钥 + FaceID 锁 + 推送端内解密 + 静态包签名锁定** | 兼顾公用电脑无痕安全与主力手机零信任最高安全等级             |
| **维护与发版摩擦**            | ❌ 极高（禁用 OTA 后每次改 JS 都要云 Mac 重新 archive 传 TestFlight）              | ✅ **极低**（服务端/中转更新静态资源即刻全端生效）                             | ✅ **低**（原生壳极少改动，仅原生能力增减时需重打壳；插件与业务 UI 全部免发版热更新）            | 彻底扭转维护投入产出比                                       |

---

## 五、核心边界总账：插件复用 / 按需下载 / 必须随应用发版

本节给出明确的**三张边界账本**，作为后续研发判断「代码放哪层、要不要发新包」的唯一依据。

### 5.1 哪些插件可跨端直接复用（PC 桌面 + 远程 PC HTML + 手机 HTML + 新原生壳，只写一份）

| 复用类别                   | 具体示例                                                                                                                                               | 编写位置                                     | PC 与移动如何做到不分开写                                                                                                               |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| **服务端业务插件**         | `egress-guard`（出站防火墙）、`token-optimizer`（省 Token/X-Ray）、`bots-core` + `napcat-qq` / 飞书 / 钉钉、额度监控、定时任务、PR 助手、动态 Provider | `plugins/*` 或 `~/.cobyte/plugins/`          | 100% 跑在宿主 CoByte Server，各端通过统一 `plugins.list / invoke / subscribe` 消费（手机蜂窝网自动传 `qos="interactive"` 屏蔽低优日志） |
| **声明式插件 UI**          | 控制中心面板、KPI 卡片、审批队列、设置项、日志流、状态栏项                                                                                             | 插件输出 `JsonNode`（严格 12 冻结原语）      | 插件只描述语义树；PC 桌面渲染为多栏/弹窗，手机端渲染为底部 Sheet / 触控大卡片，**插件作者零双端代码**                                   |
| **响应式沙箱微应用**       | 任务看板、2D 工厂、复杂图表、可视化上下文账单、自定义仪表盘                                                                                            | 插件自带 `sandboxHtml`                       | 统一运行在 `PluginSandboxFrame`（四条件 nonce 握手 + 响应式 CSS），PC 侧栏与手机全屏弹窗直接共用同一份 HTML                             |
| **共享前端重模块包**       | 精细代码 Diff、轻量终端、PDF/Office 预览、数学公式/Mermaid、语音工作台、快捷指令面板                                                                   | `packages/ui-modules/*`（标准 Web ESM+WASM） | 基于统一标准 Web 模块规范打包；`apps/remote` 按需动态加载，PC `apps/web` 中期直接复用同一批包                                           |
| **系统提醒与快捷交互规则** | 「任务完成通知」「报错强提醒」「待审批推送」「灵动岛进度模板」「小组件显示字段」                                                                       | 插件调用 `packages/surface-bridge` 事件契约  | 插件只发抽象语义事件（`surface.notify` / `surface.liveStatus` / `surface.widget`），各端壳按本端最强能力自动呈现或降级                  |

### 5.2 哪些模块支持「用啥开啥、按需下载、关了可删」（免原生发版）

Core 核心包严格锁定在 **≤ 120 KB gzip（硬红线 ≤ 150 KB gzip，0 `effect` / React 重运行时）**，仅含连接/中转配置、WebCrypto E2EE/PoP 安全引擎、专用 Worker 桥、游戏化同步引擎、虚拟滚动会话列表与轻量聊天流、基础增量 Markdown/纯文本代码块、审批与提问卡、缩略图查看、12 原语渲染器、插件/模块管理器。其余功能全部按需下载：

| 按需模块 ID                 | 功能范围                                | 预计体积        | 默认状态     | 下载来源与缓存位置                                                                             | 关闭/卸载效果              |
| --------------------------- | --------------------------------------- | --------------- | ------------ | ---------------------------------------------------------------------------------------------- | -------------------------- |
| `ui.diff-viewer`            | 文件树 + 语法高亮 + 行级/块级 Diff 审阅 | ~180–350 KB     | 关闭         | 宿主 Server（经直连/中转）或自配静态源；校验宿主签名 + SHA-256 后存入 Cache API / App 缓存目录 | 立即卸载内存并支持一键删盘 |
| `ui.terminal-lite`          | 远程交互式终端（轻配 xterm）            | ~150 KB         | 关闭         | 同上                                                                                           | 同上                       |
| `ui.doc-pdf`                | PDF 渲染器（按需拉取 pdfjs 子包）       | ~1.2 MB         | 关闭         | 同上（遇 PDF 点击时可弹窗提示一键开启）                                                        | 同上                       |
| `ui.doc-office`             | Office 文档（docx/xlsx/pptx）独立子包   | 按格式各 2–8 MB | 关闭         | 同上（彻底移除主包 50 MB+ WASM 负担）                                                          | 同上                       |
| `ui.math-mermaid`           | KaTeX 数学公式 + Mermaid 流程图渲染     | ~350 KB         | 关闭         | 同上                                                                                           | 同上                       |
| `ui.code-langs/*`           | 小众编程语言高亮词法包                  | 每种 5–30 KB    | 按需         | 遇到对应代码块自动或按开关拉取                                                                 | 可随 LRU 自动淘汰          |
| `ui.voice-studio`           | 语音录制、端侧 VAD、TTS 播报            | ~80 KB          | 关闭         | 同上                                                                                           | 同上                       |
| `ui.quick-commands`         | 快捷指令栏、Prompt 模板与变量填充       | ~40 KB          | 关闭         | 同上                                                                                           | 同上                       |
| `assets.themes` / `locales` | 额外主题色板、扩展图标集、非默认语言包  | 10–100 KB       | 按需         | 同上                                                                                           | 同上                       |
| 社区插件 `sandboxHtml`      | 第三方/自定义插件沙箱页面资源           | 随插件而定      | 仅打开面板时 | 随宿主 `revision` 校验缓存                                                                     | 禁用插件即清理             |

> **完整性与供应链安全铁律**：所有按需下载模块必须通过 `modules-manifest.json` 的 **宿主私钥签名（ECDSA-P256）+ SHA-256 双重校验**（防止中转或静态源被攻破后投毒替换模块代码）；默认直接从用户自己的宿主 Server 下发，不连任何第三方遥测 CDN。

### 5.3 哪些功能必须随原生应用发版（物理边界与极薄壳解法）

必须诚实遵守 iOS / Android 操作系统的代码签名与扩展机制边界——**以下能力不能运行时动态下载原生二进制，必须随 `mobile-shell` 原生发版编入 IPA / APK**：

| 必须随壳发版的原生项                                                                                  | 原因（OS 物理/审核限制）                                                 | 极薄化设计（控制体量 ≤ 1–2 MB）                                                                                                                                  | 动态插件化程度                                                         |
| ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| **iOS `WidgetKit` / Android `AppWidget`**（桌面与锁屏小组件）                                         | iOS/Android 要求小组件为预编译原生 Extension / Receiver                  | 仅内置 3 种通用卡片模板（状态汇总 / 待审批列表 / 快捷入口），不含具体插件业务逻辑                                                                                | ✅ **内容、指标字段、点击路由与开关 100% 由宿主/插件下发 JSON 驱动**   |
| **iOS `ActivityKit`（灵动岛 / Live Activity）**                                                       | Apple 要求 Live Activity 视图编译在 Widget Extension 内                  | 仅内置 1 套通用进度胶囊模板（标题、状态徽章、进度条、当前步文案、deeplink）                                                                                      | ✅ **何时开启、更新频率、展示哪类任务由插件规则控制，关插件即 0 推送** |
| **iOS `Notification Service Extension` + `UNNotificationCategory` / Android `RemoteInput`**           | 锁屏解密推送正文、挂载通知栏输入框与「批准/拒绝」按钮必须注册原生扩展    | 极简几十行原生代码：用 Keychain 密钥解密 payload + 回调中转 HTTPS POST 快捷回复接口                                                                              | ✅ **按钮文案、哪些事件允许快捷回复、是否脱敏全由插件配置决定**        |
| **iOS `Share Extension` / Android Share Intent**                                                      | 系统分享面板入口必须声明在原生清单与扩展内                               | 极薄中转页：接收文字/链接/图片后写入共享容器并唤起主 App 投递给指定线程                                                                                          | ✅ 投递目标、快捷预设由插件配置决定                                    |
| **系统权限与原生桥接**（APNs/FCM、FaceID/指纹、Keychain/Keystore、原生相册/文件、触觉反馈、后台唤醒） | 涉及 `Info.plist` / `AndroidManifest.xml` 与 OS 签名能力（Entitlements） | 统一封装为极薄 Capacitor 原生插件层暴露给 `packages/surface-bridge`                                                                                              | ✅ 仅当新增从未声明过的系统权限或原生 Extension 类型时才需重打原生壳   |
| **App Store 审核合规提示（仅公开上架时适用）**                                                        | Apple 审核指南 2.5.2 禁止下载任意改变核心功能的可执行代码                | 自用 TestFlight / 个人签名与 Android APK 无阻塞；若未来公开上 App Store，前端按需模块遵循「受控视图/文档渲染资产 + 声明式 JSON 驱动 + 沙箱只读展示」，核心壳随审 | —                                                                      |

### 5.4 后期特色交互插件规划（Phase 3+ 可选扩展，不挤占首轮 Core）

以下面向多 Agent 移动操控场景的特色布局与交互模式，均按 **独立可开关插件 / 按需模块** 归入后期扩展设计，复用同一份同步状态与 `Req/Resp` 协议，用户按场景按需开启、关闭零负担：

| 后期插件 / 模块 ID                       | 特色定位                                  | 形态与所属层                                 | 核心价值                                                                                                                 |
| ---------------------------------------- | ----------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `ui.decision-deck`                       | **决策卡片栈（Decision Deck）**           | 前端按需视图模块                             | 将多 Agent 的待审批项与 `ask_question` 聚合成可左右/上滑的实体卡片堆，通勤单手快速清阻塞（高风险卡仍强制生物识别防误滑） |
| `ui.dock-bays`                           | **船坞指挥台（Dock Bays）**               | 前端按需视图模块                             | 顶部多舱位实时进度轨道 + 结构化步骤视窗 + 边缘手势瞬切舱位 + 多舱广播派活                                                |
| `ui.voice-ptt`（并入 `ui.voice-studio`） | **单手对讲机与语音回执（Thumb-Arc PTT）** | 前端按需模块 + 原生音频/TTS 桥               | 操作全部下沉至下半屏拇指扇区，按住说话并投递到指定项目舱位，配合 15 字语音摘要播报实现通勤免看屏                         |
| `ui.context-lens`                        | **人话精简视图 & 事件节点速跳标尺**       | 前端轻量交互扩展（可按需或随主布局择优吸收） | 一键切换「结论/缩略图/审批精简模式」与「完整工程日志模式」，并支持通过报错/截图/审批节点索引快速定位                     |
| `plugin.night-guard`                     | **夜间值班规则与早报汇总**                | 宿主服务端插件 + `surface-bridge` 规则       | 按时段分级静音（夜间仅严重报错/阻塞唤醒），定时任务产出自动折叠为次日单张早报卡片                                        |

---

## 六、游戏化低扰动通信模型（告别频繁重连）

针对 CoByte 现状「网络稍抖或切一下后台就一直显示重连、不断重拉流」的痛点，新端采用类似**网络游戏「静默待机 + 心跳摘要 + Req/Resp 指令 + 按需战斗流」**的通信模型。

### 6.1 双链职责彻底分离

- **链路 A（本地 PC 宿主 ↔ 自建中转 `cobyte-relay`）**：PC 端插电且网络稳定，由 `builtin.remote-gateway` 维持 **1 条**出站长连（应用层 30s 心跳 + 温和退避），只做盲转发隧道打通与后台脱敏事件送达，并支持宿主一键急停秒断。
- **链路 B（手机 / 远程 PC 客户端 ↔ 中转或直连宿主）**：**不强迫维持永不断线的 WebSocket！** 所有业务报文走客户端↔宿主应用层 E2EE 加密信封，全程围绕 4 个显式活动状态运转：

```mermaid
stateDiagram-v2
  [*] --> IDLE: 启动完成 / 恢复本地缓存
  IDLE --> REQ_RESP: 用户主动操作 (发消息/点审批/点开会话/点刷新)
  REQ_RESP --> IDLE: 回包完成 (无活跃任务)
  REQ_RESP --> ACTIVE_STREAM: 进入或触发了 running 中的会话
  IDLE --> IDLE: 前台低频心跳摘要 (10-15s · 无变化则 0 动作)
  ACTIVE_STREAM --> IDLE: 回合结束 或 离开会话超过 15s 宽限期
  IDLE --> BACKGROUND_SLEEP: 切后台 / 锁屏 (停心跳 · 0 轮询)
  ACTIVE_STREAM --> BACKGROUND_SLEEP: 切后台 / 锁屏 (释放流 · 切推送接管)
  BACKGROUND_SLEEP --> IDLE: 重新回到前台 (发 1 次增量同步 Req)
```

### 6.2 四态运行规则与数据包约定

1. **`IDLE`（静默待机态 — 默认状态，没事绝不乱动）**
   - **不维护长连，不弹「重连中」焦虑条**。
   - 页面在前台且无活跃流时，仅每 **10–15 秒**（可配置，如省电档 30s / 仅手动）发 1 次极轻的 **心跳摘要 `POST /api/plugins/builtin.remote-gateway/hb`**（约 100 字节）：
     ```json
     // Request (~95 bytes)
     {
       "shellSeq": 4821,
       "viewingThreadId": "thr_abc",
       "viewingThreadSeq": 95,
       "pluginRev": 12
     }

     // Response when nothing changed (~55 bytes)
     {
       "changed": false,
       "shellSeq": 4821,
       "activeRunCount": 0,
       "pendingApprovals": 0
     }

     // Response when PC / scheduled task changed something
     {
       "changed": true,
       "shellSeq": 4825,
       "viewingThreadSeq": 99,
       "activeRunCount": 1,
       "pendingApprovals": 1,
       "pluginRev": 12
     }
     ```
   - **关键体验**：
     - 如果 `changed: false`：**零业务请求、零列表重排、零流量浪费**。
     - 如果某次心跳刚好撞上手机切 Wi-Fi/5G 失败：**静默跳过**，等下一次心跳或用户点击时自然恢复；只有连续失败 N 次（如 3 次）才在角落显示温和的「离线（已缓存）」，绝不阻塞阅读本地缓存，也绝不疯狂循环重试。
     - 如果定时任务或电脑端有人操作导致 `shellSeq` 前进：晚几秒在心跳回包里感知到变化 → 紧接着发 **1 次**增量 `Req/Resp` 把新摘要拉下来即可。

2. **`REQ_RESP`（主动交互态 — 像游戏发指令包，明确请求、验签与回包）**
   - 所有用户主动操作（发送消息、批准/拒绝、回答 `ask_question`、切换会话拉正文、加载历史页、开关插件、拉缩略图/原图）均采用标准 **HTTP Request / Response**（业务载荷包裹在 E2EE `AES-256-GCM` 信封中）：
     - 每个写操作携带客户端生成的 `deviceId + timestamp + nonce + requestId`（幂等键）与不可导出设备私钥生成的 **`ECDSA-P256` 签名**，服务端强校验签名、±30s 时间窗与 nonce 去重；
     - 即使上一秒处于 `IDLE`、休眠或刚切换完蜂窝网络，发包瞬间独立建立/复用 HTTP/2 连接直达宿主，**不前置卡在「等待 WebSocket 重连成功」**；
     - 成功即刻回包并更新本地 `seq`；网络真断时给出清晰单次重试按钮，不会后台悄悄重复发两条相同消息。

3. **`ACTIVE_STREAM`（活跃流式态 — 仅在盯着跑中的会话时才按需开推送）**
   - 仅当满足两个条件：**① 用户正停留在某个会话页** 且 **② 该会话正在执行中（`running`）**，才按需建立一条轻量 **SSE 增量流**（带 `afterSeq`，事件帧端到端加密）接收实时吐字与工具进度。
   - **自动退回静默**：一旦该回合结束（完成 / 等待审批 / 失败），或用户切出该会话超过 15 秒宽限期，**自动关闭流并退回 `IDLE`**。
   - **流中断无感自愈**：若在流式输出途中进电梯断网，不把整页锁死报错；网络恢复后发 1 次 `Req/Resp` 带着 `afterSeq` 拉差量——如果任务已跑完直接一次渲染终态退回 `IDLE`，仍在跑则静默续接流。

4. **`BACKGROUND_SLEEP`（后台休眠态 — 0 心跳、0 轮询、推送接管）**
   - 监听 `visibilitychange` / Capacitor `appStateChange`：切后台立即停止一切心跳与流，**后台零耗电**；
   - 此时 PC 宿主若有重要变化（任务完成、报错、审批、Agent 提问、灵动岛进度节点），经中转走 **APNs / FCM / Web Push** 主动推到手机；
   - 切回前台瞬间，发 **1 次** `hb` + 必要增量拉取，瞬间对齐。

---

## 七、极速分级同步与可选本地存储设计

后端 [`ShellStream.ts`](../../apps/server/src/orchestration-v2/ShellStream.ts)、[`ThreadStream.ts`](../../apps/server/src/orchestration-v2/ThreadStream.ts) 与 [`http.ts`](../../apps/server/src/orchestration-v2/http.ts) 已具备 Shell/Thread 分离、`resumeFrom` 增量校验与 `historyCursor` 分页能力；`builtin.remote-gateway` 在其上封装面向移动/弱网的 **四级优先级队列** 与 **媒体分级服务**。

### 7.1 四级同步优先级调度

| 优先级                    | 同步对象                                                      | 触发时机                                                              | 数据形态与体积控制                                                                                                                                                                                                                                                                                                                           |
| ------------------------- | ------------------------------------------------------------- | --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **P0（最高）**            | 项目列表 + 会话列表 + 状态摘要（运行中/待审批/未读/更新时间） | 首屏启动、回前台、心跳检测到 `shellSeq` 变化                          | 复用 `loadShellUnlessResumable`（`omitIdleSubagents=1&omitOlderSettled=1&resumeFrom=lastShellSeq`）；增量仅几百字节 ~ 几 KB，首屏 < 200ms                                                                                                                                                                                                    |
| **P1（次高）**            | 单个会话的文字消息与结构化工具摘要                            | **仅在用户点开该会话时触发**                                          | 本地有缓存则先 0ms 渲染本地历史 + 带 `afterSeq` 拉增量；无缓存则拉 `boundedThreadSnapshot`（开启 `compactTurnItems` + `dedupeBodies` + `idTable`），向上翻页按 `historyCursor` 增量加载                                                                                                                                                      |
| **P2（中 · 不阻塞文字）** | 图片缩略图 & 视频首帧封面 + 媒体元数据                        | 会话文字首帧渲染完成后，仅对可视区媒体并发拉取（并发上限 3）          | 服务端 `builtin.remote-gateway` 复用根目录已装 `sharp` 生成 **360px WebP 缩略图**（约 8–25 KB），缓存于宿主 `cache/thumbs/<rev>-w360.webp`（过渡期走 `getCoBytePaths()`，Wave 2 切 `~/.cobyte/`）并经 64 KB 分块 AEAD 加密回传，同时返回原图精确宽高/大小供零抖动占位；视频仅返回时长/尺寸 + 首帧 poster（有 ffmpeg 时抽帧，否则轻量占位卡） |
| **P3（低 · 按需或空闲）** | 原图、完整视频、大文档附件                                    | **用户点击大图/播放时**，或开启「Wi-Fi 下核心同步完成后空闲预取」开关 | 视频强制走 64 KB 分块 AEAD + HTTP `Range` 分片流式播放，禁止整包下载或整包缓存在手机内存；P0/P1 一旦有新请求，立即抢占暂停 P3 队列让道                                                                                                                                                                                                       |

### 7.2 可选本地存储三档策略（支持按主机连接独立配置）

| 档位                                 | 默认适用端                      | 本地落盘内容                                                                                                               | 断网与再次打开表现                                       |
| ------------------------------------ | ------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| **档位 0：无痕模式（不存本地）**     | 远程 PC 公共/公司浏览器 HTML    | **0 落盘**（全在内存，刷新、关闭标签页或空闲超时 15 分钟自动锁屏时彻底擦除内存密钥、凭据与媒体）                           | 每次进入按需只拉列表 + 点开的会话                        |
| **档位 1：轻量增量模式（默认推荐）** | 手机 HTML/PWA & iOS/Android App | IndexedDB / App SQLite 持久化：`shell` + `lastShellSeq`、已读会话文字 + `lastThreadSeq`、缩略图 LRU 缓存（默认上限 50 MB） | **0ms 秒开会话列表与已看过的对话**，连上后仅按游标拉增量 |
| **档位 2：离线增强模式**             | 弱网/差旅高频看图审稿场景       | 档位 1 + 原图/已下载按需模块/文档 LRU 缓存（上限可配 200 MB / 500 MB，自动淘汰最久未用）                                   | 已看过的大图与文档断网秒开                               |

- 所有持久化表带 `schemaVersion` + `environmentId` 命名空间隔离，支持一键「清空本主机缓存」与容量可视化面板。

### 7.3 移动端 60/120fps 流畅渲染、主线程卸载与内存硬预算（第一要素刚性约束）

| 性能控制面             | 硬性指标 / 约束                                                                                 | 工程落地手段                                                                                                                                                                                                                                    |
| ---------------------- | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **首包与启动预算**     | Core JS+CSS **≤ 120 KB gzip**（硬红线 **≤ 150 KB**）；4G 首开 JS Parse+Eval < 30ms、TTI < 300ms | 采用 **Preact（~3 KB）+ 细粒度信号 + 纯 CSS 变量**；构建期硬门禁禁止 `effect` 与 React 19 全家桶落入客户端产物（`@cobyte/contracts` 仅允许 `import type`）                                                                                      |
| **主线程零阻塞**       | 主线程单帧长任务（Long Task）0 阻塞，输入响应 < 50ms                                            | E2EE 加解密（WebCrypto）、Markdown/代码解析、大 JSON 编解码与 IndexedDB 批量读写**全部下沉专用 Web Worker**，主线程只做轻量状态合并与 DOM 提交                                                                                                  |
| **高速流式吐字流畅度** | 持续高吞吐 SSE 吐字下稳守 **60/120fps 不掉帧**                                                  | ① SSE 增量按 **`requestAnimationFrame`（32–50ms）批合并提交**，严禁逐 token 触发重排；<br/>② **已闭合 Markdown 块永久冻结（Block-level Memoization）**，仅增量重解末尾未闭合块；<br/>③ 用户上翻历史时不强制抢滚回底（改显悬浮「↓ 新消息」胶囊） |
| **长会话内存与防杀页** | 视口常驻 DOM **≤ 35 个气泡**，标签页常驻内存 **< 80 MB**                                        | 强制**虚拟滚动** + `content-visibility: auto`，离屏图片及时释放解码缓存，彻底规避 iOS Safari Jetsam 内存过高白屏杀页                                                                                                                            |
| **手势与视觉让路铁律** | 零 Layout Thrashing、**CLS = 0**、零常驻 GPU 空转                                               | 双页侧滑、文件夹横滑、左滑引用、长按 Peek 严格仅操作 GPU 合成层 `transform: translate3d` 与 `opacity`；**禁用大面积 `backdrop-filter` 毛玻璃**、**禁用常驻重绘 CSS 动画**；缩略图预留精确 `aspect-ratio` 盒                                     |
| **交互优先级抢占**     | 弱网下发指令/切会话端到端感知延迟优先保底                                                       | 传输队列实施严格抢占：P0/P1 交互永远插队，P2 缩略图上限 3 并发，P3 原图/视频流主动让道；点击与发送全部走 0ms 乐观落地                                                                                                                           |

---

## 八、极简零知识中转（`infra/cobyte-relay`）与极致远控安全架构

### 8.1 极简高性能 Go 中转指标

- **技术栈与零分配转发**：纯 Go（零 CGO，风格同 `didyou-relay`），单二进制交叉编译部署至任意 1C1G VPS（挂在 Caddy 后自动 HTTPS）。采用 `sync.Pool` 复用 32 KB 缓冲区零分配流转发 + 单条 WebSocket 上跑 **`yamux` 0-RTT 二进制多路复用**，目标 **单跳转发延迟 < 2ms、常驻内存 RSS < 25 MB**。
- **零知识盲转发与抗滥用**：中转只保存极小的宿主路由表与脱敏设备推送 Token（内存或极轻 SQLite），**零解密能力、严禁落盘聊天正文/代码/媒体、严禁记录请求体日志**；内置单 IP / 单设备连接配额、速率限制与异常熔断（防爆破与 DDoS）。
- **智能压缩策略**：密文帧与 WebP 媒体流跳过传输层二次压缩（避免无意义消耗移动端与中转 CPU）；文本/JSON 载荷在应用层加密前做按需压缩。
- **可选静态托管**：支持 `--static-dir` 托管 `apps/remote/dist`，一个域名同时完成「网页访问 + 隧道中转 + 推送中继」（静态源安全边界见 8.2.4）。

### 8.2 极致远控安全闭环（首轮强制落地，不延后）

1. **首轮强制应用层 E2EE（原生硬件加速，零第三方加密库）**：
   - 客户端（浏览器原生 WebCrypto `SubtleCrypto`）与 PC 宿主（Node `crypto`）基于 **`ECDH P-256` 会话密钥协商（前向安全短周期轮换）+ `HKDF-SHA256` + `AES-256-GCM`** 建立端到端加密通道；
   - 聊天正文、代码片段、工具输出、审批负载走单帧 AEAD；缩略图、原图与视频走 **64 KB 分块 AEAD**（每块独立派生 nonce `baseNonce XOR chunkIndex`，AAD 绑定 `streamId + chunkIndex + isFinal`），兼顾流式解密、HTTP `Range` 随机跳转与移动端低内存；
   - **安全验证口径**：中转 VPS 即便被完全攻破，抓包与内存转储也只能看到密文，无法窥探任何代码、Prompt、密钥或对话内容。
2. **防 MITM 配对 + 设备不可导出私钥签名（PoP）+ 严格防重放**：
   - 配对使用 **60 秒单次失效配对码**（仅放 URL fragment `#`，前端读取后立刻 `history.replaceState` 清除，绝不进入 HTTP 日志）+ **宿主与手机双向核对 6 位短认证指纹（SAS）** 防中间人劫持，配对完成即刻吊销配对码；
   - 每台远控设备本地生成**不可导出非对称私钥**（浏览器 IndexedDB 存储 `extractable: false` `CryptoKey`；Phase 3 原生壳升至 iOS Secure Enclave / Android StrongBox）；
   - 所有写指令与敏感拉取携带 `deviceId + timestamp + nonce + requestId + ECDSA-P256 签名`，宿主强制校验签名、**±30s 时间窗**与 `nonce` 去重；即便外层中转 Token 泄露，攻击者也无法在另一台设备伪造任何指令；
   - 推送支持**隐私脱敏模式**（默认仅推「`CoByte`：有 1 项待审批 / 任务已完成」，或在原生壳由 Keychain 共享密钥在 Notification Service Extension 本地解密）；锁屏通知栏快捷回复携带一次性短时 `actionToken` + `eventId` 幂等防重放。
3. **最小权限分级 + 高危控制面硬红线 + 一键急停**：
   - 远控权限显式分档：`只读巡检` / `常规对话开发`（默认上限）/ `特权操作`（默认关闭）；
   - 严格继承宿主 AI 控制面安全红线：防火墙规则（`builtin.egress-guard`）、未审批本地插件启用、Provider 实例/密钥修改、宿主机高危终端写命令等 `PluginApprovalStore` 高危操作，**远程网页端默认硬封禁**（仅只读提醒，严禁越权批准），高危批准仅限宿主本机或 Phase 3 绑定主设备生物识别 + 硬件私钥签名并写入哈希链审计日志；
   - **一键急停与自动锁屏**：PC 宿主托盘与控制中心提供**毫秒级一键踢单设备 / 一键暂停全局远控**；无痕浏览器端连续空闲 15 分钟（可配）自动锁定并擦除内存会话密钥。
4. **防 XSS / 供应链投毒护栏与透明物理边界**：
   - `apps/remote` 强制最严格 CSP（`default-src 'self'; script-src 'self'; object-src 'none'; frame-ancestors 'none'`，禁用 `unsafe-inline` 与任何外部脚本/字体 CDN）；
   - 插件 `sandboxHtml` 保持 `sandbox="allow-scripts"`（禁止 `allow-same-origin`）+ 四条件 nonce 握手硬隔离，严禁访问宿主密钥或 IndexedDB；
   - 所有按需下载模块强制 **宿主私钥签名（ECDSA-P256）+ SHA-256 双校验**，防止中转静态源被攻破后篡改模块投毒；
   - **物理信任边界诚实披露**：当通过公网 VPS 中转托管纯网页首次加载 `index.html` 时，初始页面 JS 的完整性仍受该 VPS 静态文件安全性约束；因此高敏感生产场景推荐优先走 **LAN / Tailscale 本机宿主直下发 HTML**，或在 **Phase 3 签名原生壳（`mobile-shell/`）** 中内置不可变锁定版前端包，彻底消除静态源信任面。

---

## 九、分阶段实施路线与旧 iOS 退役标准

> 原则：**小步闭环、每阶段可独立验证、旧 `apps/mobile` 全程不受干扰**。

| 阶段                                               | 核心交付范围                                                                                                                                                                                                                                                                                              | 阶段可验证里程碑                                                                                                                                     | 旧 `apps/mobile` 状态  |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| **Phase 1：地基、零知识中转与安全网关 MVP**        | ① `infra/cobyte-relay`（Go 反向 WS+yamux 零分配隧道 + 限流熔断 + 静态托管骨架）<br/>② `plugins/plugin-remote-gateway`（宿主出站连接、E2EE + PoP 验签 + SAS 配对 + 一键急停、`hb`/增量网关、`sharp` 加密缩略图、签名模块托管）<br/>③ `packages/surface-bridge`（`@cobyte/surface-bridge` 契约）            | PC 宿主免公网 IP 稳定连上中转；抓包验证中转全程密文无明文；伪造签名/重放被拒；`cobyte-relay` RSS < 25 MB、单跳 < 2ms；`check-seams` 与零遥测门禁全绿 | **原封不动保留**       |
| **Phase 2：`CoByte` 极轻 HTML/PWA 首版**           | ① `apps/remote`（Preact + 细粒度信号，Core **≤ 120 KB gzip**，0 `effect` 运行时，Worker 卸载加解密/解析/存储）<br/>② 游戏化四态通信器 + 虚拟滚动/块冻结/`rAF` 流式渲染 + 3 档存储（无痕 15min 锁屏）<br/>③ Telegram 式双端布局 + 12 原语面板 + 首批签名按需模块（`ui.diff-viewer` / `ui.quick-commands`） | 手机 Safari/Chrome 与远程 PC 无痕均直连+中转可用；实测 Core ≤ 120 KB、流式 60fps 不掉帧、长会话内存 < 80 MB；签名模块开关与清缓存跑通                | **原封不动保留**       |
| **Phase 3：Capacitor 极薄原生壳（iOS + Android）** | ① `mobile-shell/`（`CoByte` iOS & Android 壳内置锁定版 `apps/remote/dist`，彻底消除公网静态源信任面）<br/>② 密钥升级至 **Secure Enclave / StrongBox** + FaceID 应用锁；接通推送中继（APNs / FCM）、通知栏快捷回复、灵动岛、桌面小组件、Share Extension                                                    | 新版 iOS / Android 真机包体轻量化达标；硬件私钥 + 锁屏推送、快捷回复、灵动岛、小组件全链路闭环                                                       | **与新版并行真机对比** |
| **Phase 4：旧版退役与 PC 整体协同演进**            | ① 满足下方退役 Gate 后，正式移除 `apps/mobile`、18 个 RN patch、mobile CI workflows 及旧商店链接<br/>② 结合 [11-cobyte-rebrand-plan.md](./11-cobyte-rebrand-plan.md) 完成全仓 `CoByte` 统一，并将 `packages/ui-modules/*` 按需反哺 PC `apps/web`                                                          | 仓库净减重 ~83 MB，PC 与全平台轻端共用插件与按需前端模块生态成型                                                                                     | **正式退役清理**       |

### 旧 `apps/mobile` 退役 Gate（全部满足才删旧版）

- [ ] 新版 iOS 原生壳通过真机连续 7 天日常使用验收（含弱网/切网静默恢复、E2EE + 硬件私钥稳定运行、锁屏推送、通知栏快捷回复、审批、加密缩略图与大图查看、12 原语插件控制中心）；
- [ ] 手机纯 HTML/PWA 与远程 PC 无痕 HTML 均通过直连与自建 `cobyte-relay` 双通道安全与性能回归；
- [ ] 现存所有高风险控制面审批、一键急停与零遥测审计门禁在新端 100% 生效。

---

## 十、已拍板决策与首轮垂直闭环验收范围

### 10.1 已拍板架构决策（2026-11-29 最终定案）

| 决策项                          | 拍板结果                                                                                                         | 执行口径                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. 第一要素与让路原则**       | **极致安全（远控安全）+ 极致性能与流畅（移动端性能）为最高准则**                                                 | 其余便利性、舒适度与视觉美观一律服务于第一要素：**安全 > 便利**、**流畅 > 视觉炫技**；任何交互或外观不得突破安全门禁与 60/120fps / 内存硬红线。                                                                                                                                                                                                                                                      |
| **2. 首轮安全架构**             | **首轮强制零信任 E2EE + 设备不可导出私钥 PoP 签名 + 最小权限急停**（升级取代原 1A）                              | 基于 WebCrypto / Node `crypto` 实现 `ECDH P-256` + `HKDF-SHA256` + `AES-256-GCM`（媒体 64 KB 分块 AEAD）；60s 单次配对码 + 6 位 SAS 指纹防 MITM；写指令强验 `ECDSA-P256` 签名与 ±30s/nonce 防重放；中转全程盲转发零解密零落盘；高危控制面远程默认硬封禁；宿主毫秒级一键踢设备/急停；按需模块宿主签名 + SHA-256 双校验。                                                                              |
| **3. 移动端极致性能基线**       | **Preact 极轻核（Core ≤ 120 KB gzip）+ Worker 卸载 + 60/120fps 硬预算**                                          | 禁用 React 19 全家桶与 `effect` 运行时（`@cobyte/contracts` 仅允许 `import type`）；E2EE/Markdown/JSON/IDB 全部下沉 Web Worker；流式 `rAF` 32–50ms 批合并 + 已闭合块冻结 + 虚拟滚动（DOM ≤ 35 气泡，内存 < 80 MB）；纯合成层手势，禁用毛玻璃与常驻重绘动画，CLS = 0。                                                                                                                                |
| **4. 品牌与命名策略（方案 B）** | **新建目录、新包名与 UI 直接用 `CoByte`，存量内核对接边界暂沿用 `@cobyte/*`**                                    | 新目录 `infra/cobyte-relay/`、`@cobyte/remote`、`@cobyte/surface-bridge`、`@cobyte/ui-*`、`@cobyte/plugin-remote-gateway` 与全部新端界面直接命名为 `CoByte`；仅插件清单文件名（`cobyte-plugin.json`）、缓存路径（`getCoBytePaths()`）与内核 SDK 依赖（`@cobyte/plugin-sdk` / `@cobyte/plugin-ui-renderer`）暂对接现仓，待 [11-cobyte-rebrand-plan.md](./11-cobyte-rebrand-plan.md) Wave 2 统一切换。 |
| **5. 首轮范围与推进节奏**       | **选项 2A（Phase 1 + Phase 2 最小 HTML/PWA 垂直闭环）+ Telegram 式基线；当前仅封板文档，后续与 PC 整体协同推进** | 首轮开工时先基于干净 `main` 建独立 worktree 与分支隔离既有未提交改动，按 **Commit 1（零知识 Go 中转 + 安全网关插件 + 跨端桥）→ Commit 2（`apps/remote` 极轻 Telegram 式闭环）** 两步交付；当前不写业务代码，待与 PC 侧整体统筹排期后再启动。                                                                                                                                                         |

### 10.2 首轮垂直闭环边界（做什么 / 暂不做）

**纳入首轮（In Scope）**：

1. **`infra/cobyte-relay`**（Go 单二进制，零 CGO）：反向 `WS + yamux` 零分配多路复用隧道（`sync.Pool` 32KB 池）、限流/连接配额/熔断、基础健康检查、零解密盲转发与零请求体日志守卫、可选静态托管 `apps/remote/dist`。
2. **`plugins/plugin-remote-gateway`**（`@cobyte/plugin-remote-gateway`，自主插件区）：
   - 宿主主动出站长连 `cobyte-relay` + 一键踢单设备 / 一键暂停全局远控控制面；
   - 首轮 E2EE 会话引擎（`ECDH P-256` + `HKDF-SHA256` + `AES-256-GCM` + 64 KB 分块媒体加密）、60s 单次配对码 + 6 位 SAS 指纹、设备 `ECDSA-P256` PoP 验签 + ±30s/nonce 防重放、权限分级与高危控制面远控封禁；
   - `hb` 心跳摘要、`sync.shell` / `sync.thread` 增量适配、幂等 `Req/Resp` 写命令桥、按需活跃加密 SSE 流；
   - 基于 `sharp` 的 360px WebP 缩略图与磁盘 LRU 缓存；
   - 按需模块清单（含 **宿主私钥签名 + SHA-256**）与静态包下发。
3. **`packages/surface-bridge`**（`@cobyte/surface-bridge`，0 重依赖）：跨端系统能力桥基础契约 + Web/PWA 最小适配器。
4. **`apps/remote`**（`@cobyte/remote`，Preact + 细粒度信号，Core **≤ 120 KB gzip**，0 `effect` 运行时，严格 CSP）：
   - 直连（LAN / Tailscale）与自建 `cobyte-relay` 切换配置 + 60s 扫码配对与 6 位 SAS 指纹核对 + WebCrypto 非导出私钥 PoP 签名；
   - 专用 Web Worker 卸载 E2EE 加解密、Markdown/代码解析、大 JSON 编解码与 IndexedDB 读写；
   - 游戏化四态通信器（`IDLE` / `REQ_RESP` / `ACTIVE_STREAM` / `BACKGROUND_SLEEP`）+ 离线 Outbox `🕒→✓→✓✓` + 严格 QoS 优先级抢占；
   - 60/120fps 流畅阅读核心：`rAF` 批合并 + 已闭合 Markdown 块冻结 + 虚拟滚动（DOM ≤ 35 气泡）+ 纯合成层手势（0 毛玻璃、0 常驻动画、CLS = 0）；
   - 三档本地存储开关（无痕 15min 自动锁屏清密钥 / 轻量增量 / 离线增强）与一键清空缓存；
   - 12 冻结声明式原语渲染器 + **1 个真实按需下载样例模块**（`ui.diff-viewer` 或 `ui.quick-commands`），跑通「默认 0 下载 → 开启经宿主签名 + SHA-256 双校验挂载 → 关闭清缓存」。

**明确不纳入首轮（Out of Scope，延至 Phase 3 / 4）**：

- `mobile-shell/`（Capacitor `CoByte` iOS/Android 原生壳、Secure Enclave/StrongBox 硬件密钥升级、APNs/FCM 推送、通知栏快捷回复、灵动岛 Live Activity、桌面 Widget、Share Extension、FaceID 应用锁）；
- PDF / Office / 语音 / 全套词法高亮与第 5.4 节特色交互插件；
- 对现有 [`apps/mobile`](../../apps/mobile) 的任何删除或破坏性改造（继续原样保留供日常使用）。

### 10.3 首轮垂直闭环验收清单（Acceptance Criteria）

- **工程与护栏门禁**：
  - [ ] `node scripts/check-seams.ts --base upstream-cobyte-base` 与 `node scripts/check-zero-telemetry.ts` 均 0 违规通过；
  - [ ] `apps/mobile` 0 改动、现有 PC 桌面端开发/构建流程零回归；
  - [ ] `apps/remote` 构建分析确认 **0 `effect` / React 19 运行时落包**，Core JS+CSS 实测 **≤ 120 KB gzip**（硬顶 ≤ 150 KB gzip）。
- **极致远控安全验收（第一要素）**：
  - [ ] 抓包与中转内存/磁盘检查验证：经 `cobyte-relay` 转发的聊天正文、代码、审批与缩略图 100% 为密文，中转磁盘与日志 0 明文残留；
  - [ ] 60s 一次性配对码消费即失效且不入 URL 历史/HTTP 日志，配对流程完成 6 位 SAS 指纹核对；
  - [ ] 篡改载荷、重放旧 `nonce`/超过 ±30s 时间窗、或使用其他设备/缺失 PoP 签名的写请求 100% 被宿主拒绝；
  - [ ] 远控网页尝试触发高风险控制面操作（如防火墙修改、未审批插件启用）100% 被拒；宿主侧一键踢设备/急停毫秒级切断会话；无痕模式空闲超时或关闭页后内存与本地存储 0 残留；
  - [ ] 按需模块篡改字节或伪造宿主签名时 100% 拒绝加载；页面严格 CSP 零外部脚本请求。
- **极致移动端性能与流畅度验收（第一要素）**：
  - [ ] 4G 限速模拟下首屏 Parse+Eval < 30ms、TTI < 300ms；缩略图加载全程 `CLS = 0`；
  - [ ] 高速流式输出场景下主线程无长任务卡顿，稳守 60fps（支持设备 120fps），上翻历史绝不抢滚回底；
  - [ ] 1,000+ 条历史消息长会话下，视口常驻 DOM ≤ 35 个气泡，页面内存 < 80 MB；全页面 0 大面积毛玻璃与 0 常驻重绘动画；
  - [ ] `cobyte-relay` 压测单跳延迟 < 2ms、常驻内存 RSS < 25 MB，异常高频请求触发限流保护。
- **游戏化通信、分级同步与双通道验收**：
  - [ ] 前台空闲仅低频发 ~100B 级加密 `hb` 摘要，无变化 0 业务拉取；切后台 0 心跳；切 Wi-Fi/5G 或断网不弹疯狂重连提示，恢复后无感自愈；
  - [ ] 空闲/断网态发消息 0ms 乐观落气泡（`🕒`）并走幂等签名 `Req/Resp` 补发（`✓→✓✓`）；活跃流在回合结束或离页 15s 后自动释放退回 `IDLE`；
  - [ ] 手机浏览器（Safari/Chrome）与远程 PC 浏览器经**直连**及**自建 `cobyte-relay` 中转**双通道均完整可用；12 原语面板与签名按需模块闭环通过。

### 10.4 实施触发条件

- 本架构、第一要素（极致安全与移动端性能）硬红线、方案 B 命名边界、首轮验收范围与第十一章 UI 交互规格已完整封板落盘；**当前按开发者要求只完成文档处理、暂不开工写代码，后续与 PC 端演进整体统筹后再按 [12-pc-and-mobile-joint-integration-plan.md](./12-pc-and-mobile-joint-integration-plan.md) 的分波次联调计划与四维真机验收标准启动步骤 12.0**。

---

## 十一、Telegram 式远程操作 UI 规格（找项目 → 发指令 → 看结果）

> **核心设计理念（服从第一要素）**：远程操控的便利、舒适与视觉全部为 **「极致安全 + 移动端 60/120fps 流畅」** 服务——用零思考的 IM 肌肉记忆与单手顺滑切换承载安全高效的远程操控，同时严格禁止大面积毛玻璃（`backdrop-filter`）、常驻重绘动画与厚重 UI 框架。本节锁定首轮 `apps/remote` 的核心 UI 规格，聚焦**「找项目 → 发指令 → 看结果」**三步闭环；报错排查与复杂审批流等细分场景先保持轻量化内联承载，后续按插件与专项迭代补充。

### 11.1 整体壳层与多端同构

- **手机窄屏（HTML/PWA & 新原生壳）**：采用 **Telegram 经典双页推入模型**（`会话列表首页` ↔ `对话内容页`，支持纯 GPU 合成层 `translate3d` 边缘右滑返回），列表页底部仅保留 **3 个主 Tab**（`对话` / `插件` / `设置`），进入对话页后隐藏底栏以最大化阅读与输入空间。
- **远程 PC 宽屏（HTML 自适应）**：自动展开为 **Telegram Web 同构三段式**（左侧极窄文件夹/项目竖轨 + 中左会话列表 + 右侧完整对话区），零额外布局学习成本。
- **配色基线（纯 CSS 变量，零包体与零重绘负担）**：内置 3 套极轻主题供一键切换——`CoByte 橙夜`（深炭灰 + `#f97316` 衔接桌面端）、`TG 经典蓝夜`、`TG 清爽浅色`；统一遵循纯色/细边层次，禁用高功耗毛玻璃层叠。

### 11.2 流程一：找项目与会话（列表首页 · 对应 P0 秒开）

| 界面区域 / 交互                 | 规格要求                                                                                                                                                                                    | 体验目标与协议对齐                                                                                       |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| **顶栏（极简 1 行）**           | 左侧显示主标题 `CoByte` + 温和状态副标题（如 `家中 PC · E2EE 静默待机` 或 `离线 · 已缓存`）；右侧仅保留 **🔍 搜索** 与 **✎ 新建会话** 两个入口。                                            | 绝不显示满屏闪烁的「重连中」横幅；切网/空闲保持安静，且清晰标示端到端加密与权限状态。                    |
| **文件夹横轨（项目/状态筛选）** | 固定为 `全部`、`活跃`（含运行中/未读）以及各高频项目胶囊（如 `CoByte`、`Relay`、`NapCatQQ`）；**列表正文区域支持直接左右横滑切换文件夹**（仅合成层位移）。                                  | 解决大屏手机单手够不到顶部标签的问题，按项目筛选零阻力、零掉帧。                                         |
| **会话列表行（高密清爽）**      | 左侧项目彩色圆标（运行中右下附静态绿色状态点，不做常驻呼吸动画）；中部为会话标题 + 最新一句人话预览（若有未发草稿则在预览前以强调色显示 `[草稿]`）；右侧为最近时间 + 未读数蓝/橙圆标。      | 首屏仅依赖 P0 `ShellSnapshot`（几 KB）或本地缓存 0ms 渲染，绝不预拉正文。                                |
| **新建会话（1 步选项目直达）**  | 点击右上 `✎`（或长按某项目文件夹）弹出轻量化项目选择面板，点选项目后立即创建/进入新会话并聚焦输入框。                                                                                       | 手机端「想到一个需求 → 选项目 → 立刻派活」不超过 2 次点击。                                              |
| **列表快捷手势（零进出巡检）**  | ① **长按会话行 → Peek 浮窗偷看**（仅拉最近 3 条摘要 + 快捷操作「进对话 / 标为已读 / 置顶」，松手回列表）；<br/>② **右滑行** = 置顶 / 标为已读；<br/>③ **左滑行** = 静音 / 归档 / 暂停运行。 | 同时跑 5 个 Agent 时，无需反复进出聊天页即可 10 秒巡检完所有进度；手势严格走 `translate3d` / `opacity`。 |
| **多会话归组演进（可选）**      | 单项目活跃线程过多（如 ≥ 8 条）时，后期支持切换 **Telegram Forum Topics 模式**（单项目收拢为一个话题群入口）。                                                                              | 防止单一重度仓库把主列表冲散。                                                                           |

### 11.3 流程二：发指令与追问（对话底栏 · 对应签名幂等 `Req/Resp`）

| 交互机制                           | 规格要求                                                                                                                                                                                                                                    | 体验目标与协议对齐                                                 |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| **底栏极简三件套**                 | 左 **`/` 快捷菜单钮**（收起 `/compact`、切换模型、人话/详情切换、打开插件面板，平时 0 视觉占位）+ 中 **自适应多行输入框**（按会话自动持久化本地草稿）+ 右 **发送 / 语音钮**（空输入显语音，输入文字无缝变发送）。                           | 保持聊天的纯粹干净，同时保留工程高频操作 1 键直达。                |
| **左滑引用追问（Swipe-to-Reply）** | 对 AI 的任意回复气泡、代码块或缩略图向左轻滑（仅合成层位移），输入框上方浮出 Telegram 标志性竖线引用条（显示被引用摘录 + `✕` 取消），发出后气泡自带上下文引用块。                                                                           | 手机上针对 AI 回复里的某一段或某张图提修改意见，省去大段解释文字。 |
| **离线可发草稿队列与双勾状态**     | 点击发送**0ms 乐观落地气泡，不阻塞等长连**：<br/>- `🕒` 断网/弱网排队中（写入本地 Outbox，有网自动经 Worker E2EE 加密 + 设备私钥 PoP 签名按幂等 `requestId` 补发）；<br/>- `✓` 已验签送达 PC 宿主；<br/>- `✓✓` Agent 已接单运行或完成回复。 | 兼顾零等待手感与不可伪造、防重放的远控安全底线。                   |
| **图片与附件指令**                 | 支持选图/拍照端侧轻压缩后经 64 KB 分块 AEAD 随消息发送（遵循 P1/P2 分级，不阻塞文字气泡落地）。                                                                                                                                             | 手机随手拍报错屏或传 UI 截图派活丝滑自然且全程端到端加密。         |

### 11.4 流程三：看结果与轻量反馈（对话阅读 · 对应 P1–P3 懒加载与虚拟滚动）

| 界面区域 / 交互                       | 规格要求                                                                                                                                                                                                                                         | 体验目标与协议对齐                                                        |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------- |
| **顶栏 + 1 行 Pinned 置顶条**         | 顶栏显示 `‹` 返回 + 项目小标 + 会话标题 + 极简副标题（`正在执行` / `静默待机 · 10s前已同步`）；若存在运行中进度或待处理焦点，顶栏下方静默挂 **1 行 ≤ 32px Pinned 置顶条**（点击直跳对应气泡），无则完全隐藏。                                    | 既能一眼把握当前会话状态，又绝不占用宝贵的阅读面积。                      |
| **AI 专属宽气泡（94–95% 宽）**        | 用户消息右对齐紧凑气泡（≤ 82% 宽，右下带时间与 `🕒/✓/✓✓`）；AI 回复采用 **94–95% 接近全宽的柔和微气泡卡片**（清晰区分每一轮回复与左滑引用目标，同时最大化代码块阅读宽度），右下角附极小时间戳与耗时；列表外层强制**虚拟滚动**（DOM ≤ 35 气泡）。 | 兼顾 Telegram 的对话归属感、手机读代码横向空间与长会话 60/120fps 低内存。 |
| **流式输出与自动退回静默**            | 仅当正在查看运行中的会话时按需开启加密增量流，经 **Worker 解析 + `rAF` 32–50ms 批合并 + 已闭合块冻结** 平滑吐字；上翻历史不抢滚；回合结束或离开会话超过 15 秒后自动关流退回 `IDLE` 静默态。                                                      | 高吞吐吐字稳守高帧率，无活跃任务即刻彻底静默省电。                        |
| **图片/视频两级懒加载**               | 默认只渲染 **360px 加密 WebP 缩略图**（约 10–25 KB，按服务端返回精确宽高预留 `aspect-ratio` 保证 `CLS = 0`），点开才弹出全屏原图灯箱解密原件；视频仅显封面与元信息，点播走 64 KB 分块 AEAD + HTTP `Range` 流。                                   | 4G/弱网与自建中转下依然秒开不卡顿、零排版跳动、不偷跑流量。               |
| **轻量化内联反馈（Inline Keyboard）** | 需要用户简单拍板或追问二选一时，在对应 AI 气泡下方附 Telegram Bot 式轻内联按钮（如 `✓ 继续` / `切方案`），点按直接发 PoP 签名幂等 `Req/Resp`（高危控制面操作仅只读提示，不提供远控越权直批按钮）。                                               | 保持统一 IM 手感同时严守最小权限安全边界。                                |

### 11.5 首轮交付与后期微调切分

- **随首轮（Phase 2 HTML/PWA）落地**：Preact ≤ 120 KB 极轻骨架、Worker 卸载与虚拟滚动、双页推入骨架、项目文件夹筛选与横滑、实时搜索与 1 步新建会话、长按/按钮 Peek 偷看、会话本地草稿、左滑引用追问、离线 Outbox `🕒→✓→✓✓`、`/` 快捷菜单、95% 宽 AI 气泡、1 行 Pinned 置顶条、360px 加密缩略图→原图灯箱、3 套轻量纯色主题与远程 PC Telegram Web 三段式自适应。
- **留待后期（Phase 3+ 原生壳与专项优化）**：系统级触感震动反馈、原生按住上滑锁定语音转写、Forum Topics 大规模项目群自动折叠、以及报错/高风险审批硬件密钥增强视图。

---

## 十二、首轮垂直闭环分步实施计划（后续与 PC 整体协同启动）

> 本计划将前十一章已拍板决策收束为可直接执行的任务队列；**当前处于文档计划封板态，暂不开工写代码，待后续与 PC 侧整体统筹推进时从步骤 12.0 启动**。

### 12.0 开工前置检查

- [ ] 检查当前工作区 Git 状态，基于干净 `main` 创建独立 `git worktree` 与分支（如 `feat/cobyte-remote-mvp`），与仓库既有未提交变更彻底隔离。
- [ ] 核对方案 B 命名边界（新目录/新包/UI 直用 `CoByte`，存量内核对接边界按第二章过渡约定），再次确认保留现有 [`apps/mobile`](../../apps/mobile) 零改动且不新增 [`seam-ledger.json`](../../seam-ledger.json) 上游缝隙。

### 12.1 Commit 1 · Phase 1：零知识 Go 中转 + 安全网关插件 + 跨端桥契约

- [ ] **1. `infra/cobyte-relay`（Go 单二进制，零 CGO）**：实现反向 `WS + yamux` 零分配多路复用隧道（`sync.Pool` 32KB 缓冲池）、单 IP/设备限流配额与熔断、`/healthz` 健康检查、零解密零请求体日志守卫与 `--static-dir` 可选静态托管；补齐并发隧道、断流恢复与延迟/内存压测单测（验证 RSS < 25 MB、单跳 < 2ms）。
- [ ] **2. `plugins/plugin-remote-gateway`（`@cobyte/plugin-remote-gateway`，内置插件 `builtin.remote-gateway`）**：
  - 宿主主动出站长连 `cobyte-relay`（温和退避 + 30s 应用层保活 + 毫秒级一键踢单设备/暂停全局远控）；
  - 实现首轮安全引擎：`ECDH P-256` + `HKDF-SHA256` + `AES-256-GCM` 应用层 E2EE（含 64 KB 分块 AEAD 媒体流）、60s 单次配对码 + 6 位 SAS 指纹、设备不可导出公钥登记与 `ECDSA-P256` PoP 验签（±30s 时间窗 + `nonce` 防重放）、权限分级与高危控制面远控硬封禁；
  - 实现游戏化轻量协议接口：`POST /hb`（~100B 级加密摘要）、`sync.shell`（透传 `resumeFrom`）、`sync.thread`（透传 `boundedThreadProjection` + `historyCursor` + `afterSequence`）、幂等 `Req/Resp` 写命令桥、按需活跃加密 SSE 流；
  - 复用根目录 `sharp` 实现 360px WebP 缩略图服务与磁盘 LRU 缓存（返回精确宽高/体积头并走分块 E2EE）；
  - 实现按需模块清单 `modules-manifest.json`（**宿主私钥签名 + SHA-256 双校验**）与静态分包托管。
- [ ] **3. `packages/surface-bridge`（`@cobyte/surface-bridge`，0 重依赖）**：定义跨端系统能力统一契约（`notify` / `liveStatus` / `widget` / `quickEntry` / 能力探测）与 Web/PWA 最小适配器。
- [ ] **4. Phase 1 门禁与安全单测**：运行 `go test ./...`、`node scripts/check-seams.ts --base upstream-cobyte-base`、`node scripts/check-zero-telemetry.ts` 与网关安全单测（验证密文抓包、篡改/重放/伪造签名拒收、高危操作远控封禁与一键踢设备）。

### 12.2 Commit 2 · Phase 2：`apps/remote` `CoByte` 极轻 Telegram 式客户端闭环（HTML / PWA）

- [ ] **1. 极瘦构建骨架与零重依赖门禁**：建立 `apps/remote`（`@cobyte/remote`，Preact + 细粒度信号 + 纯 CSS 变量；登记 `knip.jsonc` / `scripts/knip-schemas.test.ts` 与 `apps/web/gt.config.json` ignore），独立 Vite 配置 + 严格 CSP，构建门禁确保 **0 `effect` / React 19 运行时落包**、Core 首包实测 **≤ 120 KB gzip**（硬顶 ≤ 150 KB）。
- [ ] **2. Web Worker 卸载 + E2EE/PoP 安全客户端 + 游戏化通信器**：
  - 在专用 Web Worker 中实现 WebCrypto `ECDH P-256` + `AES-256-GCM`（含 64 KB 分块解密）、`extractable: false` 非导出私钥 PoP 签名、Markdown 增量解析、大 JSON 编解码与 IndexedDB 读写；
  - 实现 60s 扫码配对与 6 位 SAS 指纹核对界面、`IDLE / REQ_RESP / ACTIVE_STREAM / BACKGROUND_SLEEP` 四态状态机、QoS 优先级抢占队列、离线可发 Outbox（`🕒 → ✓ → ✓✓`）、按会话草稿持久化，以及三档存储开关（含无痕 15 分钟自动锁屏清密钥）。
- [ ] **3. Telegram 式核心三流程 UI（第十一章，严格服从 60/120fps 性能铁律）**：
  - **找项目**：极简 `CoByte` 顶栏 + 项目文件夹横轨（纯合成层左右横滑切文件夹）+ 实时搜索 + 1 步选项目新建 + 长按/快捷 Peek 偷看最新 3 条 + 置顶/草稿标识；
  - **发指令**：左下 `/` 快捷菜单 + 纯合成层左滑引用追问条 + 0ms 乐观发送确认；
  - **看结果**：95% 宽 AI 气泡 + 强制虚拟滚动（DOM ≤ 35 气泡，内存 < 80 MB）+ 1 行 Pinned 置顶条 + `rAF` 批合并与已闭合块冻结流式输出（离页 15s 自动退静默）+ 精确宽高 `CLS = 0` 360px 加密缩略图→全屏原图灯箱 + 轻量内联按钮；
  - 内置 3 套纯 CSS 变量轻主题（`CoByte 橙夜` / `TG 蓝夜` / `TG 浅色`，禁用毛玻璃与常驻重绘动画），宽屏自动展开为 Telegram Web 三段式布局。
- [ ] **4. 插件复用与签名按需模块闭环**：接入 12 冻结原语控制中心面板，并落地 **1 个真实按需下载样例模块**（`@cobyte/ui-diff-viewer` 或 `@cobyte/ui-quick-commands`），打通「默认 0 下载 → 开启经宿主私钥签名 + SHA-256 双校验挂载 → 关闭清缓存」。
- [ ] **5. 首轮双通道安全/性能实测与门禁**：完成手机浏览器（Safari/Chrome）与远程 PC 浏览器经**直连**及**自建 `cobyte-relay` 中转**的 10.3 全部验收清单，复验 `check-seams`、`check-zero-telemetry`、`knip:check` 与类型检查全绿。

### 12.3 后续阶段衔接（与 PC 整体路线协同推进）

- **Phase 3**：`mobile-shell/`（`CoByte` Capacitor 极薄 iOS/Android 壳内置锁定版 `apps/remote/dist` + Secure Enclave/StrongBox 硬件密钥背书 + APNs/FCM 推送、通知栏快捷回复、灵动岛、桌面 Widget、Share Extension、FaceID 应用锁）。
- **Phase 3.5**：视真机使用反馈从第 5.4 节按需孵化特色交互插件（决策卡片栈、船坞指挥台、单手对讲机、夜间值班晨报等）与高阶安全加固。
- **Phase 4**：满足第九章「旧 `apps/mobile` 退役 Gate」后正式清理旧 `apps/mobile`、18 个 RN patch 与旧商店链接；同步衔接 [11-cobyte-rebrand-plan.md](./11-cobyte-rebrand-plan.md) 完成全仓 `CoByte` 统一，并将 `packages/ui-modules/*` 按需反哺 PC `apps/web`。
