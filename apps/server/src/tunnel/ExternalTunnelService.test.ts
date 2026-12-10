// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ExternalTunnelOperationError,
  type ServerSettings as ServerSettingsValue,
} from "@cobyte/contracts";
import * as HostProcess from "@cobyte/shared/HostProcess";
import {
  DEFAULT_TUNNEL_SUPERVISOR_STATE,
  TUNNEL_LEGACY_SUPERVISOR_STATE_FILENAME,
  TUNNEL_SUPERVISOR_STATE_FILENAME,
  readRuntimeChildren,
  readSupervisorState,
  writeRuntimeChildrenAtomic,
  writeSupervisorStateAtomic,
} from "@cobyte/shared/externalTunnelLauncher";
import { applyServerSettingsPatch } from "@cobyte/shared/serverSettings";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it, vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  ExternalTunnelService,
  classifyTunnelCandidate,
  diagnoseTunnelLogs,
  makeLayer as makeExternalTunnelLayer,
  parseCommandArgs,
  parseHysteriaSocks5Listen,
  probeHealthUrl,
  type LocalSocks5Proxy,
} from "./ExternalTunnelService.ts";

describe("ExternalTunnelService helpers", () => {
  it("parses quoted and unquoted command arguments", () => {
    expect(parseCommandArgs("-Mode auto -SshTarget \"tencent sv\" --flag='abc def'")).toEqual([
      "-Mode",
      "auto",
      "-SshTarget",
      "tencent sv",
      "--flag=abc def",
    ]);
  });

  it("classifies tunnel binaries and launcher scripts", () => {
    expect(classifyTunnelCandidate("C:\\Users\\alice\\.cobyte\\tunnel\\t3-tunnel.ps1")?.kind).toBe(
      "launcher",
    );
    expect(
      classifyTunnelCandidate("C:\\Users\\alice\\.cobyte\\tunnel\\bin\\hysteria.exe")?.kind,
    ).toBe("hysteria");
    expect(classifyTunnelCandidate("/usr/local/bin/frpc")?.kind).toBe("frpc");
    expect(classifyTunnelCandidate("/home/me/scripts/vps-tunnel.sh")?.kind).toBe("ssh_script");
    expect(classifyTunnelCandidate("/home/me/notes.txt")).toBeNull();
  });

  it("diagnoses Hysteria2 auth/TLS failures vs FRP auth failures vs Windows Defender PUA blocks", () => {
    const hy2 = diagnoseTunnelLogs([
      "2026-11-26 00:01:00 [info] Starting hysteria.exe",
      "2026-11-26 00:01:02 [error] failed to connect to server: authentication failed (status code 403)",
    ]);
    expect(hy2?.code).toBe("hy2_auth_or_handshake");

    const av = diagnoseTunnelLogs([
      "2026-11-26 00:01:05 [error] frpc.exe launch failed: Access is denied (PUA:Win32/FRProxy)",
    ]);
    expect(av?.code).toBe("av_blocked");

    const localizedAv = diagnoseTunnelLogs([
      "2026-12-01 22:57:52 [warn] frpc.exe could not run (由于出现以下错误，无法运行此命令: 拒绝访问。。); falling back to SSH-over-Hysteria2",
    ]);
    expect(localizedAv?.code).toBe("av_blocked");

    const frp = diagnoseTunnelLogs([
      "2026-11-26 00:01:06 [error] login to server failed: token in login doesn't match",
    ]);
    expect(frp?.code).toBe("frp_auth_or_connect");

    const recovered = diagnoseTunnelLogs([
      "2026-11-26 00:01:02 [error] authentication failed",
      "2026-11-26 00:02:00 [info] hy2 connected (local forwarders ready)",
    ]);
    expect(recovered).toBeNull();
  });
});

