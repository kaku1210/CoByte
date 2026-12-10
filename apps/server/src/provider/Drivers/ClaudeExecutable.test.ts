// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as FileSystem from "effect/FileSystem";
import * as HostProcess from "@cobyte/shared/HostProcess";
import { SpawnExecutableResolution } from "@cobyte/shared/shell";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import {
  ClaudeExecutableFileCheck,
  ClaudeMissingNativeStubCheck,
  claudeProgramReader,
  claudeProgramWasReplaced,
  inspectClaudeExecutableResolution,
  isWindowsClaudeMissingNativeStub,
  isWindowsClaudeMissingNativeStubAsync,
  resolveClaudeCliExecutablePath,
  resolveClaudeSdkExecutablePath,
} from "./ClaudeExecutable.ts";

const NPM_DIR = "C:\\Users\\dev\\AppData\\Roaming\\npm";
const NPM_SHIM = `${NPM_DIR}\\claude.cmd`;
const NPM_PACKAGE_EXE = `${NPM_DIR}\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe`;
const NPM_PACKAGE_CLI = `${NPM_DIR}\\node_modules\\@anthropic-ai\\claude-code\\cli.js`;
const LOCAL_BIN_DIR = "C:\\Users\\dev\\.local\\bin";
const LOCAL_NATIVE_EXE = `${LOCAL_BIN_DIR}\\claude.exe`;
const WINGET_DIR = "C:\\Users\\dev\\AppData\\Local\\Microsoft\\WinGet";
const WINGET_SHIM = `${WINGET_DIR}\\Links\\claude.cmd`;
const WINGET_EXE = `${WINGET_DIR}\\Packages\\Anthropic.ClaudeCode_Microsoft.Winget.Source_8wekyb3d8bbwe\\claude.exe`;

function withWindowsResolution(input: {
  readonly resolvedCommand?: string | undefined;
  readonly resolveByPath?: (env: NodeJS.ProcessEnv) => string | undefined;
  readonly existingFiles?: ReadonlyArray<string>;
  readonly brokenStubs?: ReadonlyArray<string>;
}) {
  const existing = new Set(input.existingFiles ?? []);
  const broken = new Set(input.brokenStubs ?? []);
  return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(SpawnExecutableResolution, async (_cmd, _platform, env) =>
        input.resolveByPath ? input.resolveByPath(env) : input.resolvedCommand,
      ),
      Effect.provideService(ClaudeExecutableFileCheck, (filePath) => existing.has(filePath)),
      Effect.provideService(ClaudeMissingNativeStubCheck, (filePath) => broken.has(filePath)),
    );
}

