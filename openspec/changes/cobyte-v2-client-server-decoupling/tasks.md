# Tasks: CoByte V2 Client/Server Physical Decoupling (Phases 1–3)

## Phase 1: Standalone Server Discovery & Protocol Handshake

- [ ] 1.1 Extend `ExecutionEnvironmentDescriptor` in `packages/contracts/src/environment.ts` with optional `runtimeMode` and `minV2ClientVersion` fields, plus define `ServerRuntimeRecord` schema and unit tests (`environment.test.ts`) verifying legacy V1 descriptors decode cleanly.
- [ ] 1.2 Implement atomic `~/.cobyte/userdata/server-runtime.json` write-on-listen and clean-unlink-on-shutdown in `apps/server` (strictly zero plaintext secrets), respecting `SERVER_EXIT_CODE_STATE_DIR_OWNED`.
- [ ] 1.3 Populate `runtimeMode` in `apps/server`'s `/.well-known/cobyte/environment` response and clean up the legacy `"t3"` non-Windows binary fallback in `apps/server/src/serviceLauncher.ts`.
- [ ] 1.4 Verify/add standalone daemon CLI UX (`cobyte start --daemon`, `cobyte status --json`, `cobyte stop`, `cobyte restart`) with targeted tests covering Windows and POSIX path handling.
- [ ] 1.5 Run Phase 1 gates: `@cobyte/contracts` & `@cobyte/server` typecheck, targeted tests, `check-seams.ts`, `check-zero-telemetry.ts`.

## Phase 2: Physical Split of `apps/web-v2`

- [ ] 2.1 Scaffold independent workspace package `apps/web-v2` (`@cobyte/web-v2`) with standalone `package.json`, `tsconfig.json`, `vite.config.ts` (single-origin dev proxy to `COBYTE_PORT`), `index.html`, and `src/main.tsx`.
- [ ] 2.2 Introduce `V2HostBridge` (`apps/web-v2/src/host/hostBridge.ts`) with pure Web/PWA default implementation, replacing direct `isElectron` / `window.desktopBridge` calls in V2 components.
- [ ] 2.3 Extract/expose clean runtime hooks for V2 (`useEnvironments`, `useProjects`, `useVisibleThreadShells`, `useThreadVisibleTurnItems`, `connectPairing`, `parsePairingUrlFields`) backed directly by `@cobyte/client-runtime`, eliminating all imports from legacy `apps/web`.
- [ ] 2.4 Migrate `apps/web/src/v2/*` into `apps/web-v2/src/*` and verify `apps/web-v2` builds cleanly standalone and connects live to both Legacy V1 Server (`127.0.0.1:3773`) and Phase 1 Standalone Server.
- [ ] 2.5 Run Phase 2 gates: `@cobyte/web-v2` typecheck, browser test (`V2RootApp.browser.test.tsx`), `vp run knip:check`, `check-seams.ts`, `check-zero-telemetry.ts`.

## Phase 3: V2 Client Multi-Mode Connection & Local Server Control

- [ ] 3.1 Implement client connection mode store (`auto-attach` | `always-local` | `remote-only`) and `keepAliveOnClientExit` preference in `apps/web-v2`.
- [ ] 3.2 Implement startup discovery & probe logic distinguishing `Standalone Daemon`, `Client-Managed`, `Legacy V1 Server`, and `Remote` servers via `/.well-known/cobyte/environment` and `V2HostBridge.localServer`.
- [ ] 3.3 Wire V2 connection popover/banner UX: server mode badge, 1-click start/stop/restart local server (when host bridge supports it), pure remote connect flow (zero local process spawn), and protocol/version mismatch banner.
- [ ] 3.4 Add unit & browser tests covering all 4 server states (attach existing daemon, on-demand launch, legacy V1 fallback, remote-only, version mismatch) and pass all repo verification gates.
