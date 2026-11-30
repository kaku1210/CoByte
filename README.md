<h1 align="center">CoByte</h1>

<p align="center">
  <strong>Open, zero-telemetry, plugin-first multi-agent AI coding workspace</strong><br />
  <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a><br />
  <a href="https://cobyte.didyou.eat">cobyte.didyou.eat</a> ·
  <a href="https://github.com/kaku1210/CoByte/releases">Releases</a> ·
  <a href="./docs/cobyte/README.md">Architecture Docs</a> ·
  <a href="./docs/cobyte/DEVELOPMENT_STATUS.md">Status Ledger</a>
</p>

<p align="center">
  <a href="https://cobyte.didyou.eat">
    <img src="./.github/readme/hero.webp" width="100%" alt="CoByte desktop workspace and mobile approval companion" />
  </a>
</p>

> **Independent Open-Source Project Notice**: **CoByte** is an independent open-source project evolved from MIT-licensed source code originally created by T3 Tools, Inc. CoByte is **not affiliated with, endorsed by, or sponsored by T3 Tools, Inc.** All local runtime state is strictly isolated under `~/.cobyte/` (never mutating `~/.bytedock/`, `~/.t3-plus/`, or `~/.t3/`), and all outbound commercial telemetry / crash reporting is stripped and statically gated in CI (`scripts/check-zero-telemetry.ts`).

---

## Key Capabilities

- **Bring Your Own Coding Agents**: Drive Claude Code, Codex, Antigravity, Cursor, OpenCode, Grok Build, Kiro, Pi, Muse Code, fx, and any [ACP](./docs/user/providers-acp.md) agent from one fast local-first workspace.
- **Zero-Telemetry & Outbound Firewall (`plugins/plugin-egress-guard`)**: L1 host outbound interception + Electron proxy enforcement + default denied telemetry domain baseline + dual-segment `EgressProof` self-verification.
- **Plugin Microkernel & AI Self-Control Plane**: Declarative `~/.cobyte/userdata/plugins.yml` hot-reload, local plugin discovery (`~/.cobyte/plugins/`), 9 lazy-discovered `cobyte_*` control-plane MCP tools, real-time UI control bus, and tiered human approval with tamper-evident hash-chained audit logs.
- **Token Optimizer & Context X-Ray**: Live footer observability bar (`TTFT / total latency / effective TPS / honest three-state cache indicator`), per-turn Context X-Ray breakdown, and gentle hang watchdog.
- **Bots Core & 5 Official Zero-Ban IM Channels**: Built-in `SOUL.md` / `MEMORY.md` runtime, Decision Gate approvals, shared 15-minute one-time pairing codes, and default-off channel plugins for **QQ Official v2**, **Feishu/Lark**, **DingTalk**, **Telegram**, **WeCom**, plus optional loopback community adapters (`community.napcat-qq`).
- **One-Click Read-Only Legacy Migration**: Automatically discovers existing `~/.bytedock`, `~/.t3-plus`, and `~/.t3` installations for read-only snapshot import (settings, keybindings, themes, dual SQLite DBs, provider auth, and Antigravity ACP) without touching the source directories.
- **Git Worktrees & Hierarchical Sub-Threads**: Native worktree management, inline diff review, `L0 → L1 → L2` hierarchical multi-agent coordination, and root-scoped Side Chat.

---

## Egress Security Boundary (Honest Disclosures)

CoByte ships with a first-party **Egress Guard** (`plugins/plugin-egress-guard`) whose security boundaries are documented identically in code (`EGRESS_HONEST_DISCLOSURES`), the Control Center UI, and this README:

- **Coverage Scope (L1)**: L1 covers 100% of host JS-layer outbound network paths (`undici`, `http`/`https`, `net`, `tls`, `dgram`, `node:dns`, and Chromium `session.setProxy`). Native N-API addons (`ffi-rs`, `node-pty`, `transcribe-cpp`) and third-party child CLI native sockets sit outside L1 and are handled as L2 (loopback proxy + `NODE_USE_ENV_PROXY`, full audit / best-effort block) or optional L3 (opt-in OS firewall rules).
- **Verifiable Promise (`EgressProof`)**: Dual-segment verification: (1) live host 60s attribution invariant; (2) isolated offline deny-all probe runner asserting zero unauthorized outbound traffic. Uncovered native attempts are logged as `origin: "uncovered-native"`.

---

## Getting Started

### Desktop App

Download the latest Windows / macOS / Linux builds from [GitHub Releases](https://github.com/kaku1210/CoByte/releases) or [cobyte.didyou.eat](https://cobyte.didyou.eat).

### CLI (Preview)

```bash
npx cobyte
```

### Local Development

```bash
# Install workspace dependencies (pnpm 12 / Vite+)
pnpm install

# Start local dev server + web app
pnpm run dev

# Build Windows x64 NSIS desktop installer
node scripts/build-desktop-artifact.ts --platform win --target nsis --arch x64 --build-version 0.1.0 --output-dir release
```

---

## Documentation & Governance

- [CoByte Architecture Index](./docs/cobyte/README.md)
- [Development Status & Release Ledger](./docs/cobyte/DEVELOPMENT_STATUS.md)
- [Upstream Content-Sync Ledger](./docs/cobyte/upstream-ledger.jsonl)
- [Agent Guidelines & Branching Policy](./AGENTS.md)
- [Security Policy](./SECURITY.md) · [Brand & Trademark Notice](./TRADEMARK.md) · [MIT License](./LICENSE)
