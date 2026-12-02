# CoByte Plugin Developer Guide

> **Language**: English primary · **Status**: Public SDK v0.1 Packaging Ready
>
> This guide covers authoring, hot-reloading, testing, securing, and distributing plugins for **CoByte** (`kaku1210/CoByte`) using `@cobyte-dev/plugin-sdk` and `@cobyte-dev/plugin-ui-renderer`.

---

## 1. Public SDK Packages

CoByte separates **developer SDK distribution** from **end-user plugin distribution**:

| Package                          | Registry Scope               | Runtime Dependencies                                   | Purpose                                                                                                           |
| -------------------------------- | ---------------------------- | ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| `@cobyte-dev/plugin-sdk`         | Public npm (`@cobyte-dev/*`) | `peerDependencies`: `effect@^4.1.5`                    | Manifest schemas, signed registry helpers, CacheGuard contracts, RPC bridge types, `defineServerPlugin`           |
| `@cobyte-dev/plugin-ui-renderer` | Public npm (`@cobyte-dev/*`) | **Zero runtime dependencies** (strictly zero `effect`) | 12 frozen declarative UI primitives, sandbox iframe `postMessage` bridge, signed ESM/WASM lazy UI module contract |

- **Zero-`effect` guarantee on `@cobyte-dev/plugin-ui-renderer`**: UI contracts never import `effect` or `@effect/*`, allowing desktop web and lightweight mobile/PWA surfaces to consume them without pulling server runtimes.
- **Single-`effect` peer rule on `@cobyte-dev/plugin-sdk`**: Declaring `effect` as a `peerDependency` avoids dual-package `Context.Service` identity splits (`SingletonSplitError`) inside CoByte's host `HostModuleRegistry`.
- **Internal workspace names**: Inside the `cobyte-repo` monorepo, these packages stay private under `@cobyte/plugin-sdk` and `@cobyte/plugin-ui-renderer` (`"private": true`). During release packaging (`scripts/verify-public-sdk-pack.ts`), clean ESM `.js` + `.d.ts` builds are staged under `@cobyte-dev/*` with zero `workspace:*` or `catalog:` references.

> **Starter template**: Copy [`examples/plugins/hello-cobyte/`](../../examples/plugins/hello-cobyte/) for a minimal runnable plugin containing a manifest, 12-primitive UI panel, `agent.turn.before` hook, RPC handler, and Node unit tests.

---

## 2. Plugin Directory Layout & Discovery

CoByte discovers plugins across two strictly separated tiers:

1. **Tier 1 — Bundled Default Plugins (`resources/bundled-plugins/<pluginId>/`)**: Read-only directory shipped inside the desktop installer for the 4 default-enabled official plugins (`official.scm-github`, `official.scm-gitlab`, `official.preview`, `official.snapshot`).
2. **Tier 2 — User & Local Dev Plugins (`~/.cobyte/plugins/`)**: Writable directory supporting both flat development folders and versioned installed packages:
   - Local development layout:
     ```text
     ~/.cobyte/plugins/<pluginId>/
     ├── cobyte-plugin.json   # Preferred manifest filename (manifest.json also accepted)
     ├── src/
     │   ├── index.ts         # Server entry (entry.server)
     │   └── ui.ts            # Declarative UI helpers
     └── client/              # Optional SHA-256 verified lazy UI assets
     ```
   - Versioned installed layout (managed by `PluginInstaller` + `~/.cobyte/userdata/plugins.yml`):
     ```text
     ~/.cobyte/plugins/<pluginId>/<version>/
     ├── cobyte-plugin.json
     └── dist/
         └── server.cjs       # Prebuilt CJS bundle (entryMode: "prebuilt")
     ```

### Manifest Schema (`cobyte-plugin.json`)

Every plugin declares a JSON manifest validated against `CoBytePluginManifest` (`@cobyte-dev/plugin-sdk/manifest`):

