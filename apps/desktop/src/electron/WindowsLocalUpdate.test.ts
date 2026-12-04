import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { describe } from "vite-plus/test";
import { LocalUpdateRequest, startLocalUpdateCoordinator } from "./WindowsLocalUpdate.ts";

const encodeRequest = Schema.encodeEffect(Schema.fromJsonString(LocalUpdateRequest));
const coordinator = new URL("../../resources/local-update.ps1", import.meta.url);

const runCoordinator = Effect.fn("test.runCoordinator")(function* (requestPath: string) {
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const handle = yield* spawner.spawn(
    ChildProcess.make(
      "powershell.exe",
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        yield* path.fromFileUrl(coordinator),
        "-RequestPath",
        requestPath,
        "-Quiet",
      ],
      { stdin: "ignore" },
    ),
  );
  return Number(yield* handle.exitCode);
});

const readWindowsFileVersion = Effect.fn("test.readWindowsFileVersion")(function* (
  filePath: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make("powershell.exe", [
          "-NoProfile",
          "-Command",
          `(Get-Item -LiteralPath '${filePath.replaceAll("'", "''")}').VersionInfo.FileVersion`,
        ]),
      );
      return (yield* handle.stdout.pipe(Stream.decodeText(), Stream.mkString)).trim();
    }),
  );
});

const resolvePowerShellExe = Effect.fn("test.resolvePowerShellExe")(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make("powershell.exe", [
          "-NoProfile",
          "-Command",
          "(Get-Process -Id $PID).Path",
        ]),
      );
      return (yield* handle.stdout.pipe(Stream.decodeText(), Stream.mkString)).trim();
    }),
  );
});

