<h1 align="center">CoByte</h1>

<p align="center">
  <strong>开源、零遥测、插件优先的多代理 AI 编程工作区</strong><br />
  <a href="./README.md">English</a> · <strong>简体中文</strong><br />
  <a href="https://cobyte.didyou.eat">cobyte.didyou.eat</a> ·
  <a href="https://github.com/kaku1210/CoByte/releases">版本发布</a> ·
  <a href="./docs/cobyte/README.md">架构文档</a> ·
  <a href="./docs/cobyte/DEVELOPMENT_STATUS.md">开发进度总账</a>
</p>

<p align="center">
  <a href="https://cobyte.didyou.eat">
    <img src="./.github/readme/hero.webp" width="100%" alt="CoByte 桌面端工作区与移动端审批伴侣" />
  </a>
</p>

> **独立开源项目声明**：**CoByte** 是一个独立演进的开源项目，源自 T3 Tools, Inc. 以 MIT 协议发布的初始代码。CoByte **与 T3 Tools, Inc. 不存在隶属、背书或赞助关系**。所有本地运行态数据严格隔离在 `~/.cobyte/` 下（绝不修改 `~/.bytedock/`、`~/.t3-plus/` 或 `~/.t3/`），商业遥测与崩溃上报已全量剥离并由 CI 静态门禁强制校验（`scripts/check-zero-telemetry.ts`）。

---

## 核心特性

- **自带订阅的多代理编排**：在同一本地优先工作区统一驱动 Claude Code、Codex、Antigravity、Cursor、OpenCode、Grok Build、Kiro、Pi、Muse Code、fx 以及任意 [ACP](./docs/user/providers-acp.md) 代理。
- **零遥测与出站防火墙（`plugins/plugin-egress-guard`）**：L1 宿主网络拦截 + Electron 代理强制拦截 + 默认拒绝商业遥测域名基线 + 双段可验证 `EgressProof` 自证。
- **插件微内核与 AI 自控平面**：支持 `~/.cobyte/userdata/plugins.yml` 声明式热重载、`~/.cobyte/plugins/` 本地插件发现、9 个按需延迟发现的 `cobyte_*` 控制面 MCP 工具、实时 UI 控制总线与带防篡改哈希链审计的分级人工审批（含 10 分钟 TTL 倒计时与历史分区）。
- **Token 优化与上下文透视（Context X-Ray）**：底栏实时展示 `TTFT / 总耗时 / 有效 TPS / 三态诚实缓存指示`，并提供单轮上下文账单透视与温和防挂死 Watchdog。
- **Bots Core 与 5 个官方零封号 IM 通道**：内置 `SOUL.md` / `MEMORY.md` 运行态、Decision Gate 决策审批、15 分钟一次性配对码，默认关闭的 **QQ 官方 v2**、**飞书/Lark**、**钉钉**、**Telegram**、**企业微信** 官方通道插件，以及可选本地回环社区适配器（`community.napcat-qq`）。
- **一键只读历史迁移**：自动探测本机 `~/.bytedock`、`~/.t3-plus` 与 `~/.t3` 目录，以严格只读快照方式一键导入配置、快捷键、主题、双 SQLite 库、Provider 凭据及 Antigravity ACP，不修改任何源目录，并支持同步清理旧版 Windows Defender 排除项。
- **Git Worktree 与层级子线程**：原生 Git Worktree 管理、行内 Diff 审查、`L0 → L1 → L2` 层级多代理协作与根级 Side Chat。

---

## 出站安全边界（诚实披露）

CoByte 内置 **Egress Guard**（`plugins/plugin-egress-guard`），其安全边界在代码（`EGRESS_HONEST_DISCLOSURES`）、Control Center 界面与本说明中保持完全一致：

- **L1 覆盖范围**：覆盖 100% 宿主 JS 层出站网络路径（`undici`、`http`/`https`、`net`、`tls`、`dgram`、`node:dns` 与 Chromium `session.setProxy`）。原生 N-API 扩展（`ffi-rs`、`node-pty`、`transcribe-cpp`）及第三方子进程 CLI 的原生 Socket 位于 L1 之外，按 L2（回环代理 + `NODE_USE_ENV_PROXY`，全量审计 / 尽力拦截）或可选 L3（用户主动开启的操作系统防火墙规则）处理。
- **可验证承诺（`EgressProof`）**：双段校验——（1）宿主 60 秒活体归因不变式；（2）离线全拒绝隔离探针断言零未授权外连。未覆盖的原生尝试均以 `origin: "uncovered-native"` 记录。

---

## 快速开始

### 桌面客户端

前往 [GitHub Releases](https://github.com/kaku1210/CoByte/releases) 或 [cobyte.didyou.eat](https://cobyte.didyou.eat) 下载最新安装包。

### 命令行（预览）

```bash
npx cobyte
```

### 本地开发

```bash
# 安装工作区依赖（pnpm 12 / Vite+）
pnpm install

# 启动本地服务端与 Web 前端
pnpm run dev

# 构建 Windows x64 NSIS 安装包
node scripts/build-desktop-artifact.ts --platform win --target nsis --arch x64 --build-version 0.1.0 --output-dir release
```

---

## 文档与治理入口

> 本仓库遵循**英文优先（English-first）**协作规范：Git 提交记录、PR、Issue、版本说明及主要技术文档均以英文为首选，中文文档作为伴随参考维护。

- [架构文档索引](./docs/cobyte/README.md)
- [开发进度与发布总账](./docs/cobyte/DEVELOPMENT_STATUS.md)
- [上游内容同步台账](./docs/cobyte/upstream-ledger.jsonl)
- [AI 协作与分支规范](./AGENTS.md)
- [安全策略](./SECURITY.md) · [品牌与商标声明](./TRADEMARK.md) · [MIT 许可证](./LICENSE)