```json
{
  "id": "community.hello-cobyte",
  "name": "Hello CoByte",
  "description": "Minimal community plugin template",
  "version": "0.1.0",
  "apiVersion": "1.0.0",
  "minApiVersion": "1.0.0",
  "execution": "trusted-worker",
  "trust": "local-dev",
  "entryMode": "source",
  "runtimeKind": "pure-js",
  "entry": {
    "server": "./src/index.ts"
  },
  "permissions": {
    "rpcScopes": ["orchestration:read"],
    "networkHosts": [],
    "secretNamespaces": [],
    "storage": "kv",
    "hooks": [{ "name": "agent.turn.before", "onError": "pass", "timeoutMs": 150 }]
  },
  "contributes": {
    "panels": [
      {
        "id": "hello-panel",
        "titleI18n": "Hello CoByte",
        "icon": "plug",
        "mode": "declarative",
        "defaultArea": "right"
      }
    ]
  }
}
```

Key constraints enforced at discovery:

- `id` must match `^[a-z0-9][a-z0-9._-]{1,63}$` and cannot collide with any built-in plugin ID (`builtin.*`).
- `entry.server` must resolve inside the plugin's own root directory (path traversal is rejected).
- `apiVersion` / `minApiVersion` must be semver-compatible with the host plugin API major version (`1.0.0`; legacy `"0.1"` is accepted for local scaffolds).

---

## 3. Dual-Mode Hot-Reload & Runtime Lifecycle

CoByte's `HotReloadController` (`packages/plugin-kernel/src/hotReload.ts`) supports two execution modes without restarting active coding sessions:

1. **Dev Source Hot-Reload (`entryMode: "source"`, default for `~/.cobyte/plugins/`)**:
   - Compiles `entry.server` on the fly with `esbuild` into an in-memory CJS bundle using `HostModuleRegistry` (Scheme alpha).
   - **Host module whitelist**: Only host-injected `effect/*` singletons, SDK subpaths, `node:path`, `node:url`, `node:events`, and (only when `permissions.storage === "isolated-sqlite"`) root-jailed `node:fs/promises` are externalized. Unwhitelisted Node builtins (such as `node:child_process` or arbitrary `node:fs`) and top-level `await` fail compilation with exact `file:line:column` diagnostics.
   - **Mapping public SDK imports for CoByte v0.1 source reload**: Standalone projects develop and test against `@cobyte-dev/plugin-sdk` and `@cobyte-dev/plugin-ui-renderer`. When loading directly under CoByte v0.1's `HostModuleRegistry` (whose built-in external whitelist keys use `@cobyte/plugin-sdk*` and `@cobyte/plugin-ui-renderer/*`), either alias `@cobyte-dev/*` -> `@cobyte/*` during prebuilt `dist/server.cjs` bundling or import `@cobyte/*` for source-mode local plugins.
2. **Prebuilt Fast Path (`entryMode: "prebuilt"`)**:
   - Loads prebuilt `dist/server.cjs` directly into `vm.compileFunction` after SHA-256 verification with zero runtime `esbuild` latency.

### Revision Pinning, Rollback & Persistence

- **Kept-previous-on-error**: If compilation, digest verification, or boot singleton checks fail for any plugin, CoByte keeps the previously active revision untouched and reports structured diagnostics in Control Center.
- **Revision Pinning**: Running agent turns stay pinned to the revision they started on so a mid-turn reload never tears active sessions.
- **Clean disposal**: Export an optional `dispose()` function from your server entry; CoByte registers it as a revision-scoped finalizer and invokes it automatically on reload or uninstall.
- **Configuration persistence (`~/.cobyte/userdata/plugins.yml`)**: Plugin enablement, `activeVersion`, `previousVersion`, and per-plugin config live in `~/.cobyte/userdata/plugins.yml` with `mtimeMs` compare-and-swap (CAS) protection so manual edits are never silently overwritten.
- **Honest native lifecycle**: Pure JS plugins (`runtimeKind: "pure-js"`) hot-reload live. Native binaries (`child-process-native`, `native-binary`) or Electron main-process plugins (`desktop-main`) queue locked cleanups in `pending-plugin-cleanup.json` and prompt a clean app relaunch when OS locks (`EBUSY`/`EPERM`) occur.

---

## 4. Declarative 12-Primitive UI Protocol & Rich UI Surfaces

CoByte offers three UI tracks via `@cobyte-dev/plugin-ui-renderer`:

### Track 1 — Frozen 12-Primitive Declarative JSON Tree (`@cobyte-dev/plugin-ui-renderer/protocol`)

Panels with `mode: "declarative"` return a serializable `JsonNode` tree (`{ k?, t, p, c? }`) composed strictly of 12 host-rendered primitives:

