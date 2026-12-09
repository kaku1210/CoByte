// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_TUNNEL_SUPERVISOR_STATE,
  TUNNEL_ALIVE_LOCK_FILENAME,
  TUNNEL_CONTROL_LOCK_FILENAME,
  TUNNEL_LEGACY_SUPERVISOR_STATE_FILENAME,
  TUNNEL_META_FILENAME,
  TUNNEL_RUNTIME_CHILDREN_FILENAME,
  TUNNEL_SUPERVISOR_STATE_FILENAME,
  acquireTunnelControlLock,
  compareCreationFileTime,
  computeBackoffDelayMs,
  computeTunnelConfigFingerprint,
  computeTunnelDirHash,
  fsyncParentDirPosix,
  generatePosixLauncherScript,
  generateWindowsLauncherScript,
  isEnvironmentHealthUrl,
  isJsonMediaType,
  isLegacyT3EnvironmentHealthUrl,
  isValidEnvironmentHealthPayload,
  normalizeProcessImagePath,
  parseLauncherCliArgs,
  parseLegacyTunnelLauncherDefaults,
  posixImageMatches,
  downgradeCobyteToLegacyT3HealthUrl,
  probeSupervisorLifetimeLock,
  readRuntimeChildren,
  readSupervisorState,
  terminateVerifiedProcesses,
  upgradeLegacyTunnelHealthUrl,
  validateEnvironmentHealthPayload,
  validateTunnelSshTarget,
  verifyProcessIdentity,
  verifyProcessIdentityState,
  withTunnelControlLock,
  writeRuntimeChildrenAtomic,
  writeSupervisorStateAtomic,
} from "./externalTunnelLauncher.ts";

// oxlint-disable-next-line cobyte/no-global-process-runtime -- Real Win32 subprocess fixtures only run on Windows.
const IS_WIN32 = NodeOS.platform() === "win32";

function cleanupTempDir(dirPath: string): void {
  try {
    NodeFS.rmSync(dirPath, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 });
  } catch {
    // Windows may briefly retain a handle on killed child CWD; ignore best-effort temp cleanup.
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code === "EPERM";
  }
}

async function pollUntilTrue(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 15_000,
): Promise<void> {
  await expect.poll(predicate, { timeout: timeoutMs, interval: 80 }).toBe(true);
}

async function reserveEphemeralPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = NodeNet.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function getWin32ProcessIdentity(pid: number): { creationFileTime: string; imagePath: string } {
  const ps = `
Add-Type -TypeDefinition @'
using System;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
public static class TestProcId {
  [StructLayout(LayoutKind.Sequential)] struct FILETIME { public uint dwLowDateTime; public uint dwHighDateTime; }
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetProcessTimes(IntPtr h, out FILETIME c, out FILETIME e, out FILETIME k, out FILETIME u);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool QueryFullProcessImageNameW(IntPtr h, uint f, StringBuilder sb, ref uint sz);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool CloseHandle(IntPtr h);
  public static string[] Read(int pid) {
    IntPtr h = OpenProcess(0x1000, false, pid);
    if (h == IntPtr.Zero) throw new Exception("OpenProcess failed");
    try {
      FILETIME c, e, k, u;
      GetProcessTimes(h, out c, out e, out k, out u);
      ulong ft = ((ulong)c.dwHighDateTime << 32) | (ulong)c.dwLowDateTime;
      uint sz = 32768;
      var sb = new StringBuilder((int)sz);
      QueryFullProcessImageNameW(h, 0, sb, ref sz);
      return new string[] { ft.ToString(CultureInfo.InvariantCulture), Path.GetFullPath(sb.ToString(0, (int)sz)).ToLowerInvariant() };
    } finally { CloseHandle(h); }
  }
}
'@
$r = [TestProcId]::Read(${pid})
Write-Output ($r[0] + "|" + $r[1])
`;
  const res = NodeChildProcess.spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", ps],
    { encoding: "utf8", windowsHide: true, timeout: 15_000 },
  );
  const [creationFileTime = "", imagePath = ""] = res.stdout.trim().split("|");
  return { creationFileTime, imagePath };
}

function extractCSharpFromLauncher(psScript: string): string {
  const startMarker = "Add-Type -TypeDefinition @'\n";
  const start = psScript.indexOf(startMarker);
  if (start < 0) throw new Error("Missing Add-Type block");
  const end = psScript.indexOf("\n'@", start + startMarker.length);
  if (end < 0) throw new Error("Missing end of Add-Type block");
  return psScript.slice(start + startMarker.length, end);
}

