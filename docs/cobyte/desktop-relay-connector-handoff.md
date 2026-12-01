# PC Desktop Bidirectional `cobyte-relay` Connector — Reviewer & Merge Handoff

> **Branch**: `feat/desktop-relay-connector` (branched from `develop` at `addc3ad`)
> **Status**: Feature-complete, formatted, linted, seam-checked, zero-telemetry-checked, and 10-language i18n verified. Test suites and `pnpm-lock.yaml` updates were intentionally deferred per parallel-track instructions.

---

## 1. Commits Included on This Branch

1. `eb856e9` — `refactor(server): extract shared service and update helpers from cloud directory`
   - Moves 11 shared local CLI/SSH/service/self-update helpers and 9 test files from `apps/server/src/cloud/` to `apps/server/src/service/`.
   - Updates 35 local server callers (`cli/*`, `environment/ServerEnvironment.ts`, `serverOwnership.ts`, `serverRuntimeStartup*`, `serviceLauncher*`, `triage/triageSession.ts`, `ws.test.ts`, `shardWeights.json`).
   - Keeps 5 narrow compatibility re-export shims in `apps/server/src/cloud/` (`pinnedRuntime.ts`, `updateHandoff.ts`, `selfUpdate.ts`, `serviceLauncherClient.ts`, `npmRelease.ts`) so strict-seam files (`server.ts`, `ws.ts`) and legacy `CloudLink.ts` stay untouched.
2. `dc7d4bf` — `feat(desktop): add bidirectional cobyte-relay client connector and host gateway UI`
   - `packages/surface-bridge/`: adds `RelayClientConnector` (`./client` export), strict invitation URL parsing (`parseRemoteInvitation` / `isAllowedRemoteOrigin`), session export/import (`exportRemoteSession` / `importRemoteSession`), compact binary E2EE+PoP RPC, encrypted SSE thread streaming, idle heartbeats, exponential backoff reconnect, revocation detection, and an idempotent write outbox.
   - `plugins/plugin-remote-gateway/` & `apps/server/src/plugins/`: adds relay tunnel state callbacks, `stopRelay()`, `host.info`, write-gated `thread.create` (under `DispatchModeLimit`), enriched invite metadata (`hostLabel`, `environmentId`), and `action: "configure-relay"` persisted via `ServerSecretStore`.
   - `packages/contracts/` & `apps/desktop/src/`: adds Effect contracts (`desktopRelay.ts`, updated `remoteControl.ts` & `ipc.ts`), `DesktopRelayConnector` main-process service with `ElectronSafeStorage`-encrypted vault (`<stateDir>/relay-connections.json`), 15 typed IPC channels + push event stream, `DesktopApp.ts` lifecycle wiring, and `RemoteControlTray.ts` relay status line.
   - `apps/web/src/`: adds host relay configuration UI in `RemoteControlPanel.tsx`, `CoByte Relay` mode in `AddEnvironmentDialog.tsx`, multi-host `CoByteRelayConnectionsSection.tsx`, interactive `CoByteRelayWorkspaceDialog.tsx`, `ConnectionsSettings.tsx` integration, and 10-language i18n parity across `apps/desktop` (+3 keys) and `apps/web` (+83 keys).
3. This handoff documentation (`docs/cobyte/desktop-relay-connector-handoff.md` and `.zh-CN.md`).

---

## 2. Explicit Scope Boundaries Preserved

- **Not modified (parallel-track isolation)**:
  - `docs/cobyte/DEVELOPMENT_STATUS.md`
  - `CoordinatorModeControl.tsx`
  - `apps/server/src/usage/`
  - `apps/server/src/mcp/OrchestratorMcpService.ts`
  - `infra/cobyte-relay-cf/`
  - `apps/remote/`
  - `plugins/plugin-upstream-radar/`
- **Legacy cloud relay preserved**:
  - `infra/relay/` and all legacy cloud routes (`apps/server/src/cloud/CloudLink.ts`, `server.ts`, `ws.ts`, etc.) remain intact so already-paired devices are not disrupted.
- **Strict seam files kept untouched**:
  - `apps/desktop/src/main.ts`, `apps/server/src/server.ts`, `apps/server/src/ws.ts`, `packages/contracts/src/rpc.ts`, and `packages/contracts/src/environment.ts` were deliberately not modified.

---

## 3. Merge & Conflict Guidance for Reviewers

1. **Refresh workspace lockfile after merge (`pnpm-lock.yaml`)**
   - `apps/desktop/package.json` adds `"@cobyte/surface-bridge": "workspace:*"`.
   - Run `vp i` (or `pnpm install`) after merging into `develop` so `pnpm-lock.yaml` registers the new workspace dependency link before running typechecks/tests/builds.
2. **i18n JSON merges (`apps/web/src/i18n/translations/*.json`, `apps/desktop/src/i18n/translations/*.json`)**
   - All 10 locales have new keys appended cleanly at the end of each JSON object.
   - If another parallel branch also appended keys to the same files, keep both sets of keys (fix trailing commas), then run `node scripts/i18n-check.ts` and `vp fmt`.
3. **Check parallel imports from `apps/server/src/cloud/`**
   - If another branch added new imports from the moved helper files (`bootService`, `serviceProtocol`, `serviceProtection`, `servicePreflight`, `serviceSelectionLock`, `userManagerOom`), update them to import from `apps/server/src/service/`.
   - The 5 shims in `apps/server/src/cloud/` (`pinnedRuntime.ts`, `updateHandoff.ts`, `selfUpdate.ts`, `serviceLauncherClient.ts`, `npmRelease.ts`) preserve backwards compatibility for `server.ts`, `ws.ts`, and `CloudLink.ts`.