describe("resolveClaudeSdkExecutablePath", () => {
  it.effect("follows an npm launcher shim to the packaged native binary", () =>
    Effect.gen(function* () {
      expect(
        yield* resolveClaudeSdkExecutablePath("claude", {}).pipe(
          withWindowsResolution({
            resolvedCommand: NPM_SHIM,
            existingFiles: [NPM_PACKAGE_EXE, NPM_PACKAGE_CLI],
          }),
        ),
      ).toBe(NPM_PACKAGE_EXE);
    }),
  );

  it.effect("follows the WinGet launcher to the package's native binary", () =>
    Effect.gen(function* () {
      expect(
        yield* resolveClaudeSdkExecutablePath("claude", {}).pipe(
          withWindowsResolution({ resolvedCommand: WINGET_SHIM, existingFiles: [WINGET_EXE] }),
        ),
      ).toBe(WINGET_EXE);
    }),
  );

  it.effect("follows .bat and .ps1 launcher shims the same way", () =>
    Effect.gen(function* () {
      for (const shim of [`${NPM_DIR}\\claude.bat`, `${NPM_DIR}\\claude.ps1`]) {
        expect(
          yield* resolveClaudeSdkExecutablePath("claude", {}).pipe(
            withWindowsResolution({
              resolvedCommand: shim,
              existingFiles: [NPM_PACKAGE_EXE],
            }),
          ),
        ).toBe(NPM_PACKAGE_EXE);
      }
    }),
  );

  it.effect("normalizes mixed-case shim extensions before matching", () =>
    Effect.gen(function* () {
      expect(
        yield* resolveClaudeSdkExecutablePath("claude", {}).pipe(
          withWindowsResolution({
            resolvedCommand: `${NPM_DIR}\\claude.CMD`,
            existingFiles: [NPM_PACKAGE_EXE],
          }),
        ),
      ).toBe(NPM_PACKAGE_EXE);
    }),
  );

  it.effect("falls back to cli.js when the package ships no native binary", () =>
    Effect.gen(function* () {
      expect(
        yield* resolveClaudeSdkExecutablePath("claude", {}).pipe(
          withWindowsResolution({
            resolvedCommand: NPM_SHIM,
            existingFiles: [NPM_PACKAGE_CLI],
          }),
        ),
      ).toBe(NPM_PACKAGE_CLI);
    }),
  );

  it.effect("returns the configured path when a shim has no known package entry", () =>
    Effect.gen(function* () {
      expect(
        yield* resolveClaudeSdkExecutablePath("claude", {}).pipe(
          withWindowsResolution({ resolvedCommand: NPM_SHIM }),
        ),
      ).toBe("claude");
    }),
  );

  it.effect(
    "skips a broken npm missing-native-binary stub and falls back to another claude.exe on PATH",
    () =>
      Effect.gen(function* () {
        const env = { PATH: `${NPM_DIR};${LOCAL_BIN_DIR}` };
        const resolveByPath = (lookupEnv: NodeJS.ProcessEnv) => {
          const entries = (lookupEnv.PATH ?? "").split(";").filter(Boolean);
          if (entries.includes(NPM_DIR)) return NPM_SHIM;
          if (entries.includes(LOCAL_BIN_DIR)) return LOCAL_NATIVE_EXE;
          return undefined;
        };
        const resolution = yield* inspectClaudeExecutableResolution("claude", env).pipe(
          withWindowsResolution({
            resolveByPath,
            existingFiles: [NPM_PACKAGE_EXE, LOCAL_NATIVE_EXE],
            brokenStubs: [NPM_PACKAGE_EXE],
          }),
        );
        expect(resolution).toEqual({
          sdkExecutablePath: LOCAL_NATIVE_EXE,
          cliExecutablePath: LOCAL_NATIVE_EXE,
          brokenNpmStubPath: NPM_PACKAGE_EXE,
          fellBackOnPath: true,
        });
        expect(
          yield* resolveClaudeCliExecutablePath("claude", env).pipe(
            withWindowsResolution({
              resolveByPath,
              existingFiles: [NPM_PACKAGE_EXE, LOCAL_NATIVE_EXE],
              brokenStubs: [NPM_PACKAGE_EXE],
            }),
          ),
        ).toBe(LOCAL_NATIVE_EXE);
      }),
  );

  it.effect("reports a broken npm stub when no working fallback exists on PATH", () =>
    Effect.gen(function* () {
      const env = { PATH: NPM_DIR };
      const resolveByPath = (lookupEnv: NodeJS.ProcessEnv) =>
        (lookupEnv.PATH ?? "").split(";").includes(NPM_DIR) ? NPM_SHIM : undefined;
      const resolution = yield* inspectClaudeExecutableResolution("claude", env).pipe(
        withWindowsResolution({
          resolveByPath,
          existingFiles: [NPM_PACKAGE_EXE],
          brokenStubs: [NPM_PACKAGE_EXE],
        }),
      );
      expect(resolution).toEqual({
        sdkExecutablePath: "claude",
        cliExecutablePath: "claude",
        brokenNpmStubPath: NPM_PACKAGE_EXE,
        fellBackOnPath: false,
      });
    }),
  );

  it.effect("does not search PATH for an explicit binaryPath pointing at a broken npm stub", () =>
    Effect.gen(function* () {
      const env = { PATH: `${NPM_DIR};${LOCAL_BIN_DIR}` };
      const resolution = yield* inspectClaudeExecutableResolution(NPM_SHIM, env).pipe(
        withWindowsResolution({
          resolvedCommand: NPM_SHIM,
          existingFiles: [NPM_PACKAGE_EXE, LOCAL_NATIVE_EXE],
          brokenStubs: [NPM_PACKAGE_EXE],
        }),
      );
      expect(resolution).toEqual({
        sdkExecutablePath: NPM_SHIM,
        cliExecutablePath: NPM_SHIM,
        brokenNpmStubPath: NPM_PACKAGE_EXE,
        fellBackOnPath: false,
      });
    }),
  );

  it.effect("detects @anthropic-ai/claude-code missing-native placeholder stubs on disk", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "claude-stub-" });
        const stubPath = NodePath.join(root, "stub-claude.exe");
        const pePath = NodePath.join(root, "real-claude.exe");
        const emptyPath = NodePath.join(root, "empty-claude.exe");
        const cmdPath = NodePath.join(root, "claude.cmd");

        NodeFS.writeFileSync(
          stubPath,
          'echo "Error: claude native binary not installed." >&2\nexit 1\n',
        );
        NodeFS.writeFileSync(pePath, Buffer.from([0x4d, 0x5a, 0x90, 0x00]));
        NodeFS.writeFileSync(emptyPath, "");
        NodeFS.writeFileSync(cmdPath, 'echo "Error: claude native binary not installed."\n');

        expect(isWindowsClaudeMissingNativeStub(stubPath)).toBe(true);
        expect(isWindowsClaudeMissingNativeStub(emptyPath)).toBe(true);
        expect(isWindowsClaudeMissingNativeStub(pePath)).toBe(false);
        expect(isWindowsClaudeMissingNativeStub(cmdPath)).toBe(false);

        expect(yield* Effect.promise(() => isWindowsClaudeMissingNativeStubAsync(stubPath))).toBe(
          true,
        );
        expect(yield* Effect.promise(() => isWindowsClaudeMissingNativeStubAsync(emptyPath))).toBe(
          true,
        );
        expect(yield* Effect.promise(() => isWindowsClaudeMissingNativeStubAsync(pePath))).toBe(
          false,
        );
        expect(yield* Effect.promise(() => isWindowsClaudeMissingNativeStubAsync(cmdPath))).toBe(
          false,
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "caches Windows executable resolution across back-to-back calls until TTL expires",
    () =>
      Effect.gen(function* () {
        let resolveCalls = 0;
        let fileCheckCalls = 0;
        let stubCheckCalls = 0;
        const env = { PATH: NPM_DIR };
        const resolveExecutable = async () => {
          resolveCalls += 1;
          return NPM_SHIM;
        };
        const fileCheck = async (filePath: string) => {
          fileCheckCalls += 1;
          return filePath === NPM_PACKAGE_EXE;
        };
        const stubCheck = async () => {
          stubCheckCalls += 1;
          return false;
        };
        const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(SpawnExecutableResolution, resolveExecutable),
            Effect.provideService(ClaudeExecutableFileCheck, fileCheck),
            Effect.provideService(ClaudeMissingNativeStubCheck, stubCheck),
          );

        const first = yield* inspectClaudeExecutableResolution("claude", env).pipe(provide);
        const second = yield* inspectClaudeExecutableResolution("claude", env).pipe(provide);
        expect(first.sdkExecutablePath).toBe(NPM_PACKAGE_EXE);
        expect(second).toEqual(first);
        expect(resolveCalls).toBe(1);
        expect(fileCheckCalls).toBe(1);
        expect(stubCheckCalls).toBe(1);

        yield* TestClock.adjust("31 seconds");
        const third = yield* inspectClaudeExecutableResolution("claude", env).pipe(provide);
        expect(third).toEqual(first);
        expect(resolveCalls).toBe(2);
        expect(fileCheckCalls).toBe(2);
        expect(stubCheckCalls).toBe(2);
      }),
  );

  it.effect(
    "deduplicates concurrent Windows resolutions and recovers if leader is interrupted",
    () =>
      Effect.gen(function* () {
        let resolveCalls = 0;
        let markStarted: (() => void) | undefined;
        const started = new Promise<void>((resolve) => {
          markStarted = resolve;
        });
        let releaseFirst: (() => void) | undefined;
        const env = { PATH: NPM_DIR };
        const resolveExecutable = async () => {
          resolveCalls += 1;
          if (resolveCalls === 1) {
            markStarted?.();
            await new Promise<void>((resolve) => {
              releaseFirst = resolve;
            });
          }
          return NPM_SHIM;
        };
        const fileCheck = async (filePath: string) => filePath === NPM_PACKAGE_EXE;
        const stubCheck = async () => false;
        const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(SpawnExecutableResolution, resolveExecutable),
            Effect.provideService(ClaudeExecutableFileCheck, fileCheck),
            Effect.provideService(ClaudeMissingNativeStubCheck, stubCheck),
          );

        const leader = yield* Effect.forkChild(
          inspectClaudeExecutableResolution("claude", env).pipe(provide),
        );
        yield* Effect.promise(() => started);
        const follower = yield* Effect.forkChild(
          inspectClaudeExecutableResolution("claude", env).pipe(provide),
        );
        yield* Effect.yieldNow;
        expect(resolveCalls).toBe(1);

        yield* Fiber.interrupt(leader);
        releaseFirst?.();
        const followerResult = yield* Fiber.join(follower);
        expect(followerResult.sdkExecutablePath).toBe(NPM_PACKAGE_EXE);
        expect(resolveCalls).toBe(2);
      }),
  );
});

describe("claudeProgramReader", () => {
  /** An install as the Claude installer lays it out: one file per version and a link. */
  const makeInstall = Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "claude-program-" });
    const bin = NodePath.join(root, "bin");
    const link = NodePath.join(bin, "claude");
    const version = (name: string) => {
      const file = NodePath.join(root, "versions", name);
      NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
      NodeFS.writeFileSync(file, "#!/bin/sh\n", { mode: 0o755 });
      return file;
    };
    NodeFS.mkdirSync(bin);
    NodeFS.symlinkSync(version("1.0.0"), link);
    return {
      bin,
      update: () => {
        NodeFS.unlinkSync(link);
        NodeFS.symlinkSync(version("1.0.1"), link);
      },
    };
  });

  it.effect("follows a bare command name through PATH", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { bin, update } = yield* makeInstall;
        const readProgram = yield* claudeProgramReader("claude", { PATH: bin });
        const startedFrom = yield* readProgram;
        expect(startedFrom).toBeDefined();
        expect(claudeProgramWasReplaced(startedFrom, yield* readProgram)).toBe(false);
        update();
        expect(claudeProgramWasReplaced(startedFrom, yield* readProgram)).toBe(true);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});