// oxlint-disable-next-line cobyte/no-global-process-runtime -- Select the native Windows tests during collection, before an Effect runtime exists.
describe.runIf(process.platform === "win32")("Windows local update", () => {
  it.live("installs into the current folder and verifies the installed version", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-local-update-" });
      const installDirectory = path.join(directory, "CoByte's Plus");
      yield* fs.makeDirectory(installDirectory);
      const installer = path.join(directory, "setup.cmd");
      const received = path.join(directory, "arguments.txt");
      const fail = path.join(directory, "fail");
      yield* fs.writeFileString(
        installer,
        `@echo off\r\n> "%~dp0arguments.txt" echo %*\r\nif exist "%~dp0fail" exit /b 2\r\n`,
      );
      // PowerShell's own executable, with its version resource, stands in for the installed client.
      const [executable = "", installedVersion = ""] = yield* Effect.scoped(
        Effect.gen(function* () {
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const handle = yield* spawner.spawn(
            ChildProcess.make("powershell.exe", [
              "-NoProfile",
              "-Command",
              "$f = (Get-Process -Id $PID).Path; $f; (Get-Item -LiteralPath $f).VersionInfo.FileVersion",
            ]),
          );
          return (yield* handle.stdout.pipe(Stream.decodeText(), Stream.mkString))
            .trim()
            .split(/\r?\n/);
        }),
      );
      const request = (targetVersion: string) =>
        Effect.gen(function* () {
          const requestPath = path.join(directory, "request.json");
          yield* fs.writeFileString(
            requestPath,
            yield* encodeRequest({ installer, installDirectory, executable, targetVersion }),
          );
          return requestPath;
        });

      assert.equal(yield* runCoordinator(yield* request(installedVersion)), 0);
      assert.equal(
        (yield* fs.readFileString(received)).trim(),
        `--updated /S /D=${installDirectory}`,
      );

      assert.equal(yield* runCoordinator(yield* request("0.0.0-not-installed")), 1);
      assert.include(yield* fs.readFileString(path.join(directory, "update.log")), "0.0.0");

      yield* fs.writeFileString(fail, "");
      assert.equal(yield* runCoordinator(yield* request(installedVersion)), 1);
      assert.include(yield* fs.readFileString(path.join(directory, "update.log")), "退出代码 2");
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.live("starts the coordinator on its own, from paths with spaces and quotes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-local-update-launch-" });
      const directory = path.join(parent, "更新 & it's");
      yield* fs.makeDirectory(directory);
      const script = path.join(directory, "coordinator.ps1");
      const requestPath = path.join(directory, "request.json");
      yield* fs.writeFileString(
        script,
        "﻿param([string]$RequestPath)\nSet-Content -LiteralPath ($RequestPath + '.started') -Value $PID\n",
      );
      const started = yield* fs.watch(directory).pipe(
        Stream.filter((event) => path.basename(event.path) === "request.json.started"),
        Stream.runHead,
        Effect.forkScoped,
      );
      yield* startLocalUpdateCoordinator({ script, requestPath });
      yield* Fiber.join(started);
      assert.isTrue(yield* fs.exists(`${requestPath}.started`));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.live(
    "performs an instant atomic directory swap from stagedDirectory without invoking NSIS and cleans up backup",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "cobyte-fast-swap-" });
        const installDirectory = path.join(directory, "CoByte App");
        const stagedDirectory = path.join(directory, ".cobyte-update-stage-test");
        yield* fs.makeDirectory(installDirectory, { recursive: true });
        yield* fs.makeDirectory(stagedDirectory, { recursive: true });

        // Copy powershell.exe into stagedDirectory and read its standalone PE FileVersion (without System32 .mui).
        const psExe = yield* resolvePowerShellExe();
        const exeName = "CoByte.exe";
        const executable = path.join(installDirectory, exeName);
        const stagedExe = path.join(stagedDirectory, exeName);
        yield* fs.writeFileString(path.join(installDirectory, "marker.txt"), "old-version");
        yield* fs.writeFileString(path.join(installDirectory, "Uninstall CoByte.exe"), "uninst");
        yield* fs.copyFile(psExe, stagedExe);
        yield* fs.writeFileString(path.join(stagedDirectory, "marker.txt"), "new-version");
        const stagedVersion = yield* readWindowsFileVersion(stagedExe);

        // Dummy NSIS installer that fails if fast swap unexpectedly falls back.
        const installer = path.join(directory, "should-not-run.cmd");
        const installerRanFlag = path.join(directory, "nsis-ran.txt");
        yield* fs.writeFileString(
          installer,
          `@echo off\r\n> "${installerRanFlag}" echo ran\r\nexit /b 9\r\n`,
        );

        const requestPath = path.join(directory, "request.json");
        yield* fs.writeFileString(
          requestPath,
          yield* encodeRequest({
            installer,
            installDirectory,
            executable,
            targetVersion: stagedVersion,
            stagedDirectory,
          }),
        );

        assert.equal(yield* runCoordinator(requestPath), 0);
        assert.isFalse(yield* fs.exists(installerRanFlag));
        assert.equal(
          yield* fs.readFileString(path.join(installDirectory, "marker.txt")),
          "new-version",
        );
        assert.equal(
          yield* fs.readFileString(path.join(installDirectory, "Uninstall CoByte.exe")),
          "uninst",
        );
        assert.isFalse(yield* fs.exists(stagedDirectory));
        const siblings = yield* fs.readDirectory(directory);
        assert.isFalse(siblings.some((name) => name.startsWith(".cobyte-update-backup-")));
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.live(
    "recovers when the parent process stalls after writing shutdownReadyPath instead of timing out",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "cobyte-stuck-parent-" });
        const installDirectory = path.join(directory, "CoByte");
        const stagedDirectory = path.join(directory, ".cobyte-update-stage-stuck");
        yield* fs.makeDirectory(installDirectory, { recursive: true });
        yield* fs.makeDirectory(stagedDirectory, { recursive: true });

        // Run a copy of powershell.exe from inside installDirectory to simulate a stuck CoByte.exe main process.
        const psExe = yield* resolvePowerShellExe();
        const stuckExe = path.join(installDirectory, "CoByte.exe");
        const stagedExe = path.join(stagedDirectory, "CoByte.exe");
        yield* fs.copyFile(psExe, stuckExe);
        yield* fs.copyFile(psExe, stagedExe);
        yield* fs.writeFileString(path.join(stagedDirectory, "swapped.txt"), "ok");
        const stagedVersion = yield* readWindowsFileVersion(stagedExe);

        const stuckProcess = yield* spawner.spawn(
          ChildProcess.make(
            stuckExe,
            ["-NoLogo", "-NoProfile", "-Command", "Start-Sleep -Seconds 60"],
            {
              stdin: "ignore",
              stdout: "ignore",
              stderr: "ignore",
            },
          ),
        );

        const shutdownReadyPath = path.join(directory, "shutdown-ready");
        yield* fs.writeFileString(shutdownReadyPath, `${stuckProcess.pid}\n`);

        const requestPath = path.join(directory, "request.json");
        yield* fs.writeFileString(
          requestPath,
          yield* encodeRequest({
            installer: path.join(directory, "unused.cmd"),
            installDirectory,
            executable: stuckExe,
            targetVersion: stagedVersion,
            stagedDirectory,
            parentPid: Number(stuckProcess.pid),
            shutdownReadyPath,
          }),
        );

        assert.equal(yield* runCoordinator(requestPath), 0);
        assert.equal(yield* fs.readFileString(path.join(installDirectory, "swapped.txt")), "ok");
        const log = yield* fs.readFileString(path.join(directory, "update.log"));
        assert.include(log, "滞留主进程");
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
});