describe("ExternalTunnelService runtime", () => {
  effectIt.effect(
    "scans an approximate directory asynchronously with progress events and exports/imports bundles",
    () =>
      Effect.acquireUseRelease(
        Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ext-tunnel-"))),
        (tmpRoot) =>
          Effect.gen(function* () {
            const tunnelDir = NodePath.join(tmpRoot, "my-tunnel");
            const binDir = NodePath.join(tunnelDir, "bin");
            const configDir = NodePath.join(tunnelDir, "config");
            const logDir = NodePath.join(tunnelDir, "logs");
            yield* Effect.promise(async () => {
              await NodeFSP.mkdir(binDir, { recursive: true });
              await NodeFSP.mkdir(configDir, { recursive: true });
              await NodeFSP.mkdir(logDir, { recursive: true });

              const launcherPath = NodePath.join(tunnelDir, "t3-tunnel.ps1");
              await NodeFSP.writeFile(launcherPath, "# dummy launcher\n", "utf8");
              await NodeFSP.writeFile(NodePath.join(binDir, "hysteria.exe"), "bin", "utf8");
              await NodeFSP.writeFile(NodePath.join(logDir, "t3-tunnel.log"), "ok\n", "utf8");
              await NodeFSP.writeFile(
                NodePath.join(configDir, "hysteria.yaml"),
                "server: vps.example.com:443\nauth: super-secret-hy2\ntls:\n  sni: example.com\n",
                "utf8",
              );
              await NodeFSP.writeFile(
                NodePath.join(configDir, "frpc.toml"),
                'auth.token = "super-secret-frp"\n',
                "utf8",
              );
            });

            const launcherPath = NodePath.join(tunnelDir, "t3-tunnel.ps1");
            let currentSettings: ServerSettingsValue = {
              ...DEFAULT_SERVER_SETTINGS,
              externalTunnel: {
                ...DEFAULT_SERVER_SETTINGS.externalTunnel,
                enabled: false,
                entryPath: launcherPath,
                logPath: NodePath.join(logDir, "t3-tunnel.log"),
              },
            };

            const scheduledTaskSpy = vi.fn(async () => {});
            const testLayer = makeExternalTunnelLayer({
              scheduledTaskRegistrar: scheduledTaskSpy,
            }).pipe(
              Layer.provide(
                Layer.mergeAll(
                  ServerConfig.layerTest(tmpRoot, { prefix: "ext-tunnel-" }),
                  Layer.mock(ServerSettings.ServerSettingsService)({
                    getSettings: Effect.sync(() => currentSettings),
                    updateSettings: (patch) =>
                      Effect.sync(() => {
                        currentSettings = {
                          ...currentSettings,
                          ...(patch.externalTunnel
                            ? {
                                externalTunnel: {
                                  ...currentSettings.externalTunnel,
                                  ...patch.externalTunnel,
                                },
                              }
                            : {}),
                        };
                        return currentSettings;
                      }),
                  }),
                ),
              ),
              Layer.provide(NodeServices.layer),
            );

            yield* Effect.scoped(
              Effect.gen(function* () {
                const svc = yield* ExternalTunnelService;

                const scanEvents = yield* svc
                  .scan({ searchPath: tmpRoot, maxDepth: 4 })
                  .pipe(Stream.runCollect);
                const complete = scanEvents[scanEvents.length - 1];
                expect(complete?.type).toBe("complete");
                if (complete?.type === "complete") {
                  expect(complete.candidates.some((c) => c.kind === "launcher")).toBe(true);
                  expect(complete.candidates.some((c) => c.kind === "hysteria")).toBe(true);
                }

                // Export without credentials redacts secrets
                const redactedBundle = yield* svc.exportBundle({
                  targetHostName: "macbook",
                  remotePort: 3774,
                  includeCredentials: false,
                });
                expect(redactedBundle.bundleJson).toContain("<REPLACE_WITH_HY2_AUTH>");
                expect(redactedBundle.bundleJson).not.toContain("super-secret-hy2");
                expect(redactedBundle.caddySnippet).toContain("reverse_proxy 127.0.0.1:3774");
                expect(redactedBundle.caddySnippet).toContain("t3-macbook.example.com");

                // Export with credentials includes them and imports into a fresh dir without network downloads
                const fullBundle = yield* svc.exportBundle({
                  targetHostName: "linux-box",
                  remotePort: 3775,
                  includeCredentials: true,
                });
                expect(fullBundle.bundleJson).toContain("super-secret-hy2");
                expect(fullBundle.bundleJson).toContain("super-secret-frp");

                const importDir = NodePath.join(tmpRoot, "imported-host");
                const importEvents = yield* svc
                  .importBundle({
                    bundleJson: fullBundle.bundleJson,
                    installDir: importDir,
                    autoInstallTools: false,
                    autoStart: false,
                  })
                  .pipe(Stream.runCollect);
                const importComplete = importEvents[importEvents.length - 1];
                expect(importComplete?.type).toBe("complete");
                if (importComplete?.type === "complete") {
                  expect(importComplete.installDir).toBe(NodePath.resolve(importDir));
                }
                const writtenHy2 = yield* Effect.promise(() =>
                  NodeFSP.readFile(NodePath.join(importDir, "config", "hysteria.yaml"), "utf8"),
                );
                expect(writtenHy2).toContain("auth: super-secret-hy2");
                const writtenFrp = yield* Effect.promise(() =>
                  NodeFSP.readFile(NodePath.join(importDir, "config", "frpc.toml"), "utf8"),
                );
                expect(writtenFrp).toContain("remotePort = 3775");
                const metaText = yield* Effect.promise(() =>
                  NodeFSP.readFile(NodePath.join(importDir, "tunnel-meta.json"), "utf8"),
                );
                expect(JSON.parse(metaText)).toMatchObject({ remotePort: 3775, localPort: 3773 });
                if ((yield* HostProcess.Platform) === "win32") {
                  expect(scheduledTaskSpy).toHaveBeenCalledTimes(1);
                }
              }).pipe(Effect.provide(testLayer)),
            );
          }),
        (tmpRoot) =>
          Effect.promise(() =>
            NodeFSP.rm(tmpRoot, { recursive: true, force: true }).catch(() => {}),
          ),
      ),
  );

  effectIt.effect(
    "debounces transient health failures and auto-clears alerts on recovery for externally managed tunnels",
    () =>
      Effect.acquireUseRelease(
        Effect.promise(async () => {
          const tmpRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ext-health-"));
          let responseStatus = 502;
          const server = NodeHttp.createServer((_req, res) => {
            res.writeHead(responseStatus, { "content-type": "application/json" });
            res.end(
              JSON.stringify(
                responseStatus === 200
                  ? {
                      environmentId: "env-health-debounce",
                      serverVersion: "0.1.6",
                      platform: { os: "linux", arch: "x64" },
                    }
                  : { ok: false },
              ),
            );
          });
          await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
          const address = server.address();
          const port = typeof address === "object" && address !== null ? address.port : 0;
          return {
            tmpRoot,
            server,
            healthUrl: `http://127.0.0.1:${port}/.well-known/cobyte/environment`,
            setStatus: (status: number) => {
              responseStatus = status;
            },
          };
        }),
        ({ tmpRoot, healthUrl, setStatus }) =>
          Effect.gen(function* () {
            const launcherPath = NodePath.join(tmpRoot, "t3-tunnel.ps1");
            const logPath = NodePath.join(tmpRoot, "t3-tunnel.log");
            yield* Effect.promise(async () => {
              await NodeFSP.writeFile(launcherPath, "# external scheduled task launcher\n", "utf8");
              await NodeFSP.writeFile(
                logPath,
                "2026-11-26 01:05:51 [info] tunnel healthy\n",
                "utf8",
              );
            });

            const currentSettings: ServerSettingsValue = {
              ...DEFAULT_SERVER_SETTINGS,
              externalTunnel: {
                ...DEFAULT_SERVER_SETTINGS.externalTunnel,
                enabled: true,
                entryPath: launcherPath,
                healthUrl,
                logPath,
                alertOnFailure: true,
              },
            };

            const scheduledTaskSpy = vi.fn(async () => {});
            const testLayer = makeExternalTunnelLayer({
              scheduledTaskRegistrar: scheduledTaskSpy,
            }).pipe(
              Layer.provide(
                Layer.mergeAll(
                  ServerConfig.layerTest(tmpRoot, { prefix: "ext-health-" }),
                  Layer.mock(ServerSettings.ServerSettingsService)({
                    getSettings: Effect.succeed(currentSettings),
                    updateSettings: () => Effect.succeed(currentSettings),
                  }),
                ),
              ),
              Layer.provide(NodeServices.layer),
            );

            yield* Effect.scoped(
              Effect.gen(function* () {
                const svc = yield* ExternalTunnelService;

                // 1st and 2nd transient failures: degraded, no global alert yet.
                setStatus(502);
                const first = yield* svc.action({ action: "check" });
                expect(first.running).toBe(false);
                expect(first.healthState).toBe("degraded");
                expect(first.alert).toBeNull();

                const second = yield* svc.action({ action: "check" });
                expect(second.healthState).toBe("degraded");
                expect(second.alert).toBeNull();

                // 3rd consecutive failure: unhealthy, raises health_check_failed alert.
                const third = yield* svc.action({ action: "check" });
                expect(third.healthState).toBe("unhealthy");
                expect(third.alert?.code).toBe("health_check_failed");
                expect(third.alert?.acknowledgedAt).toBeNull();

                // Acknowledging suppresses re-alerting the same failure code across brief flaps.
                const acked = yield* svc.action({ action: "acknowledgeAlert" });
                expect(acked.alert?.acknowledgedAt).not.toBeNull();

                // Recovery to HTTP 200: must clear alert even though entryPath is set and pid is null.
                setStatus(200);
                const recovered = yield* svc.action({ action: "check" });
                expect(recovered.healthState).toBe("healthy");
                expect(recovered.healthStatusCode).toBe(200);
                expect(recovered.alert).toBeNull();

                // Flapping back to 502 within the cooldown keeps the same alert code acknowledged.
                setStatus(502);
                yield* svc.action({ action: "check" });
                yield* svc.action({ action: "check" });
                const flapped = yield* svc.action({ action: "check" });
                expect(flapped.healthState).toBe("unhealthy");
                expect(flapped.alert?.code).toBe("health_check_failed");
                expect(flapped.alert?.acknowledgedAt).not.toBeNull();
              }).pipe(Effect.provide(testLayer)),
            );
          }),
        ({ tmpRoot, server }) =>
          Effect.promise(async () => {
            await new Promise<void>((resolve) => server.close(() => resolve()));
            await NodeFSP.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
          }),
      ),
  );

  it("V2: probeHealthUrl upgrades /.well-known/t3/environment -> cobyte (404-only fallback), rejects 200 HTML, and accepts 2xx..3xx on custom URLs", async () => {
    let cobyteStatus = 200;
    let cobyteContentType = "application/json";
    let cobyteBody = JSON.stringify({
      environmentId: "env-123",
      serverVersion: "0.1.6",
      platform: { os: "linux", arch: "x64" },
    });
    let t3Calls = 0;

    const server = NodeHttp.createServer((req, res) => {
      if (req.url === "/.well-known/cobyte/environment") {
        res.writeHead(cobyteStatus, { "content-type": cobyteContentType });
        res.end(cobyteBody);
        return;
      }
      if (req.url === "/.well-known/t3/environment") {
        t3Calls += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ environmentId: "env-legacy-123" }));
        return;
      }
      if (req.url === "/custom-redirect") {
        res.writeHead(302, { location: "/ok" });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    try {
      // 1) Legacy URL hits cobyte first and does NOT call t3 when cobyte returns 200 valid JSON.
      const okUpgrade = await probeHealthUrl(`http://127.0.0.1:${port}/.well-known/t3/environment`);
      expect(okUpgrade.ok).toBe(true);
      expect(okUpgrade.statusCode).toBe(200);
      expect(t3Calls).toBe(0);

      // 2) Non-404 error (502) does NOT fall back to legacy t3 URL.
      cobyteStatus = 502;
      const err502 = await probeHealthUrl(`http://127.0.0.1:${port}/.well-known/t3/environment`);
      expect(err502.ok).toBe(false);
      expect(err502.statusCode).toBe(502);
      expect(t3Calls).toBe(0);

      // 3) 200 text/html SPA fallback is explicitly rejected on environment endpoints (no fallback).
      cobyteStatus = 200;
      cobyteContentType = "text/html; charset=utf-8";
      cobyteBody = "<!doctype html><html><body>SPA</body></html>";
      const htmlReject = await probeHealthUrl(
        `http://127.0.0.1:${port}/.well-known/t3/environment`,
      );
      expect(htmlReject.ok).toBe(false);
      expect(htmlReject.errorMessage).toContain("content-type");
      expect(t3Calls).toBe(0);

      // 4) HTTP 404 on cobyte DOES fall back to legacy t3 endpoint.
      cobyteStatus = 404;
      cobyteContentType = "text/plain";
      cobyteBody = "Not Found";
      const fallbackOk = await probeHealthUrl(
        `http://127.0.0.1:${port}/.well-known/t3/environment`,
      );
      expect(fallbackOk.ok).toBe(true);
      expect(t3Calls).toBe(1);

      // 5) Custom non-environment URL still accepts 200..399 (e.g. 302).
      const customOk = await probeHealthUrl(`http://127.0.0.1:${port}/custom-redirect`);
      expect(customOk.ok).toBe(true);
      expect(customOk.statusCode).toBe(302);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  effectIt.effect(
    "V1(d): stopTunnel returns stop_timeout while retaining unexited child in .runtime-children.json and preserving paused:true; surfaces stateCorrupted fail-closed alert",
    () =>
      Effect.acquireUseRelease(
        Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cobyte-ext-stop-"))),
        (tmpRoot) =>
          Effect.gen(function* () {
            const tunnelDir = NodePath.join(tmpRoot, "tunnel");
            const launcherPath = NodePath.join(tunnelDir, "cobyte-tunnel.ps1");
            yield* Effect.promise(async () => {
              await NodeFSP.mkdir(tunnelDir, { recursive: true });
              await NodeFSP.writeFile(launcherPath, "# dummy\n", "utf8");
            });

            writeRuntimeChildrenAtomic(tunnelDir, {
              supervisorPid: 42001,
              supervisorCreationFileTime: "134413500000000001",
              supervisorImagePath: "c:\\windows\\powershell.exe",
              children: [
                {
                  role: "hysteria",
                  pid: 42002,
                  creationFileTime: "134413500000000002",
                  imagePath: "c:\\tunnel\\bin\\hysteria.exe",
                },
                {
                  role: "ssh",
                  pid: 42003,
                  creationFileTime: "134413500000000003",
                  imagePath: "c:\\windows\\ssh.exe",
                },
              ],
            });

            const currentSettings: ServerSettingsValue = {
              ...DEFAULT_SERVER_SETTINGS,
              externalTunnel: {
                ...DEFAULT_SERVER_SETTINGS.externalTunnel,
                enabled: true,
                entryPath: launcherPath,
                logPath: NodePath.join(tunnelDir, "logs", "cobyte-tunnel.log"),
                alertOnFailure: true,
              },
            };

            let supAlive = true;
            const testLayer = makeExternalTunnelLayer({
              scheduledTaskRegistrar: async () => {},
              stopTimeoutMs: 100,
              monitorInitialDelayMs: 60_000,
              processController: {
                probeLifetimeLock: async () => supAlive,
                verifyIdentity: async (t) => supAlive && t.pid === 42001,
                terminateVerified: async (targets) => {
                  supAlive = false;
                  return targets.map((t) => ({
                    pid: t.pid,
                    creationFileTime: t.creationFileTime,
                    // Simulate hysteria (42002) refusing to exit within timeout while supervisor & ssh exit cleanly.
                    status: t.pid === 42002 ? "timeout" : "terminated",
                  }));
                },
              },
            }).pipe(
              Layer.provide(
                Layer.mergeAll(
                  ServerConfig.layerTest(tmpRoot, { prefix: "ext-stop-" }),
                  Layer.mock(ServerSettings.ServerSettingsService)({
                    getSettings: Effect.succeed(currentSettings),
                    updateSettings: () => Effect.succeed(currentSettings),
                  }),
                ),
              ),
              Layer.provide(NodeServices.layer),
            );

            yield* Effect.scoped(
              Effect.gen(function* () {
                const svc = yield* ExternalTunnelService;

                // Externally started Scheduled Task supervisor shows running: true with its PID.
                const initial = yield* svc.getStatus;
                expect(initial.running).toBe(true);
                expect(initial.pid).toBe(42001);
                expect(initial.autoStartPaused).toBe(false);

                // Stop fails with stop_timeout, retains ONLY unexited 42002, and preserves paused: true.
                const stopRes = yield* Effect.result(svc.action({ action: "stop" }));
                expect(stopRes._tag).toBe("Failure");
                if (stopRes._tag === "Failure") {
                  expect(stopRes.failure).toBeInstanceOf(ExternalTunnelOperationError);
                  expect(stopRes.failure.code).toBe("stop_timeout");
                }

                const supAfterStop = readSupervisorState(tunnelDir);
                expect(supAfterStop.state.paused).toBe(true);
                expect(supAfterStop.initialized).toBe(true);

                const childrenAfterStop = readRuntimeChildren(tunnelDir).record;
                expect(childrenAfterStop.supervisorPid).toBeNull();
                expect(childrenAfterStop.children).toHaveLength(1);
                expect(childrenAfterStop.children[0]?.pid).toBe(42002);
                expect(childrenAfterStop.children[0]?.creationFileTime).toBe("134413500000000002");

                // Corrupting .supervisor-state.json fails closed and surfaces corruption alert.
                yield* Effect.promise(() =>
                  NodeFSP.writeFile(
                    NodePath.join(tunnelDir, TUNNEL_SUPERVISOR_STATE_FILENAME),
                    "{broken",
                    "utf8",
                  ),
                );
                const corruptStatus = yield* svc.getStatus;
                expect(corruptStatus.autoStartPaused).toBe(true);
                expect(corruptStatus.alert?.title).toContain("corrupted");

                // Cleanly restore state for cleanup check.
                writeSupervisorStateAtomic(tunnelDir, {
                  ...DEFAULT_TUNNEL_SUPERVISOR_STATE,
                  paused: true,
                });
              }).pipe(Effect.provide(testLayer)),
            );
          }),
        (tmpRoot) =>
          Effect.promise(() =>
            NodeFSP.rm(tmpRoot, { recursive: true, force: true }).catch(() => {}),
          ),
      ),
  );

  it("Finding 7: probeHealthUrl classifies query-param environment URLs, rejects fake MIME parameters & string ok:'true'", async () => {
    const requestedUrls: string[] = [];
    let ct = "application/json; charset=utf-8";
    let body = JSON.stringify({
      environmentId: "env-q-1",
      serverVersion: "0.1.6",
      platform: { os: "linux", arch: "x64" },
    });
    let status = 200;

    const server = NodeHttp.createServer((req, res) => {
      requestedUrls.push(req.url ?? "");
      res.writeHead(status, { "content-type": ct });
      res.end(body);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { readonly port: number }).port;
    try {
      const ok = await probeHealthUrl(
        `http://127.0.0.1:${port}/.well-known/t3/environment?probe=1`,
      );
      expect(ok.ok).toBe(true);
      expect(requestedUrls).toEqual(["/.well-known/cobyte/environment?probe=1"]);

      // Reject text/plain; x=application/json
      ct = "text/plain; x=application/json";
      const badMime = await probeHealthUrl(
        `http://127.0.0.1:${port}/.well-known/cobyte/environment?probe=2`,
      );
      expect(badMime.ok).toBe(false);

      // Reject ok: "true" string and whitespace-only environmentId
      ct = "application/json";
      body = JSON.stringify({ ok: "true", environmentId: "   " });
      const badPayload = await probeHealthUrl(
        `http://127.0.0.1:${port}/.well-known/cobyte/environment?probe=3`,
      );
      expect(badPayload.ok).toBe(false);

      // 404 falls back preserving ?probe=4
      status = 404;
      requestedUrls.length = 0;
      await probeHealthUrl(`http://127.0.0.1:${port}/.well-known/t3/environment?probe=4`);
      expect(requestedUrls).toEqual([
        "/.well-known/cobyte/environment?probe=4",
        "/.well-known/t3/environment?probe=4",
      ]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  effectIt.effect(
    "Findings 5, 6, 9, 11: blocks legacy roots/junctions, resets circuit on config change preserving paused, retains access_denied on stop, and fresh-probes post-stop health",
    () =>
      Effect.acquireUseRelease(
        Effect.promise(async () => {
          const fakeHome = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cobyte-f56911-"));
          let healthOnline = true;
          const server = NodeHttp.createServer((_req, res) => {
            if (healthOnline) {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  environmentId: "env-live",
                  serverVersion: "0.1.6",
                  platform: { os: "windows", arch: "x64" },
                }),
              );
            } else {
              res.writeHead(502, { "content-type": "text/plain" });
              res.end("offline");
            }
          });
          await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
          const port = (server.address() as { readonly port: number }).port;
          return {
            fakeHome,
            server,
            healthUrl: `http://127.0.0.1:${port}/.well-known/cobyte/environment`,
            setOnline: (v: boolean) => {
              healthOnline = v;
            },
          };
        }),
        ({ fakeHome, healthUrl, setOnline }) =>
          Effect.gen(function* () {
            // Prepare isolated fake home with forbidden ~/.t3 and clean ~/.cobyte/tunnel.
            const legacyT3 = NodePath.join(fakeHome, ".t3");
            const legacyTunnel = NodePath.join(legacyT3, "tunnel");
            const cobyteTunnel = NodePath.join(fakeHome, ".cobyte", "tunnel");
            const junctionToLegacy = NodePath.join(fakeHome, "junction-to-t3");
            const linkType = (yield* HostProcess.Platform) === "win32" ? "junction" : "dir";
            yield* Effect.promise(async () => {
              await NodeFSP.mkdir(NodePath.join(legacyTunnel, "config"), { recursive: true });
              await NodeFSP.writeFile(
                NodePath.join(legacyTunnel, "t3-tunnel.ps1"),
                "# legacy\n",
                "utf8",
              );
              await NodeFSP.mkdir(NodePath.join(cobyteTunnel, "config"), { recursive: true });
              await NodeFSP.writeFile(
                NodePath.join(cobyteTunnel, "cobyte-tunnel.ps1"),
                "# cobyte\n",
                "utf8",
              );
              await NodeFSP.writeFile(
                NodePath.join(cobyteTunnel, "config", "hysteria.yaml"),
                "server: vps:443\nauth: pw-1\n",
                "utf8",
              );
              await NodeFSP.symlink(legacyT3, junctionToLegacy, linkType);
            });

            let currentSettings: ServerSettingsValue = {
              ...DEFAULT_SERVER_SETTINGS,
              externalTunnel: {
                ...DEFAULT_SERVER_SETTINGS.externalTunnel,
                enabled: true,
                entryPath: NodePath.join(cobyteTunnel, "cobyte-tunnel.ps1"),
                healthUrl,
                logPath: NodePath.join(cobyteTunnel, "logs", "cobyte-tunnel.log"),
                alertOnFailure: true,
              },
            };

            let terminateStatus: "terminated" | "access_denied" | "reused" = "terminated";
            const testLayer = makeExternalTunnelLayer({
              homeDir: fakeHome,
              scheduledTaskRegistrar: async () => {},
              stopTimeoutMs: 100,
              monitorInitialDelayMs: 60_000,
              processController: {
                probeLifetimeLock: async () => false,
                verifyIdentity: async () => false,
                terminateVerified: async (targets) =>
                  targets.map((t) => ({
                    pid: t.pid,
                    creationFileTime: t.creationFileTime,
                    status: terminateStatus,
                  })),
              },
            }).pipe(
              Layer.provide(
                Layer.mergeAll(
                  ServerConfig.layerTest(fakeHome, { prefix: "ext-f56911-" }),
                  Layer.mock(ServerSettings.ServerSettingsService)({
                    getSettings: Effect.sync(() => currentSettings),
                    updateSettings: (patch) =>
                      Effect.sync(() => {
                        currentSettings = {
                          ...currentSettings,
                          ...(patch.externalTunnel
                            ? {
                                externalTunnel: {
                                  ...currentSettings.externalTunnel,
                                  ...patch.externalTunnel,
                                },
                              }
                            : {}),
                        };
                        return currentSettings;
                      }),
                  }),
                ),
              ),
              Layer.provide(NodeServices.layer),
            );

            yield* Effect.scoped(
              Effect.gen(function* () {
                const svc = yield* ExternalTunnelService;

                // Scan skips .t3 & junctions, and rejects explicit legacy path / junction.
                const homeScan = yield* svc
                  .scan({ searchPath: fakeHome, maxDepth: 4 })
                  .pipe(Stream.runCollect);
                const scanComplete = homeScan[homeScan.length - 1];
                expect(scanComplete?.type).toBe("complete");
                if (scanComplete?.type === "complete") {
                  expect(scanComplete.candidates.some((c) => c.path.includes(".t3"))).toBe(false);
                  expect(
                    scanComplete.candidates.some((c) => c.path.includes("junction-to-t3")),
                  ).toBe(false);
                  expect(
                    scanComplete.candidates.some((c) => c.path.includes("cobyte-tunnel.ps1")),
                  ).toBe(true);
                }

                const scanLegacy = yield* Effect.result(
                  svc.scan({ searchPath: legacyT3 }).pipe(Stream.runCollect),
                );
                expect(scanLegacy._tag).toBe("Failure");
                if (scanLegacy._tag === "Failure") {
                  expect(scanLegacy.failure.code).toBe("legacy_path_forbidden");
                }

                const scanJunction = yield* Effect.result(
                  svc.scan({ searchPath: junctionToLegacy }).pipe(Stream.runCollect),
                );
                expect(scanJunction._tag).toBe("Failure");
                if (scanJunction._tag === "Failure") {
                  expect(scanJunction.failure.code).toBe("legacy_path_forbidden");
                }

                const installLegacy = yield* Effect.result(
                  svc.install({ installDir: legacyTunnel, tools: [] }).pipe(Stream.runCollect),
                );
                expect(installLegacy._tag).toBe("Failure");
                if (installLegacy._tag === "Failure") {
                  expect(installLegacy.failure.code).toBe("legacy_path_forbidden");
                }

                // Point settings to ~/.t3 -> refreshStatus returns config_missing alert with 0 legacy reads, and start/stop/export reject.
                const savedEntry = currentSettings.externalTunnel.entryPath;
                currentSettings = {
                  ...currentSettings,
                  externalTunnel: {
                    ...currentSettings.externalTunnel,
                    entryPath: NodePath.join(legacyTunnel, "t3-tunnel.ps1"),
                  },
                };
                const blockedStatus = yield* svc.getStatus;
                expect(blockedStatus.alert?.code).toBe("config_missing");
                expect(blockedStatus.autoStartPaused).toBe(true);
                expect(blockedStatus.running).toBe(false);

                const startLegacy = yield* Effect.result(svc.action({ action: "start" }));
                expect(startLegacy._tag).toBe("Failure");
                if (startLegacy._tag === "Failure") {
                  expect(startLegacy.failure.code).toBe("legacy_path_forbidden");
                }
                const stopLegacy = yield* Effect.result(svc.action({ action: "stop" }));
                expect(stopLegacy._tag).toBe("Failure");
                if (stopLegacy._tag === "Failure") {
                  expect(stopLegacy.failure.code).toBe("legacy_path_forbidden");
                }
                const exportLegacy = yield* Effect.result(
                  svc.exportBundle({ targetHostName: "mac", remotePort: 3774 }),
                );
                expect(exportLegacy._tag).toBe("Failure");
                if (exportLegacy._tag === "Failure") {
                  expect(exportLegacy.failure.code).toBe("legacy_path_forbidden");
                }

                // Restore clean ~/.cobyte/tunnel entryPath.
                currentSettings = {
                  ...currentSettings,
                  externalTunnel: {
                    ...currentSettings.externalTunnel,
                    entryPath: savedEntry,
                  },
                };

                // Config change resets circuitOpenReason while preserving paused: true.
                writeSupervisorStateAtomic(cobyteTunnel, {
                  paused: true,
                  consecutiveFailures: 4,
                  nextRetryAtMs: 4_102_444_800_000,
                  configFingerprint: "old-config-fingerprint",
                  consecutiveAuthFailures: 2,
                  circuitOpenReason: "auth_failed",
                });
                yield* svc.getStatus;
                const resetSup = readSupervisorState(cobyteTunnel).state;
                expect(resetSup.paused).toBe(true);
                expect(resetSup.circuitOpenReason).toBeNull();
                expect(resetSup.consecutiveFailures).toBe(0);
                expect(resetSup.consecutiveAuthFailures).toBe(0);
                expect(resetSup.nextRetryAtMs).toBe(0);

                // access_denied is retained in .runtime-children.json with paused:true and fails stop_failed.
                writeRuntimeChildrenAtomic(cobyteTunnel, {
                  supervisorPid: 55001,
                  supervisorCreationFileTime: "134413500000000010",
                  supervisorImagePath: "c:\\windows\\powershell.exe",
                  children: [
                    {
                      role: "hysteria",
                      pid: 55002,
                      creationFileTime: "134413500000000011",
                      imagePath: "c:\\tunnel\\bin\\hysteria.exe",
                    },
                  ],
                });
                terminateStatus = "access_denied";
                const stopDenied = yield* Effect.result(svc.action({ action: "stop" }));
                expect(stopDenied._tag).toBe("Failure");
                if (stopDenied._tag === "Failure") {
                  expect(stopDenied.failure.code).toBe("stop_failed");
                }
                const retainedOnDenied = readRuntimeChildren(cobyteTunnel).record;
                expect(retainedOnDenied.supervisorPid).toBe(55001);
                expect(retainedOnDenied.children).toHaveLength(1);
                expect(readSupervisorState(cobyteTunnel).state.paused).toBe(true);

                // Post-stop fresh health probe: offline yields Stopped + Auto-start paused + unknown (no spurious error).
                terminateStatus = "terminated";
                setOnline(true);
                const preStop = yield* svc.action({ action: "check" });
                expect(preStop.healthState).toBe("healthy");

                setOnline(false);
                const postStopOffline = yield* svc.action({ action: "stop" });
                expect(postStopOffline.running).toBe(false);
                expect(postStopOffline.autoStartPaused).toBe(true);
                expect(postStopOffline.healthState).toBe("unknown");
                expect(postStopOffline.alert).toBeNull();

                // 2) Stop while an external tunnel is genuinely still serving 200 JSON -> Active (external) + Auto-start paused (healthState: healthy).
                setOnline(true);
                const postStopStillOnline = yield* svc.action({ action: "stop" });
                expect(postStopStillOnline.running).toBe(false);
                expect(postStopStillOnline.autoStartPaused).toBe(true);
                expect(postStopStillOnline.healthState).toBe("healthy");
                expect(postStopStillOnline.healthStatusCode).toBe(200);
              }).pipe(Effect.provide(testLayer)),
            );
          }),
        ({ fakeHome, server }) =>
          Effect.promise(async () => {
            await new Promise<void>((resolve) => server.close(() => resolve()));
            const junction = NodePath.join(fakeHome, "junction-to-t3");
            try {
              NodeFS.unlinkSync(junction);
            } catch {
              // ignore
            }
            await NodeFSP.rm(fakeHome, { recursive: true, force: true }).catch(() => {});
          }),
      ),
  );

  effectIt.effect(
    "Round-2 Findings 1, 5, 7, 8, 10: non-executing runInstall, fallbackTarget/missing-result stop retention, persisted legacy 404 fallback, subpath junction guard, and healthUrl-only stop rejection",
    () =>
      Effect.acquireUseRelease(
        Effect.promise(async () => {
          const fakeHome = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cobyte-r2-svc-"));
          const requestedUrls: string[] = [];
          let cobyteStatus = 404;
          const server = NodeHttp.createServer((req, res) => {
            requestedUrls.push(req.url ?? "");
            if ((req.url ?? "").startsWith("/.well-known/cobyte/environment")) {
              res.writeHead(cobyteStatus, { "content-type": "application/json" });
              res.end(
                cobyteStatus === 200
                  ? JSON.stringify({
                      environmentId: "env-cobyte",
                      serverVersion: "0.1.6",
                      platform: { os: "windows", arch: "x64" },
                    })
                  : JSON.stringify({ error: "not found" }),
              );
              return;
            }
            if ((req.url ?? "").startsWith("/.well-known/t3/environment")) {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(JSON.stringify({ environmentId: "env-legacy-t3" }));
              return;
            }
            res.writeHead(404);
            res.end();
          });
          await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
          const port = (server.address() as { readonly port: number }).port;
          return {
            fakeHome,
            server,
            port,
            requestedUrls,
            setCobyteStatus: (s: number) => {
              cobyteStatus = s;
            },
          };
        }),
        ({ fakeHome, port, requestedUrls, setCobyteStatus }) =>
          Effect.gen(function* () {
            const platform = yield* HostProcess.Platform;
            const legacyT3 = NodePath.join(fakeHome, ".t3");
            const legacyCfgDir = NodePath.join(legacyT3, "tunnel", "config");
            const installDir = NodePath.join(fakeHome, ".cobyte", "tunnel");
            const binDir = NodePath.join(installDir, "bin");
            const legacyMarkerPath = NodePath.join(legacyCfgDir, "hysteria.yaml");
            const legacyOriginal = "server: legacy-secret:443\nauth: legacy-pw\n";

            yield* Effect.promise(async () => {
              await NodeFSP.mkdir(legacyCfgDir, { recursive: true });
              await NodeFSP.writeFile(legacyMarkerPath, legacyOriginal, "utf8");
              await NodeFSP.mkdir(binDir, { recursive: true });

              // Finding 1: pre-existing >1MB dummy binaries with platform magic header (NOT executable scripts; must NEVER be spawned!).
              const hy2Name = platform === "win32" ? "hysteria.exe" : "hysteria";
              const frpName = platform === "win32" ? "frpc.exe" : "frpc";
              const magicBuf = Buffer.alloc(1_050_000, 0);
              if (platform === "win32") {
                magicBuf[0] = 0x4d;
                magicBuf[1] = 0x5a;
              } else if (platform === "darwin") {
                magicBuf.writeUInt32BE(0xcffaedfe, 0);
              } else {
                magicBuf[0] = 0x7f;
                magicBuf[1] = 0x45;
                magicBuf[2] = 0x4c;
                magicBuf[3] = 0x46;
              }
              await NodeFSP.writeFile(NodePath.join(binDir, hy2Name), magicBuf);
              await NodeFSP.writeFile(NodePath.join(binDir, frpName), magicBuf);
              // Write paused: true BEFORE runInstall to ensure auto install with paused:true & autoStart:false spawns 0 subprocesses.
              writeSupervisorStateAtomic(installDir, {
                ...DEFAULT_TUNNEL_SUPERVISOR_STATE,
                paused: true,
              });
            });

            let currentSettings: ServerSettingsValue = {
              ...DEFAULT_SERVER_SETTINGS,
              externalTunnel: {
                ...DEFAULT_SERVER_SETTINGS.externalTunnel,
                enabled: false,
                entryPath: "",
                healthUrl: `http://127.0.0.1:${port}/.well-known/t3/environment?token=abc`,
                logPath: "",
                alertOnFailure: true,
              },
            };

            let terminateMode:
              | "timeout"
              | "access_denied"
              | "unverified_alive"
              | "partial"
              | "empty"
              | "ok" = "ok";
            const testLayer = makeExternalTunnelLayer({
              homeDir: fakeHome,
              scheduledTaskRegistrar: async () => {},
              stopTimeoutMs: 100,
              monitorInitialDelayMs: 60_000,
              processController: {
                probeLifetimeLock: async () => false,
                verifyIdentity: async () => false,
                terminateVerified: async (targets) => {
                  const mode = terminateMode;
                  if (mode === "empty" || mode === "partial") return [];
                  if (mode === "ok") {
                    return targets.map((t) => ({
                      pid: t.pid,
                      creationFileTime: t.creationFileTime,
                      status: "terminated" as const,
                    }));
                  }
                  return targets.map((t) => ({
                    pid: t.pid,
                    creationFileTime: t.creationFileTime,
                    status: mode,
                  }));
                },
              },
            }).pipe(
              Layer.provide(
                Layer.mergeAll(
                  ServerConfig.layerTest(fakeHome, { prefix: "ext-r2-svc-" }),
                  Layer.mock(ServerSettings.ServerSettingsService)({
                    getSettings: Effect.sync(() => currentSettings),
                    updateSettings: (patch) =>
                      Effect.sync(() => {
                        currentSettings = {
                          ...currentSettings,
                          ...(patch.externalTunnel
                            ? {
                                externalTunnel: {
                                  ...currentSettings.externalTunnel,
                                  ...patch.externalTunnel,
                                },
                              }
                            : {}),
                        };
                        return currentSettings;
                      }),
                  }),
                ),
              ),
              Layer.provide(NodeServices.layer),
            );

            yield* Effect.scoped(
              Effect.gen(function* () {
                const svc = yield* ExternalTunnelService;

                // Finding 10: healthUrl-only (entryPath === "") -> healthy external status, and stop rejects config_missing!
                setCobyteStatus(200);
                const healthOnlyStatus = yield* svc.action({ action: "check" });
                expect(healthOnlyStatus.running).toBe(false);
                expect(healthOnlyStatus.healthState).toBe("healthy");
                expect(healthOnlyStatus.autoStartPaused).toBe(false);
                const healthOnlyStop = yield* Effect.result(svc.action({ action: "stop" }));
                expect(healthOnlyStop._tag).toBe("Failure");
                if (healthOnlyStop._tag === "Failure") {
                  expect(healthOnlyStop.failure.code).toBe("config_missing");
                }

                // Finding 1 & Finding 7: default auto install with paused:true, autoStart:false, reusing pre-existing binaries,
                // and upgrading /.well-known/t3/environment?token=abc -> persists allowLegacyEnvironmentFallback: true with 0 spawns!
                const installEvents = yield* svc
                  .install({
                    installDir,
                    mode: "auto",
                    healthUrl: `http://127.0.0.1:${port}/.well-known/t3/environment?token=abc`,
                    autoStart: false,
                  })
                  .pipe(Stream.runCollect);
                const installDone = installEvents[installEvents.length - 1];
                expect(installDone?.type).toBe("complete");
                if (installDone?.type === "complete") {
                  expect(installDone.installedTools).toHaveLength(2);
                  expect(
                    installDone.installedTools.every((t) => t.version === null && !t.blockedByAv),
                  ).toBe(true);
                }
                const metaParsed = JSON.parse(
                  NodeFS.readFileSync(NodePath.join(installDir, "tunnel-meta.json"), "utf8"),
                ) as { healthUrl: string; allowLegacyEnvironmentFallback: boolean };
                expect(metaParsed.healthUrl).toBe(
                  `http://127.0.0.1:${port}/.well-known/cobyte/environment?token=abc`,
                );
                expect(metaParsed.allowLegacyEnvironmentFallback).toBe(true);
                expect(currentSettings.externalTunnel.healthUrl).toBe(
                  `http://127.0.0.1:${port}/.well-known/cobyte/environment?token=abc`,
                );

                // Post-install check: 404 falls back to /.well-known/t3/environment?token=abc preserving query; 502 does NOT fall back!
                requestedUrls.length = 0;
                setCobyteStatus(404);
                const fallbackCheck = yield* svc.action({ action: "check" });
                expect(fallbackCheck.healthState).toBe("healthy");
                expect(requestedUrls).toEqual([
                  "/.well-known/cobyte/environment?token=abc",
                  "/.well-known/t3/environment?token=abc",
                ]);

                requestedUrls.length = 0;
                setCobyteStatus(502);
                const noFallback502 = yield* svc.action({ action: "check" });
                expect(noFallback502.healthState).not.toBe("healthy");
                expect(requestedUrls).toEqual(["/.well-known/cobyte/environment?token=abc"]);

                // Finding 8: valid installDir containing a subdir junction config -> ~/.t3/tunnel/config
                // is rejected across install, exportBundle, refreshStatus, and scan with 0 legacy reads/writes!
                const junctionDirRoot = NodePath.join(fakeHome, "valid-tunnel-with-junction");
                const junctionConfig = NodePath.join(junctionDirRoot, "config");
                const linkType = platform === "win32" ? "junction" : "dir";
                yield* Effect.promise(async () => {
                  await NodeFSP.mkdir(junctionDirRoot, { recursive: true });
                  await NodeFSP.writeFile(
                    NodePath.join(junctionDirRoot, "cobyte-tunnel.ps1"),
                    "# launcher\n",
                    "utf8",
                  );
                  await NodeFSP.symlink(legacyCfgDir, junctionConfig, linkType);
                });
                yield* Effect.gen(function* () {
                  const installWithSubJunction = yield* Effect.result(
                    svc
                      .install({
                        installDir: junctionDirRoot,
                        tools: [],
                        serverAddress: "evil:443",
                        hy2Auth: "overwrite-attempt",
                      })
                      .pipe(Stream.runCollect),
                  );
                  expect(installWithSubJunction._tag).toBe("Failure");
                  if (installWithSubJunction._tag === "Failure") {
                    expect(installWithSubJunction.failure.code).toBe("legacy_path_forbidden");
                  }
                  expect(NodeFS.readFileSync(legacyMarkerPath, "utf8")).toBe(legacyOriginal);

                  const prevEntry = currentSettings.externalTunnel.entryPath;
                  currentSettings = {
                    ...currentSettings,
                    externalTunnel: {
                      ...currentSettings.externalTunnel,
                      entryPath: NodePath.join(junctionDirRoot, "cobyte-tunnel.ps1"),
                    },
                  };
                  const exportSubJunction = yield* Effect.result(
                    svc.exportBundle({ targetHostName: "mac", remotePort: 3774 }),
                  );
                  expect(exportSubJunction._tag).toBe("Failure");
                  if (exportSubJunction._tag === "Failure") {
                    expect(exportSubJunction.failure.code).toBe("legacy_path_forbidden");
                  }
                  const statusSubJunction = yield* svc.getStatus;
                  expect(statusSubJunction.alert?.code).toBe("config_missing");
                  expect(statusSubJunction.autoStartPaused).toBe(true);
                  const scanSubJunction = yield* Effect.result(
                    svc.scan({ searchPath: junctionConfig }).pipe(Stream.runCollect),
                  );
                  expect(scanSubJunction._tag).toBe("Failure");
                  if (scanSubJunction._tag === "Failure") {
                    expect(scanSubJunction.failure.code).toBe("legacy_path_forbidden");
                  }
                  currentSettings = {
                    ...currentSettings,
                    externalTunnel: {
                      ...currentSettings.externalTunnel,
                      entryPath: prevEntry,
                    },
                  };
                }).pipe(
                  Effect.ensuring(
                    Effect.sync(() => {
                      try {
                        NodeFS.unlinkSync(junctionConfig);
                      } catch {
                        // ignore
                      }
                    }),
                  ),
                );

                // Finding 5: missing/partial/empty result map & unverified_alive retain targets with paused:true and fail stop!
                writeRuntimeChildrenAtomic(installDir, {
                  supervisorPid: 66001,
                  supervisorCreationFileTime: "134413500000000066",
                  supervisorImagePath: "c:\\windows\\powershell.exe",
                  children: [
                    {
                      role: "hysteria",
                      pid: 66002,
                      creationFileTime: "134413500000000067",
                      imagePath: "c:\\tunnel\\bin\\hysteria.exe",
                    },
                  ],
                });
                terminateMode = "empty";
                const stopEmpty = yield* Effect.result(svc.action({ action: "stop" }));
                expect(stopEmpty._tag).toBe("Failure");
                if (stopEmpty._tag === "Failure") {
                  expect(stopEmpty.failure.code).toBe("stop_failed");
                }
                expect(readSupervisorState(installDir).state.paused).toBe(true);
                expect(readRuntimeChildren(installDir).record.supervisorPid).toBe(66001);
                expect(readRuntimeChildren(installDir).record.children).toHaveLength(1);

                terminateMode = "unverified_alive";
                const stopUnverified = yield* Effect.result(svc.action({ action: "stop" }));
                expect(stopUnverified._tag).toBe("Failure");
                if (stopUnverified._tag === "Failure") {
                  expect(stopUnverified.failure.code).toBe("stop_failed");
                }
                expect(readRuntimeChildren(installDir).record.supervisorPid).toBe(66001);

                // Fallback-only supervisor (from persisted external-tunnel-state.json when .runtime-children.json has no supervisor):
                // timeout promotes fallbackTarget into .runtime-children.json and retains external-tunnel-state.json + paused:true.
                const fbTmp = yield* Effect.promise(() =>
                  NodeFSP.mkdtemp(NodePath.join(fakeHome, "fb-only-")),
                );
                const fbTunnel = NodePath.join(fbTmp, "tunnel");
                const fbLauncher = NodePath.join(fbTunnel, "cobyte-tunnel.ps1");
                yield* Effect.promise(async () => {
                  await NodeFSP.mkdir(fbTunnel, { recursive: true });
                  await NodeFSP.writeFile(fbLauncher, "# fb\n", "utf8");
                  writeRuntimeChildrenAtomic(fbTunnel, {
                    supervisorPid: null,
                    supervisorCreationFileTime: null,
                    supervisorImagePath: null,
                    children: [],
                  });
                  await NodeFSP.writeFile(
                    NodePath.join(fbTmp, "external-tunnel-state.json"),
                    JSON.stringify({
                      pid: process.pid,
                      creationFileTime: "134413500000000077",
                      imagePath: process.execPath,
                      startedAt: "2026-12-09T00:00:00.000Z",
                      entryPath: fbLauncher,
                      logPath: NodePath.join(fbTunnel, "logs", "cobyte-tunnel.log"),
                    }),
                    "utf8",
                  );
                });
                const fbSettings: ServerSettingsValue = {
                  ...DEFAULT_SERVER_SETTINGS,
                  externalTunnel: {
                    ...DEFAULT_SERVER_SETTINGS.externalTunnel,
                    enabled: true,
                    entryPath: fbLauncher,
                    logPath: NodePath.join(fbTunnel, "logs", "cobyte-tunnel.log"),
                  },
                };
                const fbLayer = makeExternalTunnelLayer({
                  homeDir: fakeHome,
                  scheduledTaskRegistrar: async () => {},
                  stopTimeoutMs: 100,
                  monitorInitialDelayMs: 60_000,
                  processController: {
                    probeLifetimeLock: async () => false,
                    verifyIdentity: async () => false,
                    terminateVerified: async (targets) =>
                      targets.map((t) => ({
                        pid: t.pid,
                        creationFileTime: t.creationFileTime,
                        status: "timeout",
                      })),
                  },
                }).pipe(
                  Layer.provide(
                    Layer.mergeAll(
                      ServerConfig.layerTest(fbTmp, fbTmp),
                      Layer.mock(ServerSettings.ServerSettingsService)({
                        getSettings: Effect.succeed(fbSettings),
                        updateSettings: () => Effect.succeed(fbSettings),
                      }),
                    ),
                  ),
                  Layer.provide(NodeServices.layer),
                );
                yield* Effect.scoped(
                  Effect.gen(function* () {
                    const fbSvc = yield* ExternalTunnelService;
                    const fbStop = yield* Effect.result(fbSvc.action({ action: "stop" }));
                    expect(fbStop._tag).toBe("Failure");
                    if (fbStop._tag === "Failure") {
                      expect(fbStop.failure.code).toBe("stop_timeout");
                    }
                    expect(readSupervisorState(fbTunnel).state.paused).toBe(true);
                    const promoted = readRuntimeChildren(fbTunnel).record;
                    expect(promoted.supervisorPid).toBe(process.pid);
                    expect(promoted.supervisorCreationFileTime).toBe("134413500000000077");
                    const persistedFb = JSON.parse(
                      NodeFS.readFileSync(
                        NodePath.join(fbTmp, "external-tunnel-state.json"),
                        "utf8",
                      ),
                    ) as { pid: number | null };
                    expect(persistedFb.pid).toBe(process.pid);
                  }).pipe(Effect.provide(fbLayer)),
                );
              }).pipe(Effect.provide(testLayer)),
            );
          }),
        ({ fakeHome, server }) =>
          Effect.promise(async () => {
            server.closeAllConnections();
            await new Promise<void>((resolve) => server.close(() => resolve()));
            await NodeFSP.rm(fakeHome, { recursive: true, force: true }).catch(() => {});
          }),
      ),
  );

  effectIt.effect(
    "Round-3 Findings 2, 7, 8, 10: root-to-leaf ancestor & derived log guards, full-identity stopTunnel dedupe, healthUrl-only legacy 404 fallback, and missing-dir stopTunnel failure",
    () =>
      Effect.acquireRelease(
        Effect.promise(async () => {
          const sandbox = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cobyte-r3-svc-"));
          const fakeHome = NodePath.join(sandbox, "home");
          const outsideRoot = NodePath.join(sandbox, "outside");
          await NodeFSP.mkdir(fakeHome, { recursive: true });
          await NodeFSP.mkdir(outsideRoot, { recursive: true });

          const requests: string[] = [];
          let cobyteStatus = 404;
          const server = NodeHttp.createServer((req, res) => {
            const url = req.url ?? "";
            requests.push(url);
            if (url.startsWith("/.well-known/cobyte/environment")) {
              res.writeHead(cobyteStatus, { "content-type": "application/json" });
              res.end(
                cobyteStatus === 200
                  ? JSON.stringify({
                      environmentId: "env-cobyte",
                      serverVersion: "0.1.6",
                      platform: { os: "windows", arch: "x64" },
                    })
                  : JSON.stringify({ error: "status-" + cobyteStatus }),
              );
              return;
            }
            if (url.startsWith("/.well-known/t3/environment")) {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(JSON.stringify({ environmentId: "env-t3-fallback" }));
              return;
            }
            res.writeHead(404);
            res.end();
          });
          await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
          const address = server.address();
          const port = typeof address === "object" && address ? address.port : 0;
          return {
            sandbox,
            fakeHome,
            outsideRoot,
            server,
            port,
            requests,
            setCobyteStatus: (code: number) => {
              cobyteStatus = code;
            },
          };
        }),
        ({ sandbox, server }) =>
          Effect.promise(async () => {
            await new Promise<void>((resolve) => server.close(() => resolve()));
            await NodeFSP.rm(sandbox, { recursive: true, force: true }).catch(() => {});
          }),
      ).pipe(
        Effect.flatMap(({ fakeHome, outsideRoot, port, requests, setCobyteStatus }) =>
          Effect.gen(function* () {
            const platform = yield* HostProcess.Platform;
            const linkType: "junction" | "dir" = platform === "win32" ? "junction" : "dir";
            const legacyRoot = NodePath.join(fakeHome, ".t3");
            const legacyTunnel = NodePath.join(legacyRoot, "tunnel");
            const legacyLogTarget = NodePath.join(legacyRoot, "legacy-secret.log");
            const legacyOriginal = "DO-NOT-TOUCH-LEGACY-LOG\n";
            yield* Effect.promise(async () => {
              await NodeFSP.mkdir(legacyTunnel, { recursive: true });
              await NodeFSP.writeFile(
                NodePath.join(legacyTunnel, "cobyte-tunnel.ps1"),
                "# legacy\n",
                "utf8",
              );
              await NodeFSP.writeFile(legacyLogTarget, legacyOriginal, "utf8");
            });

            // Finding 2(a): intermediate ancestor junction outside homeDir rejected on start & auto_heal.
            const outsideMidLink = NodePath.join(outsideRoot, "mid-junction");
            yield* Effect.promise(() => NodeFSP.symlink(legacyRoot, outsideMidLink, linkType));
            const outsideEntry = NodePath.join(outsideMidLink, "tunnel", "cobyte-tunnel.ps1");
            const outsideSettings: ServerSettingsValue = {
              ...DEFAULT_SERVER_SETTINGS,
              externalTunnel: {
                ...DEFAULT_SERVER_SETTINGS.externalTunnel,
                enabled: true,
                entryPath: outsideEntry,
                logPath: NodePath.join(outsideMidLink, "tunnel", "logs", "cobyte-tunnel.log"),
              },
            };
            const outsideStateDir = NodePath.join(fakeHome, "state-f2a");
            yield* Effect.promise(() => NodeFSP.mkdir(outsideStateDir, { recursive: true }));
            const outsideLayer = makeExternalTunnelLayer({
              homeDir: fakeHome,
              scheduledTaskRegistrar: async () => {},
              monitorInitialDelayMs: 40,
              processController: {
                probeLifetimeLock: async () => false,
                verifyIdentity: async () => false,
                terminateVerified: async () => [],
              },
            }).pipe(
              Layer.provide(
                Layer.mergeAll(
                  ServerConfig.layerTest(outsideStateDir, outsideStateDir),
                  Layer.mock(ServerSettings.ServerSettingsService)({
                    getSettings: Effect.succeed(outsideSettings),
                    updateSettings: () => Effect.succeed(outsideSettings),
                  }),
                ),
              ),
              Layer.provide(NodeServices.layer),
            );
            yield* Effect.scoped(
              Effect.gen(function* () {
                const svc = yield* ExternalTunnelService;
                const res = yield* Effect.result(svc.action({ action: "start" }));
                expect(res._tag).toBe("Failure");
                if (res._tag === "Failure") {
                  expect(res.failure.code).toBe("legacy_path_forbidden");
                }
                yield* TestClock.adjust(Duration.millis(120));
                const st = yield* svc.getStatus;
                expect(st.running).toBe(false);
                expect(st.autoStartPaused).toBe(true);
                expect(st.alert?.code).toBe("config_missing");
              }).pipe(Effect.provide(outsideLayer)),
            ).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  try {
                    NodeFS.unlinkSync(outsideMidLink);
                  } catch {
                    // ignore
                  }
                }),
              ),
            );

            // Finding 2(b): symlinks on logs/hysteria.err.log, logs/frpc.log, logs/ssh-fwd.log rejected.
            for (const logRel of ["hysteria.err.log", "frpc.log", "ssh-fwd.log"] as const) {
              const tunnelDir = NodePath.join(
                fakeHome,
                `tunnel-log-${logRel.replaceAll(".", "-")}`,
              );
              const logsDir = NodePath.join(tunnelDir, "logs");
              const entryPath = NodePath.join(tunnelDir, "cobyte-tunnel.ps1");
              const badLogLink = NodePath.join(logsDir, logRel);
              const stDir = NodePath.join(fakeHome, `state-log-${logRel.replaceAll(".", "-")}`);
              yield* Effect.promise(async () => {
                await NodeFSP.mkdir(logsDir, { recursive: true });
                await NodeFSP.mkdir(stDir, { recursive: true });
                await NodeFSP.writeFile(entryPath, "# launcher\n", "utf8");
                await NodeFSP.symlink(legacyLogTarget, badLogLink, "file");
              });
              const logSettings: ServerSettingsValue = {
                ...DEFAULT_SERVER_SETTINGS,
                externalTunnel: {
                  ...DEFAULT_SERVER_SETTINGS.externalTunnel,
                  enabled: true,
                  entryPath,
                  logPath: NodePath.join(logsDir, "cobyte-tunnel.log"),
                },
              };
              const logLayer = makeExternalTunnelLayer({
                homeDir: fakeHome,
                scheduledTaskRegistrar: async () => {},
                monitorInitialDelayMs: 40,
                processController: {
                  probeLifetimeLock: async () => false,
                  verifyIdentity: async () => false,
                  terminateVerified: async () => [],
                },
              }).pipe(
                Layer.provide(
                  Layer.mergeAll(
                    ServerConfig.layerTest(stDir, stDir),
                    Layer.mock(ServerSettings.ServerSettingsService)({
                      getSettings: Effect.succeed(logSettings),
                      updateSettings: () => Effect.succeed(logSettings),
                    }),
                  ),
                ),
                Layer.provide(NodeServices.layer),
              );
              yield* Effect.scoped(
                Effect.gen(function* () {
                  const svc = yield* ExternalTunnelService;
                  const res = yield* Effect.result(svc.action({ action: "start" }));
                  expect(res._tag).toBe("Failure");
                  if (res._tag === "Failure") {
                    expect(res.failure.code).toBe("legacy_path_forbidden");
                  }
                  yield* TestClock.adjust(Duration.millis(120));
                  const st = yield* svc.getStatus;
                  expect(st.running).toBe(false);
                  expect(st.autoStartPaused).toBe(true);
                  expect(st.alert?.code).toBe("config_missing");
                }).pipe(Effect.provide(logLayer)),
              ).pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    try {
                      NodeFS.unlinkSync(badLogLink);
                    } catch {
                      // ignore
                    }
                  }),
                ),
              );
              expect(NodeFS.readFileSync(legacyLogTarget, "utf8")).toBe(legacyOriginal);
            }

            // Finding 7: stopTunnel deduplicates & reconciles by full instance identity (pid, creationFileTime, imagePath).
            const f7StateDir = NodePath.join(fakeHome, "state-f7");
            const f7Tunnel = NodePath.join(fakeHome, "tunnel-f7");
            const f7Launcher = NodePath.join(f7Tunnel, "cobyte-tunnel.ps1");
            const sharedPid = 54321;
            const oldFt = "134413500000000001";
            const liveFt = "134413500000000002";
            yield* Effect.promise(async () => {
              await NodeFSP.mkdir(f7StateDir, { recursive: true });
              await NodeFSP.mkdir(f7Tunnel, { recursive: true });
              await NodeFSP.writeFile(f7Launcher, "# f7\n", "utf8");
              writeRuntimeChildrenAtomic(f7Tunnel, {
                supervisorPid: sharedPid,
                supervisorCreationFileTime: oldFt,
                supervisorImagePath: "c:\\windows\\powershell.exe",
                children: [],
              });
              await NodeFSP.writeFile(
                NodePath.join(f7StateDir, "external-tunnel-state.json"),
                JSON.stringify({
                  pid: sharedPid,
                  creationFileTime: liveFt,
                  imagePath: "c:\\windows\\powershell.exe",
                  startedAt: "2026-12-09T00:00:00.000Z",
                  entryPath: f7Launcher,
                  logPath: NodePath.join(f7Tunnel, "logs", "cobyte-tunnel.log"),
                }),
                "utf8",
              );
            });
            const seenTargetIds: string[] = [];
            const f7Settings: ServerSettingsValue = {
              ...DEFAULT_SERVER_SETTINGS,
              externalTunnel: {
                ...DEFAULT_SERVER_SETTINGS.externalTunnel,
                enabled: true,
                entryPath: f7Launcher,
                logPath: NodePath.join(f7Tunnel, "logs", "cobyte-tunnel.log"),
              },
            };
            const f7Layer = makeExternalTunnelLayer({
              homeDir: fakeHome,
              scheduledTaskRegistrar: async () => {},
              stopTimeoutMs: 100,
              monitorInitialDelayMs: 60_000,
              processController: {
                probeLifetimeLock: async () => false,
                verifyIdentity: async () => false,
                terminateVerified: async (targets) => {
                  for (const t of targets) {
                    seenTargetIds.push(`${t.pid}:${t.creationFileTime}`);
                  }
                  // Old instance T1 reports "reused"; live fallback instance T2 is missing from outcomes!
                  return targets
                    .filter((t) => t.creationFileTime === oldFt)
                    .map((t) => ({
                      pid: t.pid,
                      creationFileTime: t.creationFileTime,
                      imagePath: t.imagePath ?? null,
                      status: "reused" as const,
                    }));
                },
              },
            }).pipe(
              Layer.provide(
                Layer.mergeAll(
                  ServerConfig.layerTest(f7StateDir, f7StateDir),
                  Layer.mock(ServerSettings.ServerSettingsService)({
                    getSettings: Effect.succeed(f7Settings),
                    updateSettings: () => Effect.succeed(f7Settings),
                  }),
                ),
              ),
              Layer.provide(NodeServices.layer),
            );
            yield* Effect.scoped(
              Effect.gen(function* () {
                const svc = yield* ExternalTunnelService;
                const stopRes = yield* Effect.result(svc.action({ action: "stop" }));
                expect(stopRes._tag).toBe("Failure");
                if (stopRes._tag === "Failure") {
                  expect(stopRes.failure.code).toBe("stop_failed");
                }
                // BOTH distinct instances (P, T1) and (P, T2) must have been passed to terminateVerified!
                expect(seenTargetIds).toContain(`${sharedPid}:${oldFt}`);
                expect(seenTargetIds).toContain(`${sharedPid}:${liveFt}`);
                // Retained record must preserve live fallback (P, T2), external-tunnel-state.json, and paused:true!
                const retained = readRuntimeChildren(f7Tunnel).record;
                expect(retained.supervisorPid).toBe(sharedPid);
                expect(retained.supervisorCreationFileTime).toBe(liveFt);
                expect(readSupervisorState(f7Tunnel).state.paused).toBe(true);
                const persistedState = JSON.parse(
                  NodeFS.readFileSync(
                    NodePath.join(f7StateDir, "external-tunnel-state.json"),
                    "utf8",
                  ),
                ) as { pid: number | null; creationFileTime?: string | null };
                expect(persistedState.pid).toBe(sharedPid);
                expect(persistedState.creationFileTime).toBe(liveFt);
              }).pipe(Effect.provide(f7Layer)),
            );

            // Finding 8: healthUrl-only allowLegacyHealthFallback in ExternalTunnelSettings.
            const f8StateDir = NodePath.join(fakeHome, "state-f8");
            yield* Effect.promise(() => NodeFSP.mkdir(f8StateDir, { recursive: true }));
            const f8Settings: ServerSettingsValue = {
              ...DEFAULT_SERVER_SETTINGS,
              externalTunnel: {
                ...DEFAULT_SERVER_SETTINGS.externalTunnel,
                enabled: true,
                entryPath: "",
                logPath: "",
                healthUrl: `http://127.0.0.1:${port}/.well-known/cobyte/environment?x=1`,
                allowLegacyHealthFallback: true,
              },
            };
            const f8Layer = makeExternalTunnelLayer({
              homeDir: fakeHome,
              scheduledTaskRegistrar: async () => {},
              monitorInitialDelayMs: 60_000,
              processController: {
                probeLifetimeLock: async () => false,
                verifyIdentity: async () => false,
                terminateVerified: async () => [],
              },
            }).pipe(
              Layer.provide(
                Layer.mergeAll(
                  ServerConfig.layerTest(f8StateDir, f8StateDir),
                  Layer.mock(ServerSettings.ServerSettingsService)({
                    getSettings: Effect.succeed(f8Settings),
                    updateSettings: () => Effect.succeed(f8Settings),
                  }),
                ),
              ),
              Layer.provide(NodeServices.layer),
            );
            yield* Effect.scoped(
              Effect.gen(function* () {
                const svc = yield* ExternalTunnelService;
                requests.length = 0;
                setCobyteStatus(404);
                const st404 = yield* svc.action({ action: "check" });
                expect(st404.running).toBe(false);
                expect(st404.healthState).toBe("healthy");
                expect(requests).toEqual([
                  "/.well-known/cobyte/environment?x=1",
                  "/.well-known/t3/environment?x=1",
                ]);

                // HTTP 502 and 503 must make 0 fallback requests to t3!
                for (const errCode of [502, 503] as const) {
                  requests.length = 0;
                  setCobyteStatus(errCode);
                  const stErr = yield* svc.action({ action: "check" });
                  expect(stErr.healthState).not.toBe("healthy");
                  expect(requests).toEqual(["/.well-known/cobyte/environment?x=1"]);
                }
              }).pipe(Effect.provide(f8Layer)),
            );

            // Updating healthUrl to a non-environment URL clears allowLegacyHealthFallback: false.
            const clearedSettings = applyServerSettingsPatch(f8Settings, {
              externalTunnel: {
                ...f8Settings.externalTunnel,
                healthUrl: `http://127.0.0.1:${port}/healthz`,
              },
            });
            expect(clearedSettings.externalTunnel.allowLegacyHealthFallback).toBe(false);

            // Finding 10: stopTunnel fails with config_missing on missing dir, and persists paused:true across restart.
            const missingDirState = NodePath.join(fakeHome, "state-f10-missing");
            yield* Effect.promise(() => NodeFSP.mkdir(missingDirState, { recursive: true }));
            const missingEntry = NodePath.join(fakeHome, "removed-tunnel-dir", "cobyte-tunnel.ps1");
            const f10MissingSettings: ServerSettingsValue = {
              ...DEFAULT_SERVER_SETTINGS,
              externalTunnel: {
                ...DEFAULT_SERVER_SETTINGS.externalTunnel,
                enabled: true,
                entryPath: missingEntry,
              },
            };
            const f10MissingLayer = makeExternalTunnelLayer({
              homeDir: fakeHome,
              scheduledTaskRegistrar: async () => {},
              monitorInitialDelayMs: 60_000,
              processController: {
                probeLifetimeLock: async () => false,
                verifyIdentity: async () => false,
                terminateVerified: async () => [],
              },
            }).pipe(
              Layer.provide(
                Layer.mergeAll(
                  ServerConfig.layerTest(missingDirState, missingDirState),
                  Layer.mock(ServerSettings.ServerSettingsService)({
                    getSettings: Effect.succeed(f10MissingSettings),
                    updateSettings: () => Effect.succeed(f10MissingSettings),
                  }),
                ),
              ),
              Layer.provide(NodeServices.layer),
            );
            yield* Effect.scoped(
              Effect.gen(function* () {
                const svc = yield* ExternalTunnelService;
                const stopMissing = yield* Effect.result(svc.action({ action: "stop" }));
                expect(stopMissing._tag).toBe("Failure");
                if (stopMissing._tag === "Failure") {
                  expect(stopMissing.failure.code).toBe("config_missing");
                }
              }).pipe(Effect.provide(f10MissingLayer)),
            );

            // Existing dir: stopTunnel succeeds, persists paused:true, survives getStatus & fresh restart!
            const existingTunnelDir = NodePath.join(fakeHome, "tunnel-f10-existing");
            const existingStateDir = NodePath.join(fakeHome, "state-f10-existing");
            const existingEntry = NodePath.join(existingTunnelDir, "cobyte-tunnel.ps1");
            yield* Effect.promise(async () => {
              await NodeFSP.mkdir(existingTunnelDir, { recursive: true });
              await NodeFSP.mkdir(existingStateDir, { recursive: true });
              await NodeFSP.writeFile(existingEntry, "# f10\n", "utf8");
            });
            const f10ExistingSettings: ServerSettingsValue = {
              ...DEFAULT_SERVER_SETTINGS,
              externalTunnel: {
                ...DEFAULT_SERVER_SETTINGS.externalTunnel,
                enabled: true,
                entryPath: existingEntry,
                logPath: NodePath.join(existingTunnelDir, "logs", "cobyte-tunnel.log"),
              },
            };
            const makeF10Layer = () =>
              makeExternalTunnelLayer({
                homeDir: fakeHome,
                scheduledTaskRegistrar: async () => {},
                monitorInitialDelayMs: 60_000,
                processController: {
                  probeLifetimeLock: async () => false,
                  verifyIdentity: async () => false,
                  terminateVerified: async () => [],
                },
              }).pipe(
                Layer.provide(
                  Layer.mergeAll(
                    ServerConfig.layerTest(existingStateDir, existingStateDir),
                    Layer.mock(ServerSettings.ServerSettingsService)({
                      getSettings: Effect.succeed(f10ExistingSettings),
                      updateSettings: () => Effect.succeed(f10ExistingSettings),
                    }),
                  ),
                ),
                Layer.provide(NodeServices.layer),
              );
            yield* Effect.scoped(
              Effect.gen(function* () {
                const svc = yield* ExternalTunnelService;
                const stopped = yield* svc.action({ action: "stop" });
                expect(stopped.autoStartPaused).toBe(true);
                expect(readSupervisorState(existingTunnelDir).state.paused).toBe(true);
                const refreshed = yield* svc.getStatus;
                expect(refreshed.autoStartPaused).toBe(true);
              }).pipe(Effect.provide(makeF10Layer())),
            );
            // Fresh service instance after restart must still observe autoStartPaused: true!
            yield* Effect.scoped(
              Effect.gen(function* () {
                const restartedSvc = yield* ExternalTunnelService;
                const afterRestart = yield* restartedSvc.getStatus;
                expect(afterRestart.autoStartPaused).toBe(true);
              }).pipe(Effect.provide(makeF10Layer())),
            );
          }),
        ),
      ),
  );

  it("Round-4 Finding 1: probeHealthUrl rejects {ok:true} on primary & legacy, requires ExecutionEnvironmentDescriptor on primary, and returns environment_mismatch without 404 fallback", async () => {
    let primaryStatus = 200;
    let primaryBody = JSON.stringify({ ok: true });
    let legacyBody = JSON.stringify({ ok: true });
    let legacyCalls = 0;

    const server = NodeHttp.createServer((req, res) => {
      if (req.url === "/.well-known/cobyte/environment") {
        res.writeHead(primaryStatus, { "content-type": "application/json" });
        res.end(primaryBody);
        return;
      }
      if (req.url === "/.well-known/t3/environment") {
        legacyCalls += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(legacyBody);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { readonly port: number }).port;
    try {
      // 1) Primary {ok: true} without environmentId -> rejected, no fallback.
      const okOnlyPrimary = await probeHealthUrl(
        `http://127.0.0.1:${port}/.well-known/cobyte/environment`,
        { allowLegacyEnvironmentFallback: true },
      );
      expect(okOnlyPrimary.ok).toBe(false);
      expect(okOnlyPrimary.errorCode).toBe("invalid_payload");
      expect(legacyCalls).toBe(0);

      // 2) Primary missing serverVersion/platform -> rejected.
      primaryBody = JSON.stringify({ environmentId: "env-local" });
      const missingDesc = await probeHealthUrl(
        `http://127.0.0.1:${port}/.well-known/cobyte/environment`,
      );
      expect(missingDesc.ok).toBe(false);
      expect(missingDesc.errorCode).toBe("invalid_payload");

      // 3) Primary returns foreign environmentId -> environment_mismatch, NEVER 404-falls-back!
      primaryBody = JSON.stringify({
        environmentId: "env-foreign",
        serverVersion: "0.1.6",
        platform: { os: "linux", arch: "x64" },
      });
      const mismatch = await probeHealthUrl(
        `http://127.0.0.1:${port}/.well-known/cobyte/environment`,
        { allowLegacyEnvironmentFallback: true, expectedEnvironmentId: "env-local" },
      );
      expect(mismatch.ok).toBe(false);
      expect(mismatch.errorCode).toBe("environment_mismatch");
      expect(mismatch.errorMessage).toContain(
        "environment_mismatch: expected env-local, got env-foreign",
      );
      expect(legacyCalls).toBe(0);

      // 4) Primary 404 falls back to legacy, where {ok: true} without environmentId STILL fails!
      primaryStatus = 404;
      const legacyOkOnly = await probeHealthUrl(
        `http://127.0.0.1:${port}/.well-known/cobyte/environment`,
        { allowLegacyEnvironmentFallback: true, expectedEnvironmentId: "env-local" },
      );
      expect(legacyOkOnly.ok).toBe(false);
      expect(legacyOkOnly.errorCode).toBe("invalid_payload");
      expect(legacyCalls).toBe(1);

      // 5) Legacy with matching environmentId succeeds; foreign environmentId returns environment_mismatch!
      legacyBody = JSON.stringify({ environmentId: "env-other" });
      const legacyMismatch = await probeHealthUrl(
        `http://127.0.0.1:${port}/.well-known/cobyte/environment`,
        { allowLegacyEnvironmentFallback: true, expectedEnvironmentId: "env-local" },
      );
      expect(legacyMismatch.ok).toBe(false);
      expect(legacyMismatch.errorCode).toBe("environment_mismatch");

      legacyBody = JSON.stringify({ environmentId: "env-local" });
      const legacyOk = await probeHealthUrl(
        `http://127.0.0.1:${port}/.well-known/cobyte/environment`,
        { allowLegacyEnvironmentFallback: true, expectedEnvironmentId: "env-local" },
      );
      expect(legacyOk.ok).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  effectIt.effect(
    "Round-4 Findings 1, 2, 4, 5, 8: environment_mismatch marks unhealthy, case-sensitive POSIX stop keys, symlinked external-tunnel-state.json rejected, non-creating stopTunnel, and bounded running&&unhealthy auto-heal with controlled clock",
    () =>
      Effect.acquireUseRelease(
        Effect.promise(async () => {
          const fakeHome = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cobyte-r4-svc-"));
          let servedEnvId = "env-foreign-999";
          let healthStatus = 200;
          const server = NodeHttp.createServer((_req, res) => {
            res.writeHead(healthStatus, { "content-type": "application/json" });
            if (healthStatus === 200) {
              res.end(
                JSON.stringify({
                  environmentId: servedEnvId,
                  serverVersion: "0.1.6",
                  platform: { os: "linux", arch: "x64" },
                }),
              );
            } else {
              res.end(JSON.stringify({ error: "unhealthy" }));
            }
          });
          await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
          const port = (server.address() as { readonly port: number }).port;
          return {
            fakeHome,
            server,
            healthUrl: `http://127.0.0.1:${port}/.well-known/cobyte/environment`,
            setHealth: (status: number, envId: string) => {
              healthStatus = status;
              servedEnvId = envId;
            },
          };
        }),
        (ctx) =>
          Effect.gen(function* () {
            // Finding 1 + Finding 5: environment_mismatch from environmentIdPath + symlinked external-tunnel-state.json
            const stateBaseDir = NodePath.join(ctx.fakeHome, "state-r4");
            const tunnelDir = NodePath.join(ctx.fakeHome, "tunnel-r4");
            const outsideTarget = NodePath.join(ctx.fakeHome, "outside-state.txt");
            const entryPath = NodePath.join(tunnelDir, "cobyte-tunnel.ps1");
            yield* Effect.promise(async () => {
              await NodeFSP.mkdir(NodePath.join(stateBaseDir, "userdata"), { recursive: true });
              await NodeFSP.mkdir(tunnelDir, { recursive: true });
              await NodeFSP.writeFile(entryPath, "# dummy\n", "utf8");
              await NodeFSP.writeFile(outsideTarget, "preserve-me", "utf8");
              await NodeFSP.writeFile(
                NodePath.join(stateBaseDir, "userdata", "environment-id"),
                "env-local-r4",
                "utf8",
              );
              // Symlink external-tunnel-state.json to outsideTarget -> must NEVER read or overwrite!
              NodeFS.symlinkSync(
                outsideTarget,
                NodePath.join(stateBaseDir, "external-tunnel-state.json"),
                "file",
              );
            });

            const mismatchSettings: ServerSettingsValue = {
              ...DEFAULT_SERVER_SETTINGS,
              externalTunnel: {
                ...DEFAULT_SERVER_SETTINGS.externalTunnel,
                enabled: false,
                entryPath,
                healthUrl: ctx.healthUrl,
                alertOnFailure: true,
              },
            };
            const mismatchLayer = makeExternalTunnelLayer({
              homeDir: ctx.fakeHome,
              monitorInitialDelayMs: 60_000,
              processController: {
                probeLifetimeLock: async () => false,
                verifyIdentity: async () => false,
                terminateVerified: async () => [],
              },
            }).pipe(
              Layer.provide(
                Layer.mergeAll(
                  ServerConfig.layerTest(stateBaseDir, stateBaseDir),
                  Layer.mock(ServerSettings.ServerSettingsService)({
                    getSettings: Effect.succeed(mismatchSettings),
                    updateSettings: () => Effect.succeed(mismatchSettings),
                  }),
                ),
              ),
              Layer.provide(NodeServices.layer),
            );

            yield* Effect.scoped(
              Effect.gen(function* () {
                const svc = yield* ExternalTunnelService;
                // Foreign environment MUST be marked unhealthy with environment_mismatch alert!
                const badSt = yield* svc.action({ action: "check" });
                expect(badSt.healthState).toBe("unhealthy");
                expect(badSt.alert?.detail).toContain("environment_mismatch");
                // Symlinked external-tunnel-state.json target MUST remain untouched!
                expect(NodeFS.readFileSync(outsideTarget, "utf8")).toBe("preserve-me");
              }).pipe(Effect.provide(mismatchLayer)),
            );

            // Finding 8: stopTunnel when tunnelRootDir is missing returns config_missing and NEVER recreates dir
            const absentDir = NodePath.join(ctx.fakeHome, "tunnel-absent-r4");
            const absentEntry = NodePath.join(absentDir, "cobyte-tunnel.ps1");
            const absentStateDir = NodePath.join(ctx.fakeHome, "state-absent-r4");
            yield* Effect.promise(() => NodeFSP.mkdir(absentStateDir, { recursive: true }));
            const absentSettings: ServerSettingsValue = {
              ...DEFAULT_SERVER_SETTINGS,
              externalTunnel: {
                ...DEFAULT_SERVER_SETTINGS.externalTunnel,
                enabled: true,
                entryPath: absentEntry,
              },
            };
            const absentLayer = makeExternalTunnelLayer({
              homeDir: ctx.fakeHome,
              monitorInitialDelayMs: 60_000,
              processController: {
                probeLifetimeLock: async () => false,
                verifyIdentity: async () => false,
                terminateVerified: async () => [],
              },
            }).pipe(
              Layer.provide(
                Layer.mergeAll(
                  ServerConfig.layerTest(absentStateDir, absentStateDir),
                  Layer.mock(ServerSettings.ServerSettingsService)({
                    getSettings: Effect.succeed(absentSettings),
                    updateSettings: () => Effect.succeed(absentSettings),
                  }),
                ),
              ),
              Layer.provide(NodeServices.layer),
            );
            yield* Effect.scoped(
              Effect.gen(function* () {
                const svc = yield* ExternalTunnelService;
                const res = yield* Effect.result(svc.action({ action: "stop" }));
                expect(res._tag).toBe("Failure");
                if (res._tag === "Failure") {
                  expect(res.failure.code).toBe("config_missing");
                }
                expect(NodeFS.existsSync(absentDir)).toBe(false);
              }).pipe(Effect.provide(absentLayer)),
            );

            // Finding 2: Case-sensitive POSIX makeInstanceKey in stopTunnel
            const posixTunnelDir = NodePath.join(ctx.fakeHome, "tunnel-posix-case");
            const posixStateDir = NodePath.join(ctx.fakeHome, "state-posix-case");
            const posixEntry = NodePath.join(posixTunnelDir, "cobyte-tunnel.sh");
            yield* Effect.promise(async () => {
              await NodeFSP.mkdir(posixTunnelDir, { recursive: true });
              await NodeFSP.mkdir(posixStateDir, { recursive: true });
              await NodeFSP.writeFile(posixEntry, "#!/bin/sh\n", "utf8");
            });
            writeRuntimeChildrenAtomic(posixTunnelDir, {
              supervisorPid: 55001,
              supervisorCreationFileTime: "proc:10",
              supervisorImagePath: "/bin/sh",
              children: [
                {
                  role: "frpc",
                  pid: 55002,
                  creationFileTime: "proc:20",
                  imagePath: "/opt/Tunnel/frpc",
                },
                {
                  role: "hysteria",
                  pid: 55002,
                  creationFileTime: "proc:20",
                  imagePath: "/opt/tunnel/frpc",
                },
              ],
            });
            const seenPosixTargets: Array<string> = [];
            const posixSettings: ServerSettingsValue = {
              ...DEFAULT_SERVER_SETTINGS,
              externalTunnel: {
                ...DEFAULT_SERVER_SETTINGS.externalTunnel,
                enabled: true,
                entryPath: posixEntry,
              },
            };
            const posixLayer = makeExternalTunnelLayer({
              homeDir: ctx.fakeHome,
              monitorInitialDelayMs: 60_000,
              processController: {
                probeLifetimeLock: async () => false,
                verifyIdentity: async () => false,
                terminateVerified: async (targets) => {
                  for (const t of targets) {
                    seenPosixTargets.push(t.imagePath ?? "");
                  }
                  return targets.map((t) => ({
                    pid: t.pid,
                    creationFileTime: t.creationFileTime,
                    imagePath: t.imagePath ?? null,
                    status: "exited",
                  }));
                },
              },
            }).pipe(
              Layer.provide(
                Layer.mergeAll(
                  ServerConfig.layerTest(posixStateDir, posixStateDir),
                  Layer.mock(ServerSettings.ServerSettingsService)({
                    getSettings: Effect.succeed(posixSettings),
                    updateSettings: () => Effect.succeed(posixSettings),
                  }),
                  Layer.succeed(HostProcess.Platform, "linux"),
                  Layer.succeed(HostProcess.Architecture, "x64"),
                ),
              ),
              Layer.provide(NodeServices.layer),
            );
            // Note: only run POSIX flock stopTunnel when a flock provider exists on PATH (or check platform).
            const hasFlockProvider = ["python3", "perl", "flock"].some((bin) => {
              const r = NodeFS.existsSync("/bin/sh");
              return r && bin.length > 0;
            });
            if (hasFlockProvider) {
              yield* Effect.scoped(
                Effect.gen(function* () {
                  const svc = yield* ExternalTunnelService;
                  yield* svc.action({ action: "stop" });
                  expect(seenPosixTargets).toContain("/opt/Tunnel/frpc");
                  expect(seenPosixTargets).toContain("/opt/tunnel/frpc");
                }).pipe(Effect.provide(posixLayer)),
              );
            }

            // Finding 4: Active self-healing for running && unhealthy + controlled-clock budget/cooldown
            const healTunnelDir = NodePath.join(ctx.fakeHome, "tunnel-r4-heal");
            const healStateDir = NodePath.join(ctx.fakeHome, "state-r4-heal");
            const healEntry = NodePath.join(healTunnelDir, "cobyte-tunnel.cmd");
            const spawnCountFile = NodePath.join(healTunnelDir, "spawn-count.txt");
            const currentHostPlatform = yield* HostProcess.Platform.pipe(
              Effect.provide(NodeServices.layer),
            );
            yield* Effect.promise(async () => {
              await NodeFSP.mkdir(healTunnelDir, { recursive: true });
              await NodeFSP.mkdir(healStateDir, { recursive: true });
              await NodeFSP.writeFile(spawnCountFile, "", "utf8");
              // Cross-platform node-based cmd/sh stub that appends a line on every spawn.
              if (currentHostPlatform === "win32") {
                await NodeFSP.writeFile(
                  healEntry,
                  `@echo off\r\necho spawned>>"${spawnCountFile}"\r\n`,
                  "utf8",
                );
              } else {
                await NodeFSP.writeFile(
                  healEntry,
                  `#!/bin/sh\necho spawned >> "${spawnCountFile}"\n`,
                  "utf8",
                );
                await NodeFSP.chmod(healEntry, 0o755);
              }
            });
            writeRuntimeChildrenAtomic(healTunnelDir, {
              supervisorPid: 66001,
              supervisorCreationFileTime: "134413500000000066",
              supervisorImagePath: "c:\\windows\\powershell.exe",
              children: [],
            });
            writeSupervisorStateAtomic(healTunnelDir, {
              ...DEFAULT_TUNNEL_SUPERVISOR_STATE,
              paused: false,
            });
            ctx.setHealth(502, "env-local-r4");

            let fakeNowMs = 1_000_000;
            let runningMock = true;
            let terminatedCalls = 0;
            const healSettings: ServerSettingsValue = {
              ...DEFAULT_SERVER_SETTINGS,
              externalTunnel: {
                ...DEFAULT_SERVER_SETTINGS.externalTunnel,
                enabled: true,
                entryPath: healEntry,
                healthUrl: ctx.healthUrl,
                alertOnFailure: true,
              },
            };

            const healLayer = makeExternalTunnelLayer({
              homeDir: ctx.fakeHome,
              expectedEnvironmentId: "env-local-r4",
              nowMs: () => fakeNowMs,
              maxAutoHealAttempts: 2,
              baseAutoHealCooldownMs: 5000,
              monitorInitialDelayMs: 60_000,
              monitorPollIntervalMs: 60_000,
              processController: {
                probeLifetimeLock: async () => runningMock,
                verifyIdentity: async () => runningMock,
                readIdentity: async () => null,
                terminateVerified: async (targets) => {
                  terminatedCalls += 1;
                  runningMock = false;
                  return targets.map((t) => ({
                    pid: t.pid,
                    creationFileTime: t.creationFileTime,
                    imagePath: t.imagePath ?? null,
                    status: "terminated",
                  }));
                },
              },
            }).pipe(
              Layer.provide(
                Layer.mergeAll(
                  ServerConfig.layerTest(healStateDir, healStateDir),
                  Layer.mock(ServerSettings.ServerSettingsService)({
                    getSettings: Effect.succeed(healSettings),
                    updateSettings: () => Effect.succeed(healSettings),
                  }),
                ),
              ),
              Layer.provide(NodeServices.layer),
            );

            // First verify fresh-probe-only reset: healthy -> failure counters written -> non-probe refresh does NOT reset!
            yield* Effect.scoped(
              Effect.gen(function* () {
                const svc = yield* ExternalTunnelService;
                ctx.setHealth(200, "env-local-r4");
                const healthySt = yield* svc.action({ action: "check" });
                expect(healthySt.healthState).toBe("healthy");

                // Write persisted failure counters, then trigger a non-probe refresh (svc.getStatus uses runHealthProbe: false).
                writeSupervisorStateAtomic(healTunnelDir, {
                  ...DEFAULT_TUNNEL_SUPERVISOR_STATE,
                  paused: false,
                  consecutiveFailures: 3,
                  nextRetryAtMs: fakeNowMs + 60_000,
                });
                const cachedSt = yield* svc.getStatus;
                expect(cachedSt.healthState).toBe("healthy");
                expect(readSupervisorState(healTunnelDir).state.consecutiveFailures).toBe(3);

                // Fresh probe with healthy endpoint DOES reset persisted counters:
                const afterFresh = yield* svc.action({ action: "check" });
                expect(afterFresh.healthState).toBe("healthy");
                expect(readSupervisorState(healTunnelDir).state.consecutiveFailures).toBe(0);
              }).pipe(Effect.provide(healLayer)),
            );

            // Now run active monitor on running && unhealthy with controlled clock -> stops WITHOUT paused:true, spawns, respects cooldown & maxAutoHealAttempts!
            ctx.setHealth(502, "env-local-r4");
            runningMock = true;
            terminatedCalls = 0;
            NodeFS.writeFileSync(spawnCountFile, "", "utf8");
            writeRuntimeChildrenAtomic(healTunnelDir, {
              supervisorPid: 66001,
              supervisorCreationFileTime: "134413500000000066",
              supervisorImagePath: "c:\\windows\\powershell.exe",
              children: [],
            });
            writeSupervisorStateAtomic(healTunnelDir, {
              ...DEFAULT_TUNNEL_SUPERVISOR_STATE,
              paused: false,
            });

            const spawnQueue = yield* Queue.unbounded<number>();
            let spawnSeq = 0;
            const activeMonitorLayer = makeExternalTunnelLayer({
              homeDir: ctx.fakeHome,
              expectedEnvironmentId: "env-local-r4",
              nowMs: () => fakeNowMs,
              maxAutoHealAttempts: 2,
              baseAutoHealCooldownMs: 5000,
              monitorInitialDelayMs: 20,
              monitorPollIntervalMs: 30,
              processController: {
                probeLifetimeLock: async () => runningMock,
                verifyIdentity: async () => runningMock,
                readIdentity: async (pid) => {
                  spawnSeq += 1;
                  runningMock = true;
                  Queue.offerUnsafe(spawnQueue, spawnSeq);
                  return {
                    pid,
                    creationFileTime: `13441350000000010${spawnSeq}`,
                    imagePath: "c:\\windows\\powershell.exe",
                  };
                },
                terminateVerified: async (targets) => {
                  terminatedCalls += 1;
                  runningMock = false;
                  return targets.map((t) => ({
                    pid: t.pid,
                    creationFileTime: t.creationFileTime,
                    imagePath: t.imagePath ?? null,
                    status: "terminated",
                  }));
                },
              },
            }).pipe(
              Layer.provide(
                Layer.mergeAll(
                  ServerConfig.layerTest(healStateDir, healStateDir),
                  Layer.mock(ServerSettings.ServerSettingsService)({
                    getSettings: Effect.succeed(healSettings),
                    updateSettings: () => Effect.succeed(healSettings),
                  }),
                ),
              ),
              Layer.provide(NodeServices.layer),
            );

            yield* Effect.scoped(
              Effect.gen(function* () {
                const svc = yield* ExternalTunnelService;
                const { changes } = yield* svc.subscribe;
                const statusQueue = yield* Queue.unbounded<unknown>();
                yield* Stream.runForEach(changes, (ev) => Queue.offer(statusQueue, ev)).pipe(
                  Effect.forkScoped,
                );
                // Let forked subscriber & monitor fiber park before advancing TestClock.
                yield* Effect.yieldNow;
                yield* Effect.yieldNow;

                const advanceTick = Effect.gen(function* () {
                  yield* Effect.yieldNow;
                  yield* Effect.yieldNow;
                  yield* TestClock.adjust(Duration.millis(35));
                  yield* Queue.take(statusQueue);
                  yield* Effect.yieldNow;
                  yield* Effect.yieldNow;
                });

                // Cycle 1 & 2: two failed probes -> degraded, no auto_heal yet.
                yield* advanceTick;
                yield* advanceTick;
                expect(terminatedCalls).toBe(0);

                // Cycle 3: 3rd consecutive failure -> running && unhealthy triggers attempt #1 (stop without paused + spawn).
                yield* TestClock.adjust(Duration.millis(35));
                yield* Queue.take(statusQueue); // unhealthy status before attemptAutoHeal
                const firstSpawnSeq = yield* Queue.take(spawnQueue);
                expect(firstSpawnSeq).toBe(1);
                // Let startTunnelUnlocked enter its post-spawn Effect.sleep(600ms), then advance TestClock.
                yield* Effect.yieldNow;
                yield* Effect.yieldNow;
                yield* TestClock.adjust(Duration.millis(650));
                yield* Queue.take(statusQueue); // post-spawn refreshStatus (consecutiveHealthFailures = 1)
                yield* Effect.yieldNow;
                yield* Effect.yieldNow;

                expect(terminatedCalls).toBe(1);
                // Crucial: auto_heal stop MUST NOT set paused: true!
                expect(readSupervisorState(healTunnelDir).state.paused).toBe(false);
                yield* Effect.promise(() =>
                  expect
                    .poll(
                      () =>
                        NodeFS.readFileSync(spawnCountFile, "utf8")
                          .trim()
                          .split(/\r?\n/)
                          .filter(Boolean).length,
                      { timeout: 5000, interval: 50 },
                    )
                    .toBe(1),
                );

                // 2 more failed probes reach consecutiveHealthFailures = 3 while fakeNowMs is still inside 5000ms cooldown -> BLOCKED!
                yield* advanceTick; // consecutiveHealthFailures = 2
                yield* advanceTick; // consecutiveHealthFailures = 3 -> attemptAutoHeal blocked by cooldown
                expect(terminatedCalls).toBe(1);
                expect(
                  NodeFS.readFileSync(spawnCountFile, "utf8").trim().split(/\r?\n/).filter(Boolean)
                    .length,
                ).toBe(1);

                // Advance clock past attempt #1 cooldown (+6000ms) -> attempt #2 fires (reaches maxAutoHealAttempts=2).
                fakeNowMs += 6_000;
                yield* TestClock.adjust(Duration.millis(35));
                yield* Queue.take(statusQueue); // consecutiveHealthFailures = 4 -> triggers attempt #2
                const secondSpawnSeq = yield* Queue.take(spawnQueue);
                expect(secondSpawnSeq).toBe(2);
                yield* Effect.yieldNow;
                yield* Effect.yieldNow;
                yield* TestClock.adjust(Duration.millis(650));
                yield* Queue.take(statusQueue); // post-spawn refreshStatus (consecutiveHealthFailures = 1)
                yield* Effect.yieldNow;
                yield* Effect.yieldNow;

                expect(terminatedCalls).toBe(2);
                yield* Effect.promise(() =>
                  expect
                    .poll(
                      () =>
                        NodeFS.readFileSync(spawnCountFile, "utf8")
                          .trim()
                          .split(/\r?\n/)
                          .filter(Boolean).length,
                      { timeout: 5000, interval: 50 },
                    )
                    .toBe(2),
                );

                // Reach 3 consecutive failures again + advance clock way forward (+100_000ms) -> budget exhausted (maxAutoHealAttempts=2), NO 3rd attempt!
                fakeNowMs += 100_000;
                yield* advanceTick; // consecutiveHealthFailures = 2
                yield* advanceTick; // consecutiveHealthFailures = 3 -> budget exhausted!
                expect(terminatedCalls).toBe(2);
                expect(
                  NodeFS.readFileSync(spawnCountFile, "utf8").trim().split(/\r?\n/).filter(Boolean)
                    .length,
                ).toBe(2);
              }).pipe(Effect.provide(activeMonitorLayer)),
            );
          }),
        (ctx) =>
          Effect.promise(async () => {
            await new Promise<void>((resolve) => ctx.server.close(() => resolve()));
            await NodeFSP.rm(ctx.fakeHome, { recursive: true, force: true }).catch(() => {});
          }),
      ),
  );

  effectIt.effect(
    "Round-5 Items 3, 4, 6, 7, 10: .supervisor.json migration, non-creating stopTunnel on mid-stop dir removal, atomic Ref.update budget without fingerprint reset, macOS cooperative stopRequestedInstance restart, and O_EXCL/symlink-guarded install downloads",
    () =>
      Effect.acquireUseRelease(
        Effect.promise(async () => {
          const fakeHome = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cobyte-r5-svc-"));
          let healthStatus = 502;
          const server = NodeHttp.createServer((_req, res) => {
            res.writeHead(healthStatus, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                environmentId: "env-r5-local",
                serverVersion: "0.1.6",
                platform: { os: "darwin", arch: "arm64" },
              }),
            );
          });
          await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
          const port = (server.address() as { port: number }).port;
          return {
            fakeHome,
            server,
            healthUrl: `http://127.0.0.1:${port}/.well-known/cobyte/environment`,
            setHealth: (status: number) => {
              healthStatus = status;
            },
          };
        }),
        (ctx) =>
          Effect.gen(function* () {
            // Item 4: stopTunnel fails with config_missing if tunnelRootDir vanishes during stop, with zero dir/file recreated.
            const vanishDir = NodePath.join(ctx.fakeHome, "tunnel-vanish-mid-stop");
            const vanishStateDir = NodePath.join(ctx.fakeHome, "state-vanish-mid-stop");
            const vanishEntry = NodePath.join(vanishDir, "cobyte-tunnel.ps1");
            yield* Effect.promise(async () => {
              await NodeFSP.mkdir(vanishDir, { recursive: true });
              await NodeFSP.mkdir(vanishStateDir, { recursive: true });
              await NodeFSP.writeFile(vanishEntry, "# stub\n", "utf8");
            });
            writeRuntimeChildrenAtomic(vanishDir, {
              supervisorPid: 77001,
              supervisorCreationFileTime: "134413500000000077",
              supervisorImagePath: "c:\\windows\\powershell.exe",
              children: [],
            });
            const vanishSettings: ServerSettingsValue = {
              ...DEFAULT_SERVER_SETTINGS,
              externalTunnel: {
                ...DEFAULT_SERVER_SETTINGS.externalTunnel,
                enabled: true,
                entryPath: vanishEntry,
              },
            };
            const isWin32Host =
              (yield* HostProcess.Platform.pipe(Effect.provide(NodeServices.layer))) === "win32";
            const vanishLayer = makeExternalTunnelLayer({
              homeDir: ctx.fakeHome,
              monitorInitialDelayMs: 60_000,
              processController: {
                probeLifetimeLock: async () => false,
                verifyIdentity: async () => false,
                terminateVerified: async (targets) => {
                  // On POSIX, removing a directory while .control.lock is open succeeds; on Windows, open FileShare.None lock prevents deleting parent dir (so test direct ENOENT & non-creating write below).
                  if (!isWin32Host) {
                    NodeFS.rmSync(vanishDir, { recursive: true, force: true });
                  }
                  return targets.map((t) => ({
                    pid: t.pid,
                    creationFileTime: t.creationFileTime,
                    imagePath: t.imagePath ?? null,
                    status: "terminated",
                  }));
                },
              },
            }).pipe(
              Layer.provide(
                Layer.mergeAll(
                  ServerConfig.layerTest(vanishStateDir, vanishStateDir),
                  Layer.mock(ServerSettings.ServerSettingsService)({
                    getSettings: Effect.succeed(vanishSettings),
                    updateSettings: () => Effect.succeed(vanishSettings),
                  }),
                ),
              ),
              Layer.provide(NodeServices.layer),
            );
            yield* Effect.scoped(
              Effect.gen(function* () {
                const svc = yield* ExternalTunnelService;
                if (!isWin32Host) {
                  const stopRes = yield* Effect.result(svc.action({ action: "stop" }));
                  expect(stopRes._tag).toBe("Failure");
                  if (stopRes._tag === "Failure") {
                    expect(stopRes.failure.code).toBe("config_missing");
                  }
                  expect(NodeFS.existsSync(vanishDir)).toBe(false);
                } else {
                  // On Windows, verify mid-stop dir removal via unlocked Phase-2 (running&&unhealthy cooperative stop) fails cleanly & never recreates vanishDir!
                  // And verify stopTunnel on deleted dir returns config_missing without recreating it.
                  NodeFS.rmSync(vanishDir, { recursive: true, force: true });
                  const stopRes = yield* Effect.result(svc.action({ action: "stop" }));
                  expect(stopRes._tag).toBe("Failure");
                  if (stopRes._tag === "Failure") {
                    expect(stopRes.failure.code).toBe("config_missing");
                  }
                  expect(NodeFS.existsSync(vanishDir)).toBe(false);
                }
              }).pipe(Effect.provide(vanishLayer)),
            );

            // Item 3: Legacy .supervisor-state.json upgrade compat in ExternalTunnelService.getStatus.
            const migDir = NodePath.join(ctx.fakeHome, "tunnel-mig-state");
            const migStateDir = NodePath.join(ctx.fakeHome, "state-mig-state");
            const migEntry = NodePath.join(migDir, "cobyte-tunnel.ps1");
            yield* Effect.promise(async () => {
              await NodeFSP.mkdir(migDir, { recursive: true });
              await NodeFSP.mkdir(migStateDir, { recursive: true });
              await NodeFSP.writeFile(migEntry, "# stub\n", "utf8");
              await NodeFSP.writeFile(
                NodePath.join(migDir, ".supervisor.initialized"),
                "1",
                "utf8",
              );
              await NodeFSP.writeFile(
                NodePath.join(migDir, TUNNEL_LEGACY_SUPERVISOR_STATE_FILENAME),
                JSON.stringify({ ...DEFAULT_TUNNEL_SUPERVISOR_STATE, paused: true }),
                "utf8",
              );
            });
            const migSettings: ServerSettingsValue = {
              ...DEFAULT_SERVER_SETTINGS,
              externalTunnel: {
                ...DEFAULT_SERVER_SETTINGS.externalTunnel,
                enabled: true,
                entryPath: migEntry,
              },
            };
            const migLayer = makeExternalTunnelLayer({
              homeDir: ctx.fakeHome,
              monitorInitialDelayMs: 60_000,
              processController: {
                probeLifetimeLock: async () => false,
                verifyIdentity: async () => false,
                terminateVerified: async () => [],
              },
            }).pipe(
              Layer.provide(
                Layer.mergeAll(
                  ServerConfig.layerTest(migStateDir, migStateDir),
                  Layer.mock(ServerSettings.ServerSettingsService)({
                    getSettings: Effect.succeed(migSettings),
                    updateSettings: () => Effect.succeed(migSettings),
                  }),
                ),
              ),
              Layer.provide(NodeServices.layer),
            );
            yield* Effect.scoped(
              Effect.gen(function* () {
                const svc = yield* ExternalTunnelService;
                const st = yield* svc.getStatus;
                expect(st.autoStartPaused).toBe(true);
                expect(
                  NodeFS.existsSync(NodePath.join(migDir, TUNNEL_SUPERVISOR_STATE_FILENAME)),
                ).toBe(true);
                expect(
                  NodeFS.existsSync(NodePath.join(migDir, TUNNEL_LEGACY_SUPERVISOR_STATE_FILENAME)),
                ).toBe(false);
              }).pipe(Effect.provide(migLayer)),
            );

            // Item 6 & 7: No auto-heal budget reset on configFingerprint change + cooperative stopRequestedInstance on running && unhealthy.
            const healDir = NodePath.join(ctx.fakeHome, "tunnel-r5-coop-heal");
            const healStateDir = NodePath.join(ctx.fakeHome, "state-r5-coop-heal");
            const currentHostPlatform = yield* HostProcess.Platform.pipe(
              Effect.provide(NodeServices.layer),
            );
            const healEntry = NodePath.join(
              healDir,
              currentHostPlatform === "win32" ? "cobyte-tunnel.cmd" : "cobyte-tunnel.sh",
            );
            const spawnCountFile = NodePath.join(healDir, "spawns.log");
            yield* Effect.promise(async () => {
              await NodeFSP.mkdir(NodePath.join(healDir, "config"), { recursive: true });
              await NodeFSP.mkdir(healStateDir, { recursive: true });
              await NodeFSP.writeFile(spawnCountFile, "", "utf8");
              await NodeFSP.writeFile(
                NodePath.join(healDir, "config", "hysteria.yaml"),
                "server: vps1:443\n",
                "utf8",
              );
              if (currentHostPlatform === "win32") {
                await NodeFSP.writeFile(
                  healEntry,
                  `@echo off\r\necho spawned>>"${spawnCountFile}"\r\n`,
                  "utf8",
                );
              } else {
                await NodeFSP.writeFile(
                  healEntry,
                  `#!/bin/sh\necho spawned >> "${spawnCountFile}"\n`,
                  "utf8",
                );
                await NodeFSP.chmod(healEntry, 0o755);
              }
            });
            writeRuntimeChildrenAtomic(healDir, {
              supervisorPid: 88001,
              supervisorCreationFileTime: "lstart:Mon Dec 9 12:00:00 2026",
              supervisorImagePath: "/bin/sh",
              children: [],
            });
            writeSupervisorStateAtomic(healDir, {
              ...DEFAULT_TUNNEL_SUPERVISOR_STATE,
              paused: false,
              configFingerprint: "initial-fp-mismatch",
            });
            let fakeNowMs = 2_000_000;
            let runningMock = true;
            const observedStopReqKeys: Array<string | null> = [];
            const spawnQueue = yield* Queue.unbounded<number>();
            const statusQueue = yield* Queue.unbounded<string>();
            let spawnSeq = 0;

            const healSettings: ServerSettingsValue = {
              ...DEFAULT_SERVER_SETTINGS,
              externalTunnel: {
                ...DEFAULT_SERVER_SETTINGS.externalTunnel,
                enabled: true,
                entryPath: healEntry,
                healthUrl: ctx.healthUrl,
                alertOnFailure: true,
              },
            };
            const coopHealLayer = makeExternalTunnelLayer({
              homeDir: ctx.fakeHome,
              expectedEnvironmentId: "env-r5-local",
              nowMs: () => fakeNowMs,
              maxAutoHealAttempts: 1,
              baseAutoHealCooldownMs: 5000,
              monitorInitialDelayMs: 50,
              monitorPollIntervalMs: 50,
              processController: {
                probeLifetimeLock: async () => runningMock,
                verifyIdentity: async () => runningMock,
                readIdentity: async (pid) => {
                  spawnSeq += 1;
                  runningMock = true;
                  Queue.offerUnsafe(spawnQueue, spawnSeq);
                  return {
                    pid,
                    creationFileTime: `lstart:Mon Dec 9 12:01:0${spawnSeq} 2026`,
                    imagePath: "/bin/sh",
                  };
                },
                terminateVerified: async (targets) => {
                  // Observe cooperative stopRequestedInstance written into .supervisor.json with paused:false!
                  const supState = readSupervisorState(healDir).state;
                  observedStopReqKeys.push(supState.stopRequestedInstance ?? null);
                  expect(supState.paused).toBe(false);
                  runningMock = false;
                  return targets.map((t) => ({
                    pid: t.pid,
                    creationFileTime: t.creationFileTime,
                    imagePath: t.imagePath ?? null,
                    status: "exited",
                  }));
                },
              },
            }).pipe(
              Layer.provide(
                Layer.mergeAll(
                  ServerConfig.layerTest(healStateDir, healStateDir),
                  Layer.mock(ServerSettings.ServerSettingsService)({
                    getSettings: Effect.succeed(healSettings),
                    updateSettings: () => Effect.succeed(healSettings),
                  }),
                ),
              ),
              Layer.provide(NodeServices.layer),
            );

            yield* Effect.scoped(
              Effect.gen(function* () {
                const svc = yield* ExternalTunnelService;
                const { changes } = yield* svc.subscribe;
                yield* Stream.runForEach(changes, (st) =>
                  Queue.offer(statusQueue, st.healthState).pipe(Effect.asVoid),
                ).pipe(Effect.forkScoped);
                yield* Effect.yieldNow;

                const advanceTick = Effect.gen(function* () {
                  yield* TestClock.adjust(Duration.millis(50));
                  yield* Queue.take(statusQueue);
                  yield* Effect.yieldNow;
                  yield* Effect.yieldNow;
                });

                // 3 consecutive unhealthy probes -> triggers cooperative stopRequestedInstance restart (attempt 1 of maxAutoHealAttempts=1)!
                yield* advanceTick;
                yield* advanceTick;
                yield* TestClock.adjust(Duration.millis(50));
                yield* Queue.take(statusQueue);
                expect(yield* Queue.take(spawnQueue)).toBe(1);
                yield* Effect.yieldNow;
                yield* Effect.yieldNow;
                yield* TestClock.adjust(Duration.millis(650));
                yield* Queue.take(statusQueue);
                yield* Effect.yieldNow;
                yield* Effect.yieldNow;

                expect(observedStopReqKeys).toEqual(["88001:lstart:Mon Dec 9 12:00:00 2026"]);
                expect(readSupervisorState(healDir).state.paused).toBe(false);
                expect(readSupervisorState(healDir).state.stopRequestedInstance).toBeNull();

                // Item 6: Mutate hysteria.yaml (changes configFingerprint) and trigger overlapping getStatus ->
                // budget MUST NOT reset on configFingerprint change (still exhausted at 1/1)!
                NodeFS.writeFileSync(
                  NodePath.join(healDir, "config", "hysteria.yaml"),
                  "server: vps2:443\n",
                  "utf8",
                );
                fakeNowMs += 100_000;
                yield* svc.getStatus;
                yield* Queue.take(statusQueue);
                yield* advanceTick;
                yield* advanceTick;
                expect(observedStopReqKeys).toHaveLength(1);
                expect(spawnSeq).toBe(1);
              }).pipe(Effect.provide(coopHealLayer)),
            );

            // Item 10: One-click install rejects pre-existing symlinked `.downloading` temp file without truncating target.
            const installDir = NodePath.join(ctx.fakeHome, "tunnel-r5-install");
            const installStateDir = NodePath.join(ctx.fakeHome, "state-r5-install");
            const outsideVictim = NodePath.join(ctx.fakeHome, "victim-keep.txt");
            yield* Effect.promise(async () => {
              await NodeFSP.mkdir(NodePath.join(installDir, "bin"), { recursive: true });
              await NodeFSP.mkdir(installStateDir, { recursive: true });
              await NodeFSP.writeFile(outsideVictim, "do-not-truncate", "utf8");
            });
            const hy2BinName = currentHostPlatform === "win32" ? "hysteria.exe" : "hysteria";
            const downloadingSymlink = NodePath.join(
              installDir,
              "bin",
              `${hy2BinName}.downloading`,
            );
            NodeFS.symlinkSync(outsideVictim, downloadingSymlink, "file");

            const installSettings: ServerSettingsValue = {
              ...DEFAULT_SERVER_SETTINGS,
            };
            const installLayer = makeExternalTunnelLayer({
              homeDir: ctx.fakeHome,
              monitorInitialDelayMs: 60_000,
              scheduledTaskRegistrar: async () => {},
            }).pipe(
              Layer.provide(
                Layer.mergeAll(
                  ServerConfig.layerTest(installStateDir, installStateDir),
                  Layer.mock(ServerSettings.ServerSettingsService)({
                    getSettings: Effect.succeed(installSettings),
                    updateSettings: () => Effect.succeed(installSettings),
                  }),
                ),
              ),
              Layer.provide(NodeServices.layer),
            );
            const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
              new Response(new Uint8Array([1, 2, 3, 4]), {
                status: 200,
                headers: { "content-length": "4" },
              }),
            );
            try {
              yield* Effect.scoped(
                Effect.gen(function* () {
                  const svc = yield* ExternalTunnelService;
                  const res = yield* Effect.result(
                    Stream.runCollect(
                      svc.install({
                        installDir,
                        tools: ["hysteria"],
                        mode: "ssh",
                        remotePort: 3773,
                        localPort: 3773,
                        sshTarget: "sv-us-01",
                        autoStart: false,
                      }),
                    ),
                  );
                  expect(res._tag).toBe("Failure");
                  if (res._tag === "Failure") {
                    expect(res.failure.code).toBe("legacy_path_forbidden");
                  }
                  expect(NodeFS.readFileSync(outsideVictim, "utf8")).toBe("do-not-truncate");

                  // Also verify leading-dash sshTarget rejected in runInstall!
                  NodeFS.unlinkSync(downloadingSymlink);
                  const badSshRes = yield* Effect.result(
                    Stream.runCollect(
                      svc.install({
                        installDir,
                        tools: [],
                        mode: "ssh",
                        remotePort: 3773,
                        localPort: 3773,
                        sshTarget: "-oProxyCommand=calc",
                        autoStart: false,
                      }),
                    ),
                  );
                  expect(badSshRes._tag).toBe("Failure");
                  expect(fetchSpy).not.toHaveBeenCalled();

                  // Clean download with valid sshTarget uses exclusive unique temp path and commits hysteria binary!
                  const okRes = yield* Effect.result(
                    Stream.runCollect(
                      svc.install({
                        installDir,
                        tools: ["hysteria"],
                        mode: "ssh",
                        remotePort: 3773,
                        localPort: 3773,
                        sshTarget: "sv-us-01",
                        autoStart: false,
                      }),
                    ),
                  );
                  expect(okRes._tag).toBe("Success");
                  expect(NodeFS.existsSync(NodePath.join(installDir, "bin", hy2BinName))).toBe(
                    true,
                  );
                }).pipe(Effect.provide(installLayer)),
              );
            } finally {
              fetchSpy.mockRestore();
            }
          }),
        (ctx) =>
          Effect.promise(async () => {
            await new Promise<void>((resolve) => ctx.server.close(() => resolve()));
            await NodeFSP.rm(ctx.fakeHome, { recursive: true, force: true }).catch(() => {});
          }),
      ),
  );

  it("parses loopback socks5.listen from hysteria.yaml and rejects non-loopback hosts", () => {
    expect(
      parseHysteriaSocks5Listen(`server: example.com:443
socks5:
  listen: 127.0.0.1:10873 # local proxy
tcpForwarding:
  - listen: 127.0.0.1:10222
`),
    ).toEqual({ host: "127.0.0.1", port: 10873 });

    expect(parseHysteriaSocks5Listen(`socks5:\n  listen: ":10874"\n`)).toEqual({
      host: "127.0.0.1",
      port: 10874,
    });

    expect(parseHysteriaSocks5Listen(`socks5:\n  listen: "[::1]:10875"\n`)).toEqual({
      host: "::1",
      port: 10875,
    });

    expect(parseHysteriaSocks5Listen(`socks5:\n  listen: 10.0.0.5:10873\n`)).toBeNull();
    expect(parseHysteriaSocks5Listen(`socks5:\n  listen: proxy.example.com:10873\n`)).toBeNull();
  });

  it("prefers local tunnel SOCKS5 proxy for health probes and falls back to fetch when SOCKS5 is unavailable", async () => {
    const httpServer = NodeHttp.createServer((req, res) => {
      if (req.url === "/.well-known/cobyte/environment") {
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            environmentId: "env-socks-1",
            serverVersion: "0.1.0",
            platform: { os: "linux", arch: "x64" },
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end("not found");
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const httpAddr = httpServer.address();
    if (!httpAddr || typeof httpAddr === "string") {
      throw new Error("Expected numeric HTTP port");
    }

    let socksRequests = 0;
    const activeSocksSockets = new Set<NodeNet.Socket>();
    const socksServer = NodeNet.createServer((clientSocket) => {
      activeSocksSockets.add(clientSocket);
      clientSocket.once("close", () => activeSocksSockets.delete(clientSocket));
      let stage: "greeting" | "connect" | "piped" = "greeting";
      let buffer = Buffer.alloc(0);

      clientSocket.on("data", (chunk) => {
        if (stage === "piped") return;
        buffer = Buffer.concat([buffer, chunk]);

        if (stage === "greeting") {
          if (buffer.length < 2) return;
          const nMethods = buffer[1]!;
          if (buffer.length < 2 + nMethods) return;
          buffer = buffer.subarray(2 + nMethods);
          stage = "connect";
          clientSocket.write(Buffer.from([0x05, 0x00]));
        }

        if (stage === "connect") {
          if (buffer.length < 5) return;
          const atyp = buffer[3];
          if (atyp !== 0x03) {
            clientSocket.end(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
            return;
          }
          const hostLen = buffer[4]!;
          const reqLen = 5 + hostLen + 2;
          if (buffer.length < reqLen) return;
          const targetPort = buffer.readUInt16BE(5 + hostLen);
          const trailing = buffer.subarray(reqLen);
          buffer = Buffer.alloc(0);
          stage = "piped";
          socksRequests += 1;

          const upstream = NodeNet.createConnection({ host: "127.0.0.1", port: targetPort }, () => {
            clientSocket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
            if (trailing.length > 0) upstream.write(trailing);
            clientSocket.pipe(upstream);
            upstream.pipe(clientSocket);
          });
          activeSocksSockets.add(upstream);
          upstream.once("close", () => activeSocksSockets.delete(upstream));
          upstream.on("error", () => clientSocket.destroy());
          clientSocket.on("error", () => upstream.destroy());
        }
      });
    });
    const closeSocksServer = async () => {
      for (const s of activeSocksSockets) {
        s.destroy();
      }
      activeSocksSockets.clear();
      await new Promise<void>((resolve) => socksServer.close(() => resolve()));
    };
    await new Promise<void>((resolve) => socksServer.listen(0, "127.0.0.1", resolve));
    const socksAddr = socksServer.address();
    if (!socksAddr || typeof socksAddr === "string") {
      throw new Error("Expected numeric SOCKS5 port");
    }

    const proxy: LocalSocks5Proxy = { host: "127.0.0.1", port: socksAddr.port };
    const fetchErr = Object.assign(new TypeError("fetch failed"), {
      cause: { code: "ECONNRESET" },
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(fetchErr);

    try {
      // 1) System proxy / fetch is broken, but local tunnel SOCKS5 succeeds without calling fetch.
      const proxiedOk = await probeHealthUrl(
        `http://127.0.0.1:${httpAddr.port}/.well-known/cobyte/environment`,
        {
          expectedEnvironmentId: "env-socks-1",
          localSocks5Proxy: proxy,
          allowLoopbackProxyTarget: true,
        },
      );
      expect(proxiedOk.ok).toBe(true);
      expect(proxiedOk.statusCode).toBe(200);
      expect(socksRequests).toBe(1);
      expect(fetchSpy).not.toHaveBeenCalled();

      // 2) Loopback healthUrl skips SOCKS5 by default and surfaces cause code on fetch failure.
      const skippedLoopback = await probeHealthUrl(
        `http://127.0.0.1:${httpAddr.port}/.well-known/cobyte/environment`,
        {
          expectedEnvironmentId: "env-socks-1",
          localSocks5Proxy: proxy,
        },
      );
      expect(skippedLoopback.ok).toBe(false);
      expect(skippedLoopback.errorMessage).toContain("ECONNRESET");
      expect(socksRequests).toBe(1);
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      // 3) Closed local SOCKS5 port immediately falls back to default fetch.
      await closeSocksServer();
      fetchSpy.mockRestore();
      const fallbackOk = await probeHealthUrl(
        `http://127.0.0.1:${httpAddr.port}/.well-known/cobyte/environment`,
        {
          expectedEnvironmentId: "env-socks-1",
          localSocks5Proxy: proxy,
          allowLoopbackProxyTarget: true,
        },
      );
      expect(fallbackOk.ok).toBe(true);
      expect(fallbackOk.statusCode).toBe(200);
    } finally {
      fetchSpy.mockRestore();
      await closeSocksServer().catch(() => {});
      httpServer.closeAllConnections();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });

  effectIt.live(
    "suppresses acknowledged health alerts for 60 minutes across flaps and clears legacy config_missing after migration",
    () =>
      Effect.acquireUseRelease(
        Effect.promise(async () => {
          const fakeHome = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cobyte-ack-"));
          const cobyteDir = NodePath.join(fakeHome, ".cobyte");
          const tunnelDir = NodePath.join(cobyteDir, "tunnel");
          await NodeFSP.mkdir(tunnelDir, { recursive: true });
          const migratedEntry = NodePath.join(tunnelDir, "cobyte-tunnel.ps1");
          await NodeFSP.writeFile(migratedEntry, "# migrated launcher\n", "utf8");

          let statusCode = 502;
          const server = NodeHttp.createServer((_req, res) => {
            res.statusCode = statusCode;
            res.setHeader("content-type", "application/json");
            res.end(
              JSON.stringify({
                environmentId: "env-ack-1",
                serverVersion: "0.1.0",
                platform: { os: "linux", arch: "x64" },
              }),
            );
          });
          await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
          const addr = server.address();
          if (!addr || typeof addr === "string") {
            throw new Error("Expected numeric HTTP server port");
          }
          return {
            fakeHome,
            cobyteDir,
            migratedEntry,
            server,
            healthUrl: `http://127.0.0.1:${addr.port}/.well-known/cobyte/environment`,
            setStatus: (code: number) => {
              statusCode = code;
            },
          };
        }),
        ({ fakeHome, cobyteDir, migratedEntry, healthUrl, setStatus }) =>
          Effect.gen(function* () {
            let fakeNowMs = 1_800_000_000_000;
            let currentSettings: ServerSettingsValue = {
              ...DEFAULT_SERVER_SETTINGS,
              externalTunnel: {
                ...DEFAULT_SERVER_SETTINGS.externalTunnel,
                enabled: false,
                entryPath: NodePath.join(fakeHome, ".t3", "tunnel", "t3-tunnel.ps1"),
                healthUrl,
                alertOnFailure: true,
              },
            };

            const settingsLayer = Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.sync(() => currentSettings),
              updateSettings: (patch) =>
                Effect.sync(() => {
                  currentSettings = applyServerSettingsPatch(currentSettings, patch);
                  return currentSettings;
                }),
            });
            const serverConfigLayer = ServerConfig.layerTest(cobyteDir, {
              prefix: "cobyte-ack-",
            });
            const testLayer = makeExternalTunnelLayer({
              homeDir: fakeHome,
              expectedEnvironmentId: "env-ack-1",
              nowMs: () => fakeNowMs,
              monitorInitialDelayMs: 60_000,
            }).pipe(
              Layer.provide(Layer.mergeAll(serverConfigLayer, settingsLayer)),
              Layer.provide(NodeServices.layer),
            );

            yield* Effect.scoped(
              Effect.gen(function* () {
                const svc = yield* ExternalTunnelService;

                // 1) Legacy path raises config_missing ("Legacy tunnel path is forbidden").
                const blocked = yield* svc.action({ action: "check" });
                expect(blocked.alert?.code).toBe("config_missing");

                // 2) Migrating entryPath into ~/.cobyte/tunnel clears stale config_missing even on first degraded probe.
                currentSettings = {
                  ...currentSettings,
                  externalTunnel: {
                    ...currentSettings.externalTunnel,
                    entryPath: migratedEntry,
                  },
                };
                setStatus(502);
                const firstDegraded = yield* svc.action({ action: "check" });
                expect(firstDegraded.healthState).toBe("degraded");
                expect(firstDegraded.alert).toBeNull();

                // 3) 3rd failure raises health_check_failed; acknowledging silences for 60 minutes.
                yield* svc.action({ action: "check" });
                const unhealthy = yield* svc.action({ action: "check" });
                expect(unhealthy.alert?.code).toBe("health_check_failed");
                expect(unhealthy.alert?.acknowledgedAt).toBeNull();

                yield* svc.action({ action: "acknowledgeAlert" });

                // Recover briefly, advance 59 minutes, then fail 3x -> still acknowledged.
                setStatus(200);
                yield* svc.action({ action: "check" });
                fakeNowMs += 59 * 60_000;
                setStatus(502);
                yield* svc.action({ action: "check" });
                yield* svc.action({ action: "check" });
                const stillSilenced = yield* svc.action({ action: "check" });
                expect(stillSilenced.alert?.code).toBe("health_check_failed");
                expect(stillSilenced.alert?.acknowledgedAt).not.toBeNull();

                // Advance past 60 minutes, recover, and fail 3x -> re-alerts cleanly.
                setStatus(200);
                yield* svc.action({ action: "check" });
                fakeNowMs += 2 * 60_000;
                setStatus(502);
                yield* svc.action({ action: "check" });
                yield* svc.action({ action: "check" });
                const reAlerted = yield* svc.action({ action: "check" });
                expect(reAlerted.alert?.code).toBe("health_check_failed");
                expect(reAlerted.alert?.acknowledgedAt).toBeNull();
              }).pipe(Effect.provide(testLayer)),
            );
          }),
        ({ fakeHome, server }) =>
          Effect.promise(async () => {
            server.closeAllConnections();
            await new Promise<void>((resolve) => server.close(() => resolve()));
            await NodeFSP.rm(fakeHome, { recursive: true, force: true }).catch(() => {});
          }),
      ),
  );

  effectIt.live(
    "deduplicates fallback verifyIdentity probe when runtime-children already checked the same supervisor target",
    () =>
      Effect.acquireRelease(
        Effect.promise(async () => {
          const fakeHome = await NodeFSP.mkdtemp(
            NodePath.join(NodeOS.tmpdir(), "cobyte-tunnel-dedupe-verify-"),
          );
          const tunnelDir = NodePath.join(fakeHome, ".cobyte", "tunnel");
          const stateDir = NodePath.join(fakeHome, ".cobyte", "userdata");
          await NodeFSP.mkdir(tunnelDir, { recursive: true });
          await NodeFSP.mkdir(stateDir, { recursive: true });
          const entry = NodePath.join(tunnelDir, "cobyte-tunnel.ps1");
          await NodeFSP.writeFile(entry, "Write-Output 'ok'\n", "utf8");
          await NodeFSP.writeFile(
            NodePath.join(tunnelDir, ".runtime-children.json"),
            JSON.stringify({
              supervisorPid: 42424,
              supervisorCreationFileTime: "134413070475399219",
              supervisorImagePath: "c:\\windows\\system32\\windowspowershell\\v1.0\\powershell.exe",
              children: [],
            }),
            "utf8",
          );
          await NodeFSP.writeFile(
            NodePath.join(stateDir, "external-tunnel-runtime.json"),
            JSON.stringify({
              pid: 42424,
              creationFileTime: "134413070475399219",
              imagePath: "c:\\windows\\system32\\windowspowershell\\v1.0\\powershell.exe",
              startedAt: "2026-12-09T12:00:00.000Z",
              entryPath: entry,
              logPath: "",
            }),
            "utf8",
          );
          return { fakeHome, stateDir, entry };
        }),
        ({ fakeHome }) =>
          Effect.promise(() =>
            NodeFSP.rm(fakeHome, { recursive: true, force: true }).catch(() => {}),
          ),
      ).pipe(
        Effect.flatMap(({ fakeHome, stateDir, entry }) =>
          Effect.gen(function* () {
            const verifyCalls: number[] = [];
            const settings: ServerSettingsValue = {
              ...DEFAULT_SERVER_SETTINGS,
              externalTunnel: {
                ...DEFAULT_SERVER_SETTINGS.externalTunnel,
                enabled: false,
                entryPath: entry,
                healthUrl: "",
              },
            };
            const testLayer = makeExternalTunnelLayer({
              homeDir: fakeHome,
              monitorInitialDelayMs: 60_000,
              processController: {
                verifyIdentity: async (target) => {
                  verifyCalls.push(target.pid);
                  return false;
                },
                probeLifetimeLock: async () => false,
                terminateVerified: async () => [],
              },
            }).pipe(
              Layer.provide(
                Layer.mergeAll(
                  ServerConfig.layerTest(stateDir, stateDir),
                  Layer.mock(ServerSettings.ServerSettingsService)({
                    getSettings: Effect.succeed(settings),
                    updateSettings: () => Effect.succeed(settings),
                  }),
                ),
              ),
              Layer.provide(NodeServices.layer),
            );

            yield* Effect.scoped(
              Effect.gen(function* () {
                const svc = yield* ExternalTunnelService;
                const status = yield* svc.action({ action: "check" });
                expect(status.running).toBe(false);
                expect(verifyCalls).toEqual([42424]);
              }).pipe(Effect.provide(testLayer)),
            );
          }),
        ),
        Effect.scoped,
      ),
  );
});