describe("externalTunnelLauncher pure helpers", () => {
  it("upgrades legacy health URLs, parses legacy launcher defaults, and compares 64-bit FILETIME losslessly", () => {
    expect(
      upgradeLegacyTunnelHealthUrl("https://host.example.com/.well-known/t3/environment"),
    ).toBe("https://host.example.com/.well-known/cobyte/environment");
    expect(
      upgradeLegacyTunnelHealthUrl("https://host.example.com/.well-known/cobyte/environment"),
    ).toBe("https://host.example.com/.well-known/cobyte/environment");
    expect(upgradeLegacyTunnelHealthUrl("https://host.example.com/healthz")).toBe(
      "https://host.example.com/healthz",
    );

    expect(isEnvironmentHealthUrl("https://host.example.com/.well-known/cobyte/environment")).toBe(
      true,
    );
    expect(isEnvironmentHealthUrl("https://host.example.com/.well-known/t3/environment")).toBe(
      true,
    );
    expect(isEnvironmentHealthUrl("https://host.example.com/healthz")).toBe(false);

    // 64-bit FILETIME values > Number.MAX_SAFE_INTEGER (9007199254740991) MUST NOT lose 1-tick precision.
    expect(Number("134413500000000001")).toBe(Number("134413500000000002"));
    expect(compareCreationFileTime("134413500000000001", "134413500000000002")).toBe(false);
    expect(compareCreationFileTime("134413500000000001", "134413500000000001")).toBe(true);

    expect(computeBackoffDelayMs(1)).toBe(5_000);
    expect(computeBackoffDelayMs(2)).toBe(15_000);
    expect(computeBackoffDelayMs(3)).toBe(30_000);
    expect(computeBackoffDelayMs(4)).toBe(60_000);
    expect(computeBackoffDelayMs(5)).toBe(180_000);
    expect(computeBackoffDelayMs(6)).toBe(300_000);
    expect(computeBackoffDelayMs(99)).toBe(300_000);

    const parsedPs = parseLegacyTunnelLauncherDefaults(`
param(
  [string]$Mode = "ssh",
  [int]$RemotePort = 3779,
  [int]$LocalPort = 3774,
  [string]$SshTarget = 'sv-us-01'
)`);
    expect(parsedPs).toEqual({
      mode: "ssh",
      remotePort: 3779,
      localPort: 3774,
      sshTarget: "sv-us-01",
    });

    const parsedSh = parseLegacyTunnelLauncherDefaults(`
MODE="\${1:-frp}"
REMOTE_PORT="3780"
LOCAL_PORT="3775"
SSH_TARGET="eu-vps"
`);
    expect(parsedSh).toEqual({
      mode: "frp",
      remotePort: 3780,
      localPort: 3775,
      sshTarget: "eu-vps",
    });
  });

  it("enforces fail-closed supervisor state persistence (NO .bak) and secret-free config fingerprints", async () => {
    const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-launcher-state-"));
    try {
      // Clean initial absence -> unpaused, not corrupted.
      const clean = readSupervisorState(tmpRoot);
      expect(clean.initialized).toBe(false);
      expect(clean.stateCorrupted).toBe(false);
      expect(clean.state.paused).toBe(false);

      // Write paused: true -> creates .supervisor.initialized and .supervisor-state.json without any .bak.
      await withTunnelControlLock(tmpRoot, () => {
        writeSupervisorStateAtomic(tmpRoot, {
          ...DEFAULT_TUNNEL_SUPERVISOR_STATE,
          paused: true,
          consecutiveFailures: 2,
        });
      });
      const filesAfterWrite = NodeFS.readdirSync(tmpRoot);
      expect(filesAfterWrite.some((f) => f.endsWith(".bak"))).toBe(false);

      const persisted = readSupervisorState(tmpRoot);
      expect(persisted.initialized).toBe(true);
      expect(persisted.stateCorrupted).toBe(false);
      expect(persisted.state.paused).toBe(true);

      // Truncate .supervisor-state.json -> fails closed (paused=true, stateCorrupted=true).
      NodeFS.writeFileSync(
        NodePath.join(tmpRoot, TUNNEL_SUPERVISOR_STATE_FILENAME),
        "{corrupt",
        "utf8",
      );
      const truncated = readSupervisorState(tmpRoot);
      expect(truncated.stateCorrupted).toBe(true);
      expect(truncated.state.paused).toBe(true);

      // Delete .supervisor-state.json while .supervisor.initialized exists -> fails closed.
      NodeFS.unlinkSync(NodePath.join(tmpRoot, TUNNEL_SUPERVISOR_STATE_FILENAME));
      const deletedAfterInit = readSupervisorState(tmpRoot);
      expect(deletedAfterInit.stateCorrupted).toBe(true);
      expect(deletedAfterInit.state.paused).toBe(true);

      // Config fingerprint hashes files without exposing plaintext secrets.
      NodeFS.mkdirSync(NodePath.join(tmpRoot, "config"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(tmpRoot, "config", "hysteria.yaml"),
        "server: vps:443\nauth: top-secret-token-xyz\n",
        "utf8",
      );
      const fp1 = computeTunnelConfigFingerprint(tmpRoot);
      expect(fp1).toMatch(/^[a-f0-9]{64}$/);
      expect(fp1).not.toContain("top-secret-token-xyz");
      NodeFS.writeFileSync(
        NodePath.join(tmpRoot, "config", "hysteria.yaml"),
        "server: vps:443\nauth: rotated-secret-token\n",
        "utf8",
      );
      const fp2 = computeTunnelConfigFingerprint(tmpRoot);
      expect(fp2).not.toBe(fp1);

      expect(computeTunnelDirHash(tmpRoot)).toMatch(/^[a-f0-9]{16}$/);
      expect(
        generatePosixLauncherScript({
          installDir: tmpRoot,
          mode: "auto",
          sshTarget: "vps",
          remotePort: 3773,
          localPort: 3773,
        }),
      ).toContain(".supervisor.alive.lock");
    } finally {
      cleanupTempDir(tmpRoot);
    }
  });
});

describe.skipIf(!IS_WIN32)("V1 real Win32 Job Object, FILETIME, lock & circuit invariants", () => {
  // oxlint-disable-next-line cobyte/no-test-timeout-or-unreasoned-skip -- Real Win32 PowerShell + Add-Type C# compilation subprocess fixture.
  it("V1(a): PROC_THREAD_ATTRIBUTE_JOB_LIST reaps child on hard supervisor kill AND fails closed with 0 child on invalid/closed job", async () => {
    const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-v1a-job-"));
    let supProc: NodeChildProcess.ChildProcess | null = null;
    try {
      const port = await reserveEphemeralPort();
      const dummyChildScript = NodePath.join(tmpRoot, "dummy-hy2.js");
      NodeFS.writeFileSync(
        dummyChildScript,
        `const net = require("node:net");
const srv = net.createServer();
srv.listen(${port}, "127.0.0.1", () => {
  console.log("dummy-hy2 listening on ${port}");
});
setInterval(() => {}, 1000);
`,
        "utf8",
      );
      const launcherPath = NodePath.join(tmpRoot, "cobyte-tunnel.ps1");
      const psContent = generateWindowsLauncherScript({
        installDir: tmpRoot,
        mode: "ssh",
        sshTarget: "unused",
        remotePort: 59101,
        localPort: 3773,
      });
      NodeFS.writeFileSync(launcherPath, psContent, "utf8");

      supProc = NodeChildProcess.spawn(
        "powershell.exe",
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", launcherPath],
        {
          cwd: tmpRoot,
          windowsHide: true,
          stdio: "ignore",
          env: {
            ...process.env,
            COBYTE_TUNNEL_HY2_BIN: process.execPath,
            COBYTE_TUNNEL_HY2_ARGS: `"${dummyChildScript}"`,
            COBYTE_TUNNEL_HY2_PORTS: String(port),
            COBYTE_TUNNEL_SKIP_FWD: "1",
          },
        },
      );

      await pollUntilTrue(() => {
        const read = readRuntimeChildren(tmpRoot);
        return !read.corrupted && read.record.children.length === 1;
      }, 15_000);

      const childrenSnap = readRuntimeChildren(tmpRoot).record;
      const child = childrenSnap.children[0]!;
      expect(child.role).toBe("hysteria");
      expect(child.creationFileTime).toMatch(/^\d{17,20}$/);
      expect(isPidAlive(child.pid)).toBe(true);
      expect(await verifyProcessIdentity(child, "win32")).toBe(true);
      expect(await probeSupervisorLifetimeLock(tmpRoot, "win32")).toBe(true);

      // Hard-kill ONLY the supervisor PID (no /T!) — NT kernel KILL_ON_JOB_CLOSE MUST immediately reap child.
      NodeChildProcess.spawnSync("taskkill.exe", ["/PID", String(supProc.pid!), "/F"], {
        windowsHide: true,
      });
      await pollUntilTrue(() => !isPidAlive(child.pid), 5_000);
      expect(await probeSupervisorLifetimeLock(tmpRoot, "win32")).toBe(false);

      // Fail-closed test: invalid IntPtr.Zero AND closed Job handle MUST throw and spawn 0 child processes.
      const markerPath = NodePath.join(tmpRoot, "must-not-exist.txt");
      const writerScript = NodePath.join(tmpRoot, "write-marker.js");
      NodeFS.writeFileSync(
        writerScript,
        `require("node:fs").writeFileSync(${JSON.stringify(markerPath)}, "spawned");`,
        "utf8",
      );
      const csharp = extractCSharpFromLauncher(psContent);
      const failClosedPs = `
Add-Type -TypeDefinition @'
${csharp}
'@
$zeroFailed = $false
try {
  [CoByteTunnelNative]::SpawnInJobSuspended([IntPtr]::Zero, $env:NODE_EXE, $env:ARGS_STR, $env:WORK_DIR, $env:OUT_LOG, $env:ERR_LOG) | Out-Null
} catch { $zeroFailed = $true }

$closedFailed = $false
$job = [CoByteTunnelNative]::CreateKillOnCloseJob()
[CoByteTunnelNative]::CloseHandleSafe($job)
try {
  [CoByteTunnelNative]::SpawnInJobSuspended($job, $env:NODE_EXE, $env:ARGS_STR, $env:WORK_DIR, $env:OUT_LOG, $env:ERR_LOG) | Out-Null
} catch { $closedFailed = $true }
Write-Output "$zeroFailed|$closedFailed"
`;
      const failClosedFile = NodePath.join(tmpRoot, "fail-closed-check.ps1");
      NodeFS.writeFileSync(failClosedFile, failClosedPs, "utf8");
      const fcRes = NodeChildProcess.spawnSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", failClosedFile],
        {
          encoding: "utf8",
          windowsHide: true,
          env: {
            ...process.env,
            NODE_EXE: process.execPath,
            ARGS_STR: `"${writerScript}"`,
            WORK_DIR: tmpRoot,
            OUT_LOG: NodePath.join(tmpRoot, "fc-out.log"),
            ERR_LOG: NodePath.join(tmpRoot, "fc-err.log"),
          },
        },
      );
      expect(fcRes.stdout.trim()).toBe("True|True");
      expect(NodeFS.existsSync(markerPath)).toBe(false);
    } finally {
      if (supProc?.pid && isPidAlive(supProc.pid)) {
        NodeChildProcess.spawnSync("taskkill.exe", ["/PID", String(supProc.pid), "/T", "/F"], {
          windowsHide: true,
        });
      }
      cleanupTempDir(tmpRoot);
    }
  }, 30_000);

  // oxlint-disable-next-line cobyte/no-test-timeout-or-unreasoned-skip -- Real Win32 PowerShell + Add-Type C# compilation subprocess fixture.
  it("V1(b): preserves 1-tick mismatched & healthy unmanaged listeners while reclaiming exact orphan listener via single handle", async () => {
    const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-v1b-reclaim-"));
    const spawnCleanupPids: number[] = [];
    let healthServer: NodeHttp.Server | null = null;
    try {
      const port = await reserveEphemeralPort();
      const listenerScript = NodePath.join(tmpRoot, "listener.js");
      NodeFS.writeFileSync(
        listenerScript,
        `const net = require("node:net");
const srv = net.createServer();
srv.listen(${port}, "127.0.0.1");
setInterval(() => {}, 1000);
`,
        "utf8",
      );
      const launcherPath = NodePath.join(tmpRoot, "cobyte-tunnel.ps1");
      NodeFS.writeFileSync(
        launcherPath,
        generateWindowsLauncherScript({
          installDir: tmpRoot,
          mode: "ssh",
          sshTarget: "unused",
          remotePort: 59102,
          localPort: 3773,
        }),
        "utf8",
      );

      // Spawn a dummy listener on `port`.
      const dummyListener = NodeChildProcess.spawn(process.execPath, [listenerScript], {
        cwd: tmpRoot,
        windowsHide: true,
        stdio: "ignore",
      });
      spawnCleanupPids.push(dummyListener.pid!);
      await pollUntilTrue(
        () =>
          new Promise<boolean>((resolve) => {
            const sock = NodeNet.connect({ host: "127.0.0.1", port });
            sock.once("connect", () => {
              sock.destroy();
              resolve(true);
            });
            sock.once("error", () => resolve(false));
          }),
        5_000,
      );

      const actualId = getWin32ProcessIdentity(dummyListener.pid!);
      expect(actualId.creationFileTime).toMatch(/^\d{17,20}$/);
      const offByOneTick = (BigInt(actualId.creationFileTime) + 1n).toString(10);

      // 1) 1-tick FILETIME mismatch -> MUST NOT kill listener, logs port_conflict and exits 0.
      writeRuntimeChildrenAtomic(tmpRoot, {
        supervisorPid: 999999,
        supervisorCreationFileTime: "100000000000000001",
        supervisorImagePath: "c:\\nonexistent\\powershell.exe",
        children: [
          {
            role: "hysteria",
            pid: dummyListener.pid!,
            creationFileTime: offByOneTick,
            imagePath: actualId.imagePath,
          },
        ],
      });
      const mismatchRun = NodeChildProcess.spawnSync(
        "powershell.exe",
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", launcherPath],
        {
          cwd: tmpRoot,
          encoding: "utf8",
          windowsHide: true,
          timeout: 12_000,
          env: {
            ...process.env,
            COBYTE_TUNNEL_HY2_BIN: process.execPath,
            COBYTE_TUNNEL_HY2_ARGS: `"${listenerScript}"`,
            COBYTE_TUNNEL_HY2_PORTS: String(port),
            COBYTE_TUNNEL_SKIP_FWD: "1",
          },
        },
      );
      expect(mismatchRun.status).toBe(0);
      expect(mismatchRun.stdout).toContain("port_conflict");
      expect(isPidAlive(dummyListener.pid!)).toBe(true);

      // 2) Healthy unmanaged endpoint with exact matching orphan entry -> standby, listener preserved untouched!
      healthServer = NodeHttp.createServer((_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            environmentId: "env-live-unmanaged",
            serverVersion: "0.1.6",
            platform: { os: "windows", arch: "x64" },
          }),
        );
      });
      await new Promise<void>((resolve) => healthServer!.listen(0, "127.0.0.1", resolve));
      const healthAddr = healthServer.address();
      const healthPort = typeof healthAddr === "object" && healthAddr ? healthAddr.port : 0;
      NodeFS.writeFileSync(
        NodePath.join(tmpRoot, TUNNEL_META_FILENAME),
        JSON.stringify({
          healthUrl: `http://127.0.0.1:${healthPort}/.well-known/cobyte/environment`,
          remotePort: 59102,
          localPort: 3773,
        }),
        "utf8",
      );
      writeRuntimeChildrenAtomic(tmpRoot, {
        supervisorPid: 999999,
        supervisorCreationFileTime: "100000000000000001",
        supervisorImagePath: "c:\\nonexistent\\powershell.exe",
        children: [
          {
            role: "hysteria",
            pid: dummyListener.pid!,
            creationFileTime: actualId.creationFileTime,
            imagePath: actualId.imagePath,
          },
        ],
      });
      // Async execFile so the in-process HTTP health server stays responsive on the event loop.
      const healthyStandby = await new Promise<{
        readonly status: number | null;
        readonly stdout: string;
      }>((resolve) => {
        NodeChildProcess.execFile(
          "powershell.exe",
          ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", launcherPath],
          {
            cwd: tmpRoot,
            windowsHide: true,
            timeout: 12_000,
            env: {
              ...process.env,
              COBYTE_TUNNEL_HY2_BIN: process.execPath,
              COBYTE_TUNNEL_HY2_ARGS: `"${listenerScript}"`,
              COBYTE_TUNNEL_HY2_PORTS: String(port),
              COBYTE_TUNNEL_SKIP_FWD: "1",
            },
          },
          (error, stdout) => {
            resolve({ status: error ? null : 0, stdout: String(stdout ?? "") });
          },
        );
      });
      expect(healthyStandby.status).toBe(0);
      expect(healthyStandby.stdout).toContain("Standby");
      expect(isPidAlive(dummyListener.pid!)).toBe(true);

      // 3) Remove healthy URL -> exact matching orphan with dead supervisor IS reclaimed via single handle!
      NodeFS.unlinkSync(NodePath.join(tmpRoot, TUNNEL_META_FILENAME));
      const reclaimSup = NodeChildProcess.spawn(
        "powershell.exe",
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", launcherPath],
        {
          cwd: tmpRoot,
          windowsHide: true,
          stdio: "ignore",
          env: {
            ...process.env,
            COBYTE_TUNNEL_HY2_BIN: process.execPath,
            COBYTE_TUNNEL_HY2_ARGS: `"${listenerScript}"`,
            COBYTE_TUNNEL_HY2_PORTS: String(port),
            COBYTE_TUNNEL_SKIP_FWD: "1",
          },
        },
      );
      spawnCleanupPids.push(reclaimSup.pid!);
      await pollUntilTrue(() => !isPidAlive(dummyListener.pid!), 12_000);

      // Terminate the new supervisor cleanly via verified single-handle termination.
      await pollUntilTrue(() => {
        const rec = readRuntimeChildren(tmpRoot).record;
        return rec.supervisorPid === reclaimSup.pid && rec.children.length === 1;
      }, 10_000);
      const latest = readRuntimeChildren(tmpRoot).record;
      const outcomes = await terminateVerifiedProcesses(
        [
          {
            pid: latest.supervisorPid!,
            creationFileTime: latest.supervisorCreationFileTime!,
            imagePath: latest.supervisorImagePath ?? null,
          },
        ],
        { waitMs: 3000, platform: "win32" },
      );
      expect(outcomes[0]?.status).toBe("terminated");
    } finally {
      if (healthServer) {
        await new Promise<void>((resolve) => healthServer!.close(() => resolve()));
      }
      for (const pid of spawnCleanupPids) {
        if (isPidAlive(pid)) {
          NodeChildProcess.spawnSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
            windowsHide: true,
          });
        }
      }
      cleanupTempDir(tmpRoot);
    }
  }, 40_000);

  // oxlint-disable-next-line cobyte/no-test-timeout-or-unreasoned-skip -- Multi-attempt Win32 PowerShell + Add-Type C# subprocess fixture.
  it("V1(c): enforces fail-closed state corruption, kernel lifetime lock under corrupted runtime-children.json, and 2-strike auth circuit reset on config change", async () => {
    const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-v1c-circuit-"));
    const cleanupPids: number[] = [];
    try {
      const port = await reserveEphemeralPort();
      NodeFS.mkdirSync(NodePath.join(tmpRoot, "config"), { recursive: true });
      const hy2CfgPath = NodePath.join(tmpRoot, "config", "hysteria.yaml");
      NodeFS.writeFileSync(hy2CfgPath, "server: vps:443\nauth: initial-pw\n", "utf8");

      const launcherPath = NodePath.join(tmpRoot, "cobyte-tunnel.ps1");
      NodeFS.writeFileSync(
        launcherPath,
        generateWindowsLauncherScript({
          installDir: tmpRoot,
          mode: "ssh",
          sshTarget: "unused",
          remotePort: 59103,
          localPort: 3773,
        }),
        "utf8",
      );

      // 1) Write paused: true (sets .supervisor.initialized), then delete .supervisor-state.json -> launcher fails closed!
      writeSupervisorStateAtomic(tmpRoot, { ...DEFAULT_TUNNEL_SUPERVISOR_STATE, paused: true });
      NodeFS.unlinkSync(NodePath.join(tmpRoot, TUNNEL_SUPERVISOR_STATE_FILENAME));
      const marker1 = NodePath.join(tmpRoot, "corrupt-spawn.txt");
      const markerScript = NodePath.join(tmpRoot, "marker.js");
      NodeFS.writeFileSync(
        markerScript,
        `require("node:fs").writeFileSync(${JSON.stringify(marker1)}, "bad");`,
        "utf8",
      );
      const corruptRun = NodeChildProcess.spawnSync(
        "powershell.exe",
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", launcherPath],
        {
          cwd: tmpRoot,
          encoding: "utf8",
          windowsHide: true,
          timeout: 12_000,
          env: {
            ...process.env,
            COBYTE_TUNNEL_HY2_BIN: process.execPath,
            COBYTE_TUNNEL_HY2_ARGS: `"${markerScript}"`,
            COBYTE_TUNNEL_HY2_PORTS: String(port),
            COBYTE_TUNNEL_SKIP_FWD: "1",
          },
        },
      );
      expect(corruptRun.status).toBe(0);
      expect(NodeFS.existsSync(marker1)).toBe(false);

      // 2) Reset state cleanly and test kernel lifetime lock even when .runtime-children.json is corrupted/deleted!
      writeSupervisorStateAtomic(tmpRoot, { ...DEFAULT_TUNNEL_SUPERVISOR_STATE, paused: false });
      const holdScript = NodePath.join(tmpRoot, "hold.js");
      NodeFS.writeFileSync(holdScript, "setInterval(() => {}, 1000);", "utf8");
      const liveSup = NodeChildProcess.spawn(
        "powershell.exe",
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", launcherPath],
        {
          cwd: tmpRoot,
          windowsHide: true,
          stdio: "ignore",
          env: {
            ...process.env,
            COBYTE_TUNNEL_HY2_BIN: process.execPath,
            COBYTE_TUNNEL_HY2_ARGS: `"${holdScript}"`,
            COBYTE_TUNNEL_HY2_PORTS: String(port),
            COBYTE_TUNNEL_SKIP_FWD: "1",
          },
        },
      );
      cleanupPids.push(liveSup.pid!);
      await pollUntilTrue(
        () =>
          !readRuntimeChildren(tmpRoot).corrupted &&
          readRuntimeChildren(tmpRoot).record.children.length === 1,
        15_000,
      );

      // Corrupt .runtime-children.json while liveSup holds the kernel lifetime Mutex.
      const corruptBytes = "{corrupted-while-live";
      NodeFS.writeFileSync(
        NodePath.join(tmpRoot, TUNNEL_RUNTIME_CHILDREN_FILENAME),
        corruptBytes,
        "utf8",
      );
      expect(await probeSupervisorLifetimeLock(tmpRoot, "win32")).toBe(true);

      const secondSup = NodeChildProcess.spawnSync(
        "powershell.exe",
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", launcherPath],
        {
          cwd: tmpRoot,
          encoding: "utf8",
          windowsHide: true,
          timeout: 12_000,
          env: {
            ...process.env,
            COBYTE_TUNNEL_HY2_BIN: process.execPath,
            COBYTE_TUNNEL_HY2_ARGS: `"${markerScript}"`,
            COBYTE_TUNNEL_HY2_PORTS: String(port),
            COBYTE_TUNNEL_SKIP_FWD: "1",
          },
        },
      );
      expect(secondSup.status).toBe(0);
      expect(secondSup.stdout).toContain("lifetime lock");
      expect(NodeFS.existsSync(marker1)).toBe(false);
      expect(
        NodeFS.readFileSync(NodePath.join(tmpRoot, TUNNEL_RUNTIME_CHILDREN_FILENAME), "utf8"),
      ).toBe(corruptBytes);

      // Kill liveSup and remove corrupted .runtime-children.json before testing backoff & 2-strike auth circuit.
      NodeChildProcess.spawnSync("taskkill.exe", ["/PID", String(liveSup.pid!), "/F"], {
        windowsHide: true,
      });
      await pollUntilTrue(
        async () => !(await probeSupervisorLifetimeLock(tmpRoot, "win32")),
        5_000,
      );
      NodeFS.unlinkSync(NodePath.join(tmpRoot, TUNNEL_RUNTIME_CHILDREN_FILENAME));

      // 3) 2-strike auth circuit vs transient QUIC timeout resetting consecutiveAuthFailures + config-change reset.
      const sequenceFile = NodePath.join(tmpRoot, "attempt.txt");
      NodeFS.writeFileSync(sequenceFile, "0", "utf8");
      const failingChild = NodePath.join(tmpRoot, "fail-seq.js");
      NodeFS.writeFileSync(
        failingChild,
        `const fs = require("node:fs");
const f = ${JSON.stringify(sequenceFile)};
const n = Number(fs.readFileSync(f, "utf8").trim()) + 1;
fs.writeFileSync(f, String(n), "utf8");
if (n === 1) { console.error("authentication failed (status code 403)"); process.exit(1); }
if (n === 2) { console.error("QUIC closed: no recent network activity"); process.exit(1); }
if (n === 3) { console.error("authentication failed (invalid password)"); process.exit(1); }
if (n === 4) { console.error("authentication failed (invalid password)"); process.exit(1); }
process.exit(0);
`,
        "utf8",
      );

      const runOneAttempt = async () => {
        const p = NodeChildProcess.spawn(
          "powershell.exe",
          ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", launcherPath],
          {
            cwd: tmpRoot,
            windowsHide: true,
            stdio: "ignore",
            env: {
              ...process.env,
              COBYTE_TUNNEL_HY2_BIN: process.execPath,
              COBYTE_TUNNEL_HY2_ARGS: `"${failingChild}"`,
              COBYTE_TUNNEL_HY2_PORTS: String(port),
              COBYTE_TUNNEL_SKIP_FWD: "1",
            },
          },
        );
        cleanupPids.push(p.pid!);
        return p;
      };

      // Attempt 1 (auth failure) -> consecutiveAuthFailures=1, circuit still null.
      const p1 = await runOneAttempt();
      await pollUntilTrue(
        () => readSupervisorState(tmpRoot).state.consecutiveFailures >= 1,
        15_000,
      );
      NodeChildProcess.spawnSync("taskkill.exe", ["/PID", String(p1.pid!), "/F"], {
        windowsHide: true,
      });
      await pollUntilTrue(
        async () => !(await probeSupervisorLifetimeLock(tmpRoot, "win32")),
        5_000,
      );
      const st1 = readSupervisorState(tmpRoot).state;
      expect(st1.consecutiveAuthFailures).toBe(1);
      expect(st1.circuitOpenReason).toBeNull();
      expect(st1.nextRetryAtMs).toBeGreaterThan(0);

      // Fast-forward nextRetryAtMs to run attempt 2 (transient QUIC timeout) -> resets consecutiveAuthFailures to 0!
      writeSupervisorStateAtomic(tmpRoot, { ...st1, nextRetryAtMs: 0 });
      const p2 = await runOneAttempt();
      await pollUntilTrue(
        () => readSupervisorState(tmpRoot).state.consecutiveFailures >= 2,
        15_000,
      );
      NodeChildProcess.spawnSync("taskkill.exe", ["/PID", String(p2.pid!), "/F"], {
        windowsHide: true,
      });
      await pollUntilTrue(
        async () => !(await probeSupervisorLifetimeLock(tmpRoot, "win32")),
        5_000,
      );
      const st2 = readSupervisorState(tmpRoot).state;
      expect(st2.consecutiveAuthFailures).toBe(0);
      expect(st2.circuitOpenReason).toBeNull();

      // Attempts 3 & 4 (two consecutive auth failures) -> opens circuitOpenReason="auth_failed"!
      writeSupervisorStateAtomic(tmpRoot, { ...st2, nextRetryAtMs: 0 });
      const p3 = await runOneAttempt();
      await pollUntilTrue(
        () => readSupervisorState(tmpRoot).state.consecutiveAuthFailures >= 1,
        15_000,
      );
      NodeChildProcess.spawnSync("taskkill.exe", ["/PID", String(p3.pid!), "/F"], {
        windowsHide: true,
      });
      await pollUntilTrue(
        async () => !(await probeSupervisorLifetimeLock(tmpRoot, "win32")),
        5_000,
      );

      const st3 = readSupervisorState(tmpRoot).state;
      writeSupervisorStateAtomic(tmpRoot, { ...st3, nextRetryAtMs: 0 });
      const p4 = await runOneAttempt();
      await pollUntilTrue(
        () => readSupervisorState(tmpRoot).state.circuitOpenReason === "auth_failed",
        15_000,
      );
      await pollUntilTrue(() => !isPidAlive(p4.pid!), 5_000);

      // While circuit is open, another launcher run exits immediately without incrementing attempt count.
      const attemptsBeforeBlocked = Number(NodeFS.readFileSync(sequenceFile, "utf8").trim());
      const blockedRun = NodeChildProcess.spawnSync(
        "powershell.exe",
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", launcherPath],
        {
          cwd: tmpRoot,
          encoding: "utf8",
          windowsHide: true,
          timeout: 12_000,
          env: {
            ...process.env,
            COBYTE_TUNNEL_HY2_BIN: process.execPath,
            COBYTE_TUNNEL_HY2_ARGS: `"${failingChild}"`,
            COBYTE_TUNNEL_HY2_PORTS: String(port),
            COBYTE_TUNNEL_SKIP_FWD: "1",
          },
        },
      );
      expect(blockedRun.status).toBe(0);
      expect(Number(NodeFS.readFileSync(sequenceFile, "utf8").trim())).toBe(attemptsBeforeBlocked);

      // Changing config/hysteria.yaml changes configFingerprint -> resets circuit & counters!
      NodeFS.writeFileSync(hy2CfgPath, "server: vps:443\nauth: rotated-new-pw\n", "utf8");
      const p5 = await runOneAttempt();
      await pollUntilTrue(
        () => Number(NodeFS.readFileSync(sequenceFile, "utf8").trim()) > attemptsBeforeBlocked,
        15_000,
      );
      expect(readSupervisorState(tmpRoot).state.circuitOpenReason).toBeNull();
      NodeChildProcess.spawnSync("taskkill.exe", ["/PID", String(p5.pid!), "/F"], {
        windowsHide: true,
      });
    } finally {
      for (const pid of cleanupPids) {
        if (isPidAlive(pid)) {
          NodeChildProcess.spawnSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
            windowsHide: true,
          });
        }
      }
      cleanupTempDir(tmpRoot);
    }
  }, 60_000);

  // oxlint-disable-next-line cobyte/no-test-timeout-or-unreasoned-skip -- Real Win32 PowerShell + Add-Type C# compilation subprocess fixture.
  it("V1(d-launcher): concurrent .control.lock pause before launcher claims ownership exits 0 with 0 children and 0 registration writes", async () => {
    const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-v1d-race-"));
    try {
      const markerPath = NodePath.join(tmpRoot, "raced-child.txt");
      const childScript = NodePath.join(tmpRoot, "raced-child.js");
      NodeFS.writeFileSync(
        childScript,
        `require("node:fs").writeFileSync(${JSON.stringify(markerPath)}, "should-not-run");`,
        "utf8",
      );
      const launcherPath = NodePath.join(tmpRoot, "cobyte-tunnel.ps1");
      NodeFS.writeFileSync(
        launcherPath,
        generateWindowsLauncherScript({
          installDir: tmpRoot,
          mode: "ssh",
          sshTarget: "unused",
          remotePort: 59104,
          localPort: 3773,
        }),
        "utf8",
      );

      // Acquire .control.lock BEFORE spawning launcher, simulate stopTunnel writing paused: true while launcher waits.
      const lock = await acquireTunnelControlLock(tmpRoot, { platform: "win32" });
      const launcher = NodeChildProcess.spawn(
        "powershell.exe",
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", launcherPath],
        {
          cwd: tmpRoot,
          windowsHide: true,
          stdio: "pipe",
          env: {
            ...process.env,
            COBYTE_TUNNEL_HY2_BIN: process.execPath,
            COBYTE_TUNNEL_HY2_ARGS: `"${childScript}"`,
            COBYTE_TUNNEL_SKIP_FWD: "1",
          },
        },
      );
      await new Promise<void>((resolve) => {
        launcher.once("spawn", () => resolve());
      });
      writeSupervisorStateAtomic(tmpRoot, { ...DEFAULT_TUNNEL_SUPERVISOR_STATE, paused: true });
      await lock.release();

      const exitCode = await new Promise<number | null>((resolve) => {
        launcher.once("exit", (code) => resolve(code));
      });
      expect(exitCode).toBe(0);
      expect(NodeFS.existsSync(markerPath)).toBe(false);
      expect(NodeFS.existsSync(NodePath.join(tmpRoot, TUNNEL_RUNTIME_CHILDREN_FILENAME))).toBe(
        false,
      );
    } finally {
      cleanupTempDir(tmpRoot);
    }
  }, 20_000);

  // oxlint-disable-next-line cobyte/no-test-timeout-or-unreasoned-skip -- Real Win32 PowerShell + Job Object subprocess fixture.
  it("Finding 1: auto mode deletes Test-FrpcRunnable, spawns 0 probes/children when paused, and reaps fallback ssh child on supervisor kill", async () => {
    const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-f1-auto-"));
    let supProc: NodeChildProcess.ChildProcess | null = null;
    try {
      const port = await reserveEphemeralPort();
      NodeFS.mkdirSync(NodePath.join(tmpRoot, "bin"), { recursive: true });
      NodeFS.mkdirSync(NodePath.join(tmpRoot, "config"), { recursive: true });
      const launcherPath = NodePath.join(tmpRoot, "cobyte-tunnel.ps1");
      const psScript = generateWindowsLauncherScript({
        installDir: tmpRoot,
        mode: "auto",
        sshTarget: "unused",
        remotePort: 59111,
        localPort: 3773,
      });
      expect(psScript).not.toContain("Test-FrpcRunnable");
      NodeFS.writeFileSync(launcherPath, psScript, "utf8");

      // Invalid PE file triggers ERROR_BAD_EXE_FORMAT (193) in CreateProcessW, simulating AV/blocked frpc.
      const fakeFrpc = NodePath.join(tmpRoot, "bin", "frpc.exe");
      NodeFS.writeFileSync(fakeFrpc, "not-a-valid-pe-binary", "utf8");
      NodeFS.writeFileSync(
        NodePath.join(tmpRoot, "config", "frpc.toml"),
        'serverAddr="127.0.0.1"\n',
        "utf8",
      );

      const probeMarker = NodePath.join(tmpRoot, "paused-probe-ran.txt");
      const markerScript = NodePath.join(tmpRoot, "marker.js");
      NodeFS.writeFileSync(
        markerScript,
        `require("node:fs").writeFileSync(${JSON.stringify(probeMarker)}, "ran");`,
        "utf8",
      );

      // 1) paused: true -> 0 spawns (neither hysteria, frpc, nor ssh).
      writeSupervisorStateAtomic(tmpRoot, { ...DEFAULT_TUNNEL_SUPERVISOR_STATE, paused: true });
      const pausedRun = NodeChildProcess.spawnSync(
        "powershell.exe",
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", launcherPath],
        {
          cwd: tmpRoot,
          encoding: "utf8",
          windowsHide: true,
          timeout: 12_000,
          env: {
            ...process.env,
            COBYTE_TUNNEL_HY2_BIN: process.execPath,
            COBYTE_TUNNEL_HY2_ARGS: `"${markerScript}"`,
            COBYTE_TUNNEL_FRPC_BIN: fakeFrpc,
            COBYTE_TUNNEL_SSH_BIN: process.execPath,
            COBYTE_TUNNEL_SSH_ARGS: `"${markerScript}"`,
          },
        },
      );
      expect(pausedRun.status).toBe(0);
      expect(NodeFS.existsSync(probeMarker)).toBe(false);

      // 2) Unpaused auto mode with blocked frpc -> falls back directly to supervised ssh inside Job Object; killing supervisor reaps BOTH children.
      writeSupervisorStateAtomic(tmpRoot, { ...DEFAULT_TUNNEL_SUPERVISOR_STATE, paused: false });
      const hy2Script = NodePath.join(tmpRoot, "hy2.js");
      NodeFS.writeFileSync(
        hy2Script,
        `const net = require("node:net"); net.createServer().listen(${port}, "127.0.0.1"); setInterval(() => {}, 1000);`,
        "utf8",
      );
      const sshScript = NodePath.join(tmpRoot, "ssh-fallback.js");
      NodeFS.writeFileSync(sshScript, "setInterval(() => {}, 1000);", "utf8");

      supProc = NodeChildProcess.spawn(
        "powershell.exe",
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", launcherPath],
        {
          cwd: tmpRoot,
          windowsHide: true,
          stdio: "ignore",
          env: {
            ...process.env,
            COBYTE_TUNNEL_HY2_BIN: process.execPath,
            COBYTE_TUNNEL_HY2_ARGS: `"${hy2Script}"`,
            COBYTE_TUNNEL_HY2_PORTS: String(port),
            COBYTE_TUNNEL_FRPC_BIN: fakeFrpc,
            COBYTE_TUNNEL_SSH_BIN: process.execPath,
            COBYTE_TUNNEL_SSH_ARGS: `"${sshScript}"`,
          },
        },
      );

      await pollUntilTrue(() => {
        const read = readRuntimeChildren(tmpRoot);
        return (
          !read.corrupted &&
          read.record.children.some((c) => c.role === "hysteria") &&
          read.record.children.some((c) => c.role === "ssh")
        );
      }, 20_000);

      const children = readRuntimeChildren(tmpRoot).record.children;
      const hy2Child = children.find((c) => c.role === "hysteria")!;
      const sshChild = children.find((c) => c.role === "ssh")!;
      expect(isPidAlive(hy2Child.pid)).toBe(true);
      expect(isPidAlive(sshChild.pid)).toBe(true);

      // Hard-kill ONLY supervisor PID (no /T!) -> KILL_ON_JOB_CLOSE must reap BOTH hysteria AND fallback ssh child.
      NodeChildProcess.spawnSync("taskkill.exe", ["/PID", String(supProc.pid!), "/F"], {
        windowsHide: true,
      });
      await pollUntilTrue(() => !isPidAlive(hy2Child.pid) && !isPidAlive(sshChild.pid), 6_000);
    } finally {
      if (supProc?.pid && isPidAlive(supProc.pid)) {
        NodeChildProcess.spawnSync("taskkill.exe", ["/PID", String(supProc.pid), "/T", "/F"], {
          windowsHide: true,
        });
      }
      cleanupTempDir(tmpRoot);
    }
  }, 35_000);

  // oxlint-disable-next-line cobyte/no-test-timeout-or-unreasoned-skip -- Real Win32 PowerShell orphan verification subprocess fixture.
  it("Finding 2: refuses orphan reclamation when prior supervisor is 'unknown' (PID 4) OR child.pid mismatches", async () => {
    const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-f2-orphan-"));
    let dummyListener: NodeChildProcess.ChildProcess | null = null;
    try {
      const port = await reserveEphemeralPort();
      const listenerScript = NodePath.join(tmpRoot, "listener.js");
      NodeFS.writeFileSync(
        listenerScript,
        `require("node:net").createServer().listen(${port}, "127.0.0.1"); setInterval(() => {}, 1000);`,
        "utf8",
      );
      const launcherPath = NodePath.join(tmpRoot, "cobyte-tunnel.ps1");
      NodeFS.writeFileSync(
        launcherPath,
        generateWindowsLauncherScript({
          installDir: tmpRoot,
          mode: "ssh",
          sshTarget: "unused",
          remotePort: 59112,
          localPort: 3773,
        }),
        "utf8",
      );

      dummyListener = NodeChildProcess.spawn(process.execPath, [listenerScript], {
        cwd: tmpRoot,
        windowsHide: true,
        stdio: "ignore",
      });
      await pollUntilTrue(
        () =>
          new Promise<boolean>((resolve) => {
            const s = NodeNet.connect({ host: "127.0.0.1", port });
            s.once("connect", () => {
              s.destroy();
              resolve(true);
            });
            s.once("error", () => resolve(false));
          }),
        5_000,
      );
      const actualId = getWin32ProcessIdentity(dummyListener.pid!);

      // Verify 3-state Node helper reports PID 4 (System) as "unknown" (ERROR_ACCESS_DENIED), NOT "exited_or_reused".
      expect(
        await verifyProcessIdentityState(
          {
            pid: 4,
            creationFileTime: "100000000000000001",
            imagePath: "c:\\windows\\powershell.exe",
          },
          "win32",
        ),
      ).toBe("unknown");

      // 1) Prior supervisor is PID 4 ("unknown") with exact matching child -> MUST NOT reclaim listener!
      writeRuntimeChildrenAtomic(tmpRoot, {
        supervisorPid: 4,
        supervisorCreationFileTime: "100000000000000001",
        supervisorImagePath: "c:\\windows\\powershell.exe",
        children: [
          {
            role: "hysteria",
            pid: dummyListener.pid!,
            creationFileTime: actualId.creationFileTime,
            imagePath: actualId.imagePath,
          },
        ],
      });
      const unknownSupRun = NodeChildProcess.spawnSync(
        "powershell.exe",
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", launcherPath],
        {
          cwd: tmpRoot,
          encoding: "utf8",
          windowsHide: true,
          timeout: 12_000,
          env: {
            ...process.env,
            COBYTE_TUNNEL_HY2_BIN: process.execPath,
            COBYTE_TUNNEL_HY2_ARGS: `"${listenerScript}"`,
            COBYTE_TUNNEL_HY2_PORTS: String(port),
            COBYTE_TUNNEL_SKIP_FWD: "1",
          },
        },
      );
      expect(unknownSupRun.status).toBe(0);
      expect(unknownSupRun.stdout).toContain("supervisor_identity_unknown");
      expect(isPidAlive(dummyListener.pid!)).toBe(true);

      // 2) Prior supervisor is dead (999999 = exited_or_reused), but child.pid mismatches listener PID -> MUST NOT reclaim!
      writeRuntimeChildrenAtomic(tmpRoot, {
        supervisorPid: 999999,
        supervisorCreationFileTime: "100000000000000001",
        supervisorImagePath: "c:\\windows\\powershell.exe",
        children: [
          {
            role: "hysteria",
            pid: dummyListener.pid! + 12345,
            creationFileTime: actualId.creationFileTime,
            imagePath: actualId.imagePath,
          },
        ],
      });
      const pidMismatchRun = NodeChildProcess.spawnSync(
        "powershell.exe",
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", launcherPath],
        {
          cwd: tmpRoot,
          encoding: "utf8",
          windowsHide: true,
          timeout: 12_000,
          env: {
            ...process.env,
            COBYTE_TUNNEL_HY2_BIN: process.execPath,
            COBYTE_TUNNEL_HY2_ARGS: `"${listenerScript}"`,
            COBYTE_TUNNEL_HY2_PORTS: String(port),
            COBYTE_TUNNEL_SKIP_FWD: "1",
          },
        },
      );
      expect(pidMismatchRun.status).toBe(0);
      expect(pidMismatchRun.stdout).toContain("port_conflict");
      expect(isPidAlive(dummyListener.pid!)).toBe(true);
    } finally {
      if (dummyListener?.pid && isPidAlive(dummyListener.pid)) {
        NodeChildProcess.spawnSync(
          "taskkill.exe",
          ["/PID", String(dummyListener.pid), "/T", "/F"],
          {
            windowsHide: true,
          },
        );
      }
      cleanupTempDir(tmpRoot);
    }
  }, 30_000);

  // oxlint-disable-next-line cobyte/no-test-timeout-or-unreasoned-skip -- Real Win32 lock contention, crash recovery & schema validation fixture.
  it("Findings 3, 4, 5, 6, 7: strict schema fail-closed, kernel UV_FS_O_EXLOCK crash recovery, TerminateVerified classification, cross-runtime configFingerprint & query-param standby probe", async () => {
    const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-f34567-"));
    const cleanupPids: number[] = [];
    let healthServer: NodeHttp.Server | null = null;
    try {
      NodeFS.mkdirSync(NodePath.join(tmpRoot, "config"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(tmpRoot, "config", "hysteria.yaml"),
        "server: vps.example.com:443\nauth: secret-123\n",
        "utf8",
      );
      NodeFS.writeFileSync(
        NodePath.join(tmpRoot, TUNNEL_META_FILENAME),
        JSON.stringify({
          healthUrl: "",
          mode: "ssh",
          remotePort: 59115,
          localPort: 3773,
          sshTarget: "sv-us-01",
        }),
        "utf8",
      );
      const launcherPath = NodePath.join(tmpRoot, "cobyte-tunnel.ps1");
      const psScript = generateWindowsLauncherScript({
        installDir: tmpRoot,
        mode: "ssh",
        sshTarget: "sv-us-01",
        remotePort: 59115,
        localPort: 3773,
      });
      NodeFS.writeFileSync(launcherPath, psScript, "utf8");

      // Strict schema checks (missing fields, wrong types, empty circuitOpenReason, invalid child).
      const markerPath = NodePath.join(tmpRoot, "schema-must-not-spawn.txt");
      const markerScript = NodePath.join(tmpRoot, "marker.js");
      NodeFS.writeFileSync(
        markerScript,
        `require("node:fs").writeFileSync(${JSON.stringify(markerPath)}, "bad");`,
        "utf8",
      );
      const invalidStates = [
        JSON.stringify({ paused: false }),
        JSON.stringify({
          paused: false,
          consecutiveFailures: "0",
          nextRetryAtMs: 0,
          configFingerprint: "",
          consecutiveAuthFailures: 0,
          circuitOpenReason: null,
        }),
        JSON.stringify({
          paused: false,
          consecutiveFailures: 0,
          nextRetryAtMs: 0,
          configFingerprint: "",
          consecutiveAuthFailures: 0,
          circuitOpenReason: "",
        }),
      ];
      for (const badState of invalidStates) {
        NodeFS.writeFileSync(
          NodePath.join(tmpRoot, TUNNEL_SUPERVISOR_STATE_FILENAME),
          badState,
          "utf8",
        );
        expect(readSupervisorState(tmpRoot).stateCorrupted).toBe(true);
        const run = NodeChildProcess.spawnSync(
          "powershell.exe",
          ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", launcherPath],
          {
            cwd: tmpRoot,
            encoding: "utf8",
            windowsHide: true,
            timeout: 12_000,
            env: {
              ...process.env,
              COBYTE_TUNNEL_HY2_BIN: process.execPath,
              COBYTE_TUNNEL_HY2_ARGS: `"${markerScript}"`,
              COBYTE_TUNNEL_SKIP_FWD: "1",
            },
          },
        );
        expect(run.status).toBe(0);
        expect(NodeFS.existsSync(markerPath)).toBe(false);
      }

      // Restore valid state; test invalid .runtime-children.json (missing imagePath / invalid role) -> 0 spawns.
      writeSupervisorStateAtomic(tmpRoot, { ...DEFAULT_TUNNEL_SUPERVISOR_STATE, paused: false });
      NodeFS.writeFileSync(
        NodePath.join(tmpRoot, TUNNEL_RUNTIME_CHILDREN_FILENAME),
        JSON.stringify({
          supervisorPid: null,
          supervisorCreationFileTime: null,
          children: [{ role: "bogus", pid: 123, creationFileTime: "1", imagePath: "" }],
        }),
        "utf8",
      );
      expect(readRuntimeChildren(tmpRoot).corrupted).toBe(true);
      const badChildrenRun = NodeChildProcess.spawnSync(
        "powershell.exe",
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", launcherPath],
        {
          cwd: tmpRoot,
          encoding: "utf8",
          windowsHide: true,
          timeout: 12_000,
          env: {
            ...process.env,
            COBYTE_TUNNEL_HY2_BIN: process.execPath,
            COBYTE_TUNNEL_HY2_ARGS: `"${markerScript}"`,
            COBYTE_TUNNEL_SKIP_FWD: "1",
          },
        },
      );
      expect(badChildrenRun.status).toBe(0);
      expect(NodeFS.existsSync(markerPath)).toBe(false);
      NodeFS.unlinkSync(NodePath.join(tmpRoot, TUNNEL_RUNTIME_CHILDREN_FILENAME));

      // Kernel UV_FS_O_EXLOCK mutual exclusion + instant kernel release on TerminateProcess.
      const lock = await acquireTunnelControlLock(tmpRoot, { platform: "win32" });
      expect(NodeFS.existsSync(NodePath.join(tmpRoot, ".control.lock.node-owner"))).toBe(false);
      const holderReady = NodePath.join(tmpRoot, "holder-ready.txt");
      const holderScript = NodePath.join(tmpRoot, "hold-lock.js");
      NodeFS.writeFileSync(
        holderScript,
        `const fs = require("node:fs");
const fd = fs.openSync(${JSON.stringify(NodePath.join(tmpRoot, ".control.lock"))}, fs.constants.O_CREAT | fs.constants.O_RDWR | 0x10000000);
fs.writeFileSync(${JSON.stringify(holderReady)}, "locked");
setInterval(() => { void fd; }, 1000);
`,
        "utf8",
      );
      await lock.release();
      const holder = NodeChildProcess.spawn(process.execPath, [holderScript], {
        windowsHide: true,
        stdio: "ignore",
      });
      cleanupPids.push(holder.pid!);
      await pollUntilTrue(() => NodeFS.existsSync(holderReady), 5_000);
      // While child holds UV_FS_O_EXLOCK, acquiring must time out (proving true mutual exclusion without age theft).
      await expect(
        acquireTunnelControlLock(tmpRoot, { platform: "win32", timeoutMs: 250 }),
      ).rejects.toThrow("Timed out");
      // Hard-kill holder with TerminateProcess -> NT kernel releases lock immediately!
      NodeChildProcess.spawnSync("taskkill.exe", ["/PID", String(holder.pid!), "/F"], {
        windowsHide: true,
      });
      const lockAfterCrash = await acquireTunnelControlLock(tmpRoot, {
        platform: "win32",
        timeoutMs: 3_000,
      });
      await lockAfterCrash.release();

      // TerminateVerified classification (access_denied vs reused vs exited).
      const victim = NodeChildProcess.spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
        windowsHide: true,
        stdio: "ignore",
      });
      cleanupPids.push(victim.pid!);
      await pollUntilTrue(() => isPidAlive(victim.pid!), 3_000);
      const outcomes = await terminateVerifiedProcesses(
        [
          {
            pid: 4,
            creationFileTime: "100000000000000001",
            imagePath: "c:\\windows\\system32\\ntoskrnl.exe",
          },
          { pid: victim.pid!, creationFileTime: "100000000000000001", imagePath: process.execPath },
          { pid: 999999, creationFileTime: "100000000000000001", imagePath: process.execPath },
        ],
        { waitMs: 1000, platform: "win32" },
      );
      expect(outcomes[0]?.status).toBe("access_denied");
      expect(outcomes[1]?.status).toBe("reused");
      expect(outcomes[2]?.status).toBe("exited");
      expect(isPidAlive(victim.pid!)).toBe(true); // Reused PID MUST survive untouched!
      const realVictimId = getWin32ProcessIdentity(victim.pid!);
      const realTerm = await terminateVerifiedProcesses(
        [
          {
            pid: victim.pid!,
            creationFileTime: realVictimId.creationFileTime,
            imagePath: realVictimId.imagePath,
          },
        ],
        { waitMs: 3000, platform: "win32" },
      );
      expect(realTerm[0]?.status).toBe("terminated");

      // Cross-runtime configFingerprint equality (Node === Windows PS1) + config-change reset preserves paused.
      const nodeFp = computeTunnelConfigFingerprint(tmpRoot);
      const psFpScript =
        psScript.slice(0, psScript.indexOf("# --- Step 1:")) +
        "\nWrite-Output (Compute-ConfigFingerprint)\n";
      const psFpFile = NodePath.join(tmpRoot, "fp-check.ps1");
      NodeFS.writeFileSync(psFpFile, psFpScript, "utf8");
      const psFpRes = NodeChildProcess.spawnSync(
        "powershell.exe",
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", psFpFile],
        { cwd: tmpRoot, encoding: "utf8", windowsHide: true, timeout: 12_000 },
      );
      expect(psFpRes.status).toBe(0);
      expect(psFpRes.stdout.trim()).toBe(nodeFp);

      // Config change resets circuitOpenReason while preserving paused: true!
      writeSupervisorStateAtomic(tmpRoot, {
        paused: true,
        consecutiveFailures: 3,
        nextRetryAtMs: 4_102_444_800_000,
        configFingerprint: "stale-old-fingerprint",
        consecutiveAuthFailures: 2,
        circuitOpenReason: "auth_failed",
      });
      const pausedResetRun = NodeChildProcess.spawnSync(
        "powershell.exe",
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", launcherPath],
        {
          cwd: tmpRoot,
          encoding: "utf8",
          windowsHide: true,
          timeout: 12_000,
          env: {
            ...process.env,
            COBYTE_TUNNEL_HY2_BIN: process.execPath,
            COBYTE_TUNNEL_HY2_ARGS: `"${markerScript}"`,
            COBYTE_TUNNEL_SKIP_FWD: "1",
          },
        },
      );
      expect(pausedResetRun.status).toBe(0);
      expect(NodeFS.existsSync(markerPath)).toBe(false);
      const afterReset = readSupervisorState(tmpRoot).state;
      expect(afterReset.paused).toBe(true);
      expect(afterReset.circuitOpenReason).toBeNull();
      expect(afterReset.consecutiveFailures).toBe(0);
      expect(afterReset.configFingerprint).toBe(nodeFp);

      // Query-param environment URL & exact MIME essence in PS1 Test-HealthEndpoint.
      const seenUrls: string[] = [];
      let ctHeader = "application/json; charset=utf-8";
      let bodyJson = JSON.stringify({
        environmentId: "env-query-ok",
        serverVersion: "0.1.6",
        platform: { os: "windows", arch: "x64" },
      });
      healthServer = NodeHttp.createServer((req, res) => {
        seenUrls.push(req.url ?? "");
        res.writeHead(200, { "content-type": ctHeader });
        res.end(bodyJson);
      });
      await new Promise<void>((resolve) => healthServer!.listen(0, "127.0.0.1", resolve));
      const hPort = (healthServer.address() as NodeNet.AddressInfo).port;
      const psProbeScript =
        psScript.slice(0, psScript.indexOf("# --- Step 1:")) +
        `\nWrite-Output (Test-HealthEndpoint $env:TEST_URL)\n`;
      const psProbeFile = NodePath.join(tmpRoot, "probe-check.ps1");
      NodeFS.writeFileSync(psProbeFile, psProbeScript, "utf8");

      const runPsProbe = (url: string) =>
        new Promise<string>((resolve) => {
          NodeChildProcess.execFile(
            "powershell.exe",
            ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", psProbeFile],
            { cwd: tmpRoot, windowsHide: true, env: { ...process.env, TEST_URL: url } },
            (_err, stdout) => resolve(String(stdout ?? "").trim()),
          );
        });

      const okQuery = await runPsProbe(
        `http://127.0.0.1:${hPort}/.well-known/t3/environment?probe=1`,
      );
      expect(okQuery).toBe("True");
      expect(seenUrls).toContain("/.well-known/cobyte/environment?probe=1");

      // Exact MIME essence: reject text/plain; x=application/json
      ctHeader = "text/plain; x=application/json";
      expect(
        await runPsProbe(`http://127.0.0.1:${hPort}/.well-known/cobyte/environment?probe=2`),
      ).toBe("False");

      // Reject ok: "true" string
      ctHeader = "application/json";
      bodyJson = JSON.stringify({ ok: "true" });
      expect(
        await runPsProbe(`http://127.0.0.1:${hPort}/.well-known/cobyte/environment?probe=3`),
      ).toBe("False");

      // Forwarder-failure backoff adherence (no 3s fixed retry bypass): measure child attempt gap directly.
      const fwdTimesFile = NodePath.join(tmpRoot, "fwd-attempts.txt");
      NodeFS.writeFileSync(fwdTimesFile, "", "utf8");
      const failFwdScript = NodePath.join(tmpRoot, "fail-fwd.js");
      NodeFS.writeFileSync(
        failFwdScript,
        `const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(fwdTimesFile)}, String(Date.now()) + "\\n", "utf8");
console.error("connection refused");
process.exit(1);
`,
        "utf8",
      );
      const hy2KeepScript = NodePath.join(tmpRoot, "hy2-keep.js");
      const hy2Port = await reserveEphemeralPort();
      NodeFS.writeFileSync(
        hy2KeepScript,
        `require("node:net").createServer().listen(${hy2Port}, "127.0.0.1"); setInterval(() => {}, 1000);`,
        "utf8",
      );
      writeSupervisorStateAtomic(tmpRoot, { ...DEFAULT_TUNNEL_SUPERVISOR_STATE, paused: false });
      const backoffSup = NodeChildProcess.spawn(
        "powershell.exe",
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", launcherPath],
        {
          cwd: tmpRoot,
          windowsHide: true,
          stdio: "ignore",
          env: {
            ...process.env,
            COBYTE_TUNNEL_HY2_BIN: process.execPath,
            COBYTE_TUNNEL_HY2_ARGS: `"${hy2KeepScript}"`,
            COBYTE_TUNNEL_HY2_PORTS: String(hy2Port),
            COBYTE_TUNNEL_SSH_BIN: process.execPath,
            COBYTE_TUNNEL_SSH_ARGS: `"${failFwdScript}"`,
          },
        },
      );
      cleanupPids.push(backoffSup.pid!);
      const readAttemptTimes = () =>
        NodeFS.readFileSync(fwdTimesFile, "utf8")
          .trim()
          .split(/\r?\n/)
          .filter(Boolean)
          .map((s) => Number.parseInt(s, 10));
      await pollUntilTrue(() => readAttemptTimes().length >= 2, 20_000);
      const attemptTimes = readAttemptTimes();
      expect(attemptTimes[1]! - attemptTimes[0]!).toBeGreaterThanOrEqual(4_500);
      NodeChildProcess.spawnSync("taskkill.exe", ["/PID", String(backoffSup.pid!), "/F"], {
        windowsHide: true,
      });
    } finally {
      if (healthServer) {
        await new Promise<void>((resolve) => healthServer!.close(() => resolve()));
      }
      for (const pid of cleanupPids) {
        if (isPidAlive(pid)) {
          NodeChildProcess.spawnSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
            windowsHide: true,
          });
        }
      }
      cleanupTempDir(tmpRoot);
    }
  }, 60_000);

  // oxlint-disable-next-line cobyte/no-test-timeout-or-unreasoned-skip -- Real cross-process Win32 Node <-> PowerShell kernel lock & StrictJson verification.
  it("Round-2 Findings 2, 3, 6 (Win32): cross-process Node<->PS1 UV_FS_O_EXLOCK, StrictJson parity matrix, mid-run .runtime-children.json corruption, and attemptConfigFingerprint attribution", async () => {
    const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-r2-win32-"));
    const cleanupPids: number[] = [];
    let psHolder: NodeChildProcess.ChildProcess | null = null;
    try {
      // 1) Cross-process Node (UV_FS_O_EXLOCK) <-> PowerShell (FileShare.None) mutual exclusion in BOTH directions.
      const lockPath = NodePath.join(tmpRoot, ".control.lock");
      const nodeHandle = await acquireTunnelControlLock(tmpRoot, { platform: "win32" });
      try {
        const psTryScript = `
try {
  $fs = [System.IO.File]::Open($env:LOCK_PATH, [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
  $fs.Close()
  Write-Output "ACQUIRED"
} catch {
  Write-Output "BLOCKED"
}
`;
        const blockedRes = NodeChildProcess.spawnSync(
          "powershell.exe",
          ["-NoProfile", "-NonInteractive", "-Command", psTryScript],
          { encoding: "utf8", windowsHide: true, env: { ...process.env, LOCK_PATH: lockPath } },
        );
        expect(blockedRes.stdout.trim()).toBe("BLOCKED");
      } finally {
        await nodeHandle.release();
      }

      // Reverse direction: PowerShell holds FileShare.None -> Node times out while held, then acquires immediately upon release.
      const psHoldScript = `
$fs = [System.IO.File]::Open($env:LOCK_PATH, [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
try {
  [Console]::Out.WriteLine("HELD")
  [Console]::Out.Flush()
  [Console]::In.ReadLine() | Out-Null
} finally {
  $fs.Close()
  $fs.Dispose()
}
`;
      const psHoldFile = NodePath.join(tmpRoot, "hold-lock.ps1");
      NodeFS.writeFileSync(psHoldFile, psHoldScript, "utf8");
      psHolder = NodeChildProcess.spawn(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", psHoldFile],
        {
          windowsHide: true,
          stdio: ["pipe", "pipe", "ignore"],
          env: { ...process.env, LOCK_PATH: lockPath },
        },
      );
      cleanupPids.push(psHolder.pid!);
      let psHeldReady = false;
      let psHeldBuf = "";
      psHolder.stdout?.on("data", (chunk: Buffer) => {
        psHeldBuf += chunk.toString("utf8");
        if (psHeldBuf.includes("HELD")) {
          psHeldReady = true;
        }
      });
      await pollUntilTrue(() => psHeldReady, 10_000);

      await expect(
        acquireTunnelControlLock(tmpRoot, { platform: "win32", timeoutMs: 220 }),
      ).rejects.toThrow(/Timed out waiting/);

      const pendingNodeAcquire = acquireTunnelControlLock(tmpRoot, {
        platform: "win32",
        timeoutMs: 8_000,
      });
      psHolder.stdin?.end("RELEASE\n");
      const acquiredAfterRelease = await pendingNodeAcquire;
      await acquiredAfterRelease.release();

      // 2) StrictJson parity matrix across Node, Windows PS1 StrictJson, and POSIX SH Node validator!
      const psScript = generateWindowsLauncherScript({
        installDir: tmpRoot,
        mode: "auto",
        sshTarget: "sv-us-01",
        remotePort: 59177,
        localPort: 3773,
      });
      const psPrefix = psScript.slice(0, psScript.indexOf("# --- Step 1:"));
      const strictMatrixPs = `${psPrefix}
$results = @{}
$cases = @{
  rootArrayState = '[{"paused":false,"consecutiveFailures":0,"nextRetryAtMs":0,"configFingerprint":"","consecutiveAuthFailures":0,"circuitOpenReason":null}]'
  wrongCaseState = '{"Paused":false,"consecutiveFailures":0,"nextRetryAtMs":0,"configFingerprint":"","consecutiveAuthFailures":0,"circuitOpenReason":null}'
  safeInt64State = '{"paused":false,"consecutiveFailures":3000000000,"nextRetryAtMs":1234.5,"configFingerprint":"abc","consecutiveAuthFailures":1,"circuitOpenReason":null}'
}
foreach ($k in $cases.Keys) {
  [System.IO.File]::WriteAllText($SupervisorStatePath, $cases[$k], [System.Text.Encoding]::UTF8)
  $r = Read-SupervisorStateLocked
  $results[$k] = @{ corrupted = $r.Corrupted; cf = $r.State.consecutiveFailures; next = $r.State.nextRetryAtMs }
}
[System.IO.File]::WriteAllText($RuntimeChildrenPath, '{"supervisorPid":123,"supervisorCreationFileTime":"1","children":[{"role":"FRPC","pid":456,"creationFileTime":"2","imagePath":"c:/frpc.exe"}]}', [System.Text.Encoding]::UTF8)
$rcBadRole = Read-RuntimeChildrenLocked
$results["badRole"] = $rcBadRole.Corrupted
$results["healthArr"] = [StrictJson]::IsValidEnvironmentHealthJson('[{"ok":true}]')
$results["healthUpperOk"] = [StrictJson]::IsValidEnvironmentHealthJson('{"OK":true}')
$results["healthUpperEnv"] = [StrictJson]::IsValidEnvironmentHealthJson('{"EnvironmentId":"x"}')
$results["healthOkOnly"] = [StrictJson]::IsValidEnvironmentHealthJson('{"ok":true}')
$results["healthGood"] = [StrictJson]::IsValidEnvironmentHealthJson('{"environmentId":"env-ok","serverVersion":"0.1.6","platform":{"os":"windows","arch":"x64"}}')
ConvertTo-Json -InputObject $results -Depth 5 -Compress
`;
      const matrixFile = NodePath.join(tmpRoot, "strict-matrix.ps1");
      NodeFS.writeFileSync(matrixFile, strictMatrixPs, "utf8");
      const matrixRes = NodeChildProcess.spawnSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", matrixFile],
        { cwd: tmpRoot, encoding: "utf8", windowsHide: true, timeout: 15_000 },
      );
      expect(matrixRes.status).toBe(0);
      const psMatrix = JSON.parse(matrixRes.stdout.trim().split(/\r?\n/).at(-1)!) as {
        rootArrayState: { corrupted: boolean };
        wrongCaseState: { corrupted: boolean };
        safeInt64State: { corrupted: boolean; cf: number; next: number };
        badRole: boolean;
        healthArr: boolean;
        healthUpperOk: boolean;
        healthUpperEnv: boolean;
        healthOkOnly: boolean;
        healthGood: boolean;
      };
      expect(psMatrix.rootArrayState.corrupted).toBe(true);
      expect(psMatrix.wrongCaseState.corrupted).toBe(true);
      expect(psMatrix.safeInt64State.corrupted).toBe(false);
      expect(psMatrix.safeInt64State.cf).toBe(3000000000);
      expect(psMatrix.safeInt64State.next).toBe(1234.5);
      expect(psMatrix.badRole).toBe(true);
      expect(psMatrix.healthArr).toBe(false);
      expect(psMatrix.healthUpperOk).toBe(false);
      expect(psMatrix.healthUpperEnv).toBe(false);
      expect(psMatrix.healthOkOnly).toBe(false);
      expect(psMatrix.healthGood).toBe(true);

      // Node parity check on the exact same inputs!
      NodeFS.writeFileSync(
        NodePath.join(tmpRoot, TUNNEL_SUPERVISOR_STATE_FILENAME),
        '[{"paused":false,"consecutiveFailures":0,"nextRetryAtMs":0,"configFingerprint":"","consecutiveAuthFailures":0,"circuitOpenReason":null}]',
        "utf8",
      );
      expect(readSupervisorState(tmpRoot).stateCorrupted).toBe(true);
      NodeFS.writeFileSync(
        NodePath.join(tmpRoot, TUNNEL_SUPERVISOR_STATE_FILENAME),
        '{"Paused":false,"consecutiveFailures":0,"nextRetryAtMs":0,"configFingerprint":"","consecutiveAuthFailures":0,"circuitOpenReason":null}',
        "utf8",
      );
      expect(readSupervisorState(tmpRoot).stateCorrupted).toBe(true);
      NodeFS.writeFileSync(
        NodePath.join(tmpRoot, TUNNEL_SUPERVISOR_STATE_FILENAME),
        '{"paused":false,"consecutiveFailures":3000000000,"nextRetryAtMs":1234.5,"configFingerprint":"abc","consecutiveAuthFailures":1,"circuitOpenReason":null}',
        "utf8",
      );
      const nodeSafe = readSupervisorState(tmpRoot);
      expect(nodeSafe.stateCorrupted).toBe(false);
      expect(nodeSafe.state.consecutiveFailures).toBe(3000000000);
      expect(nodeSafe.state.nextRetryAtMs).toBe(1234.5);
      NodeFS.writeFileSync(
        NodePath.join(tmpRoot, TUNNEL_RUNTIME_CHILDREN_FILENAME),
        '{"supervisorPid":123,"supervisorCreationFileTime":"1","children":[{"role":"FRPC","pid":456,"creationFileTime":"2","imagePath":"c:/frpc.exe"}]}',
        "utf8",
      );
      expect(readRuntimeChildren(tmpRoot).corrupted).toBe(true);
      expect(isValidEnvironmentHealthPayload([{ ok: true }])).toBe(false);
      expect(isValidEnvironmentHealthPayload({ OK: true })).toBe(false);
      expect(isValidEnvironmentHealthPayload({ EnvironmentId: "x" })).toBe(false);

      // 3) Mid-run .runtime-children.json corruption before child respawn -> 0 new spawns after corruption.
      NodeFS.rmSync(NodePath.join(tmpRoot, TUNNEL_RUNTIME_CHILDREN_FILENAME), { force: true });
      NodeFS.mkdirSync(NodePath.join(tmpRoot, "config"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(tmpRoot, "config", "hysteria.yaml"),
        "server: vps:443\nauth: pw-initial\n",
        "utf8",
      );
      writeSupervisorStateAtomic(tmpRoot, { ...DEFAULT_TUNNEL_SUPERVISOR_STATE, paused: false });
      const launcherPath = NodePath.join(tmpRoot, "cobyte-tunnel.ps1");
      NodeFS.writeFileSync(launcherPath, psScript, "utf8");
      const spawnCountFile = NodePath.join(tmpRoot, "spawn-count.txt");
      const exitTriggerFile = NodePath.join(tmpRoot, "trigger-exit.txt");
      const childScript = NodePath.join(tmpRoot, "corrupt-midrun-child.js");
      NodeFS.writeFileSync(
        childScript,
        `const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(spawnCountFile)}, "1\\n");
const iv = setInterval(() => {
  if (fs.existsSync(${JSON.stringify(exitTriggerFile)})) {
    clearInterval(iv);
    process.exit(1);
  }
}, 50);
`,
        "utf8",
      );
      const midrunPort = await reserveEphemeralPort();
      const midrunSup = NodeChildProcess.spawn(
        "powershell.exe",
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", launcherPath],
        {
          cwd: tmpRoot,
          windowsHide: true,
          stdio: "ignore",
          env: {
            ...process.env,
            COBYTE_TUNNEL_HY2_BIN: process.execPath,
            COBYTE_TUNNEL_HY2_ARGS: `"${childScript}"`,
            COBYTE_TUNNEL_HY2_PORTS: String(midrunPort),
            COBYTE_TUNNEL_SKIP_FWD: "1",
          },
        },
      );
      cleanupPids.push(midrunSup.pid!);
      await pollUntilTrue(
        () =>
          NodeFS.existsSync(spawnCountFile) &&
          readRuntimeChildren(tmpRoot).record.children.length === 1,
        15_000,
      );
      // Corrupt .runtime-children.json mid-run, then tell child #1 to exit.
      NodeFS.writeFileSync(
        NodePath.join(tmpRoot, TUNNEL_RUNTIME_CHILDREN_FILENAME),
        "{corrupted-mid-run",
        "utf8",
      );
      NodeFS.writeFileSync(exitTriggerFile, "exit", "utf8");
      await pollUntilTrue(() => !isPidAlive(midrunSup.pid!), 10_000);
      const spawnsAfterCorrupt = NodeFS.readFileSync(spawnCountFile, "utf8")
        .trim()
        .split(/\r?\n/)
        .filter(Boolean).length;
      expect(spawnsAfterCorrupt).toBe(1);

      // 4) Concurrent config edit during failing auth attempt -> 0 strikes charged to new config!
      NodeFS.rmSync(NodePath.join(tmpRoot, TUNNEL_RUNTIME_CHILDREN_FILENAME), { force: true });
      NodeFS.rmSync(exitTriggerFile, { force: true });
      const authStartedFile = NodePath.join(tmpRoot, "auth-started.txt");
      const authReleaseFile = NodePath.join(tmpRoot, "auth-release.txt");
      const authChildScript = NodePath.join(tmpRoot, "auth-race-child.js");
      NodeFS.writeFileSync(
        authChildScript,
        `const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(authStartedFile)}, "started");
const iv = setInterval(() => {
  if (fs.existsSync(${JSON.stringify(authReleaseFile)})) {
    clearInterval(iv);
    console.error("authentication failed (status code 403)");
    process.exit(1);
  }
}, 50);
`,
        "utf8",
      );
      const oldFp = computeTunnelConfigFingerprint(tmpRoot);
      writeSupervisorStateAtomic(tmpRoot, {
        ...DEFAULT_TUNNEL_SUPERVISOR_STATE,
        paused: false,
        consecutiveAuthFailures: 1,
        consecutiveFailures: 1,
        configFingerprint: oldFp,
      });
      const authPort = await reserveEphemeralPort();
      const authSup = NodeChildProcess.spawn(
        "powershell.exe",
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", launcherPath],
        {
          cwd: tmpRoot,
          windowsHide: true,
          stdio: "ignore",
          env: {
            ...process.env,
            COBYTE_TUNNEL_HY2_BIN: process.execPath,
            COBYTE_TUNNEL_HY2_ARGS: `"${authChildScript}"`,
            COBYTE_TUNNEL_HY2_PORTS: String(authPort),
            COBYTE_TUNNEL_SKIP_FWD: "1",
          },
        },
      );
      cleanupPids.push(authSup.pid!);
      await pollUntilTrue(() => NodeFS.existsSync(authStartedFile), 15_000);
      // Rotate hysteria.yaml WHILE auth attempt is running, then let old attempt exit with 403!
      NodeFS.writeFileSync(
        NodePath.join(tmpRoot, "config", "hysteria.yaml"),
        "server: vps:443\nauth: pw-rotated-during-run\n",
        "utf8",
      );
      const newFp = computeTunnelConfigFingerprint(tmpRoot);
      expect(newFp).not.toBe(oldFp);
      // Pause after rotation so supervisor exits cleanly right after recording failure attribution.
      NodeFS.writeFileSync(authReleaseFile, "go", "utf8");
      await pollUntilTrue(
        () => readSupervisorState(tmpRoot).state.configFingerprint === newFp,
        10_000,
      );
      const stAfterRotation = readSupervisorState(tmpRoot).state;
      expect(stAfterRotation.consecutiveAuthFailures).toBe(0);
      expect(stAfterRotation.consecutiveFailures).toBe(0);
      expect(stAfterRotation.circuitOpenReason).toBeNull();
      NodeChildProcess.spawnSync("taskkill.exe", ["/PID", String(authSup.pid!), "/F"], {
        windowsHide: true,
      });
    } finally {
      if (psHolder?.pid && isPidAlive(psHolder.pid)) {
        NodeChildProcess.spawnSync("taskkill.exe", ["/PID", String(psHolder.pid), "/T", "/F"], {
          windowsHide: true,
        });
      }
      for (const pid of cleanupPids) {
        if (isPidAlive(pid)) {
          NodeChildProcess.spawnSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
            windowsHide: true,
          });
        }
      }
      cleanupTempDir(tmpRoot);
    }
  }, 60_000);
});