| Category                      | Primitives                                      | Key Props                                                                                                                  |
| ----------------------------- | ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Layout & Display (6)          | `Stack`, `Row`, `Card`, `Text`, `Badge`, `Tabs` | `gap`, `justify`, `tone`, `size`, `titleI18n`, `kpi`, `kpiColumns` (`1 \| 2 \| 4`), `i18n`, `i18nArgs`, `value`, `options` |
| Low-Frequency Interaction (4) | `Button`, `Toggle`, `Select`, `Progress`        | `labelI18n`, `value`, `options`, `tone`, `on: { action, ns? }`                                                             |
| Host-Native Streaming (2)     | `StreamLog`, `TerminalView`                     | `sinkId`, `capacityHint` (default ring capacity `4096`, `16ms` rAF coalescing), `terminalThreadId`, `openOnMount`          |

`className` and arbitrary inline `style` props are intentionally forbidden so host Tailwind classes and light/dark themes remain 100% static and consistent.

### Track 2 — Sandboxed Iframe Bridge (`@cobyte-dev/plugin-ui-renderer/sandboxBridge`)

Panels with `mode: "sandbox-iframe"` render inside an isolated iframe with `sandbox="allow-scripts"` (`allow-forms` and `allow-same-origin` are forbidden). Every `postMessage` envelope is validated with four checks (`origin === "null"`, `source === frameWindow`, `nonce === issuedNonce`, and `type` in `SANDBOX_MESSAGE_TYPES`: `init`, `ready`, `rpc.invoke`, `rpc.result`, `theme.sync`, `height.report`).

### Track 3 — Signed Cross-Surface ESM/WASM UI Modules (`@cobyte-dev/plugin-ui-renderer/moduleProtocol`)

Rich UI modules declare `clientAssets` with lowercase 64-char hex SHA-256 digests. Hosts validate safe POSIX relative paths (`isSafeUiModuleAssetPath`), serve assets at `/api/plugins/<pluginId>/<version>/client/<assetPath>`, and verify SHA-256 digests with Web Crypto (`verifyUiModuleAssetSha256`) before mounting `{ mount(container, context) }`.

---

## 5. Hooks & CacheGuard Laws

Server plugins register scope-bound hooks through `ctx.hooks.register(name, handler, options)`. Available hook points (`PluginHookName`):

- `agent.open.before` (default timeout `2000ms`): Contribute sorted `stablePrefixBlocks`, `env`, `roleBlock`, and `mcpExposure` during session open.
- `agent.turn.before` (**total budget `500ms` across all plugins**): Append wire-only turn context via `{ verdict: "pass", contribution: { appendContext } }`.
- `agent.compact.before` (default timeout `2000ms`): Provide `handoffSummary` or authorize a compact-boundary cache reset (`forceCacheReset` with `compactProof`).
- `agent.tool.before` / `agent.tool.after`: Inspect or summarize tool executions (`artifactRef`).
- `egress.request.before`: Fail-closed network policy inspection (`onError: "deny"`).
- `worktree.create.before`: Validate or prepare workspace worktrees.

**CacheGuard invariants**:

1. Never mutate the warm prompt prefix during `agent.turn.before` — return `appendContext` only.
2. `forceCacheReset` returned outside `agent.compact.before` is rejected by the hook registry.
3. Keep `agent.turn.before` handlers fast (recommended `<= 150ms`) so they never exhaust the shared `500ms` turn hot-path budget.

---

## 6. Permission Model, RPC Scopes & Security Boundaries

CoByte enforces defense-in-depth across every plugin capability:

1. **Three-way RPC Scope Intersection**: Every plugin RPC namespace must match `^plugins\.[a-z0-9][a-z0-9._-]*\.[a-z][a-zA-Z0-9]*$` (`isValidRpcNamespace`). `PluginScopeBroker` authorizes calls only when `callerScopes ∩ manifest.permissions.rpcScopes ∩ methodMinScopes` is non-empty, and logs every allow/deny decision with an `auditId`. Inter-plugin RPC calls are forbidden in v0.1.
2. **Network & Egress Guard**: Outbound network hosts must be declared in `permissions.networkHosts`. All plugin downloads and requests pass through `EgressGuard` (`builtin.egress-guard`) plus an explicit HTTPS origin allowlist with bounded redirect verification.
3. **Zero Plaintext Secrets**: Never store API keys or tokens in `cobyte-plugin.json`, `plugins.yml`, or plugin KV storage. Declare required `secretNamespaces` and reference host-managed secrets via `secretRef` / `ServerSecretStore`.
4. **Scoped Storage (`permissions.storage`)**:
   - `"none"`: No persistent storage or filesystem access.
   - `"kv"`: Host-mediated key-value storage (`ctx.storage.kv`).
   - `"isolated-sqlite"`: Dedicated per-plugin data directory with root-jailed `node:fs/promises`.