4. **Compatibility with `feat/cf-workers-relay`**
   - `RelayClientConnector` and `RemoteGatewayHttp` follow the zero-knowledge `/v1/remote/exchange` + `/v1/remote/events` + `Authorization: Bearer <routeToken>` + `X-CoByte-Device` contract, so both Go `infra/cobyte-relay/` and Cloudflare Workers `infra/cobyte-relay-cf/` work without protocol changes.
5. **Update `docs/cobyte/DEVELOPMENT_STATUS.md`**
   - Once merged and verified on `develop`, mark Phase 2.5 complete in `docs/cobyte/DEVELOPMENT_STATUS.md`.

---

## 4. Reviewer Verification Checklist

Run these commands after merging into a workspace with `node_modules` installed:

```bash
# 1. Link workspace dependency (@cobyte/surface-bridge in apps/desktop)
vp i

# 2. Static & repository gates
node scripts/check-zero-telemetry.ts
node scripts/check-seams.ts --base develop
node scripts/i18n-check.ts
vp fmt --check
vp lint --quiet
vp run knip:check

# 3. Typechecks across touched packages
vp run --filter @cobyte/surface-bridge --filter @cobyte/contracts --filter @cobyte/plugin-remote-gateway typecheck
vp run --filter @cobyte/desktop --filter @cobyte/server --filter @cobyte/web typecheck

# 4. Targeted unit & browser tests
vp test run packages/surface-bridge/ plugins/plugin-remote-gateway/
vp test run apps/server/src/service/ apps/server/src/plugins/RemoteGatewayHttp.test.ts apps/server/src/plugins/RemoteOrchestration.test.ts
vp test run apps/desktop/src/app/DesktopApp.test.ts apps/desktop/src/window/RemoteControlTray.test.ts
vp test run apps/web/src/components/plugin/RemoteControlPanel.browser.test.tsx apps/web/src/reactCompilerCoverage.test.ts
```

### Recommended Manual E2E Smoke Check

1. Start a `cobyte-relay` instance (Go or CF Workers) with an operator host token.
2. On **Host PC**, open **Settings → Sharing & access → CoByte Relay host gateway** (or Control Center), click **Configure relay**, enter the Relay WSS URL and operator host token, and save.
3. Click **Enable remote access** → verify the badge transitions to **Relay connected** and the system tray reflects the relay state.
4. Click **Pair device** → copy the 60-second E2EE pairing link.
5. On **Remote PC Desktop**, open **Settings → Environments → CoByte Relay connections** (or **Add Environment → CoByte Relay**), paste the link, and click **Start E2EE pairing**.
6. Compare the 6-digit SAS code on both PCs, click **Codes match** on the Host PC, then click **Complete pairing** on the Remote PC.
7. Open **Open messages** on the Remote PC and verify:
   - Project filter and thread list sync;
   - Creating a new remote thread and sending encrypted messages;
   - Live encrypted SSE updates while a run is active;
   - Responding to pending file-read approval / question cards;
   - Disconnect, Reconnect, and full app restart restore (keys decrypted from `ElectronSafeStorage`, never stored in plaintext).

---

## 5. Security Invariants to Audit

- **Zero plaintext secrets**:
  - Host `relayUrl` and operator `hostToken` are stored exclusively in `ServerSecretStore`, never returned in `/api/remote/control` JSON responses, never written to `plugins.yml`, and never placed in pairing links.
  - Client E2EE/PoP session keys are encrypted via `ElectronSafeStorage` before writing `<stateDir>/relay-connections.json` (atomic temp-file + rename). If OS encryption is unavailable, connections stay ephemeral in memory and are never written to disk.
  - Runtime `CryptoKey`s are re-imported with `extractable: false` via `replaceSession()` immediately after persistence and on startup restore.
- **Origin & URL hygiene**:
  - `normalizeRelayWebSocketUrl` allows only `wss:` (or loopback `ws:`) with `/` or `/v1/host/connect`, rejecting embedded credentials, queries, and fragments.
  - `parseRemoteInvitation` enforces `https:` (or loopback `http:`), rejects embedded credentials, validates `routeToken`, and bounds field lengths.
- **Host egress & capability boundaries**:
  - Host relay outbound connections still pass through `plane.kernel.egress.evaluateRequest(...)`.
  - Remote `thread.create` and `message.send` execute under `DispatchModeLimit` (`runtimeMode: "approval-required"`, `interactionMode: "default"`), so paired remote clients cannot escalate host execution permissions.

---

## 6. Deferred Follow-Up (Retiring Legacy `infra/relay`)

When ready to retire the legacy cloud relay in a dedicated future PR:

1. Update the remaining imports in `apps/server/src/server.ts` and `apps/server/src/ws.ts` from `./cloud/{pinnedRuntime,updateHandoff,selfUpdate,serviceLauncherClient,npmRelease}.ts` to `./service/...`.
2. Delete the 5 re-export shims in `apps/server/src/cloud/`, remove legacy cloud relay code (`CloudLink.ts` / cloud routes) and `infra/relay/`, and clean up legacy cloud UI entries once existing paired users have migrated.