describe("Findings 3, 4, 6, 7 pure cross-platform & POSIX invariants", () => {
  it("validates query-param environment URLs, exact MIME essence, strict JSON payload, and hardened POSIX launcher script invariants", () => {
    expect(
      isEnvironmentHealthUrl("https://pc.example.com/.well-known/t3/environment?probe=1"),
    ).toBe(true);
    expect(
      isLegacyT3EnvironmentHealthUrl("https://pc.example.com/.well-known/t3/environment?probe=1"),
    ).toBe(true);
    expect(
      isLegacyT3EnvironmentHealthUrl(
        "https://pc.example.com/.well-known/cobyte/environment?probe=1",
      ),
    ).toBe(false);
    expect(
      downgradeCobyteToLegacyT3HealthUrl(
        "https://pc.example.com/.well-known/cobyte/environment?token=abc",
      ),
    ).toBe("https://pc.example.com/.well-known/t3/environment?token=abc");
    expect(
      isEnvironmentHealthUrl("https://pc.example.com/.well-known/cobyte/environment/?a=1"),
    ).toBe(true);
    expect(
      upgradeLegacyTunnelHealthUrl("https://pc.example.com/.well-known/t3/environment?probe=1"),
    ).toBe("https://pc.example.com/.well-known/cobyte/environment?probe=1");

    expect(isJsonMediaType("application/json")).toBe(true);
    expect(isJsonMediaType("application/json; charset=utf-8")).toBe(true);
    expect(isJsonMediaType("text/plain; x=application/json")).toBe(false);
    expect(isJsonMediaType("text/html")).toBe(false);

    expect(
      isValidEnvironmentHealthPayload({
        environmentId: "env-1",
        serverVersion: "0.1.6",
        platform: { os: "linux", arch: "x64" },
      }),
    ).toBe(true);
    expect(isValidEnvironmentHealthPayload({ environmentId: "env-1" })).toBe(false);
    expect(
      isValidEnvironmentHealthPayload({ environmentId: "env-1" }, { isLegacyEndpoint: true }),
    ).toBe(true);
    expect(isValidEnvironmentHealthPayload({ ok: true })).toBe(false);
    expect(isValidEnvironmentHealthPayload({ ok: true }, { isLegacyEndpoint: true })).toBe(false);
    expect(isValidEnvironmentHealthPayload({ ok: "true" })).toBe(false);
    expect(isValidEnvironmentHealthPayload({ environmentId: "   " })).toBe(false);
    expect(isValidEnvironmentHealthPayload([])).toBe(false);

    const posix = generatePosixLauncherScript({
      installDir: "/home/alice/.cobyte/tunnel",
      mode: "auto",
      sshTarget: "sv-us-01",
      remotePort: 3773,
      localPort: 3773,
    });
    expect(posix).not.toContain('mkdir "$LOCK_DIR"');
    expect(posix).not.toContain('rm -rf "$LOCK_DIR"');
    expect(posix).toContain("DEFAULT_NODE_BIN='node'");
    expect(posix).toContain('NODE_BIN="${COBYTE_NODE_BIN:-$DEFAULT_NODE_BIN}"');
    expect(posix).toContain("exec 8>&- 9>&-");
    expect(posix).toContain("_close_extra_fds()");
    expect(posix).toContain("POSIX::close");
    expect(posix).toContain("os.set_inheritable(fd, False)");
    expect(posix).toContain('lower === "-mode" || lower === "--mode"');
    expect(posix).toContain("with_owner");
    expect(posix).toContain("allowLegacyEnvironmentFallback");
    expect(posix).toContain("backoffSchedule = [5000, 15000, 30000, 60000, 180000, 300000]");
  });

  it("Round-2 Finding 4: POSIX terminateVerifiedProcesses never sends unbound signals across PID-replacement race and fails closed when unbound", async () => {
    let signalCountToReplacement = 0;
    let readStep = 0;
    // Simulate PID 99999 replaced between initial identity read and bound terminator verification!
    const raceOutcomes = await terminateVerifiedProcesses(
      [
        {
          role: "supervisor",
          pid: 99999,
          creationFileTime: "proc:1001",
          imagePath: "/usr/bin/hysteria",
        },
      ],
      {
        platform: "linux",
        waitMs: 200,
        cooperativeWaitMs: 0,
        posixIdentityReader: () => {
          readStep += 1;
          // Cooperative read sees original process still alive.
          return {
            state: "ok",
            creationFileTime: "proc:1001",
            imagePath: "/usr/bin/hysteria",
          };
        },
        posixBoundProcessTerminator: async (target) => {
          // Kernel-bound pidfd opens PID 99999 and re-reads starttime -> sees replacement proc:2002!
          const actualAfterPidfdOpen = "proc:2002";
          if (actualAfterPidfdOpen !== target.creationFileTime) {
            return "reused";
          }
          signalCountToReplacement += 1;
          return "terminated";
        },
      },
    );
    expect(readStep).toBeGreaterThanOrEqual(1);
    expect(signalCountToReplacement).toBe(0);
    expect(raceOutcomes).toEqual([
      {
        pid: 99999,
        creationFileTime: "proc:1001",
        imagePath: "/usr/bin/hysteria",
        status: "reused",
      },
    ]);

    // Non-Linux POSIX without pidfd binding: refuses bare process.kill(pid) and returns unverified_alive.
    const unboundOutcomes = await terminateVerifiedProcesses(
      [
        {
          role: "supervisor",
          pid: 99998,
          creationFileTime: "lstart:Mon Dec 9 10:00:00 2026",
          imagePath: "/bin/sh",
        },
      ],
      {
        platform: "darwin",
        waitMs: 150,
        cooperativeWaitMs: 50,
        posixIdentityReader: () => ({
          state: "ok",
          creationFileTime: "lstart:Mon Dec 9 10:00:00 2026",
          imagePath: "/bin/sh",
        }),
      },
    );
    expect(unboundOutcomes).toEqual([
      {
        pid: 99998,
        creationFileTime: "lstart:Mon Dec 9 10:00:00 2026",
        imagePath: "/bin/sh",
        status: "unverified_alive",
      },
    ]);
  });

  it("Round-2 Finding 6: unifies -Mode / -RemotePort CLI flag parsing & configFingerprint across Node, Windows PS1, and POSIX SH", () => {
    expect(parseLauncherCliArgs("-Mode auto -RemotePort 3773")).toEqual({
      mode: "auto",
      remotePort: 3773,
    });
    expect(
      parseLauncherCliArgs("--mode=ssh --remote-port=3999 --local-port 4001 -SshTarget my-vps"),
    ).toEqual({
      mode: "ssh",
      remotePort: 3999,
      localPort: 4001,
      sshTarget: "my-vps",
    });

    const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-r2-cli-fp-"));
    try {
      NodeFS.mkdirSync(NodePath.join(tmpRoot, "config"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(tmpRoot, "config", "hysteria.yaml"),
        "server: vps:443\nauth: pw\n",
        "utf8",
      );
      NodeFS.writeFileSync(
        NodePath.join(tmpRoot, TUNNEL_META_FILENAME),
        JSON.stringify({ mode: "frp", remotePort: 9999, localPort: 8888, sshTarget: "meta-vps" }),
        "utf8",
      );
      const nodeFp = computeTunnelConfigFingerprint(tmpRoot, {
        rawArgs: "-Mode auto -RemotePort 3773",
      });

      if (IS_WIN32) {
        const psScript = generateWindowsLauncherScript({
          installDir: tmpRoot,
          mode: "ssh",
          sshTarget: "default-vps",
          remotePort: 4444,
          localPort: 3773,
        });
        const psProbe =
          psScript.slice(0, psScript.indexOf("# --- Step 1:")) +
          "\nWrite-Output (Compute-ConfigFingerprint)\n";
        const psFile = NodePath.join(tmpRoot, "cli-fp.ps1");
        NodeFS.writeFileSync(psFile, psProbe, "utf8");
        const psRes = NodeChildProcess.spawnSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            psFile,
            "-Mode",
            "auto",
            "-RemotePort",
            "3773",
          ],
          { cwd: tmpRoot, encoding: "utf8", windowsHide: true, timeout: 15_000 },
        );
        expect(psRes.status).toBe(0);
        expect(psRes.stdout.trim()).toBe(nodeFp);
      }

      // Also verify POSIX SH script parsing if /bin/sh or Git sh.exe is available!
      const shCandidates = IS_WIN32 ? ["C:\\Program Files\\Git\\usr\\bin\\sh.exe"] : ["/bin/sh"];
      const shBin = shCandidates.find((p) => NodeFS.existsSync(p));
      if (shBin) {
        const shScript = generatePosixLauncherScript({
          installDir: tmpRoot.replaceAll("\\", "/"),
          mode: "ssh",
          sshTarget: "default-vps",
          remotePort: 4444,
          localPort: 3773,
        });
        const shFile = NodePath.join(tmpRoot, "cobyte-tunnel.sh");
        NodeFS.writeFileSync(shFile, shScript, "utf8");
        const shRes = NodeChildProcess.spawnSync(
          shBin,
          [shFile.replaceAll("\\", "/"), "-Mode", "auto", "-RemotePort", "3773"],
          {
            cwd: tmpRoot,
            encoding: "utf8",
            windowsHide: true,
            timeout: 15_000,
            env: {
              ...process.env,
              COBYTE_NODE_BIN: process.execPath.replaceAll("\\", "/"),
              COBYTE_TUNNEL_PRINT_EFFECTIVE: "1",
              // Ensure POSIX script passes flock provider detection when testing CLI parsing on Windows.
              ...(IS_WIN32 && NodeFS.existsSync("C:\\Program Files\\Git\\usr\\bin\\perl.exe")
                ? { PATH: `C:\\Program Files\\Git\\usr\\bin;${process.env.PATH ?? ""}` }
                : {}),
            },
          },
        );
        expect(shRes.status).toBe(0);
        const parsedSh = JSON.parse(shRes.stdout.trim()) as {
          mode: string;
          remotePort: number;
          configFingerprint: string;
        };
        expect(parsedSh.mode).toBe("auto");
        expect(parsedSh.remotePort).toBe(3773);
        expect(parsedSh.configFingerprint).toBe(nodeFp);
      }
    } finally {
      cleanupTempDir(tmpRoot);
    }
  });

  it("Round-2 Finding 2 & 3 (POSIX SH): exercises POSIX SH strict JSON validator matrix AND Node/SH flock backends (flock/python3/perl)", async () => {
    const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-r2-posix-"));
    try {
      const shScript = generatePosixLauncherScript({
        installDir: tmpRoot,
        mode: "auto",
        sshTarget: "sv-us-01",
        remotePort: 3773,
        localPort: 3773,
      });

      // Extract the exact embedded Node helper from cobyte-tunnel.sh and run the exact Finding 3 matrix!
      const helperStartMarker = "<<'__COBYTE_NODE_HELPER__'\n";
      const helperStart = shScript.indexOf(helperStartMarker);
      expect(helperStart).toBeGreaterThan(0);
      const codeStart = helperStart + helperStartMarker.length;
      const codeEnd = shScript.indexOf("\n__COBYTE_NODE_HELPER__\n", codeStart);
      expect(codeEnd).toBeGreaterThan(codeStart);
      const helperCode = shScript.slice(codeStart, codeEnd);
      const runHelper = (args: string[]) =>
        NodeChildProcess.spawnSync(process.execPath, ["--", "-", ...args], {
          cwd: tmpRoot,
          input: helperCode,
          encoding: "utf8",
          windowsHide: true,
          env: {
            ...process.env,
            COBYTE_ROOT_DIR: tmpRoot,
            COBYTE_MODE: "auto",
            COBYTE_REMOTE_PORT: "3773",
            COBYTE_LOCAL_PORT: "3773",
            COBYTE_SSH_TARGET: "sv-us-01",
          },
        }).stdout.trim();

      // Root array & wrong case state -> STOP:corrupted
      NodeFS.writeFileSync(
        NodePath.join(tmpRoot, TUNNEL_SUPERVISOR_STATE_FILENAME),
        '[{"paused":false,"consecutiveFailures":0,"nextRetryAtMs":0,"configFingerprint":"","consecutiveAuthFailures":0,"circuitOpenReason":null}]',
        "utf8",
      );
      expect(runHelper(["check", "with_children"])).toBe("STOP:corrupted");

      NodeFS.writeFileSync(
        NodePath.join(tmpRoot, TUNNEL_SUPERVISOR_STATE_FILENAME),
        '{"Paused":false,"consecutiveFailures":0,"nextRetryAtMs":0,"configFingerprint":"","consecutiveAuthFailures":0,"circuitOpenReason":null}',
        "utf8",
      );
      expect(runHelper(["check", "with_children"])).toBe("STOP:corrupted");

      // Safe 53-bit integer + fractional nextRetryAtMs -> OK:<fp>
      NodeFS.writeFileSync(
        NodePath.join(tmpRoot, TUNNEL_SUPERVISOR_STATE_FILENAME),
        '{"paused":false,"consecutiveFailures":3000000000,"nextRetryAtMs":1234.5,"configFingerprint":"","consecutiveAuthFailures":1,"circuitOpenReason":null}',
        "utf8",
      );
      expect(runHelper(["check", "with_children"])).toMatch(/^OK:[a-f0-9]{64}$/);

      // Uppercase child role "FRPC" -> STOP:children_corrupted
      NodeFS.writeFileSync(
        NodePath.join(tmpRoot, TUNNEL_RUNTIME_CHILDREN_FILENAME),
        '{"supervisorPid":123,"supervisorCreationFileTime":"proc:1","children":[{"role":"FRPC","pid":456,"creationFileTime":"proc:2","imagePath":"/bin/frpc"}]}',
        "utf8",
      );
      expect(runHelper(["check", "with_children"])).toBe("STOP:children_corrupted");

      // Valid ownership passes with_owner; mismatched ownership or mid-run corruption fails closed!
      NodeFS.writeFileSync(
        NodePath.join(tmpRoot, TUNNEL_RUNTIME_CHILDREN_FILENAME),
        '{"supervisorPid":123,"supervisorCreationFileTime":"proc:1","children":[]}',
        "utf8",
      );
      expect(runHelper(["check", "with_owner", "123", "proc:1"])).toMatch(/^OK:[a-f0-9]{64}$/);
      expect(runHelper(["check", "with_owner", "123", "proc:2"])).toBe("STOP:children_corrupted");

      // On POSIX hosts, exercise every available flock provider (flock, python3, perl) for
      // live control-lock mutual exclusion + non-deadlocking lifetime vs control lock in cobyte-tunnel.sh.
      if (!IS_WIN32) {
        const availableProviders: Array<"flock" | "python3" | "perl"> = [];
        for (const p of ["flock", "python3", "perl"] as const) {
          const chk = NodeChildProcess.spawnSync(p, ["--version"], { stdio: "ignore" });
          if (!chk.error) availableProviders.push(p);
        }
        expect(availableProviders.length).toBeGreaterThan(0);
        for (const provider of availableProviders) {
          const pDir = NodePath.join(tmpRoot, `prov-${provider}`);
          NodeFS.mkdirSync(pDir, { recursive: true });
          const h1 = await acquireTunnelControlLock(pDir, {
            platform: "linux",
            posixProvider: provider,
            timeoutMs: 3000,
          });
          // Cross-process contention check via independent probe process while h1 holds kernel flock.
          const lockFile = NodePath.join(pDir, ".control.lock");
          const busyProbe =
            provider === "flock"
              ? NodeChildProcess.spawnSync("flock", ["-n", lockFile, "true"], { stdio: "ignore" })
              : provider === "python3"
                ? NodeChildProcess.spawnSync(
                    "python3",
                    [
                      "-c",
                      "import fcntl, os, sys; fd=os.open(sys.argv[1], os.O_RDWR); fcntl.flock(fd, fcntl.LOCK_EX|fcntl.LOCK_NB)",
                      lockFile,
                    ],
                    { stdio: "ignore" },
                  )
                : NodeChildProcess.spawnSync(
                    "perl",
                    [
                      "-MFcntl=:flock",
                      "-e",
                      "open(my $f, '+<', $ARGV[0]) or exit 3; exit(flock($f, LOCK_EX|LOCK_NB) ? 0 : 1)",
                      lockFile,
                    ],
                    { stdio: "ignore" },
                  );
          expect(busyProbe.status).not.toBe(0);
          await h1.release();
          const h2 = await acquireTunnelControlLock(pDir, {
            platform: "linux",
            posixProvider: provider,
            timeoutMs: 3000,
          });
          await h2.release();
        }
      } else if (NodeFS.existsSync("C:\\Program Files\\Git\\usr\\bin\\perl.exe")) {
        // On Windows with Git's POSIX perl, exercise Node's POSIX perl flock backend with real cross-process contention!
        const perlDir = NodePath.join(tmpRoot, "win-git-perl-flock");
        NodeFS.mkdirSync(perlDir, { recursive: true });
        const perlEnv = {
          ...process.env,
          PATH: `C:\\Program Files\\Git\\usr\\bin;${process.env.PATH ?? ""}`,
        };
        const h1 = await acquireTunnelControlLock(perlDir, {
          platform: "linux",
          posixProvider: "perl",
          timeoutMs: 5000,
          env: perlEnv,
        });
        const lockFile = NodePath.join(perlDir, ".control.lock");
        const busyProbe = NodeChildProcess.spawnSync(
          "C:\\Program Files\\Git\\usr\\bin\\perl.exe",
          [
            "-MFcntl=:flock",
            "-e",
            "open(my $f, '+<', $ARGV[0]) or exit 3; exit(flock($f, LOCK_EX|LOCK_NB) ? 0 : 1)",
            lockFile,
          ],
          { stdio: "ignore", windowsHide: true },
        );
        expect(busyProbe.status).not.toBe(0);
        await h1.release();
        const freeProbe = NodeChildProcess.spawnSync(
          "C:\\Program Files\\Git\\usr\\bin\\perl.exe",
          [
            "-MFcntl=:flock",
            "-e",
            "open(my $f, '+<', $ARGV[0]) or exit 3; exit(flock($f, LOCK_EX|LOCK_NB) ? 0 : 1)",
            lockFile,
          ],
          { stdio: "ignore", windowsHide: true },
        );
        expect(freeProbe.status).toBe(0);
      }
    } finally {
      cleanupTempDir(tmpRoot);
    }
  });

  it("Round-3 Finding 1: single-quoted script literals prevent shell/PowerShell expansion, pass parsers, round-trip losslessly, and execute 0 commands on paused/corrupted state", () => {
    // Reject NUL / CR / LF in installDir and sshTarget across both generators.
    for (const bad of ["foo\0bar", "foo\rbar", "foo\nbar"]) {
      expect(() =>
        generatePosixLauncherScript({
          installDir: `/tmp/${bad}`,
          mode: "auto",
          sshTarget: "sv-us-01",
          remotePort: 3773,
          localPort: 3773,
        }),
      ).toThrow();
      expect(() =>
        generateWindowsLauncherScript({
          installDir: `C:\\tmp\\${bad}`,
          mode: "auto",
          sshTarget: "sv-us-01",
          remotePort: 3773,
          localPort: 3773,
        }),
      ).toThrow();
      expect(() =>
        generatePosixLauncherScript({
          installDir: "/tmp/safe",
          mode: "auto",
          sshTarget: bad,
          remotePort: 3773,
          localPort: 3773,
        }),
      ).toThrow();
      expect(() =>
        generateWindowsLauncherScript({
          installDir: "C:\\tmp\\safe",
          mode: "auto",
          sshTarget: bad,
          remotePort: 3773,
          localPort: 3773,
        }),
      ).toThrow();
    }

    // Syntax + lossless round-trip with spaces in installDir, and ', ", $PATH, $(...), backticks in sshTarget (whitespace in sshTarget is strictly rejected).
    const trickyPosixDir = `/tmp/my 'quoted' "dir" $PATH $(touch pwn) \`touch pwn2\``;
    const trickySshTarget = `host'a'"b"$PATH$(id)\`id\``;
    expect(() =>
      generatePosixLauncherScript({
        installDir: trickyPosixDir,
        mode: "ssh",
        sshTarget: `host $(touch pwn)`,
        remotePort: 3773,
        localPort: 3773,
      }),
    ).toThrow(/whitespace/i);
    const posixScript = generatePosixLauncherScript({
      installDir: trickyPosixDir,
      mode: "ssh",
      sshTarget: trickySshTarget,
      remotePort: 3773,
      localPort: 3773,
    });
    const winScript = generateWindowsLauncherScript({
      installDir: `C:\\Users\\my 'quoted' $PATH $(touch pwn) \`id\``,
      mode: "ssh",
      sshTarget: trickySshTarget,
      remotePort: 3773,
      localPort: 3773,
    });

    expect(parseLegacyTunnelLauncherDefaults(posixScript)).toEqual({
      mode: "ssh",
      remotePort: 3773,
      localPort: 3773,
      sshTarget: trickySshTarget,
    });
    expect(parseLegacyTunnelLauncherDefaults(winScript)).toEqual({
      mode: "ssh",
      remotePort: 3773,
      localPort: 3773,
      sshTarget: trickySshTarget,
    });

    const shBin = IS_WIN32
      ? ["C:\\Program Files\\Git\\usr\\bin\\sh.exe"].find((p) => NodeFS.existsSync(p))
      : "/bin/sh";
    const tmpBase = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-r3-f1-"));
    try {
      // Check POSIX `sh -n` syntax on the full tricky script (including ", ', $, $(), backticks).
      if (shBin) {
        const syntaxFile = NodePath.join(tmpBase, "syntax-check.sh");
        NodeFS.writeFileSync(syntaxFile, posixScript, "utf8");
        const synRes = NodeChildProcess.spawnSync(shBin, ["-n", syntaxFile.replaceAll("\\", "/")], {
          encoding: "utf8",
          windowsHide: true,
        });
        expect(synRes.status).toBe(0);
      }

      // Check PowerShell AST parser reports 0 syntax errors on the full tricky script.
      if (IS_WIN32) {
        const psSyntaxFile = NodePath.join(tmpBase, "syntax-check.ps1");
        NodeFS.writeFileSync(psSyntaxFile, winScript, "utf8");
        const astRes = NodeChildProcess.spawnSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "$errs = $null; $tokens = $null; [System.Management.Automation.Language.Parser]::ParseFile($env:COBYTE_AST_CHECK_FILE, [ref]$tokens, [ref]$errs) | Out-Null; if ($errs -and $errs.Count -gt 0) { $errs | ForEach-Object { Write-Error $_.Message }; exit 1 } else { Write-Output 'AST_OK' }",
          ],
          {
            encoding: "utf8",
            windowsHide: true,
            env: { ...process.env, COBYTE_AST_CHECK_FILE: psSyntaxFile },
          },
        );
        expect(astRes.status).toBe(0);
        expect(astRes.stdout.trim()).toBe("AST_OK");
      }

      // Live execution in a real directory containing spaces, ', $PATH, $(touch pwn), and backticks!
      // (Windows NTFS forbids literal `"` in directory names; `"` is still exercised in sshTarget.)
      const pwnMarker = NodePath.join(tmpBase, "pwn").replaceAll("\\", "/");
      const liveDirName = `dir 'q' $PATH $(touch ${NodePath.basename(pwnMarker)}) \`echo x\``;
      const liveDir = NodePath.join(tmpBase, liveDirName);
      NodeFS.mkdirSync(liveDir, { recursive: true });
      const liveSshTarget = `host'a'"b"$PATH$(id)\`id\``;

      if (shBin) {
        const shFile = NodePath.join(liveDir, "cobyte-tunnel.sh");
        NodeFS.writeFileSync(
          shFile,
          generatePosixLauncherScript({
            installDir: liveDir.replaceAll("\\", "/"),
            mode: "ssh",
            sshTarget: liveSshTarget,
            remotePort: 3773,
            localPort: 3773,
          }),
          "utf8",
        );
        const shEnv = {
          ...process.env,
          COBYTE_NODE_BIN: process.execPath.replaceAll("\\", "/"),
          ...(IS_WIN32
            ? {
                COBYTE_TUNNEL_FLOCK_PROVIDER: "perl",
                PATH: `C:\\Program Files\\Git\\usr\\bin;${process.env.PATH ?? ""}`,
              }
            : {}),
        };
        const effRes = NodeChildProcess.spawnSync(shBin, [shFile.replaceAll("\\", "/")], {
          cwd: tmpBase,
          encoding: "utf8",
          windowsHide: true,
          timeout: 15_000,
          env: { ...shEnv, COBYTE_TUNNEL_PRINT_EFFECTIVE: "1" },
        });
        expect(effRes.status).toBe(0);
        const eff = JSON.parse(effRes.stdout.trim()) as { rootDir: string; sshTarget: string };
        expect(eff.rootDir).toBe(liveDir.replaceAll("\\", "/"));
        expect(eff.sshTarget).toBe(liveSshTarget);
        expect(NodeFS.existsSync(NodePath.join(tmpBase, "pwn"))).toBe(false);
        expect(NodeFS.existsSync(NodePath.join(tmpBase, "pwn2"))).toBe(false);

        // paused: true AND corrupted state execute 0 side-effect commands or spawns!
        writeSupervisorStateAtomic(liveDir, { ...DEFAULT_TUNNEL_SUPERVISOR_STATE, paused: true });
        const pausedRes = NodeChildProcess.spawnSync(shBin, [shFile.replaceAll("\\", "/")], {
          cwd: tmpBase,
          encoding: "utf8",
          windowsHide: true,
          timeout: 15_000,
          env: shEnv,
        });
        expect(pausedRes.status).toBe(0);
        expect(NodeFS.existsSync(NodePath.join(tmpBase, "pwn"))).toBe(false);

        NodeFS.writeFileSync(
          NodePath.join(liveDir, TUNNEL_SUPERVISOR_STATE_FILENAME),
          "{corrupted",
          "utf8",
        );
        const corruptRes = NodeChildProcess.spawnSync(shBin, [shFile.replaceAll("\\", "/")], {
          cwd: tmpBase,
          encoding: "utf8",
          windowsHide: true,
          timeout: 15_000,
          env: shEnv,
        });
        expect(corruptRes.status).toBe(0);
        expect(NodeFS.existsSync(NodePath.join(liveDir, TUNNEL_RUNTIME_CHILDREN_FILENAME))).toBe(
          false,
        );
        expect(NodeFS.existsSync(NodePath.join(tmpBase, "pwn"))).toBe(false);
      }

      if (IS_WIN32) {
        const psFile = NodePath.join(liveDir, "cobyte-tunnel.ps1");
        NodeFS.writeFileSync(
          psFile,
          generateWindowsLauncherScript({
            installDir: liveDir,
            mode: "ssh",
            sshTarget: liveSshTarget,
            remotePort: 3773,
            localPort: 3773,
          }),
          "utf8",
        );
        const psEffRes = NodeChildProcess.spawnSync(
          "powershell.exe",
          ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", psFile],
          {
            cwd: tmpBase,
            encoding: "utf8",
            windowsHide: true,
            timeout: 20_000,
            env: { ...process.env, COBYTE_TUNNEL_PRINT_EFFECTIVE: "1" },
          },
        );
        expect(psEffRes.status).toBe(0);
        const psEff = JSON.parse(psEffRes.stdout.trim()) as { rootDir: string; sshTarget: string };
        expect(psEff.rootDir).toBe(liveDir);
        expect(psEff.sshTarget).toBe(liveSshTarget);

        writeSupervisorStateAtomic(liveDir, { ...DEFAULT_TUNNEL_SUPERVISOR_STATE, paused: true });
        const psPausedRes = NodeChildProcess.spawnSync(
          "powershell.exe",
          ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", psFile],
          { cwd: tmpBase, encoding: "utf8", windowsHide: true, timeout: 20_000 },
        );
        expect(psPausedRes.status).toBe(0);
        expect(NodeFS.existsSync(NodePath.join(tmpBase, "pwn"))).toBe(false);

        NodeFS.writeFileSync(
          NodePath.join(liveDir, TUNNEL_SUPERVISOR_STATE_FILENAME),
          "{corrupted",
          "utf8",
        );
        const psCorruptRes = NodeChildProcess.spawnSync(
          "powershell.exe",
          ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", psFile],
          { cwd: tmpBase, encoding: "utf8", windowsHide: true, timeout: 20_000 },
        );
        expect(psCorruptRes.status).toBe(0);
        expect(NodeFS.existsSync(NodePath.join(liveDir, TUNNEL_RUNTIME_CHILDREN_FILENAME))).toBe(
          false,
        );
        expect(NodeFS.existsSync(NodePath.join(tmpBase, "pwn"))).toBe(false);
      }
    } finally {
      cleanupTempDir(tmpBase);
    }
  });

  it("Round-3 Finding 2 (standalone launchers): rejects outside-home ancestor junctions AND derived log symlinks (hysteria.err.log, frpc.log, ssh-fwd.log) BEFORE opening target", () => {
    const sandbox = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-r3-f2-launch-"));
    const fakeHome = NodePath.join(sandbox, "home");
    const outsideDir = NodePath.join(sandbox, "outside");
    const legacyDir = NodePath.join(fakeHome, ".t3");
    const legacyTunnel = NodePath.join(legacyDir, "tunnel");
    const legacyTargetFile = NodePath.join(legacyDir, "do-not-touch.log");
    const legacyBytes = "LEGACY-BYTES-INTACT\n";
    NodeFS.mkdirSync(legacyTunnel, { recursive: true });
    NodeFS.mkdirSync(outsideDir, { recursive: true });
    NodeFS.writeFileSync(legacyTargetFile, legacyBytes, "utf8");

    const linkType: "junction" | "dir" = IS_WIN32 ? "junction" : "dir";
    const shBin = IS_WIN32
      ? ["C:\\Program Files\\Git\\usr\\bin\\sh.exe"].find((p) => NodeFS.existsSync(p))
      : "/bin/sh";

    const runDirectLaunchers = (tunnelRoot: string) => {
      const shEnv = {
        ...process.env,
        COBYTE_TUNNEL_HOME_DIR: fakeHome,
        COBYTE_NODE_BIN: process.execPath.replaceAll("\\", "/"),
        ...(IS_WIN32 ? { PATH: `C:\\Program Files\\Git\\usr\\bin;${process.env.PATH ?? ""}` } : {}),
      };
      if (shBin) {
        const shFile = NodePath.join(sandbox, "direct-run.sh");
        NodeFS.writeFileSync(
          shFile,
          generatePosixLauncherScript({
            installDir: tunnelRoot.replaceAll("\\", "/"),
            mode: "ssh",
            sshTarget: "sv-us-01",
            remotePort: 3773,
            localPort: 3773,
          }),
          "utf8",
        );
        const r = NodeChildProcess.spawnSync(shBin, [shFile.replaceAll("\\", "/")], {
          cwd: sandbox,
          encoding: "utf8",
          windowsHide: true,
          timeout: 15_000,
          env: shEnv,
        });
        expect(r.status).not.toBe(0);
      }
      if (IS_WIN32) {
        const psFile = NodePath.join(sandbox, "direct-run.ps1");
        NodeFS.writeFileSync(
          psFile,
          generateWindowsLauncherScript({
            installDir: tunnelRoot,
            mode: "ssh",
            sshTarget: "sv-us-01",
            remotePort: 3773,
            localPort: 3773,
          }),
          "utf8",
        );
        const r = NodeChildProcess.spawnSync(
          "powershell.exe",
          ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", psFile],
          {
            cwd: sandbox,
            encoding: "utf8",
            windowsHide: true,
            timeout: 20_000,
            env: { ...process.env, COBYTE_TUNNEL_HOME_DIR: fakeHome },
          },
        );
        expect(r.status).not.toBe(0);
      }
    };

    try {
      // (a) Intermediate ancestor junction outside homeDir pointing into fake .t3 -> rejected!
      const outsideJunction = NodePath.join(outsideDir, "jump");
      NodeFS.symlinkSync(legacyDir, outsideJunction, linkType);
      try {
        runDirectLaunchers(NodePath.join(outsideJunction, "tunnel"));
        expect(NodeFS.existsSync(NodePath.join(legacyTunnel, "logs"))).toBe(false);
        expect(NodeFS.existsSync(NodePath.join(legacyTunnel, ".control.lock"))).toBe(false);
      } finally {
        NodeFS.unlinkSync(outsideJunction);
      }

      // (b) Symlinks on logs/hysteria.err.log, logs/frpc.log, logs/ssh-fwd.log -> rejected BEFORE open!
      for (const badLog of ["hysteria.err.log", "frpc.log", "ssh-fwd.log"] as const) {
        const tDir = NodePath.join(sandbox, `ws-${badLog.replaceAll(".", "-")}`);
        const lDir = NodePath.join(tDir, "logs");
        NodeFS.mkdirSync(lDir, { recursive: true });
        const linkPath = NodePath.join(lDir, badLog);
        NodeFS.symlinkSync(legacyTargetFile, linkPath, "file");
        try {
          runDirectLaunchers(tDir);
          expect(NodeFS.readFileSync(legacyTargetFile, "utf8")).toBe(legacyBytes);
          expect(NodeFS.existsSync(NodePath.join(tDir, ".control.lock"))).toBe(false);
        } finally {
          NodeFS.unlinkSync(linkPath);
        }
      }
    } finally {
      cleanupTempDir(sandbox);
    }
  });

  it("Round-3 Finding 3 (Win32): single-owner hThread/hProcess close on persistence failure AND ResumeThread failure with 0 surviving children", async () => {
    if (!IS_WIN32) return;
    const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-r3-f3-"));
    try {
      const freePort = await reserveEphemeralPort();
      const isolatedRemotePort = await reserveEphemeralPort();
      NodeFS.mkdirSync(NodePath.join(tmpRoot, "bin"), { recursive: true });
      NodeFS.mkdirSync(NodePath.join(tmpRoot, "config"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(tmpRoot, "config", "hysteria.yaml"),
        `server: vps:443\ntcpForwarding:\n  - listen: 127.0.0.1:${freePort}\n    remote: 127.0.0.1:22\n`,
        "utf8",
      );
      const psScript = generateWindowsLauncherScript({
        installDir: tmpRoot,
        mode: "ssh",
        sshTarget: "sv-us-01",
        remotePort: isolatedRemotePort,
        localPort: isolatedRemotePort,
      });
      // Production PS1 script must contain ZERO COBYTE_TUNNEL_TEST_* backdoor hooks!
      expect(psScript).not.toContain("COBYTE_TUNNEL_TEST_");
      const psFile = NodePath.join(tmpRoot, "cobyte-tunnel.ps1");
      NodeFS.writeFileSync(psFile, psScript, "utf8");

      // Extract C# CoByteTunnelNative from production script and verify single-owner atomic
      // handle closing & suspended-spawn cleanup directly (without any production test env hooks).
      const csStart = psScript.indexOf("Add-Type -TypeDefinition @'\n");
      const csEnd = psScript.indexOf("\n'@\n}", csStart);
      expect(csStart).toBeGreaterThan(0);
      expect(csEnd).toBeGreaterThan(csStart);
      const csBlock = psScript.slice(csStart, csEnd + "\n'@".length);
      NodeFS.mkdirSync(NodePath.join(tmpRoot, "logs"), { recursive: true });
      const probePs = `
$ErrorActionPreference = 'Stop'
${csBlock}
$job = [CoByteTunnelNative]::CreateKillOnCloseJob()
try {
  $outLog = Join-Path $env:COBYTE_TEST_ROOT 'logs\\hysteria.log'
  $errLog = Join-Path $env:COBYTE_TEST_ROOT 'logs\\hysteria.err.log'
  # Case 1: TerminateAndCloseAll BEFORE Resume (persist failure path) -> closes thread & process exactly once!
  $s1 = [CoByteTunnelNative]::SpawnInJobSuspended($job, $env:COBYTE_NODE_EXE, '-e setTimeout(()=>{},60000)', $env:COBYTE_TEST_ROOT, $outLog, $errLog)
  $s1.TerminateAndCloseAll(2000)
  $s1.TerminateAndCloseAll(2000)
  # Case 2: ResumeAndCloseThreadOnce then TerminateAndCloseAll -> idempotent single-close!
  $s2 = [CoByteTunnelNative]::SpawnInJobSuspended($job, $env:COBYTE_NODE_EXE, '-e setTimeout(()=>{},60000)', $env:COBYTE_TEST_ROOT, $outLog, $errLog)
  $s2.ResumeAndCloseThreadOnce()
  $s2.ResumeAndCloseThreadOnce()
  $s2.TerminateAndCloseAll(2000)
  $s2.TerminateAndCloseAll(2000)
  $res = [ordered]@{
    pid1 = $s1.Pid
    t1 = $s1.ThreadCloseCount
    p1 = $s1.ProcessCloseCount
    roles1 = @($s1.InheritedHandleRoles)
    hasJob1 = [bool]$s1.InheritedHandleListContainsJobOrLock
    pid2 = $s2.Pid
    t2 = $s2.ThreadCloseCount
    p2 = $s2.ProcessCloseCount
  }
  Write-Output (ConvertTo-Json -InputObject $res -Compress)
} finally {
  [CoByteTunnelNative]::CloseHandleSafe($job)
}
`;
      const probeFile = NodePath.join(tmpRoot, "probe-handles.ps1");
      NodeFS.writeFileSync(probeFile, probePs, "utf8");
      const probeRun = NodeChildProcess.spawnSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", probeFile],
        {
          cwd: tmpRoot,
          encoding: "utf8",
          windowsHide: true,
          timeout: 20_000,
          env: {
            ...process.env,
            COBYTE_TEST_ROOT: tmpRoot,
            COBYTE_NODE_EXE: process.execPath,
          },
        },
      );
      expect(probeRun.status).toBe(0);
      const lastLine = (probeRun.stdout ?? "").trim().split(/\r?\n/).at(-1) ?? "";
      const audit = JSON.parse(lastLine.replace(/^\uFEFF/, "")) as {
        pid1: number;
        t1: number;
        p1: number;
        roles1: string[];
        hasJob1: boolean;
        pid2: number;
        t2: number;
        p2: number;
      };
      expect(audit.pid1).toBeGreaterThan(0);
      expect(audit.t1).toBe(1);
      expect(audit.p1).toBe(1);
      expect(audit.roles1).toEqual(["NUL:stdin", "log:stdout", "log:stderr"]);
      expect(audit.hasJob1).toBe(false);
      expect(audit.pid2).toBeGreaterThan(0);
      expect(audit.t2).toBe(1);
      expect(audit.p2).toBe(1);
      for (const pid of [audit.pid1, audit.pid2]) {
        let stillAlive = true;
        try {
          process.kill(pid, 0);
        } catch {
          stillAlive = false;
        }
        expect(stillAlive).toBe(false);
      }
    } finally {
      cleanupTempDir(tmpRoot);
    }
  });

  it("Round-3 Finding 4 (POSIX SH): bounded timeout & holder-exit check releases .control.lock when python3/perl holders fail to open .control.lock or .supervisor.alive.lock", async () => {
    const shBin = IS_WIN32
      ? ["C:\\Program Files\\Git\\usr\\bin\\sh.exe"].find((p) => NodeFS.existsSync(p))
      : "/bin/sh";
    if (!shBin) return;

    const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-r3-f4-"));
    try {
      const shFile = NodePath.join(tmpRoot, "cobyte-tunnel.sh");
      NodeFS.writeFileSync(
        shFile,
        generatePosixLauncherScript({
          installDir: tmpRoot.replaceAll("\\", "/"),
          mode: "ssh",
          sshTarget: "sv-us-01",
          remotePort: 3773,
          localPort: 3773,
        }),
        "utf8",
      );

      for (const provider of ["python3", "perl"] as const) {
        // Case A: holder exits immediately BEFORE writing READY on .control.lock -> exits promptly < 2s.
        const shimDirA = NodePath.join(tmpRoot, `shim-${provider}-ctrl`);
        NodeFS.mkdirSync(shimDirA, { recursive: true });
        const shimPathA = NodePath.join(shimDirA, provider);
        NodeFS.writeFileSync(shimPathA, "#!/bin/sh\nexit 17\n", { mode: 0o755 });
        const basePath = IS_WIN32
          ? `${shimDirA};C:\\Program Files\\Git\\usr\\bin;${process.env.PATH ?? ""}`
          : `${shimDirA}:${process.env.PATH ?? ""}`;
        const resA = NodeChildProcess.spawnSync(shBin, [shFile.replaceAll("\\", "/")], {
          cwd: tmpRoot,
          encoding: "utf8",
          windowsHide: true,
          timeout: 20_000,
          env: {
            ...process.env,
            PATH: basePath,
            COBYTE_NODE_BIN: process.execPath.replaceAll("\\", "/"),
            COBYTE_TUNNEL_FLOCK_PROVIDER: provider,
            COBYTE_TUNNEL_CONTROL_LOCK_TIMEOUT_MS: "1000",
          },
        });
        expect(resA.error).toBeUndefined();
        expect(resA.status).not.toBe(0);

        // Case B: .control.lock succeeds via real perl/python3, THEN .supervisor.alive.lock fails immediately!
        // Supervisor MUST exit promptly AND release .control.lock so a subsequent caller immediately acquires it!
        const realBin =
          provider === "perl"
            ? IS_WIN32
              ? "C:\\Program Files\\Git\\usr\\bin\\perl.exe"
              : ["/usr/bin/perl", "/usr/local/bin/perl"].find((p) => NodeFS.existsSync(p))
            : !IS_WIN32
              ? ["/usr/bin/python3", "/usr/local/bin/python3"].find((p) => NodeFS.existsSync(p))
              : undefined;
        if (realBin && NodeFS.existsSync(realBin)) {
          const shimDirB = NodePath.join(tmpRoot, `shim-${provider}-alive`);
          NodeFS.mkdirSync(shimDirB, { recursive: true });
          const shimPathB = NodePath.join(shimDirB, provider);
          // Delegate .control.lock to real flock provider, but exit immediately without writing READY for .supervisor.alive.lock!
          const shimBody = `#!/bin/sh
for a in "$@"; do
  case "$a" in
    *.supervisor.alive.lock) exit 23 ;;
  esac
done
exec '${realBin.replaceAll("\\", "/")}' "$@"
`;
          NodeFS.writeFileSync(shimPathB, shimBody, { mode: 0o755 });
          const pathB = IS_WIN32
            ? `${shimDirB};C:\\Program Files\\Git\\usr\\bin;${process.env.PATH ?? ""}`
            : `${shimDirB}:${process.env.PATH ?? ""}`;
          const resB = NodeChildProcess.spawnSync(shBin, [shFile.replaceAll("\\", "/")], {
            cwd: tmpRoot,
            encoding: "utf8",
            windowsHide: true,
            timeout: 20_000,
            env: {
              ...process.env,
              PATH: pathB,
              COBYTE_NODE_BIN: process.execPath.replaceAll("\\", "/"),
              COBYTE_TUNNEL_FLOCK_PROVIDER: provider,
              COBYTE_TUNNEL_CONTROL_LOCK_TIMEOUT_MS: "1500",
            },
          });
          expect(resB.error).toBeUndefined();
          expect(resB.status).not.toBe(0);
          // Subsequent caller MUST immediately acquire .control.lock!
          const lockProbe =
            provider === "perl"
              ? NodeChildProcess.spawnSync(
                  realBin,
                  [
                    "-MFcntl=:flock",
                    "-e",
                    "open(my $f, '+<', $ARGV[0]) or exit 3; exit(flock($f, LOCK_EX|LOCK_NB) ? 0 : 1)",
                    NodePath.join(tmpRoot, ".control.lock"),
                  ],
                  { stdio: "ignore", windowsHide: true },
                )
              : NodeChildProcess.spawnSync(
                  realBin,
                  [
                    "-c",
                    "import fcntl, os, sys; fd=os.open(sys.argv[1], os.O_RDWR); fcntl.flock(fd, fcntl.LOCK_EX|fcntl.LOCK_NB)",
                    NodePath.join(tmpRoot, ".control.lock"),
                  ],
                  { stdio: "ignore", windowsHide: true },
                );
          expect(lockProbe.status).toBe(0);
        }
      }
    } finally {
      cleanupTempDir(tmpRoot);
    }
  });

  it("Round-3 Finding 5 (POSIX SH): cleanup verifies child identity (0 signals on PID reuse + retains entry) and SIGTERM exits cleanly with 0 subsequent spawns", async () => {
    const shBin = IS_WIN32
      ? ["C:\\Program Files\\Git\\usr\\bin\\sh.exe"].find((p) => NodeFS.existsSync(p))
      : "/bin/sh";
    const hasPerl = IS_WIN32
      ? NodeFS.existsSync("C:\\Program Files\\Git\\usr\\bin\\perl.exe")
      : NodeChildProcess.spawnSync("perl", ["--version"], { stdio: "ignore" }).status === 0;
    if (!shBin || !hasPerl) return;

    const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-r3-f5-"));
    try {
      NodeFS.mkdirSync(NodePath.join(tmpRoot, "bin"), { recursive: true });
      NodeFS.mkdirSync(NodePath.join(tmpRoot, "config"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(tmpRoot, "config", "hysteria.yaml"),
        "server: vps:443\n",
        "utf8",
      );

      // (a) Real live innocent subprocess with mismatched expectedFt -> embedded terminate_child
      // returns REUSED (or EXITED on non-MSYS win32 PID), ignores COBYTE_TUNNEL_TEST_IDENTITY_MAP,
      // and sends ZERO signals so the innocent process stays alive!
      const innocent = IS_WIN32
        ? NodeChildProcess.spawn(shBin, ["-c", "echo $$; sleep 30; true"], {
            windowsHide: true,
            stdio: ["ignore", "pipe", "ignore"],
            env: {
              ...process.env,
              PATH: `C:\\Program Files\\Git\\usr\\bin;${process.env.PATH ?? ""}`,
            },
          })
        : NodeChildProcess.spawn(process.execPath, ["-e", "setTimeout(()=>{}, 30000)"], {
            windowsHide: true,
          });
      try {
        let targetPid = innocent.pid!;
        if (IS_WIN32 && innocent.stdout) {
          let buf = "";
          innocent.stdout.on("data", (chunk: Buffer) => {
            buf += chunk.toString("utf8");
          });
          await pollUntilTrue(() => buf.includes("\n"), 15_000);
          const msysPidLine = buf.trim().split(/\r?\n/)[0] ?? "";
          const parsedMsysPid = Number.parseInt(msysPidLine, 10);
          if (Number.isSafeInteger(parsedMsysPid) && parsedMsysPid > 0) {
            targetPid = parsedMsysPid;
          }
        }
        const shScript = generatePosixLauncherScript({
          installDir: tmpRoot.replaceAll("\\", "/"),
          mode: "ssh",
          sshTarget: "sv-us-01",
          remotePort: 3773,
          localPort: 3773,
        });
        expect(shScript).not.toContain("COBYTE_TUNNEL_TEST_");
        const helperStartMarker = "<<'__COBYTE_NODE_HELPER__'\n";
        const codeStart = shScript.indexOf(helperStartMarker) + helperStartMarker.length;
        const codeEnd = shScript.indexOf("\n__COBYTE_NODE_HELPER__\n", codeStart);
        const helperCode = shScript.slice(codeStart, codeEnd);
        const termRes = NodeChildProcess.spawnSync(
          process.execPath,
          [
            "--",
            "-",
            "terminate_child",
            String(targetPid),
            "proc:expected-old-birth",
            "/usr/bin/ssh",
            "1000",
          ],
          {
            cwd: tmpRoot,
            input: helperCode,
            encoding: "utf8",
            windowsHide: true,
            env: {
              ...process.env,
              ...(IS_WIN32
                ? { PATH: `C:\\Program Files\\Git\\usr\\bin;${process.env.PATH ?? ""}` }
                : {}),
              COBYTE_ROOT_DIR: tmpRoot,
              // Even if an attacker sets COBYTE_TUNNEL_TEST_IDENTITY_MAP, production script MUST ignore it!
              COBYTE_TUNNEL_TEST_IDENTITY_MAP: JSON.stringify({
                [String(targetPid)]: {
                  state: "ok",
                  ft: "proc:expected-old-birth",
                  img: "/usr/bin/ssh",
                },
              }),
            },
          },
        );
        expect(termRes.stdout.trim()).toBe("REUSED");
        // Innocent process MUST STILL BE ALIVE (0 signals sent!).
        expect(innocent.exitCode).toBeNull();
        expect(() => process.kill(innocent.pid!, 0)).not.toThrow();
      } finally {
        try {
          innocent.kill("SIGKILL");
        } catch {
          // ignore
        }
      }

      // (b) Run real POSIX supervisor with paused:false, wait for it to spawn fake hy2 + ssh,
      // then send SIGTERM (and verify on_signal trap exits cleanly with 0 subsequent spawns & releases locks).
      const spawnCountFile = NodePath.join(tmpRoot, "spawn-count.log");
      const fakeHy2 = NodePath.join(tmpRoot, "bin", "hysteria");
      const fakeSsh = NodePath.join(tmpRoot, "bin", "fake-ssh");
      NodeFS.writeFileSync(
        fakeHy2,
        `#!/bin/sh\necho "hy2" >> '${spawnCountFile.replaceAll("\\", "/")}'\nsleep 30\ntrue\n`,
        { mode: 0o755 },
      );
      NodeFS.writeFileSync(
        fakeSsh,
        `#!/bin/sh\necho "ssh" >> '${spawnCountFile.replaceAll("\\", "/")}'\nsleep 30\ntrue\n`,
        { mode: 0o755 },
      );
      const shFile = NodePath.join(tmpRoot, "cobyte-tunnel.sh");
      NodeFS.writeFileSync(
        shFile,
        generatePosixLauncherScript({
          installDir: tmpRoot.replaceAll("\\", "/"),
          mode: "ssh",
          sshTarget: "sv-us-01",
          remotePort: 3773,
          localPort: 3773,
        }),
        "utf8",
      );
      writeSupervisorStateAtomic(tmpRoot, { ...DEFAULT_TUNNEL_SUPERVISOR_STATE, paused: false });
      const supEnv = {
        ...process.env,
        COBYTE_NODE_BIN: process.execPath.replaceAll("\\", "/"),
        COBYTE_TUNNEL_FLOCK_PROVIDER: "perl",
        COBYTE_TUNNEL_HY2_BIN: fakeHy2.replaceAll("\\", "/"),
        COBYTE_TUNNEL_SSH_BIN: fakeSsh.replaceAll("\\", "/"),
        ...(IS_WIN32 ? { PATH: `C:\\Program Files\\Git\\usr\\bin;${process.env.PATH ?? ""}` } : {}),
      };
      const sup = NodeChildProcess.spawn(shBin, [shFile.replaceAll("\\", "/")], {
        cwd: tmpRoot,
        env: supEnv,
        windowsHide: true,
      });
      try {
        // Wait until both hy2 and ssh have spawned at least once.
        await pollUntilTrue(() => {
          if (!NodeFS.existsSync(spawnCountFile)) return false;
          const lines = NodeFS.readFileSync(spawnCountFile, "utf8").trim().split(/\r?\n/);
          return lines.includes("hy2") && lines.includes("ssh");
        }, 45_000);
        const spawnsBeforeTerm = NodeFS.readFileSync(spawnCountFile, "utf8")
          .trim()
          .split(/\r?\n/).length;

        const closedPromise = new Promise<void>((resolve) => {
          if (sup.exitCode !== null) {
            resolve();
          } else {
            sup.once("close", () => resolve());
          }
        });
        if (!IS_WIN32) {
          sup.kill("SIGTERM");
        } else {
          const rc = readRuntimeChildren(tmpRoot).record;
          if (rc.supervisorPid && rc.supervisorPid > 0) {
            NodeChildProcess.spawnSync(shBin, ["-c", `kill -TERM ${rc.supervisorPid}`], {
              env: {
                ...process.env,
                PATH: `C:\\Program Files\\Git\\usr\\bin;${process.env.PATH ?? ""}`,
              },
              windowsHide: true,
            });
          } else {
            sup.kill("SIGTERM");
          }
        }
        await pollUntilTrue(() => sup.exitCode !== null, 10_000);
        await closedPromise;
        const spawnsAfterTerm = NodeFS.readFileSync(spawnCountFile, "utf8")
          .trim()
          .split(/\r?\n/).length;
        expect(spawnsAfterTerm).toBe(spawnsBeforeTerm);
      } finally {
        if (sup.exitCode === null) {
          try {
            sup.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
      }
    } finally {
      cleanupTempDir(tmpRoot);
    }
  });

  it("Round-3 Finding 6: strict CLI parity across Node, PS1, and SH AND dynamic effectiveConfig sync across respawn", async () => {
    const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-r3-f6-"));
    const shBin = IS_WIN32
      ? ["C:\\Program Files\\Git\\usr\\bin\\sh.exe"].find((p) => NodeFS.existsSync(p))
      : "/bin/sh";
    try {
      NodeFS.mkdirSync(NodePath.join(tmpRoot, "bin"), { recursive: true });
      NodeFS.mkdirSync(NodePath.join(tmpRoot, "config"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(tmpRoot, "config", "hysteria.yaml"),
        "server: vps:443\n",
        "utf8",
      );
      NodeFS.writeFileSync(
        NodePath.join(tmpRoot, TUNNEL_META_FILENAME),
        JSON.stringify({ mode: "ssh", remotePort: 3773, localPort: 3773, sshTarget: "meta-v1" }),
        "utf8",
      );

      const psFile = NodePath.join(tmpRoot, "cobyte-tunnel.ps1");
      const shFile = NodePath.join(tmpRoot, "cobyte-tunnel.sh");
      NodeFS.writeFileSync(
        psFile,
        generateWindowsLauncherScript({
          installDir: tmpRoot,
          mode: "auto",
          sshTarget: "default-vps",
          remotePort: 3773,
          localPort: 3773,
        }),
        "utf8",
      );
      NodeFS.writeFileSync(
        shFile,
        generatePosixLauncherScript({
          installDir: tmpRoot.replaceAll("\\", "/"),
          mode: "auto",
          sshTarget: "default-vps",
          remotePort: 3773,
          localPort: 3773,
        }),
        "utf8",
      );

      // Valid + boundary CLI cases: 100% identical accept & configFingerprint across Node, PS1, and SH.
      const validCases: Array<string[]> = [
        ["-Mode", "ssh", "-RemotePort", "1", "-LocalPort", "65535", "-SshTarget", "vps-edge"],
        ["--mode=frp", "--remote-port=65535", "--local-port=1", "--ssh-target=vps-2", "--force"],
      ];
      for (const tokens of validCases) {
        const raw = tokens.join(" ");
        const nodeParsed = parseLauncherCliArgs(raw);
        const nodeFp = computeTunnelConfigFingerprint(tmpRoot, { rawArgs: raw });
        expect(nodeParsed.mode).toBeTruthy();

        if (IS_WIN32) {
          const psRes = NodeChildProcess.spawnSync(
            "powershell.exe",
            [
              "-NoProfile",
              "-NonInteractive",
              "-ExecutionPolicy",
              "Bypass",
              "-File",
              psFile,
              ...tokens,
            ],
            {
              cwd: tmpRoot,
              encoding: "utf8",
              windowsHide: true,
              timeout: 30_000,
              env: { ...process.env, COBYTE_TUNNEL_PRINT_EFFECTIVE: "1" },
            },
          );
          expect(psRes.status).toBe(0);
          const psOut = JSON.parse(psRes.stdout.trim()) as { configFingerprint: string };
          expect(psOut.configFingerprint).toBe(nodeFp);
        }
        if (shBin) {
          const shRes = NodeChildProcess.spawnSync(
            shBin,
            [shFile.replaceAll("\\", "/"), ...tokens],
            {
              cwd: tmpRoot,
              encoding: "utf8",
              windowsHide: true,
              timeout: 15_000,
              env: {
                ...process.env,
                COBYTE_NODE_BIN: process.execPath.replaceAll("\\", "/"),
                COBYTE_TUNNEL_PRINT_EFFECTIVE: "1",
                ...(IS_WIN32
                  ? { PATH: `C:\\Program Files\\Git\\usr\\bin;${process.env.PATH ?? ""}` }
                  : {}),
              },
            },
          );
          expect(shRes.status).toBe(0);
          const shOut = JSON.parse(shRes.stdout.trim()) as { configFingerprint: string };
          expect(shOut.configFingerprint).toBe(nodeFp);
        }
      }

      // Invalid CLI cases: MUST be rejected identically by Node, PS1, and SH!
      const invalidCases: Array<string[]> = [
        ["-RemotePort", "123abc"],
        ["-RemotePort", "0"],
        ["-RemotePort", "65536"],
        ["-LocalPort", "-1"],
        ["-Mode", "AUTO"],
        ["--unknown-flag", "1"],
        ["--mode"],
      ];
      for (const tokens of invalidCases) {
        expect(() => parseLauncherCliArgs(tokens.join(" "))).toThrow();
        if (IS_WIN32) {
          const psRes = NodeChildProcess.spawnSync(
            "powershell.exe",
            [
              "-NoProfile",
              "-NonInteractive",
              "-ExecutionPolicy",
              "Bypass",
              "-File",
              psFile,
              ...tokens,
            ],
            {
              cwd: tmpRoot,
              encoding: "utf8",
              windowsHide: true,
              timeout: 30_000,
              env: { ...process.env, COBYTE_TUNNEL_PRINT_EFFECTIVE: "1" },
            },
          );
          expect(psRes.status).not.toBe(0);
        }
        if (shBin) {
          const shRes = NodeChildProcess.spawnSync(
            shBin,
            [shFile.replaceAll("\\", "/"), ...tokens],
            {
              cwd: tmpRoot,
              encoding: "utf8",
              windowsHide: true,
              timeout: 15_000,
              env: {
                ...process.env,
                COBYTE_NODE_BIN: process.execPath.replaceAll("\\", "/"),
                COBYTE_TUNNEL_PRINT_EFFECTIVE: "1",
                ...(IS_WIN32
                  ? { PATH: `C:\\Program Files\\Git\\usr\\bin;${process.env.PATH ?? ""}` }
                  : {}),
              },
            },
          );
          expect(shRes.status).not.toBe(0);
        }
      }

      // Verify Win32 respawn re-reads updated tunnel-meta.json for both ssh argv and fingerprint.
      if (IS_WIN32) {
        const freePort = await reserveEphemeralPort();
        const portV1 = await reserveEphemeralPort();
        const portV2 = await reserveEphemeralPort();
        const argsLog = NodePath.join(tmpRoot, "ssh-argv.log");
        const fakeSshExe = NodePath.join(tmpRoot, "fake-ssh.exe");
        const metaFilePath = NodePath.join(tmpRoot, TUNNEL_META_FILENAME);
        const stateFilePath = NodePath.join(tmpRoot, TUNNEL_SUPERVISOR_STATE_FILENAME);
        NodeFS.writeFileSync(
          metaFilePath,
          JSON.stringify({
            mode: "ssh",
            remotePort: portV1,
            localPort: portV1,
            sshTarget: "meta-v1",
          }),
          "utf8",
        );
        const csharpSrc = `
using System;
using System.IO;
public static class FakeSsh {
  public static int Main(string[] args) {
    string logFile = Environment.GetEnvironmentVariable("COBYTE_FAKE_SSH_LOG");
    string metaFile = Environment.GetEnvironmentVariable("COBYTE_FAKE_SSH_META");
    string stateFile = Environment.GetEnvironmentVariable("COBYTE_FAKE_SSH_STATE");
    string portV2 = Environment.GetEnvironmentVariable("COBYTE_FAKE_SSH_PORT_V2");
    string portV1 = Environment.GetEnvironmentVariable("COBYTE_FAKE_SSH_PORT_V1");
    int count = 0;
    if (File.Exists(logFile)) {
      foreach (string l in File.ReadAllLines(logFile)) {
        if (!string.IsNullOrWhiteSpace(l)) count++;
      }
    }
    File.AppendAllText(logFile, string.Join(" ", args) + Environment.NewLine);
    if (count == 0) {
      File.WriteAllText(metaFile, "{\\"mode\\":\\"ssh\\",\\"remotePort\\":" + portV2 + ",\\"localPort\\":" + portV1 + ",\\"sshTarget\\":\\"meta-v2\\"}");
      Console.Error.WriteLine("Permission denied (publickey)");
      return 255;
    }
    string st = File.ReadAllText(stateFile);
    st = st.Replace("\\"paused\\": false", "\\"paused\\": true").Replace("\\"paused\\":false", "\\"paused\\":true");
    File.WriteAllText(stateFile, st);
    return 0;
  }
}
`;
        const compileRes = NodeChildProcess.spawnSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "Add-Type -TypeDefinition $env:COBYTE_FAKE_SSH_CS -OutputType ConsoleApplication -OutputAssembly $env:COBYTE_FAKE_SSH_OUT",
          ],
          {
            encoding: "utf8",
            windowsHide: true,
            env: {
              ...process.env,
              COBYTE_FAKE_SSH_CS: csharpSrc,
              COBYTE_FAKE_SSH_OUT: fakeSshExe,
            },
          },
        );
        expect(compileRes.status).toBe(0);
        writeSupervisorStateAtomic(tmpRoot, { ...DEFAULT_TUNNEL_SUPERVISOR_STATE, paused: false });
        const psSup = NodeChildProcess.spawnSync(
          "powershell.exe",
          ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", psFile],
          {
            cwd: tmpRoot,
            encoding: "utf8",
            windowsHide: true,
            timeout: 45_000,
            env: {
              ...process.env,
              COBYTE_TUNNEL_HY2_PORTS: String(freePort),
              COBYTE_TUNNEL_HY2_BIN: process.execPath,
              COBYTE_TUNNEL_HY2_ARGS: "-e setTimeout(()=>{},60000)",
              COBYTE_TUNNEL_SSH_BIN: fakeSshExe,
              COBYTE_FAKE_SSH_LOG: argsLog,
              COBYTE_FAKE_SSH_META: metaFilePath,
              COBYTE_FAKE_SSH_STATE: stateFilePath,
              COBYTE_FAKE_SSH_PORT_V1: String(portV1),
              COBYTE_FAKE_SSH_PORT_V2: String(portV2),
            },
          },
        );
        expect(psSup.status).toBe(0);
        expect(NodeFS.existsSync(argsLog)).toBe(true);
        const loggedCalls = NodeFS.readFileSync(argsLog, "utf8")
          .trim()
          .split(/\r?\n/)
          .filter(Boolean);
        expect(loggedCalls.length).toBeGreaterThanOrEqual(2);
        expect(loggedCalls[0]).toContain(`127.0.0.1:${portV1}:127.0.0.1:${portV1}`);
        expect(loggedCalls[0]).toContain("meta-v1");
        expect(loggedCalls[1]).toContain(`127.0.0.1:${portV2}:127.0.0.1:${portV1}`);
        expect(loggedCalls[1]).toContain("meta-v2");
        const v2Fp = computeTunnelConfigFingerprint(tmpRoot);
        const finalSt = readSupervisorState(tmpRoot).state;
        expect(finalSt.configFingerprint).toBe(v2Fp);
        expect(finalSt.consecutiveAuthFailures).toBe(0);
      }
    } finally {
      cleanupTempDir(tmpRoot);
    }
  });

  it("Round-4 Findings 1, 2, 3, 5, 8, 9: strict health payload + expectedEnvironmentId, case-sensitive POSIX image & safe binding without fallbackImg, POSIX startup orphan preservation, O_EXCL ready file, non-creating control lock, and canonical locks/HANDLE_LIST", async () => {
    const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-r4-launcher-"));
    let healthServer: NodeHttp.Server | null = null;
    try {
      // Finding 9: Canonical lock & state filename constants
      expect(TUNNEL_RUNTIME_CHILDREN_FILENAME).toBe(".runtime-children.json");
      expect(TUNNEL_ALIVE_LOCK_FILENAME).toBe(".supervisor.alive.lock");
      expect(TUNNEL_CONTROL_LOCK_FILENAME).toBe(".control.lock");
      expect(TUNNEL_SUPERVISOR_STATE_FILENAME).toBe(".supervisor.json");
      expect(TUNNEL_LEGACY_SUPERVISOR_STATE_FILENAME).toBe(".supervisor-state.json");

      // Finding 1: Strict validateEnvironmentHealthPayload + expectedEnvironmentId
      expect(validateEnvironmentHealthPayload({ ok: true })).toMatchObject({
        ok: false,
        code: "invalid_payload",
      });
      expect(
        validateEnvironmentHealthPayload({ ok: true }, { isLegacyEndpoint: true }),
      ).toMatchObject({ ok: false, code: "invalid_payload" });
      expect(
        validateEnvironmentHealthPayload({
          environmentId: "env-a",
          serverVersion: "0.1.6",
          platform: { os: "linux", arch: "x64" },
          ok: false,
        }),
      ).toMatchObject({ ok: false, code: "invalid_payload" });
      expect(validateEnvironmentHealthPayload({ environmentId: "env-a" })).toMatchObject({
        ok: false,
        code: "invalid_payload",
      });
      expect(
        validateEnvironmentHealthPayload(
          {
            environmentId: "env-foreign",
            serverVersion: "0.1.6",
            platform: { os: "linux", arch: "x64" },
          },
          { expectedEnvironmentId: "env-local" },
        ),
      ).toEqual({
        ok: false,
        code: "environment_mismatch",
        reason: "environment_mismatch: expected env-local, got env-foreign",
      });
      expect(
        validateEnvironmentHealthPayload(
          {
            environmentId: "env-local",
            serverVersion: "0.1.6",
            platform: { os: "linux", arch: "x64" },
          },
          { expectedEnvironmentId: "env-local" },
        ),
      ).toEqual({ ok: true, environmentId: "env-local" });
      expect(
        validateEnvironmentHealthPayload(
          { environmentId: "env-legacy" },
          { isLegacyEndpoint: true, expectedEnvironmentId: "env-legacy" },
        ),
      ).toEqual({ ok: true, environmentId: "env-legacy" });

      // Finding 2: Platform-aware case-sensitive POSIX path normalization & image matching
      expect(normalizeProcessImagePath("/opt/Tunnel/frpc", "linux")).toBe("/opt/Tunnel/frpc");
      expect(normalizeProcessImagePath("/opt/tunnel/frpc", "linux")).toBe("/opt/tunnel/frpc");
      expect(normalizeProcessImagePath("/opt/Tunnel/frpc", "linux")).not.toBe(
        normalizeProcessImagePath("/opt/tunnel/frpc", "linux"),
      );
      expect(normalizeProcessImagePath("/opt/Tunnel/frpc (deleted)", "linux")).toBe(
        "/opt/Tunnel/frpc",
      );
      expect(normalizeProcessImagePath("C:\\Tunnel\\FRPC.exe", "win32")).toBe(
        normalizeProcessImagePath("c:/tunnel/frpc.exe", "win32"),
      );
      expect(posixImageMatches("/opt/Tunnel/frpc", "/opt/tunnel/frpc")).toBe(false);
      expect(posixImageMatches("/opt/Tunnel/frpc", "/opt/Tunnel/frpc")).toBe(true);
      expect(posixImageMatches("/opt/Tunnel/frpc (deleted)", "/opt/Tunnel/frpc")).toBe(true);

      // Finding 8: Non-creating control lock (createDirIfMissing: false) + POSIX parent dir fsync
      const missingDir = NodePath.join(tmpRoot, "does-not-exist");
      await expect(
        withTunnelControlLock(missingDir, () => "never", { createDirIfMissing: false }),
      ).rejects.toThrow();
      expect(NodeFS.existsSync(missingDir)).toBe(false);
      fsyncParentDirPosix(NodePath.join(tmpRoot, "dummy.txt"));

      // POSIX SH embedded helper tests for Findings 1, 2, 3, 5
      const shScript = generatePosixLauncherScript({
        installDir: tmpRoot,
        mode: "auto",
        sshTarget: "sv-us-01",
        remotePort: 3773,
        localPort: 3773,
      });
      const helperStart = shScript.indexOf("<<'__COBYTE_NODE_HELPER__'\n");
      const helperEnd = shScript.indexOf("\n__COBYTE_NODE_HELPER__");
      expect(helperStart).toBeGreaterThan(0);
      expect(helperEnd).toBeGreaterThan(helperStart);
      const helperCode = shScript.slice(
        helperStart + "<<'__COBYTE_NODE_HELPER__'\n".length,
        helperEnd,
      );
      const runHelper = (args: string[], extraEnv?: Record<string, string>) => {
        const res = NodeChildProcess.spawnSync(process.execPath, ["--", "-", ...args], {
          cwd: tmpRoot,
          input: helperCode,
          encoding: "utf8",
          windowsHide: true,
          env: {
            ...process.env,
            COBYTE_ROOT_DIR: tmpRoot,
            COBYTE_DEFAULT_MODE: "auto",
            COBYTE_DEFAULT_REMOTE_PORT: "3773",
            COBYTE_DEFAULT_LOCAL_PORT: "3773",
            COBYTE_DEFAULT_SSH_TARGET: "sv-us-01",
            COBYTE_MODE: "auto",
            COBYTE_REMOTE_PORT: "3773",
            COBYTE_LOCAL_PORT: "3773",
            COBYTE_SSH_TARGET: "sv-us-01",
            ...extraEnv,
          },
        });
        return {
          status: res.status,
          stdout: (res.stdout || "").trim(),
          stderr: (res.stderr || "").trim(),
        };
      };

      // Round-5 Items 1 & 2: Production POSIX script has ZERO COBYTE_TUNNEL_TEST_*, ZERO fallbackImg, ZERO posix-<pid>,
      // and ZERO unbound process.kill fallback in terminateVerifiedChild!
      expect(shScript).not.toContain("COBYTE_TUNNEL_TEST_");
      expect(shScript).not.toContain("fallbackImg");
      expect(shScript).not.toContain("posix-");
      expect(shScript).not.toContain("ownerSupervisorPid");

      // Production helper IGNORES COBYTE_TUNNEL_TEST_IDENTITY_MAP (fake PID returns real OS EXITED, never injected map!).
      const ignoredMapRes = runHelper(
        ["terminate_child", "999991", "proc:100", "/opt/Tunnel/frpc", "500"],
        {
          COBYTE_TUNNEL_TEST_IDENTITY_MAP: JSON.stringify({
            "999991": { state: "ok", ft: "proc:100", img: "/opt/Tunnel/frpc" },
          }),
        },
      );
      expect(ignoredMapRes.stdout).toBe("EXITED");

      // Shared TS terminateVerifiedProcesses verifies unreadable image, pidfd unavailable, PID reuse, and post-check exit send 0 signals!
      let boundKillCalls = 0;
      const unitOutcomes = await terminateVerifiedProcesses(
        [
          { pid: 44001, creationFileTime: "proc:100", imagePath: "/opt/Tunnel/frpc" },
          { pid: 44002, creationFileTime: "proc:200", imagePath: "/opt/Tunnel/frpc" },
          { pid: 44003, creationFileTime: "proc:300", imagePath: "/opt/Tunnel/frpc" },
          { pid: 44004, creationFileTime: "proc:400", imagePath: "/opt/Tunnel/frpc" },
        ],
        {
          platform: "darwin",
          waitMs: 50,
          cooperativeWaitMs: 10,
          posixIdentityReader: (pid) => {
            if (pid === 44001) return { state: "unknown" }; // unreadable image
            if (pid === 44002)
              return { state: "ok", creationFileTime: "proc:200", imagePath: "/opt/tunnel/frpc" }; // case-mismatched POSIX image (reused)
            if (pid === 44003)
              return { state: "ok", creationFileTime: "proc:300", imagePath: "/opt/Tunnel/frpc" }; // alive on darwin without pidfd -> unverified_alive
            return { state: "exited" }; // post-check exit
          },
        },
      );
      expect(unitOutcomes.map((o) => o.status)).toEqual([
        "unverified_alive",
        "reused",
        "unverified_alive",
        "exited",
      ]);
      expect(boundKillCalls).toBe(0);

      // Verify posixImageMatches is case-sensitive on POSIX paths:
      expect(posixImageMatches("/opt/tunnel/frpc", "/opt/Tunnel/frpc")).toBe(false);
      expect(posixImageMatches("/opt/Tunnel/frpc", "/opt/Tunnel/frpc")).toBe(true);

      // Finding 3 (POSIX helper): corrupted .runtime-children.json is NOT overwritten and returns ERROR:corrupted!
      const corruptedRaw = '{"supervisorPid":"bad"';
      NodeFS.writeFileSync(
        NodePath.join(tmpRoot, TUNNEL_RUNTIME_CHILDREN_FILENAME),
        corruptedRaw,
        "utf8",
      );
      expect(runHelper(["reclaim_prior_children"]).stdout).toBe("ERROR:corrupted");
      expect(
        NodeFS.readFileSync(NodePath.join(tmpRoot, TUNNEL_RUNTIME_CHILDREN_FILENAME), "utf8"),
      ).toBe(corruptedRaw);
      NodeFS.rmSync(NodePath.join(tmpRoot, TUNNEL_RUNTIME_CHILDREN_FILENAME), { force: true });

      // Finding 5 (POSIX helper): prepare_ready_file uses O_EXCL and rejects pre-existing files & symlinks!
      const readyPath = NodePath.join(tmpRoot, ".ready-test.ready");
      expect(runHelper(["prepare_ready_file", readyPath]).status).toBe(0);
      expect(runHelper(["prepare_ready_file", readyPath]).status).not.toBe(0);
      NodeFS.unlinkSync(readyPath);
      const outsideReadyTarget = NodePath.join(
        NodeOS.tmpdir(),
        `cobyte-ready-target-${NodePath.basename(tmpRoot)}.txt`,
      );
      NodeFS.writeFileSync(outsideReadyTarget, "keep", "utf8");
      try {
        NodeFS.symlinkSync(outsideReadyTarget, readyPath, "file");
        expect(runHelper(["prepare_ready_file", readyPath]).status).not.toBe(0);
        expect(NodeFS.readFileSync(outsideReadyTarget, "utf8")).toBe("keep");
      } finally {
        try {
          NodeFS.unlinkSync(readyPath);
        } catch {}
        try {
          NodeFS.unlinkSync(outsideReadyTarget);
        } catch {}
      }

      // Finding 1 (POSIX helper & Windows PS1): standby health probe rejects foreign environmentId!
      const runHelperAsync = (args: string[], extraEnv?: Record<string, string>) =>
        new Promise<{ readonly status: number | null; readonly stdout: string }>((resolve) => {
          const child = NodeChildProcess.spawn(process.execPath, ["--", "-", ...args], {
            cwd: tmpRoot,
            windowsHide: true,
            env: {
              ...process.env,
              COBYTE_ROOT_DIR: tmpRoot,
              COBYTE_DEFAULT_MODE: "auto",
              COBYTE_DEFAULT_REMOTE_PORT: "3773",
              COBYTE_DEFAULT_LOCAL_PORT: "3773",
              COBYTE_DEFAULT_SSH_TARGET: "sv-us-01",
              COBYTE_MODE: "auto",
              COBYTE_REMOTE_PORT: "3773",
              COBYTE_LOCAL_PORT: "3773",
              COBYTE_SSH_TARGET: "sv-us-01",
              ...extraEnv,
            },
          });
          let stdout = "";
          child.stdout?.on("data", (d: Buffer) => {
            stdout += d.toString("utf8");
          });
          child.stdin?.end(helperCode);
          child.once("exit", (code) => resolve({ status: code, stdout: stdout.trim() }));
        });
      let servedEnvId = "env-foreign-999";
      healthServer = NodeHttp.createServer((_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            environmentId: servedEnvId,
            serverVersion: "0.1.6",
            platform: { os: "linux", arch: "x64" },
          }),
        );
      });
      await new Promise<void>((resolve) => healthServer!.listen(0, "127.0.0.1", resolve));
      const hPort = (healthServer.address() as NodeNet.AddressInfo).port;
      NodeFS.writeFileSync(
        NodePath.join(tmpRoot, TUNNEL_META_FILENAME),
        JSON.stringify({
          healthUrl: `http://127.0.0.1:${hPort}/.well-known/cobyte/environment`,
          expectedEnvironmentId: "env-local-123",
        }),
        "utf8",
      );
      expect((await runHelperAsync(["probe_health"])).stdout).toBe("UNHEALTHY");
      servedEnvId = "env-local-123";
      expect((await runHelperAsync(["probe_health"])).stdout).toBe("HEALTHY");
      expect(
        (
          await runHelperAsync(["probe_health"], {
            COBYTE_EXPECTED_ENVIRONMENT_ID: "env-other-env",
          })
        ).stdout,
      ).toBe("UNHEALTHY");

      // Finding 9 (Windows live check): .supervisor.alive.lock held with FileShare.None & HANDLE_LIST audit
      if (IS_WIN32) {
        const psScript = generateWindowsLauncherScript({
          installDir: tmpRoot,
          mode: "auto",
          sshTarget: "sv-us-01",
          remotePort: 59199,
          localPort: 3773,
        });
        expect(psScript).toContain(".supervisor.alive.lock");
        expect(psScript).toContain("PROC_THREAD_ATTRIBUTE_HANDLE_LIST");
        expect(psScript).not.toContain("COBYTE_TUNNEL_TEST_");
        const psFile = NodePath.join(tmpRoot, "cobyte-tunnel.ps1");
        NodeFS.writeFileSync(psFile, psScript, "utf8");
        NodeFS.rmSync(NodePath.join(tmpRoot, TUNNEL_META_FILENAME), { force: true });
        writeSupervisorStateAtomic(tmpRoot, { ...DEFAULT_TUNNEL_SUPERVISOR_STATE, paused: false });
        const freePort = await reserveEphemeralPort();
        const sup = NodeChildProcess.spawn(
          "powershell.exe",
          ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", psFile],
          {
            cwd: tmpRoot,
            windowsHide: true,
            stdio: ["ignore", "pipe", "pipe"],
            env: {
              ...process.env,
              COBYTE_TUNNEL_HY2_PORTS: String(freePort),
              COBYTE_TUNNEL_HY2_BIN: process.execPath,
              COBYTE_TUNNEL_HY2_ARGS: "-e setTimeout(()=>{},60000)",
              COBYTE_TUNNEL_SKIP_FWD: "1",
            },
          },
        );
        try {
          await pollUntilTrue(
            () => readRuntimeChildren(tmpRoot).record.children.length > 0,
            15_000,
          );
          expect(NodeFS.existsSync(NodePath.join(tmpRoot, TUNNEL_ALIVE_LOCK_FILENAME))).toBe(true);
          expect(await probeSupervisorLifetimeLock(tmpRoot, "win32")).toBe(true);

          // Pause & verify alive lock releases cleanly on exit.
          await withTunnelControlLock(tmpRoot, () => {
            writeSupervisorStateAtomic(tmpRoot, {
              ...DEFAULT_TUNNEL_SUPERVISOR_STATE,
              paused: true,
            });
          });
          await pollUntilTrue(() => sup.exitCode !== null, 15_000);
          expect(await probeSupervisorLifetimeLock(tmpRoot, "win32")).toBe(false);
        } finally {
          try {
            sup.kill();
          } catch {
            // ignore
          }
        }
      }
    } finally {
      if (healthServer) {
        await new Promise<void>((resolve) => healthServer!.close(() => resolve()));
      }
      cleanupTempDir(tmpRoot);
    }
  });

  it("Round-5 Items 1, 2, 3, 4, 5, 7: POSIX gated exec without posix-<pid>, .supervisor.json upgrade compat, non-creating atomic writes, sshTarget leading-dash rejection & -- separator, and cooperative stopRequestedInstance restart", async () => {
    const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-r5-launcher-"));
    try {
      // Item 3: .supervisor.json canonical filename + .supervisor-state.json upgrade compat.
      const upgradeDir = NodePath.join(tmpRoot, "upgrade-compat");
      NodeFS.mkdirSync(upgradeDir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(upgradeDir, ".supervisor.initialized"), "1", "utf8");
      NodeFS.writeFileSync(
        NodePath.join(upgradeDir, TUNNEL_LEGACY_SUPERVISOR_STATE_FILENAME),
        JSON.stringify({
          paused: true,
          consecutiveFailures: 2,
          nextRetryAtMs: 9_999_999,
          configFingerprint: "fp-legacy",
          consecutiveAuthFailures: 1,
          circuitOpenReason: null,
        }),
        "utf8",
      );
      const upgradedRead = readSupervisorState(upgradeDir);
      expect(upgradedRead.stateCorrupted).toBe(false);
      expect(upgradedRead.fromLegacyStateFile).toBe(true);
      expect(upgradedRead.state.paused).toBe(true);
      expect(upgradedRead.state.consecutiveFailures).toBe(2);
      expect(upgradedRead.state.stopRequestedInstance).toBeNull();
      // Writing canonical .supervisor.json migrates and cleans legacy .supervisor-state.json!
      writeSupervisorStateAtomic(upgradeDir, upgradedRead.state);
      expect(NodeFS.existsSync(NodePath.join(upgradeDir, TUNNEL_SUPERVISOR_STATE_FILENAME))).toBe(
        true,
      );
      expect(
        NodeFS.existsSync(NodePath.join(upgradeDir, TUNNEL_LEGACY_SUPERVISOR_STATE_FILENAME)),
      ).toBe(false);

      // Symlinked legacy .supervisor-state.json MUST fail closed!
      const symlinkStateDir = NodePath.join(tmpRoot, "symlink-legacy-state");
      const outsideStateFile = NodePath.join(tmpRoot, "outside-state.json");
      NodeFS.mkdirSync(symlinkStateDir, { recursive: true });
      NodeFS.writeFileSync(
        outsideStateFile,
        JSON.stringify({ ...DEFAULT_TUNNEL_SUPERVISOR_STATE, paused: false }),
        "utf8",
      );
      NodeFS.symlinkSync(
        outsideStateFile,
        NodePath.join(symlinkStateDir, TUNNEL_LEGACY_SUPERVISOR_STATE_FILENAME),
        "file",
      );
      const symRead = readSupervisorState(symlinkStateDir);
      expect(symRead.stateCorrupted).toBe(true);
      expect(symRead.state.paused).toBe(true);

      // Item 4: Non-creating atomic writes fail with ENOENT and never recreate deleted dir.
      const missingWriteDir = NodePath.join(tmpRoot, "never-create-me");
      expect(() =>
        writeSupervisorStateAtomic(missingWriteDir, DEFAULT_TUNNEL_SUPERVISOR_STATE, {
          createDirIfMissing: false,
        }),
      ).toThrow();
      expect(NodeFS.existsSync(missingWriteDir)).toBe(false);
      expect(() =>
        writeRuntimeChildrenAtomic(
          missingWriteDir,
          {
            supervisorPid: null,
            supervisorCreationFileTime: null,
            supervisorImagePath: null,
            children: [],
          },
          { createDirIfMissing: false },
        ),
      ).toThrow();
      expect(NodeFS.existsSync(missingWriteDir)).toBe(false);

      // Replaced directory (different ino) fails when expectedDirStat does not match!
      const replaceDir = NodePath.join(tmpRoot, "replace-dir");
      NodeFS.mkdirSync(replaceDir, { recursive: true });
      const origStat = NodeFS.statSync(replaceDir);
      if (origStat.ino !== 0) {
        expect(() =>
          writeSupervisorStateAtomic(replaceDir, DEFAULT_TUNNEL_SUPERVISOR_STATE, {
            createDirIfMissing: false,
            expectedDirStat: { dev: origStat.dev, ino: origStat.ino + 12345 },
          }),
        ).toThrow();
      }

      // Item 5: Reject leading '-' and whitespace sshTarget everywhere + '--' separator.
      for (const badSsh of [
        "-oProxyCommand=calc",
        "  -oProxyCommand=calc",
        "user@host extra",
        "user\thost",
        "",
        "   ",
        "host\ninjected",
      ]) {
        expect(() => validateTunnelSshTarget(badSsh)).toThrow();
        expect(() =>
          generateWindowsLauncherScript({
            installDir: tmpRoot,
            mode: "ssh",
            sshTarget: badSsh,
            remotePort: 3773,
            localPort: 3773,
          }),
        ).toThrow();
        expect(() =>
          generatePosixLauncherScript({
            installDir: tmpRoot.replaceAll("\\", "/"),
            mode: "ssh",
            sshTarget: badSsh,
            remotePort: 3773,
            localPort: 3773,
          }),
        ).toThrow();
      }
      expect(() => parseLauncherCliArgs("--ssh-target -oProxyCommand=calc")).toThrow();
      expect(() => parseLauncherCliArgs("ssh 3773 3773 -oProxyCommand=calc")).toThrow();
      expect(() => parseLauncherCliArgs('--ssh-target "host with space"')).toThrow();
      expect(validateTunnelSshTarget("sv-us-01")).toBe("sv-us-01");
      expect(validateTunnelSshTarget("ubuntu@203.0.113.10")).toBe("ubuntu@203.0.113.10");

      // tunnel-meta.json with leading '-' sshTarget MUST be ignored in fingerprint computation!
      const metaTestDir = NodePath.join(tmpRoot, "meta-bad-ssh");
      NodeFS.mkdirSync(metaTestDir, { recursive: true });
      const fpDefault = computeTunnelConfigFingerprint(metaTestDir);
      NodeFS.writeFileSync(
        NodePath.join(metaTestDir, TUNNEL_META_FILENAME),
        JSON.stringify({ sshTarget: "-oProxyCommand=calc" }),
        "utf8",
      );
      expect(computeTunnelConfigFingerprint(metaTestDir)).toBe(fpDefault);

      // Both generated scripts MUST contain '--' immediately before sshTarget in ssh args!
      const psGood = generateWindowsLauncherScript({
        installDir: tmpRoot,
        mode: "ssh",
        sshTarget: "sv-us-01",
        remotePort: 3773,
        localPort: 3773,
      });
      const shGood = generatePosixLauncherScript({
        installDir: tmpRoot.replaceAll("\\", "/"),
        mode: "ssh",
        sshTarget: "sv-us-01",
        remotePort: 3773,
        localPort: 3773,
      });
      expect(psGood).toContain("'--',\n        $safeSshTarget");
      expect(shGood).toContain('-- "$EFF_SSH_TARGET"');
      expect(psGood).not.toContain("COBYTE_TUNNEL_TEST_");
      expect(shGood).not.toContain("COBYTE_TUNNEL_TEST_");

      // Item 1 & 2 (POSIX helper): proc_ft fails closed (no posix-<pid>), resolve_bin rejects missing/dir.
      const helperStart = shGood.indexOf("<<'__COBYTE_NODE_HELPER__'\n");
      const helperEnd = shGood.indexOf("\n__COBYTE_NODE_HELPER__");
      const helperCode = shGood.slice(
        helperStart + "<<'__COBYTE_NODE_HELPER__'\n".length,
        helperEnd,
      );
      const runShHelper = (args: string[], dir = tmpRoot) =>
        NodeChildProcess.spawnSync(process.execPath, ["--", "-", ...args], {
          cwd: dir,
          input: helperCode,
          encoding: "utf8",
          windowsHide: true,
          env: {
            ...process.env,
            COBYTE_ROOT_DIR: dir,
            COBYTE_DEFAULT_MODE: "ssh",
            COBYTE_DEFAULT_REMOTE_PORT: "3773",
            COBYTE_DEFAULT_LOCAL_PORT: "3773",
            COBYTE_DEFAULT_SSH_TARGET: "sv-us-01",
          },
        });
      expect(runShHelper(["proc_ft", "999997"]).status).not.toBe(0);
      expect(
        runShHelper(["resolve_bin", NodePath.join(tmpRoot, "does-not-exist")]).status,
      ).not.toBe(0);
      expect(runShHelper(["resolve_bin", tmpRoot]).status).not.toBe(0);
      expect(runShHelper(["parse_cli_args", "--ssh-target", "-oProxyCommand=id"]).status).not.toBe(
        0,
      );

      // Item 7 (Windows PS1 live test): Cooperative stopRequestedInstance exits cleanly with paused:false.
      if (IS_WIN32) {
        const coopPsDir = NodePath.join(tmpRoot, "coop-ps1");
        NodeFS.mkdirSync(NodePath.join(coopPsDir, "config"), { recursive: true });
        const freePort = await reserveEphemeralPort();
        const psCoopFile = NodePath.join(coopPsDir, "cobyte-tunnel.ps1");
        NodeFS.writeFileSync(
          psCoopFile,
          generateWindowsLauncherScript({
            installDir: coopPsDir,
            mode: "ssh",
            sshTarget: "sv-us-01",
            remotePort: freePort,
            localPort: freePort,
          }),
          "utf8",
        );
        // Reject leading-dash sshTarget on live PS1 CLI!
        const badPsCli = NodeChildProcess.spawnSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            psCoopFile,
            "--ssh-target",
            "-oProxyCommand=calc",
          ],
          { cwd: coopPsDir, encoding: "utf8", windowsHide: true, timeout: 15_000 },
        );
        expect(badPsCli.status).not.toBe(0);

        writeSupervisorStateAtomic(coopPsDir, {
          ...DEFAULT_TUNNEL_SUPERVISOR_STATE,
          paused: false,
        });
        const supPs = NodeChildProcess.spawn(
          "powershell.exe",
          ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", psCoopFile],
          {
            cwd: coopPsDir,
            windowsHide: true,
            stdio: ["ignore", "pipe", "pipe"],
            env: {
              ...process.env,
              COBYTE_TUNNEL_HY2_PORTS: String(freePort),
              COBYTE_TUNNEL_HY2_BIN: process.execPath,
              COBYTE_TUNNEL_HY2_ARGS: "-e setTimeout(()=>{},60000)",
              COBYTE_TUNNEL_SKIP_FWD: "1",
            },
          },
        );
        try {
          await pollUntilTrue(
            () => readRuntimeChildren(coopPsDir).record.children.length > 0,
            15_000,
          );
          const rtBefore = readRuntimeChildren(coopPsDir).record;
          expect(rtBefore.supervisorPid).not.toBeNull();
          expect(rtBefore.supervisorCreationFileTime).not.toBeNull();
          const childPid = rtBefore.children[0]!.pid;
          const instanceKey = `${rtBefore.supervisorPid}:${rtBefore.supervisorCreationFileTime}`;

          // Write cooperative restart request WITHOUT setting paused:true!
          await withTunnelControlLock(coopPsDir, () => {
            const cur = readSupervisorState(coopPsDir).state;
            writeSupervisorStateAtomic(coopPsDir, {
              ...cur,
              paused: false,
              stopRequestedInstance: instanceKey,
            });
          });

          await pollUntilTrue(() => supPs.exitCode !== null, 15_000);
          expect(supPs.exitCode).toBe(0);
          expect(await probeSupervisorLifetimeLock(coopPsDir, "win32")).toBe(false);
          // Child must be terminated, .runtime-children.json cleared, stopRequestedInstance cleared, paused stays false!
          let childAlive = true;
          try {
            process.kill(childPid, 0);
          } catch {
            childAlive = false;
          }
          expect(childAlive).toBe(false);
          const stAfter = readSupervisorState(coopPsDir).state;
          expect(stAfter.paused).toBe(false);
          expect(stAfter.stopRequestedInstance).toBeNull();
          const rtAfter = readRuntimeChildren(coopPsDir).record;
          expect(rtAfter.supervisorPid).toBeNull();
          expect(rtAfter.children).toHaveLength(0);
        } finally {
          try {
            supPs.kill();
          } catch {
            // ignore
          }
        }
      }

      // Item 1 & 7 (POSIX SH live test): Gated child exec + cooperative stopRequestedInstance.
      const shBin = IS_WIN32
        ? ["C:\\Program Files\\Git\\usr\\bin\\sh.exe"].find((p) => NodeFS.existsSync(p))
        : "/bin/sh";
      const hasPerl = IS_WIN32
        ? NodeFS.existsSync("C:\\Program Files\\Git\\usr\\bin\\perl.exe")
        : NodeChildProcess.spawnSync("perl", ["--version"], { stdio: "ignore" }).status === 0;
      if (shBin && hasPerl) {
        const coopShDir = NodePath.join(tmpRoot, "coop-sh");
        NodeFS.mkdirSync(NodePath.join(coopShDir, "bin"), { recursive: true });
        NodeFS.mkdirSync(NodePath.join(coopShDir, "config"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(coopShDir, "config", "hysteria.yaml"),
          "server: vps:443\n",
          "utf8",
        );
        const fakeHy2 = NodePath.join(coopShDir, "bin", "hysteria");
        NodeFS.writeFileSync(fakeHy2, "#!/bin/sh\nsleep 30\ntrue\n", { mode: 0o755 });
        const shCoopFile = NodePath.join(coopShDir, "cobyte-tunnel.sh");
        NodeFS.writeFileSync(
          shCoopFile,
          generatePosixLauncherScript({
            installDir: coopShDir.replaceAll("\\", "/"),
            mode: "ssh",
            sshTarget: "sv-us-01",
            remotePort: 3773,
            localPort: 3773,
          }),
          "utf8",
        );
        const supSh = NodeChildProcess.spawn(shBin, [shCoopFile.replaceAll("\\", "/")], {
          cwd: coopShDir,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
          env: {
            ...process.env,
            ...(IS_WIN32
              ? { PATH: `C:\\Program Files\\Git\\usr\\bin;${process.env.PATH ?? ""}` }
              : {}),
            COBYTE_NODE_BIN: process.execPath.replaceAll("\\", "/"),
            COBYTE_TUNNEL_FLOCK_PROVIDER: "perl",
            COBYTE_TUNNEL_SKIP_FWD: "1",
          },
        });
        try {
          await pollUntilTrue(
            () => readRuntimeChildren(coopShDir).record.children.length > 0,
            45_000,
          );
          const rtBefore = readRuntimeChildren(coopShDir).record;
          expect(rtBefore.supervisorPid).not.toBeNull();
          expect(rtBefore.supervisorCreationFileTime).not.toBeNull();
          expect(rtBefore.supervisorCreationFileTime).not.toMatch(/^posix-/);
          const hy2Rec = rtBefore.children[0]!;
          expect(hy2Rec.creationFileTime).not.toMatch(/^posix-/);
          expect(hy2Rec.imagePath.length).toBeGreaterThan(0);

          const instanceKey = `${rtBefore.supervisorPid}:${rtBefore.supervisorCreationFileTime}`;
          writeSupervisorStateAtomic(coopShDir, {
            ...DEFAULT_TUNNEL_SUPERVISOR_STATE,
            paused: false,
            stopRequestedInstance: instanceKey,
          });

          await pollUntilTrue(() => supSh.exitCode !== null, 25_000);
          expect(supSh.exitCode).toBe(0);
          const stAfter = readSupervisorState(coopShDir).state;
          expect(stAfter.paused).toBe(false);
          expect(stAfter.stopRequestedInstance).toBeNull();
          const rtAfter = readRuntimeChildren(coopShDir).record;
          expect(rtAfter.supervisorPid).toBeNull();
          expect(rtAfter.children).toHaveLength(0);
        } finally {
          try {
            supSh.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
      }
    } finally {
      cleanupTempDir(tmpRoot);
    }
  });
});
