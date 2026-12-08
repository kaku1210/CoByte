import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@cobyte/shared/HostProcess";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { describe } from "vite-plus/test";

const installerNshUrl = new URL("../../resources/installer.nsh", import.meta.url);
const closeRunningAppScriptUrl = new URL("../../resources/close-running-app.ps1", import.meta.url);

describe("installer.nsh", () => {
  it.live(
    "defines valid installer/uninstaller macros, stays under NSIS string limits, and references close-running-app.ps1",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const installerNshPath = yield* path.fromFileUrl(installerNshUrl);
        const closeScriptPath = yield* path.fromFileUrl(closeRunningAppScriptUrl);

        assert.isTrue(
          yield* fs.exists(closeScriptPath),
          `expected ${closeScriptPath} to exist alongside installer.nsh`,
        );

        const content = yield* fs.readFileString(installerNshPath);
        const script = yield* fs.readFileString(closeScriptPath);

        assert.include(content, '!define COBYTE_INSTALLER_RESOURCES_DIR "${__FILEDIR__}"');
        assert.include(content, "!macro customHeader");
        assert.include(content, "!ifndef BUILD_UNINSTALLER");
        assert.include(content, "!macro customCheckAppRunning");
        assert.include(content, "!macro customInstall");
        assert.include(content, "!define _COBYTE_CHK_ID ${__LINE__}");
        assert.include(content, "!undef _COBYTE_CHK_ID");
        assert.include(content, "InitPluginsDir");
        assert.include(
          content,
          'File "/oname=$PLUGINSDIR\\close-running-app.ps1" "${COBYTE_INSTALLER_RESOURCES_DIR}\\close-running-app.ps1"',
        );
        assert.include(content, 'SetEnvironmentVariable(t "COBYTE_NSIS_INSTDIR", t "$INSTDIR")');
        assert.include(content, 'SetEnvironmentVariable(t "COBYTE_NSIS_INSTDIR", p 0)');
        assert.include(
          content,
          'MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)"',
        );
        assert.include(content, "Abort");

        // Use nsExec::Exec (always pushes exactly 1 value) and save/restore only $0 across all paths.
        assert.notInclude(
          content,
          "nsExec::ExecToStack",
          "nsExec::ExecToStack pushes 1 item on error vs 2 on success and can underflow the stack",
        );
        const execMatch = content.match(/nsExec::Exec\s+'([^']+)'/);
        assert.isNotNull(execMatch, "expected nsExec::Exec invocation in customCheckAppRunning");
        const execArg = execMatch![1]!;
        assert.include(execArg, "-ExecutionPolicy Bypass");
        assert.include(execArg, '-File "$PLUGINSDIR\\close-running-app.ps1"');
        assert.isBelow(
          execArg.length,
          300,
          "nsExec::Exec argument must stay well below NSIS_MAX_STRLEN (1024)",
        );

        const lines = content.split(/\r?\n/);
        for (const [index, line] of lines.entries()) {
          assert.isBelow(
            line.length,
            300,
            `installer.nsh line ${String(index + 1)} exceeds 300 chars (NSIS_MAX_STRLEN guard)`,
          );
        }

        const customCheckBlock = content.match(
          /!macro customCheckAppRunning([\s\S]*?)!macroend/,
        )?.[1];
        assert.isDefined(customCheckBlock, "expected customCheckAppRunning macro body");
        assert.notInclude(customCheckBlock!, "Push $1");
        assert.notInclude(customCheckBlock!, "Pop $1");
        assert.equal((customCheckBlock!.match(/\bPush \$0\b/g) ?? []).length, 1);
        // 1 Pop for nsExec::Exec status + 1 Pop on Abort path + 1 Pop on success path.
        assert.equal((customCheckBlock!.match(/\bPop \$0\b/g) ?? []).length, 3);

        // Keep close-running-app.ps1 strictly 7-bit ASCII so Windows PowerShell 5.1 parses it
        // identically across all system codepages (e.g. CP936/CP1252) without a UTF-8 BOM.
        assert.notMatch(
          script,
          /[^\x09\x0a\x0d\x20-\x7e]/,
          "close-running-app.ps1 must remain pure ASCII for Windows PowerShell 5.1 compatibility",
        );
        assert.include(script, "UninstallString");
        assert.include(script, "InstallLocation");
        assert.include(script, "CloseMainWindow()");
        assert.include(script, "taskkill.exe");
        assert.include(script, "Stop-Process");
        assert.include(script, "acp-mcp-bridge");
        assert.include(script, "agy.exe");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  // oxlint-disable-next-line cobyte/no-global-process-runtime -- Selects the Windows-only PowerShell validation suite.
  describe.runIf(process.platform === "win32")("Windows PowerShell validation", () => {
    it.live("parses close-running-app.ps1 with zero PowerShell syntax errors", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const scriptFile = yield* path.fromFileUrl(closeRunningAppScriptUrl);

        const handle = yield* spawner.spawn(
          ChildProcess.make(
            "powershell.exe",
            [
              "-NoLogo",
              "-NoProfile",
              "-NonInteractive",
              "-ExecutionPolicy",
              "Bypass",
              "-Command",
              `$tokens=$null; $errors=$null; [void][System.Management.Automation.Language.Parser]::ParseFile('${scriptFile.replace(/'/g, "''")}', [ref]$tokens, [ref]$errors); if ($errors.Count -gt 0) { $errors | ForEach-Object { [Console]::Error.WriteLine($_.Message) }; exit 1 }`,
            ],
            { stdin: "ignore" },
          ),
        );
        const stderr = yield* handle.stderr.pipe(Stream.decodeText(), Stream.mkString);
        assert.equal(Number(yield* handle.exitCode), 0, `PowerShell parse errors:\n${stderr}`);
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
    );

    it.live(
      "terminates target-dir processes and external parent daemons hosting acp-mcp-bridge in isolated temp dirs with spaces",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const env = yield* HostProcess.Environment;
          const systemRoot = env.SystemRoot ?? env.SYSTEMROOT ?? "C:\\Windows";
          const cmdExe = path.join(systemRoot, "System32", "cmd.exe");
          const scriptFile = yield* path.fromFileUrl(closeRunningAppScriptUrl);

          const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "cobyte-nsh-reap-" });
          const installDir = path.join(rootDir, "AI Program Files", "CoByte");
          const daemonDir = path.join(rootDir, "External Provider");
          yield* fs.makeDirectory(installDir, { recursive: true });
          yield* fs.makeDirectory(daemonDir, { recursive: true });

          // Use small copies of cmd.exe (~340 KB) so Windows starts and scans them quickly.
          const fakeAppExe = path.join(installDir, "CoByte.exe");
          const fakeDaemonExe = path.join(daemonDir, "fake-provider-daemon.exe");
          yield* fs.copyFile(cmdExe, fakeAppExe);
          yield* fs.copyFile(cmdExe, fakeDaemonExe);

          // Spawn a standalone headless CoByte.exe inside the target install dir.
          const standaloneApp = yield* spawner.spawn(
            ChildProcess.make(
              fakeAppExe,
              ["/d", "/c", "echo APP_READY & ping -n 60 127.0.0.1 >nul"],
              {
                stdin: "ignore",
                stdout: "pipe",
                stderr: "ignore",
              },
            ),
          );
          const standaloneReady = yield* standaloneApp.stdout.pipe(
            Stream.decodeText(),
            Stream.splitLines,
            Stream.runHead,
          );
          assert.isTrue(Option.isSome(standaloneReady));

          // Spawn an external parent daemon that starts a child target-dir CoByte.exe with acp-mcp-bridge in its CommandLine.
          const daemonScript = path.join(daemonDir, "spawn-bridge.cmd");
          yield* fs.writeFileString(
            daemonScript,
            `@echo off\r\n"${fakeAppExe}" /d /c "set MARKER=acp-mcp-bridge & echo DAEMON_READY & ping -n 60 127.0.0.1 >nul"\r\n`,
          );
          const externalDaemon = yield* spawner.spawn(
            ChildProcess.make(fakeDaemonExe, ["/d", "/c", daemonScript], {
              stdin: "ignore",
              stdout: "pipe",
              stderr: "ignore",
            }),
          );
          const daemonReady = yield* externalDaemon.stdout.pipe(
            Stream.decodeText(),
            Stream.splitLines,
            Stream.runHead,
          );
          assert.isTrue(
            Option.isSome(daemonReady) && daemonReady.value.includes("DAEMON_READY"),
            "simulated external daemon did not signal child readiness",
          );

          // Execute close-running-app.ps1 directly with registry scan disabled so live installations are untouched.
          const checker = yield* spawner.spawn(
            ChildProcess.make(
              "powershell.exe",
              [
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                scriptFile,
              ],
              {
                stdin: "ignore",
                extendEnv: true,
                env: {
                  COBYTE_NSIS_INSTDIR: installDir,
                  COBYTE_NSIS_APP_EXE: "CoByte.exe",
                  COBYTE_NSIS_SKIP_REGISTRY: "1",
                },
              },
            ),
          );

          assert.equal(Number(yield* checker.exitCode), 0);
          yield* standaloneApp.exitCode.pipe(Effect.timeout("5 seconds"));
          yield* externalDaemon.exitCode.pipe(Effect.timeout("5 seconds"));
        }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
    );
  });
});