5. **Human Approval Gate for Local/Community Plugins**: Local plugins dropped into `~/.cobyte/plugins/` are discovered in a **disabled, unapproved** state. Enabling an unapproved local plugin (or expanding sensitive permissions) requires explicit human approval in **CoByte Control Center** from a live local main session, recorded in hash-chained audit logs (`~/.cobyte/userdata/logs/control-plane-audit.jsonl`).

---

## 7. Packaging, Signing & Distribution

### End-User Plugin Distribution (Signed `.tgz` + `registry.json`)

CoByte **never** runs `npm install`, `pnpm add`, or untrusted `postinstall` scripts on user machines. Distributable plugins ship as self-contained prebuilt `.tgz` archives indexed by an **Ed25519-signed `registry.json`**:

1. Bundle your server entry into `dist/server.cjs` (and any `client/*` assets with SHA-256 entries in `cobyte-plugin.json`) with `"entryMode": "prebuilt"`.
2. Package `cobyte-plugin.json`, `dist/server.cjs`, and `client/` into a `.tgz` archive (no symlinks, hardlinks, absolute paths, or `..` segments; `tarExtract.ts` rejects unsafe archives).
3. Sign the catalog with `node scripts/sign-plugin-catalog.ts <dir> <https-base-url> <ed25519-private-key-pem>` (use `--local-test` only for isolated local acceptance). The envelope signs the exact UTF-8 `registryRaw` bytes and pins both archive `sha256` and extracted `treeSha256`.
4. At install time, `PluginInstaller` verifies: Ed25519 signature -> `minApiVersion` compatibility -> manifest `id`/`version`/permissions match signed catalog (preventing permission escalation) -> tarball `sha256` -> safe extraction into staging -> atomic rename + CAS update of `plugins.yml`.

### Publishing `@cobyte-dev/*` SDK Packages to npm (Maintainers)

SDK releases are strictly manual via [`.github/workflows/publish-sdk.yml`](../../.github/workflows/publish-sdk.yml) (`workflow_dispatch` only, with `dry_run: true` by default and `--provenance` enabled).

#### First-Time Manual Publish Checklist

1. **Create the `@cobyte-dev` npm organization** (if not yet created) under the maintainer npm account and verify 2FA is enabled.
2. **Bootstrap or bind npm Trusted Publishing (OIDC)**:
   - For the very first publish of `@cobyte-dev/plugin-sdk` and `@cobyte-dev/plugin-ui-renderer`, npm requires either a one-time granular access token (`NPM_TOKEN` repository/environment secret) or pre-created package placeholders bound to GitHub Actions Trusted Publisher (`kaku1210/CoByte`, workflow `.github/workflows/publish-sdk.yml`, environment `npm-sdk-publish`).
   - Once the packages exist on npmjs.com, configure **Trusted Publisher** on both packages (`kaku1210/CoByte` / `publish-sdk.yml` / `npm-sdk-publish`) and remove any static `NPM_TOKEN` secret.
3. **Create the `npm-sdk-publish` GitHub Environment** in `kaku1210/CoByte` settings with required maintainer reviewers and branch restriction (`develop` / `main`).
4. **Run local pre-flight verification** before triggering CI:
   ```bash
   node scripts/verify-public-sdk-pack.ts
   ```
5. **Run a dry-run dispatch first**: Trigger **Actions -> Publish Public Plugin SDK** with `dry_run: true` and inspect the uploaded `sdk-tarballs` artifact and `sdk-pack-manifest.json`.
6. **Publish**: Re-run the workflow with `dry_run: false`, desired `version` (optional) and `dist_tag` (`latest` / `next`), approve the `npm-sdk-publish` environment gate, and verify provenance badges on `npmjs.com`.
