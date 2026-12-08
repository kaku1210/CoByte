// @effect-diagnostics nodeBuiltinImport:off - Tests use Node's glob matcher to verify electron-builder exclusions.
import * as NodeCrypto from "node:crypto";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { createPackageWithOptions, extractFile } from "@electron/asar";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { fromYaml } from "@cobyte/shared/schemaYaml";

import {
  buildDesktopBundles,
  copyDesktopBuildArtifacts,
  DesktopBuildManifestRestoreError,
  BundleNotSelfContainedError,
  BuildCommandFailedError,
  parseWslRuntimeArchiveMembers,
  readWorkspaceConfig,
  createBuildConfig,
  InvalidDesktopUpdateFeedUrlError,
  MissingDesktopUpdatePublishConfigError,
  InvalidMacPasskeyRpDomainError,
  InvalidMacPasskeyPublishableKeyError,
  UnsupportedDesktopBuildArchitectureError,
  MacPasskeySigningConfigurationResolutionError,
  MissingMacPasskeyProvisioningProfileError,
  packWindowsServerAsar,
  preflightDesktopUpdatePublishConfig,
  preflightWindowsDesktopBuild,
  renderMacPasskeyEntitlements,
  resolveAppUpdateFeedUrls,
  resolveDefaultUpdateRepository,
  resolveDesktopPublishConfig,
  resolveHeadDatabaseMigration,
  injectDatabaseMigrationIntoUpdateManifestYaml,
  injectDatabaseMigrationIntoUpdateManifests,
  resolveMacFileExclusions,
  resolveMacWebAuthnEntitlements,
  resolveMacPasskeySigningConfiguration,
  resolveMergedStageDependencies,
  resolveBuildOptions,
  stageWslRuntimeArchive,
  nextPlusBuildVersion,
  publishLocalUnpackedPayload,
  ancestorNodeModulesPaths,
  copyDirectoryPreservingSymlinks,
  writeLocalPackageInfo,
  LinuxBrowserSecretHostError,
  LinuxPackagedAppMissingError,
  MacPackagedAppMissingError,
  stageBrowserSecret,
  validateLinuxPackagedPayload,
  validateMacPackagedPayload,
  validateWindowsPackagedPayload,
  verifyPackagedBundleIsSelfContained,
  WindowsPrimaryNativeProbeError,
  WindowsDesktopBuildPrerequisitesMissingError,
  WindowsPackagedPayloadValidationError,
  WINDOWS_PACKAGED_PAYLOAD_FILE_LIMIT,
  WINDOWS_SERVER_ASAR_RESOURCE,
  WSL_RUNTIME_ARCHIVE_EXTRA_RESOURCE,
  WSL_RUNTIME_ARCHIVE_HASH_EXTRA_RESOURCE,
  WSL_RUNTIME_ARCHIVE_HASH_NAME,
  WSL_RUNTIME_ARCHIVE_NAME,
  wslRuntimeArchiveStem,
} from "./build-desktop-artifact.ts";
import {
  ReleasePackageManifestError,
  releasePackageFiles,
} from "./update-release-package-versions.ts";
import * as HostProcess from "@cobyte/shared/HostProcess";
import {
  DesktopLocalPackageInfo,
  LOCAL_PACKAGE_INFO_FILE,
  LOCAL_UNPACKED_DIR_NAME,
} from "@cobyte/contracts";
import { symlinksSupported } from "@cobyte/shared/testing/symlinks";

const encodeModuleUrl = Schema.encodeEffect(Schema.fromJsonString(Schema.String));
const decodePackageVersion = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ version: Schema.String })),
);

// Keeps pnpm from auto-installing TypeScript, a types-only peer, into the app.

const makeLinuxCliArchiveFixture = Effect.fn("test.makeLinuxCliArchiveFixture")(function* (input: {
  readonly root: string;
  readonly stem: string;
  readonly extraMembers?: ReadonlyArray<string>;
  readonly omitMembers?: ReadonlyArray<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const contentRoot = path.join(input.root, "content");
  const members = [
    `${input.stem}/t3`,
    `${input.stem}/client/index.html`,
    `${input.stem}/node_modules/node-pty/package.json`,
    `${input.stem}/node_modules/node-pty/build/Release/pty.node`,
    ...(input.extraMembers ?? []),
  ].filter((member) => !(input.omitMembers ?? []).includes(member));
  for (const member of members) {
    const memberPath = path.join(contentRoot, member);
    yield* fs.makeDirectory(path.dirname(memberPath), { recursive: true });
    yield* fs.writeFileString(memberPath, member);
  }
  const archiveName = `${input.stem}.tar.gz`;
  // Relative names, as the build does: GNU tar (Git for Windows) reads `C:\...` as a remote host.
  const tar = yield* spawner.spawn(
    ChildProcess.make("tar", ["-czf", archiveName, "-C", "content", "."], {
      cwd: input.root,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
    }),
  );
  assert.equal(Number(yield* tar.exitCode), 0);
  return path.join(input.root, archiveName);
});

function mockProcess(exitCode: number, stdout = "") {
  const encodedStdout = new TextEncoder().encode(stdout);
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: stdout ? Stream.make(encodedStdout) : Stream.empty,
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

const WINDOWS_PAYLOAD_FIXTURE_VERSION = "1.2.3";

const makeWindowsPayloadFixture = Effect.fn("test.makeWindowsPayloadFixture")(function* (input: {
  readonly copyUnpackedNatives: boolean;
  readonly serverEntrySource?: string;
  readonly wslRuntime?: "valid" | "loose-server-tree" | "missing-pty" | "bad-digest";
  readonly targetArch?: "x64" | "arm64";
  readonly ptyPrebuildArch?: "x64" | "arm64";
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tempDir = yield* fs.makeTempDirectoryScoped({
    prefix: "t3-windows-payload-test-",
  });
  const sourceDir = path.join(tempDir, "server-source");
  const serverEntryPath = path.join(sourceDir, "apps/server/dist/bin.mjs");
  const nativePath = path.join(sourceDir, "node_modules/native/addon.node");
  yield* fs.makeDirectory(path.dirname(serverEntryPath), { recursive: true });
  yield* fs.makeDirectory(path.dirname(nativePath), { recursive: true });
  yield* fs.writeFileString(serverEntryPath, input.serverEntrySource ?? "console.log('server');\n");
  yield* fs.writeFileString(nativePath, "MZ native-binary");

  const generatedAsarPath = path.join(tempDir, WINDOWS_SERVER_ASAR_RESOURCE);
  yield* packWindowsServerAsar({ sourceDir, asarPath: generatedAsarPath, arch: "x64" });

  const stageDistDir = path.join(tempDir, "dist");
  const packagedAppDir = path.join(stageDistDir, "win-unpacked");
  const resourcesDir = path.join(packagedAppDir, "resources");
  yield* fs.makeDirectory(path.join(resourcesDir, "resource-monitor"), { recursive: true });
  yield* fs.copyFile(generatedAsarPath, path.join(resourcesDir, WINDOWS_SERVER_ASAR_RESOURCE));
  if (input.copyUnpackedNatives) {
    yield* fs.copy(
      `${generatedAsarPath}.unpacked`,
      path.join(resourcesDir, `${WINDOWS_SERVER_ASAR_RESOURCE}.unpacked`),
    );
  }
  yield* fs.writeFileString(
    path.join(resourcesDir, "resource-monitor/cobyte-resource-monitor.exe"),
    "monitor",
  );
  const appExecutableName = "cobyte.exe";
  yield* fs.writeFileString(path.join(packagedAppDir, appExecutableName), "electron");
  yield* fs.writeFileString(path.join(packagedAppDir, "chrome_crashpad_handler.exe"), "crashpad");

  if (input.wslRuntime !== undefined) {
    const stem = wslRuntimeArchiveStem(WINDOWS_PAYLOAD_FIXTURE_VERSION, input.targetArch ?? "x64");
    const sourceArchivePath =
      input.wslRuntime === "loose-server-tree"
        ? yield* makeLinuxCliArchiveFixture({
            root: path.join(tempDir, "wsl-runtime"),
            stem: "apps",
            omitMembers: ["apps/t3", "apps/client/index.html"],
            extraMembers: ["apps/server/dist/bin.mjs", "node_modules/node-pty/package.json"],
          })
        : yield* makeLinuxCliArchiveFixture({
            root: path.join(tempDir, "wsl-runtime"),
            stem,
            ...(input.wslRuntime === "missing-pty" || input.ptyPrebuildArch !== undefined
              ? { omitMembers: [`${stem}/node_modules/node-pty/build/Release/pty.node`] }
              : {}),
            ...(input.ptyPrebuildArch !== undefined
              ? {
                  extraMembers: [
                    `${stem}/node_modules/node-pty/prebuilds/linux-${input.ptyPrebuildArch}/pty.node`,
                  ],
                }
              : {}),
          });
    const archivePath = path.join(resourcesDir, WSL_RUNTIME_ARCHIVE_NAME);
    const hashPath = path.join(resourcesDir, WSL_RUNTIME_ARCHIVE_HASH_NAME);
    yield* stageWslRuntimeArchive({ sourceArchivePath, archivePath, hashPath });
    if (input.wslRuntime === "bad-digest") {
      yield* fs.writeFileString(hashPath, `${"0".repeat(64)}\n`);
    }
  }

  return {
    stageDistDir,
    packagedAppDir,
    sourceDir,
    generatedAsarPath,
    appExecutableName,
  } as const;
});

const makePackagedAppFixture = Effect.fn("test.makePackagedAppFixture")(function* (input: {
  readonly serverEntrySource?: string;
  readonly resourcesPath?: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mac-payload-test-" });
  const sourceDir = path.join(tempDir, "app-source");
  const serverEntryPath = path.join(sourceDir, "apps/server/dist/bin.mjs");
  yield* fs.makeDirectory(path.dirname(serverEntryPath), { recursive: true });
  yield* fs.writeFileString(serverEntryPath, input.serverEntrySource ?? "console.log('server');\n");

  const stageDistDir = path.join(tempDir, "dist");
  const resourcesDir = path.join(
    stageDistDir,
    input.resourcesPath ?? "mac-arm64/CoByte.app/Contents/Resources",
  );
  yield* fs.makeDirectory(resourcesDir, { recursive: true });
  yield* Effect.promise(() =>
    createPackageWithOptions(sourceDir, path.join(resourcesDir, "app.asar"), {}),
  );
  return { stageDistDir } as const;
});

it.layer(NodeServices.layer)("build-desktop-artifact", (it) => {
  it.effect("rejects overlapping builds from another process until restoration finishes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-concurrent-build-" });
      yield* fs.writeFileString(
        path.join(root, "package.json"),
        '{ "scripts": { "build:desktop": "node build.cjs" } }',
      );
      const original = '{ "version": "0.0.42", "private": true }\n';
      for (const relativePath of releasePackageFiles) {
        const filePath = path.join(root, relativePath);
        yield* fs.makeDirectory(path.dirname(filePath), { recursive: true });
        yield* fs.writeFileString(filePath, original);
      }
      yield* fs.writeFileString(
        path.join(root, "build.cjs"),
        `require("node:fs").writeFileSync("version.txt", require("./apps/server/package.json").version);`,
      );
      const restoring = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const contenderPath = path.join(root, "contender.mjs");
      yield* fs.writeFileString(
        contenderPath,
        `import * as Effect from ${yield* encodeModuleUrl(import.meta.resolve("effect/Effect"))};
           import * as NodeServices from ${yield* encodeModuleUrl(import.meta.resolve("@effect/platform-node/NodeServices"))};
           import { buildDesktopBundles } from ${yield* encodeModuleUrl(import.meta.resolve("./build-desktop-artifact.ts"))};
           const result = await Effect.runPromise(buildDesktopBundles(process.argv[2], "0.0.44", false).pipe(
             Effect.as("success"), Effect.catch(error => Effect.succeed(error._tag)),
             Effect.scoped, Effect.provide(NodeServices.layer)));
           process.stdout.write(result);`,
      );
      const first = yield* Effect.forkChild(
        Effect.exit(buildDesktopBundles(root, "0.0.43", false)).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            writeFileString: (filePath, contents, options) =>
              filePath === path.join(root, releasePackageFiles[0]) && contents === original
                ? Deferred.succeed(restoring, undefined).pipe(
                    Effect.andThen(Deferred.await(resume)),
                    Effect.andThen(fs.writeFileString(filePath, contents, options)),
                  )
                : fs.writeFileString(filePath, contents, options),
          }),
        ),
      );
      yield* Deferred.await(restoring);
      yield* Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const child = yield* spawner.spawn(
          ChildProcess.make(process.execPath, [contenderPath, root]),
        );
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            child.stdout.pipe(Stream.decodeText, Stream.mkString),
            child.stderr.pipe(Stream.decodeText, Stream.mkString),
            child.exitCode,
          ],
          { concurrency: "unbounded" },
        );
        assert.equal(Number(exitCode), 0, stderr);
        assert.equal(stdout, "DesktopBuildAlreadyRunningError");
      }).pipe(Effect.ensuring(Deferred.succeed(resume, undefined)));
      const firstExit = yield* Fiber.join(first);
      assert.isTrue(Exit.isSuccess(firstExit));
      assert.equal(yield* fs.readFileString(path.join(root, "version.txt")), "0.0.43");
      for (const relativePath of releasePackageFiles) {
        assert.equal(yield* fs.readFileString(path.join(root, relativePath)), original);
      }
      yield* buildDesktopBundles(root, "0.0.44", false);
      assert.equal(yield* fs.readFileString(path.join(root, "version.txt")), "0.0.44");
      for (const relativePath of releasePackageFiles) {
        assert.equal(yield* fs.readFileString(path.join(root, relativePath)), original);
      }
    }),
  );

  it.effect("restores manifests and releases the checkout lock after interruption", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-interrupted-build-" });
      const original = '{ "version": "0.0.42", "private": true }\n';
      for (const relativePath of releasePackageFiles) {
        const filePath = path.join(root, relativePath);
        yield* fs.makeDirectory(path.dirname(filePath), { recursive: true });
        yield* fs.writeFileString(filePath, original);
      }
      const started = yield* Deferred.make<void>();
      const childStopped = yield* Deferred.make<{ lockExists: boolean; version: string }>();
      const build = yield* Effect.forkChild(
        buildDesktopBundles(root, "0.0.43", false).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() =>
              Effect.acquireRelease(
                Effect.succeed({ ...mockProcess(0), exitCode: Effect.never }).pipe(
                  Effect.tap(() => Deferred.succeed(started, undefined)),
                ),
                () =>
                  Effect.gen(function* () {
                    const lockExists = yield* fs.exists(path.join(root, ".desktop-build.lock"));
                    const manifest = yield* decodePackageVersion(
                      yield* fs.readFileString(path.join(root, releasePackageFiles[0])),
                    );
                    yield* Deferred.succeed(childStopped, {
                      lockExists,
                      version: manifest.version,
                    });
                  }).pipe(Effect.orDie),
              ),
            ),
          ),
          Effect.scoped,
        ),
      );
      yield* Deferred.await(started);
      const aligned = yield* decodePackageVersion(
        yield* fs.readFileString(path.join(root, releasePackageFiles[0])),
      );
      assert.equal(aligned.version, "0.0.43");
      yield* Fiber.interrupt(build);
      assert.deepEqual(yield* Deferred.await(childStopped), {
        lockExists: true,
        version: "0.0.43",
      });
      assert.isFalse(yield* fs.exists(path.join(root, ".desktop-build.lock")));
      for (const relativePath of releasePackageFiles) {
        assert.equal(yield* fs.readFileString(path.join(root, relativePath)), original);
      }
      yield* buildDesktopBundles(root, "0.0.44", false).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.succeed(mockProcess(0))),
        ),
      );
      assert.isFalse(yield* fs.exists(path.join(root, ".desktop-build.lock")));
    }),
  );

  it.effect(
    "builds web, server and desktop with the resolved version, restores changed manifests and preserves edits to matching ones",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-desktop-build-version-" });
        const packageJson = `{
          "name": "desktop-version-fixture",
          "version": "0.0.42",
          "scripts": { "build:desktop": "node build.cjs" }
        }`;
        yield* fs.writeFileString(path.join(root, "package.json"), packageJson);
        const version = "0.0.43-nightly.20260920.2018";
        const matchingPath = "packages/contracts/package.json";
        const originals = releasePackageFiles.map((relativePath, index) => ({
          relativePath,
          contents: `{ "version": "${relativePath === matchingPath ? version : `0.0.${index + 1}`}", "name": "${relativePath}" }\r\n`,
        }));
        const afterBuild = originals.map(({ relativePath, contents }) => ({
          relativePath,
          contents:
            relativePath === matchingPath
              ? `${JSON.stringify({ version, name: matchingPath, description: "edited during compilation" })}\n`
              : contents,
        }));
        for (const { relativePath, contents } of originals) {
          const filePath = path.join(root, relativePath);
          yield* fs.makeDirectory(path.dirname(filePath), { recursive: true });
          yield* fs.writeFileString(filePath, contents);
        }
        yield* fs.writeFileString(
          path.join(root, "build.cjs"),
          `require("node:fs").writeFileSync("version.txt", [
            process.env.APP_VERSION,
            require("./apps/web/package.json").version,
            require("./apps/server/package.json").version,
            require("./apps/desktop/package.json").version
          ].join("\\n"));
          const manifest = require("./${matchingPath}");
          manifest.description = "edited during compilation";
          require("node:fs").writeFileSync("${matchingPath}", JSON.stringify(manifest) + "\\n");`,
        );
        yield* buildDesktopBundles(root, version, false);
        assert.equal(
          yield* fs.readFileString(path.join(root, "version.txt")),
          [version, version, version, version].join("\n"),
        );
        for (const { relativePath, contents } of afterBuild) {
          assert.equal(yield* fs.readFileString(path.join(root, relativePath)), contents);
        }
        assert.equal(yield* fs.readFileString(path.join(root, "package.json")), packageJson);
        yield* fs.writeFileString(path.join(root, "build.cjs"), "process.exit(1);");
        const failure = yield* Effect.flip(buildDesktopBundles(root, "0.0.44", false));
        assert.instanceOf(failure, BuildCommandFailedError);
        for (const { relativePath, contents } of afterBuild) {
          assert.equal(yield* fs.readFileString(path.join(root, relativePath)), contents);
        }
        const invalidPath = releasePackageFiles[releasePackageFiles.length - 1]!;
        yield* fs.writeFileString(path.join(root, invalidPath), "invalid manifest");
        // A successful child would leave a marker if partial alignment accidentally starts it.
        yield* fs.writeFileString(
          path.join(root, "build.cjs"),
          'require("node:fs").writeFileSync("unexpected-build.txt", "started");',
        );
        const alignmentFailure = yield* Effect.flip(buildDesktopBundles(root, "0.0.44", false));
        assert.instanceOf(alignmentFailure, ReleasePackageManifestError);
        for (const { relativePath, contents } of afterBuild) {
          assert.equal(
            yield* fs.readFileString(path.join(root, relativePath)),
            relativePath === invalidPath ? "invalid manifest" : contents,
          );
        }
        assert.isFalse(yield* fs.exists(path.join(root, "unexpected-build.txt")));
        assert.isFalse(yield* fs.exists(path.join(root, ".desktop-build.lock")));
        assert.equal(yield* fs.readFileString(path.join(root, "package.json")), packageJson);
      }),
  );

  it.effect("reports a restore failure while still restoring the remaining manifests", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-manifest-restore-failure-" });
      yield* fs.writeFileString(
        path.join(root, "package.json"),
        `{
          "name": "restore-fixture", "scripts": { "build:desktop": "node build.cjs" }
        }`,
      );
      yield* fs.writeFileString(path.join(root, "build.cjs"), "process.exit(0);");
      const original = '{ "version": "0.0.42" }\n';
      for (const relativePath of releasePackageFiles) {
        const filePath = path.join(root, relativePath);
        yield* fs.makeDirectory(path.dirname(filePath), { recursive: true });
        yield* fs.writeFileString(filePath, original);
      }
      const failedPath = path.join(root, releasePackageFiles[0]);
      const writeFailure = PlatformError.systemError({
        _tag: "PermissionDenied",
        module: "FileSystem",
        method: "writeFileString",
        pathOrDescriptor: failedPath,
      });
      const failure = yield* Effect.flip(buildDesktopBundles(root, "0.0.43", false)).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          writeFileString: (filePath, contents, options) =>
            filePath === failedPath && contents === original
              ? Effect.fail(writeFailure)
              : fs.writeFileString(filePath, contents, options),
        }),
      );
      assert.instanceOf(failure, DesktopBuildManifestRestoreError);
      assert.notEqual(yield* fs.readFileString(failedPath), original);
      for (const relativePath of releasePackageFiles.slice(1)) {
        assert.equal(yield* fs.readFileString(path.join(root, relativePath)), original);
      }
    }),
  );

  it.effect("omits update feeds for pull request preview builds", () =>
    Effect.gen(function* () {
      const preview = yield* createBuildConfig(
        "mac",
        "dmg",
        "0.0.33-pr.8182.1",
        false,
        false,
        undefined,
        undefined,
      );
      const release = yield* createBuildConfig(
        "mac",
        "dmg",
        "0.0.33",
        false,
        false,
        undefined,
        undefined,
      );

      const previewChannel = yield* createBuildConfig(
        "mac",
        "dmg",
        "0.0.41-preview.20260912.1589",
        false,
        false,
        undefined,
        undefined,
      );

      const plus = yield* createBuildConfig(
        "mac",
        "dmg",
        "0.1.7-plus.20261113.1",
        false,
        false,
        undefined,
        undefined,
        false,
        "arm64",
        "kaku1210/CoByte",
      );

      assert.isNull(preview.publish);
      assert.deepStrictEqual(
        plus.publish,
        release.publish,
        "a configured repository outranks the checkout's origin",
      );
      assert.isString(preview.afterPack);
      assert.notProperty(preview, "afterSign");
      assert.isNull(previewChannel.publish);
      assert.deepStrictEqual(release.publish, [
        {
          provider: "github",
          owner: "kaku1210",
          repo: "CoByte",
          releaseType: "release",
        },
      ]);
    }).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({ env: { GITHUB_REPOSITORY: "kaku1210/CoByte" } }),
        ),
      ),
    ),
  );

  it.effect("publishes Plus builds to the checkout's GitHub repository by default", () =>
    Effect.gen(function* () {
      const config = yield* createBuildConfig(
        "mac",
        "dmg",
        "0.1.7-plus.20261113.1",
        false,
        false,
        undefined,
        undefined,
        false,
        "arm64",
        "kaku1210/CoByte",
      );
      assert.deepStrictEqual(config.publish, [
        { provider: "github", owner: "kaku1210", repo: "CoByte", releaseType: "release" },
      ]);
    }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })))),
  );

  it.effect("names the Electron window class in the Linux desktop entry", () =>
    Effect.gen(function* () {
      const linux = yield* createBuildConfig(
        "linux",
        "AppImage",
        "0.0.33",
        false,
        false,
        undefined,
        undefined,
        false,
        "x64",
        "kaku1210/CoByte",
      );

      assert.nestedPropertyVal(linux, "linux.desktop.entry.StartupWMClass", "dev.cobyte.desktop");
    }),
  );

  it.effect("names updatable AppImages without a version and apart per channel", () =>
    Effect.gen(function* () {
      const appImageName = (version: string) =>
        createBuildConfig("linux", "AppImage", version, false, false, undefined, undefined).pipe(
          Effect.map((config) => (config.appImage as { artifactName: string }).artifactName),
        );

      const stable = yield* appImageName("0.0.37");
      const beta = yield* appImageName("0.0.38-beta.1");

      assert.notInclude(stable, "${version}");
      assert.notInclude(beta, "${version}");
      assert.notEqual(stable, beta);
    }).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({ env: { GITHUB_REPOSITORY: "kaku1210/CoByte" } }),
        ),
      ),
    ),
  );

  it.effect("declares Calendar and Apple Events access for hosted commands in macOS builds", () =>
    Effect.gen(function* () {
      for (const version of ["0.1.0", "0.1.1-nightly.20261019.1"]) {
        for (const signed of [false, true]) {
          const config = yield* createBuildConfig(
            "mac",
            "dmg",
            version,
            signed,
            false,
            undefined,
            undefined,
            false,
            "arm64",
            "kaku1210/CoByte",
          );
          const mac = config.mac as { extendInfo: Record<string, unknown> };
          for (const key of [
            "NSCalendarsUsageDescription",
            "NSCalendarsFullAccessUsageDescription",
            "NSCalendarsWriteOnlyAccessUsageDescription",
            "NSAppleEventsUsageDescription",
          ]) {
            assert.isString(mac.extendInfo[key], `${version}, signed=${signed}: ${key}`);
            assert.isNotEmpty(mac.extendInfo[key]);
          }
        }
      }
    }),
  );

  // pnpm writes "set this to true or false" placeholders into allowBuilds when a
  // tarball changes. pnpm ignores them, but the release build decode rejects them.
  it.effect("decodes the repo allowBuilds and every file: tarball it names exists", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { allowBuilds = {} } = yield* readWorkspaceConfig();
      const repoRoot = path.join(import.meta.dirname, "..");
      for (const key of Object.keys(allowBuilds)) {
        const tarball = key.split("@file:")[1]?.replace(/\(patch_hash=[a-f0-9]+\)$/, "");
        if (tarball === undefined) continue;
        assert.isTrue(
          yield* fs.exists(path.join(repoRoot, tarball)),
          `allowBuilds names a missing tarball: ${key}`,
        );
      }
    }),
  );

  it("stages only the externals of both bundles in merged packages", () => {
    assert.deepStrictEqual(
      resolveMergedStageDependencies({
        platform: "mac",
        serverDependencies: {
          "@cursor/sdk": "1.0.22",
          "@anthropic-ai/claude-agent-sdk": "^0.3.170",
          "@ff-labs/fff-node": "0.9.4",
          "@opencode-ai/sdk": "^1.3.15",
          "@pierre/diffs": "1.3.0",
          "node-pty": "1.1.0",
        },
        desktopDependencies: {
          "@napi-rs/keyring": "1.3.0",
          "playwright-core": "1.60.0",
        },
        arch: "arm64",
        fffNodeVersion: "0.9.4",
      }),
      {
        "@ff-labs/fff-node": "0.9.4",
        "node-pty": "1.1.0",
        "@napi-rs/keyring": "1.3.0",
        "playwright-core": "1.60.0",
        "@ff-labs/fff-bin-darwin-arm64": "0.9.4",
      },
    );

    assert.deepStrictEqual(
      resolveMergedStageDependencies({
        platform: "linux",
        serverDependencies: { "@ff-labs/fff-node": "0.9.4", "node-pty": "1.1.0", effect: "4.0.0" },
        desktopDependencies: { "@crowecawcaw/xa11y": "0.13.0" },
        arch: "x64",
        fffNodeVersion: "0.9.4",
      }),
      {
        "@ff-labs/fff-node": "0.9.4",
        "node-pty": "1.1.0",
        "@crowecawcaw/xa11y": "0.13.0",
        "@ff-labs/fff-bin-linux-x64-gnu": "0.9.4",
        "@ff-labs/fff-bin-linux-x64-musl": "0.9.4",
      },
    );
  });

  it("drops the other architecture's Darwin prebuilds from single-architecture Mac builds", () => {
    const excludes = (arch: "arm64" | "x64" | "universal", file: string) =>
      resolveMacFileExclusions(arch).some((glob) => NodePath.matchesGlob(file, glob.slice(1)));
    const x64 = [
      "node_modules/node-pty/prebuilds/darwin-x64/pty.node",
      "node_modules/objc-js/prebuilds/darwin-x64/node.napi.node",
    ];
    const arm64 = [
      "node_modules/node-pty/prebuilds/darwin-arm64/pty.node",
      "node_modules/objc-js/prebuilds/darwin-arm64/node.napi.armv8.node",
    ];

    for (const file of x64) {
      assert.isTrue(excludes("arm64", file), file);
      assert.isFalse(excludes("x64", file), file);
      assert.isFalse(excludes("universal", file), file);
    }
    for (const file of arm64) {
      assert.isTrue(excludes("x64", file), file);
      assert.isFalse(excludes("arm64", file), file);
      assert.isFalse(excludes("universal", file), file);
    }
  });

  it.effect("unpacks target Windows natives while excluding the other architecture", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-windows-architecture-test-",
        });
        const sourceDir = path.join(tempDir, "server");
        const nativeFiles = [
          "node_modules/node-pty/prebuilds/win32-x64/conpty/OpenConsole.exe",
          "node_modules/node-pty/prebuilds/win32-arm64/conpty/OpenConsole.exe",
          "node_modules/node-pty/third_party/conpty/1.0.0/win10-x64/OpenConsole.exe",
          "node_modules/node-pty/third_party/conpty/1.0.0/win10-arm64/OpenConsole.exe",
          "node_modules/node-pty/prebuilds/win32-x64/pty.node",
          "node_modules/node-pty/prebuilds/linux-x64/pty.node",
        ];

        for (const nativeFile of nativeFiles) {
          const nativePath = path.join(sourceDir, nativeFile);
          yield* fs.makeDirectory(path.dirname(nativePath), { recursive: true });
          yield* fs.writeFileString(nativePath, nativeFile.includes("linux") ? "\x7fELF" : "MZ");
        }

        const asarPath = path.join(tempDir, "server.asar");
        yield* packWindowsServerAsar({ sourceDir, asarPath, arch: "x64" });
        const unpackedRoot = `${asarPath}.unpacked`;

        assert.isTrue(
          yield* fs.exists(
            path.join(
              unpackedRoot,
              "node_modules/node-pty/prebuilds/win32-x64/conpty/OpenConsole.exe",
            ),
          ),
        );
        assert.isTrue(
          yield* fs.exists(
            path.join(unpackedRoot, "node_modules/node-pty/prebuilds/win32-x64/pty.node"),
          ),
        );
        assert.isFalse(
          yield* fs.exists(path.join(unpackedRoot, "node_modules/node-pty/prebuilds/linux-x64")),
        );
        assert.equal(
          extractFile(
            asarPath,
            path.join("node_modules", "node-pty", "prebuilds", "linux-x64", "pty.node"),
          ).toString(),
          "\x7fELF",
        );
        assert.isFalse(
          yield* fs.exists(path.join(unpackedRoot, "node_modules/node-pty/prebuilds/win32-arm64")),
        );
        assert.isFalse(
          yield* fs.exists(
            path.join(unpackedRoot, "node_modules/node-pty/third_party/conpty/1.0.0/win10-arm64"),
          ),
        );
      }),
    ),
  );

  it.effect("reports missing Windows toolchain capabilities before building", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-windows-preflight-" });
        const pythonPath = path.join(tempDir, "python.exe");
        yield* fs.writeFileString(pythonPath, "python");
        const spawner = Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) => {
            const childProcess = command as unknown as { readonly command: string };
            const fails =
              childProcess.command === "rustc" ||
              childProcess.command === "powershell.exe" ||
              childProcess.command === pythonPath;
            return Effect.succeed(mockProcess(fails ? 1 : 0));
          }),
        );
        const error = yield* preflightWindowsDesktopBuild({
          arch: "x64",
          bundlesWslRuntime: true,
        }).pipe(
          Effect.provide(
            Layer.merge(
              spawner,
              ConfigProvider.layer(
                ConfigProvider.fromEnv({ env: { npm_config_python: pythonPath } }),
              ),
            ),
          ),
          Effect.flip,
        );

        assert.instanceOf(error, WindowsDesktopBuildPrerequisitesMissingError);
        assert.deepStrictEqual(error.missing, ["rust", "python", "msvc"]);
        assert.equal(error.rustTarget, "x86_64-pc-windows-msvc");
        assert.include(error.message, "Visual Studio Build Tools components");
      }),
    ),
  );

  it.effect("does not require MSVC when reusing a prebuilt Windows resource monitor", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-windows-preflight-" });
        const pythonPath = path.join(tempDir, "python.exe");
        yield* fs.writeFileString(pythonPath, "python");
        const commands: string[] = [];
        const spawner = Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) => {
            const childProcess = command as unknown as { readonly command: string };
            commands.push(childProcess.command);
            return Effect.succeed(mockProcess(childProcess.command === "powershell.exe" ? 1 : 0));
          }),
        );

        yield* preflightWindowsDesktopBuild({
          arch: "x64",
          bundlesWslRuntime: true,
        }).pipe(
          Effect.provide(
            Layer.merge(
              spawner,
              ConfigProvider.layer(
                ConfigProvider.fromEnv({
                  env: {
                    npm_config_python: pythonPath,
                    COBYTE_DESKTOP_REUSE_RESOURCE_MONITOR: "true",
                  },
                }),
              ),
            ),
          ),
        );

        assert.notInclude(commands, "powershell.exe");
      }),
    ),
  );

  it.effect("rejects a PATH-discovered Python executable that is not Python 3", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-python2-preflight-" });
        const pythonPath = path.join(tempDir, "python");
        yield* fs.writeFileString(pythonPath, "python2");
        const spawner = Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) => {
            const childProcess = command as unknown as {
              readonly command: string;
              readonly args: ReadonlyArray<string>;
            };
            if (childProcess.command === "python") {
              return Effect.succeed(mockProcess(0, `${pythonPath}\n`));
            }
            if (childProcess.command === pythonPath) {
              return Effect.succeed(mockProcess(1));
            }
            return Effect.succeed(mockProcess(0));
          }),
        );
        const error = yield* preflightWindowsDesktopBuild({
          arch: "x64",
          bundlesWslRuntime: false,
        }).pipe(
          Effect.provide(
            Layer.merge(
              spawner,
              ConfigProvider.layer(
                ConfigProvider.fromEnv({
                  env: { COBYTE_DESKTOP_REUSE_RESOURCE_MONITOR: "true" },
                }),
              ),
            ),
          ),
          Effect.flip,
        );

        assert.instanceOf(error, WindowsDesktopBuildPrerequisitesMissingError);
        assert.deepStrictEqual(error.missing, ["python"]);
      }),
    ),
  );

  // The fixture's cobyte.exe is a text placeholder, not an executable. These
  // cases reach the native-load probe, so pin only that host-platform check to
  // Linux. Host-native paths and the real Windows tar/archive checks still run.
  it.effect("validates every ASAR-unpacked native in the packaged Windows payload", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const fixture = yield* makeWindowsPayloadFixture({ copyUnpackedNatives: true });
        const result = yield* validateWindowsPackagedPayload({
          stageDistDir: fixture.stageDistDir,
          appExecutableName: fixture.appExecutableName,
          targetArch: "x64",
          appVersion: WINDOWS_PAYLOAD_FIXTURE_VERSION,
        });

        const secondAsarPath = path.join(path.dirname(fixture.generatedAsarPath), "second.asar");
        yield* packWindowsServerAsar({
          sourceDir: fixture.sourceDir,
          asarPath: secondAsarPath,
          arch: "x64",
        });
        const [firstAsar, secondAsar] = yield* Effect.all([
          fs.readFile(fixture.generatedAsarPath),
          fs.readFile(secondAsarPath),
        ]);

        assert.equal(result.packagedAppDir, fixture.packagedAppDir);
        assert.deepStrictEqual(result.unpackedFiles, ["node_modules/native/addon.node"]);
        assert.isBelow(result.fileCount, WINDOWS_PACKAGED_PAYLOAD_FILE_LIMIT);
        assert.deepStrictEqual(secondAsar, firstAsar);
      }),
    ).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect.each(["x64", "arm64"] as const)(
    "accepts an embedded archive with the Linux %s node-pty prebuild",
    (targetArch) =>
      Effect.scoped(
        Effect.gen(function* () {
          const fixture = yield* makeWindowsPayloadFixture({
            copyUnpackedNatives: true,
            wslRuntime: "valid",
            targetArch,
            ptyPrebuildArch: targetArch,
          });
          const result = yield* validateWindowsPackagedPayload({
            stageDistDir: fixture.stageDistDir,
            appExecutableName: fixture.appExecutableName,
            targetArch,
            appVersion: WINDOWS_PAYLOAD_FIXTURE_VERSION,
            expectWslRuntime: true,
          });

          assert.equal(result.packagedAppDir, fixture.packagedAppDir);
        }),
      ).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect.each(["x64", "arm64"] as const)(
    "rejects a node-pty prebuild for the wrong architecture in a Linux %s archive",
    (targetArch) =>
      Effect.scoped(
        Effect.gen(function* () {
          const fixture = yield* makeWindowsPayloadFixture({
            copyUnpackedNatives: true,
            wslRuntime: "valid",
            targetArch,
            ptyPrebuildArch: targetArch === "x64" ? "arm64" : "x64",
          });
          const error = yield* validateWindowsPackagedPayload({
            stageDistDir: fixture.stageDistDir,
            appExecutableName: fixture.appExecutableName,
            targetArch,
            appVersion: WINDOWS_PAYLOAD_FIXTURE_VERSION,
            expectWslRuntime: true,
          }).pipe(Effect.flip);

          assert.instanceOf(error, WindowsPackagedPayloadValidationError);
          assert.equal(error.reason, "wsl-runtime-invalid");
        }),
      ),
  );

  it.effect("rejects an embedded archive built for a different release version", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeWindowsPayloadFixture({
          copyUnpackedNatives: true,
          wslRuntime: "valid",
        });
        const error = yield* validateWindowsPackagedPayload({
          stageDistDir: fixture.stageDistDir,
          appExecutableName: fixture.appExecutableName,
          targetArch: "x64",
          appVersion: "9.9.9",
          expectWslRuntime: true,
        }).pipe(Effect.flip);

        assert.instanceOf(error, WindowsPackagedPayloadValidationError);
        assert.equal(error.reason, "wsl-runtime-invalid");
      }),
    ),
  );

  it.effect("rejects a Windows package missing its expected WSL runtime", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeWindowsPayloadFixture({ copyUnpackedNatives: true });
        const error = yield* validateWindowsPackagedPayload({
          stageDistDir: fixture.stageDistDir,
          appExecutableName: fixture.appExecutableName,
          targetArch: "x64",
          appVersion: WINDOWS_PAYLOAD_FIXTURE_VERSION,
          expectWslRuntime: true,
        }).pipe(Effect.flip);

        assert.instanceOf(error, WindowsPackagedPayloadValidationError);
        assert.equal(error.reason, "wsl-runtime-missing");
      }),
    ),
  );

  it.effect("rejects an embedded archive without the Linux node-pty binary", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeWindowsPayloadFixture({
          copyUnpackedNatives: true,
          wslRuntime: "missing-pty",
        });
        const error = yield* validateWindowsPackagedPayload({
          stageDistDir: fixture.stageDistDir,
          appExecutableName: fixture.appExecutableName,
          targetArch: "x64",
          appVersion: WINDOWS_PAYLOAD_FIXTURE_VERSION,
          expectWslRuntime: true,
        }).pipe(Effect.flip);

        assert.instanceOf(error, WindowsPackagedPayloadValidationError);
        assert.equal(error.reason, "wsl-runtime-invalid");
        assert.deepStrictEqual(error.missingFiles, [
          `${wslRuntimeArchiveStem(WINDOWS_PAYLOAD_FIXTURE_VERSION, "x64")}/node_modules/node-pty/build/Release/pty.node`,
          `${wslRuntimeArchiveStem(WINDOWS_PAYLOAD_FIXTURE_VERSION, "x64")}/node_modules/node-pty/prebuilds/linux-x64/pty.node`,
        ]);
      }),
    ),
  );

  it.effect("rejects an emitted WSL archive whose sidecar digest does not match", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeWindowsPayloadFixture({
          copyUnpackedNatives: true,
          wslRuntime: "bad-digest",
        });
        const error = yield* validateWindowsPackagedPayload({
          stageDistDir: fixture.stageDistDir,
          appExecutableName: fixture.appExecutableName,
          targetArch: "x64",
          appVersion: WINDOWS_PAYLOAD_FIXTURE_VERSION,
          expectWslRuntime: true,
        }).pipe(Effect.flip);

        assert.instanceOf(error, WindowsPackagedPayloadValidationError);
        assert.equal(error.reason, "wsl-runtime-invalid");
      }),
    ),
  );

  it.effect("probes fff through the packaged Windows primary instead of helper executables", () => {
    const commands: Array<{
      readonly command: string;
      readonly args: ReadonlyArray<string>;
      readonly options: {
        readonly cwd?: string;
        readonly env?: Readonly<Record<string, string | undefined>>;
      };
    }> = [];
    const spawnerLayer = Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) => {
        commands.push(command as unknown as (typeof commands)[number]);
        return Effect.succeed(mockProcess(0));
      }),
    );

    return Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fixture = yield* makeWindowsPayloadFixture({ copyUnpackedNatives: true });
        yield* validateWindowsPackagedPayload({
          stageDistDir: fixture.stageDistDir,
          appExecutableName: fixture.appExecutableName,
          targetArch: "x64",
          appVersion: WINDOWS_PAYLOAD_FIXTURE_VERSION,
        });

        const primaryProbe = commands.find(
          (command) => command.options.env?.ELECTRON_RUN_AS_NODE === "1",
        );
        if (primaryProbe === undefined) return assert.fail("Windows primary probe was not spawned");

        assert.equal(
          primaryProbe.command,
          path.join(fixture.packagedAppDir, fixture.appExecutableName),
        );
        assert.deepStrictEqual(primaryProbe.args.slice(0, 3), [
          "--no-global-search-paths",
          "--input-type=module",
          "--eval",
        ]);
        assert.include(primaryProbe.args[3], "FileFinder.create");
        assert.equal(
          primaryProbe.args[4],
          path.join(
            fixture.packagedAppDir,
            "resources/server.asar/node_modules/@ff-labs/fff-node/dist/index.js",
          ),
        );
        assert.equal(primaryProbe.options.cwd, fixture.packagedAppDir);
        assert.equal(primaryProbe.options.env?.NODE_PATH, "");
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          spawnerLayer,
          Layer.succeed(HostProcess.Platform, "win32"),
          Layer.succeed(HostProcess.Architecture, "x64"),
        ),
      ),
    );
  });

  it.effect("refuses a Linux build on a host that cannot build the browser secret helper", () => {
    const commands: Array<{ readonly command: string }> = [];
    const spawnerLayer = Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) => {
        commands.push(command as unknown as (typeof commands)[number]);
        return Effect.succeed(mockProcess(0));
      }),
    );

    return Effect.gen(function* () {
      const error = yield* stageBrowserSecret({
        repoRoot: "/repo",
        stageResourcesDir: "/stage/resources",
        platform: "linux",
        arch: "x64",
        verbose: false,
      }).pipe(Effect.flip);
      assert.instanceOf(error, LinuxBrowserSecretHostError);
      assert.equal(error.hostPlatform, "darwin");
      assert.include(error.message, "Linux host");
      assert.lengthOf(commands, 0);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          spawnerLayer,
          Layer.succeed(HostProcess.Platform, "darwin"),
          Layer.succeed(HostProcess.Architecture, "arm64"),
        ),
      ),
    );
  });

  it.effect("skips the primary native probe for cross-architecture Windows payloads", () => {
    const commands: Array<{
      readonly command: string;
      readonly options: {
        readonly env?: Readonly<Record<string, string | undefined>>;
      };
    }> = [];
    const spawnerLayer = Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) => {
        commands.push(command as unknown as (typeof commands)[number]);
        return Effect.succeed(mockProcess(0));
      }),
    );

    return Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeWindowsPayloadFixture({ copyUnpackedNatives: true });
        yield* validateWindowsPackagedPayload({
          stageDistDir: fixture.stageDistDir,
          appExecutableName: fixture.appExecutableName,
          targetArch: "arm64",
          appVersion: WINDOWS_PAYLOAD_FIXTURE_VERSION,
        });

        assert.isFalse(
          commands.some(
            (command) =>
              command.command === NodePath.join(fixture.packagedAppDir, fixture.appExecutableName),
          ),
        );
        assert.isTrue(
          commands.some(
            (command) =>
              command.command === process.execPath && command.options.env?.NODE_PATH === "",
          ),
        );
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          spawnerLayer,
          Layer.succeed(HostProcess.Platform, "win32"),
          Layer.succeed(HostProcess.Architecture, "x64"),
        ),
      ),
    );
  });

  it.effect("rejects a cross-architecture Windows payload without its primary executable", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const fixture = yield* makeWindowsPayloadFixture({ copyUnpackedNatives: true });
        const executablePath = path.join(fixture.packagedAppDir, fixture.appExecutableName);
        yield* fs.remove(executablePath);

        const error = yield* validateWindowsPackagedPayload({
          stageDistDir: fixture.stageDistDir,
          appExecutableName: fixture.appExecutableName,
          targetArch: "arm64",
          appVersion: WINDOWS_PAYLOAD_FIXTURE_VERSION,
        }).pipe(Effect.flip);

        assert.instanceOf(error, WindowsPrimaryNativeProbeError);
        assert.equal(error.executablePath, executablePath);
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(HostProcess.Platform, "win32"),
          Layer.succeed(HostProcess.Architecture, "x64"),
        ),
      ),
    ),
  );

  it.effect("rejects a packaged sidecar whose ASAR-unpacked native is missing", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeWindowsPayloadFixture({ copyUnpackedNatives: false });
        const error = yield* validateWindowsPackagedPayload({
          stageDistDir: fixture.stageDistDir,
          appExecutableName: fixture.appExecutableName,
          targetArch: "x64",
          appVersion: WINDOWS_PAYLOAD_FIXTURE_VERSION,
        }).pipe(Effect.flip);

        assert.instanceOf(error, WindowsPackagedPayloadValidationError);
        assert.equal(error.reason, "unpacked-native-missing");
        assert.deepStrictEqual(error.missingFiles, [
          "server.asar.unpacked/node_modules/native/addon.node",
        ]);
      }),
    ),
  );

  it.effect("rejects directories in place of packaged executable files", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const fixture = yield* makeWindowsPayloadFixture({ copyUnpackedNatives: true });
        const nativePath = path.join(
          fixture.packagedAppDir,
          "resources/server.asar.unpacked/node_modules/native/addon.node",
        );
        yield* fs.remove(nativePath);
        yield* fs.makeDirectory(nativePath);

        const nativeError = yield* validateWindowsPackagedPayload({
          stageDistDir: fixture.stageDistDir,
          appExecutableName: fixture.appExecutableName,
          targetArch: "x64",
          appVersion: WINDOWS_PAYLOAD_FIXTURE_VERSION,
        }).pipe(Effect.flip);
        assert.instanceOf(nativeError, WindowsPackagedPayloadValidationError);
        assert.equal(nativeError.reason, "unpacked-native-missing");
        assert.deepStrictEqual(nativeError.missingFiles, [
          "server.asar.unpacked/node_modules/native/addon.node",
        ]);

        yield* fs.remove(nativePath, { recursive: true });
        yield* fs.writeFileString(nativePath, "native-binary");
        const resourceMonitorPath = path.join(
          fixture.packagedAppDir,
          "resources/resource-monitor/cobyte-resource-monitor.exe",
        );
        yield* fs.remove(resourceMonitorPath);
        yield* fs.makeDirectory(resourceMonitorPath);

        const resourceMonitorError = yield* validateWindowsPackagedPayload({
          stageDistDir: fixture.stageDistDir,
          appExecutableName: fixture.appExecutableName,
          targetArch: "x64",
          appVersion: WINDOWS_PAYLOAD_FIXTURE_VERSION,
        }).pipe(Effect.flip);
        assert.instanceOf(resourceMonitorError, WindowsPackagedPayloadValidationError);
        assert.equal(resourceMonitorError.reason, "resource-monitor-missing");
        assert.deepStrictEqual(resourceMonitorError.missingFiles, [
          "resource-monitor/cobyte-resource-monitor.exe",
        ]);
      }),
    ),
  );

  it.effect("rejects a Windows payload that regresses above the file-count budget", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeWindowsPayloadFixture({ copyUnpackedNatives: true });
        const error = yield* validateWindowsPackagedPayload({
          stageDistDir: fixture.stageDistDir,
          appExecutableName: fixture.appExecutableName,
          targetArch: "x64",
          appVersion: WINDOWS_PAYLOAD_FIXTURE_VERSION,
          fileLimit: 2,
        }).pipe(Effect.flip);

        assert.instanceOf(error, WindowsPackagedPayloadValidationError);
        assert.equal(error.reason, "file-limit-exceeded");
        assert.isAbove(error.fileCount ?? 0, 2);
      }),
    ),
  );

  it.effect("rejects a sidecar whose extracted server bundle cannot resolve", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fixture = yield* makeWindowsPayloadFixture({
          copyUnpackedNatives: true,
          serverEntrySource: 'import "cobyte-deliberately-missing-package";\n',
        });
        const error = yield* verifyPackagedBundleIsSelfContained({
          asarPath: path.join(fixture.packagedAppDir, "resources", WINDOWS_SERVER_ASAR_RESOURCE),
          verbose: false,
        }).pipe(Effect.flip);

        assert.instanceOf(error, BundleNotSelfContainedError);
        assert.include(error.output, "cobyte-deliberately-missing-package");
      }),
    ),
  );

  it.effect("rejects a macOS app whose packaged server bundle cannot resolve", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makePackagedAppFixture({
          serverEntrySource: 'import "cobyte-deliberately-missing-package";\n',
        });
        const error = yield* validateMacPackagedPayload({
          stageDistDir: fixture.stageDistDir,
        }).pipe(Effect.flip);

        assert.instanceOf(error, BundleNotSelfContainedError);
        assert.include(error.output, "cobyte-deliberately-missing-package");
      }),
    ),
  );

  it.effect("accepts a macOS app whose packaged server bundle resolves", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makePackagedAppFixture({});
        yield* validateMacPackagedPayload({ stageDistDir: fixture.stageDistDir });
      }),
    ),
  );

  it.effect("never runs an untrusted macOS bundle", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const marker = path.join(yield* fs.makeTempDirectoryScoped(), "ran");
        const fixture = yield* makePackagedAppFixture({
          serverEntrySource: `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "");\n`,
        });
        yield* validateMacPackagedPayload({ stageDistDir: fixture.stageDistDir });
        assert.isFalse(yield* fs.exists(marker));
      }),
    ).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({ env: { COBYTE_DESKTOP_UNTRUSTED_BUNDLE: "true" } }),
        ),
      ),
    ),
  );

  it.effect("packages the macOS preview's PR bundle as untrusted", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workflow = yield* fs.readFileString(
        yield* path.fromFileUrl(
          new URL("../.github/workflows/desktop-macos-preview-publish.yml", import.meta.url),
        ),
      );
      const { jobs } = yield* Schema.decodeEffect(
        fromYaml(
          Schema.Struct({
            jobs: Schema.Record(
              Schema.String,
              Schema.Struct({
                uses: Schema.optional(Schema.String),
                with: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
              }),
            ),
          }),
        ),
      )(workflow);
      const packaging = Object.values(jobs).filter(
        (job) => job.uses === "./.github/workflows/release-desktop.yml",
      );
      assert.isNotEmpty(packaging);
      for (const job of packaging) assert.strictEqual(job.with?.untrusted_bundle, true);
    }),
  );

  it.effect("rejects a macOS stage without a packaged app", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stageDistDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mac-payload-test-" });
        const error = yield* validateMacPackagedPayload({ stageDistDir }).pipe(Effect.flip);

        assert.instanceOf(error, MacPackagedAppMissingError);
      }),
    ),
  );

  it.effect("rejects a macOS app without app.asar", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stageDistDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mac-payload-test-" });
        yield* fs.makeDirectory(`${stageDistDir}/mac-arm64/CoByte.app/Contents/Resources`, {
          recursive: true,
        });
        const error = yield* validateMacPackagedPayload({ stageDistDir }).pipe(Effect.flip);

        assert.instanceOf(error, BundleNotSelfContainedError);
      }),
    ),
  );

  it.effect("rejects a Linux app whose packaged server bundle cannot resolve", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const fixture = yield* makePackagedAppFixture({
          resourcesPath: "linux-arm64-unpacked/resources",
          serverEntrySource: 'import "cobyte-deliberately-missing-package";\n',
        });
        const error = yield* validateLinuxPackagedPayload({
          stageDistDir: fixture.stageDistDir,
        }).pipe(Effect.flip);
        assert.instanceOf(error, BundleNotSelfContainedError);
        assert.include(error.output, "cobyte-deliberately-missing-package");

        const emptyStage = yield* fs.makeTempDirectoryScoped({ prefix: "t3-linux-payload-test-" });
        const missing = yield* validateLinuxPackagedPayload({ stageDistDir: emptyStage }).pipe(
          Effect.flip,
        );
        assert.instanceOf(missing, LinuxPackagedAppMissingError);
      }),
    ),
  );

  it.effect("leaves the bundle self-check of a cross-built payload to the verify job", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeWindowsPayloadFixture({
          copyUnpackedNatives: true,
          serverEntrySource: 'import "cobyte-deliberately-missing-package";\n',
        });
        yield* validateWindowsPackagedPayload({
          stageDistDir: fixture.stageDistDir,
          appExecutableName: fixture.appExecutableName,
          targetArch: "arm64",
          appVersion: WINDOWS_PAYLOAD_FIXTURE_VERSION,
        });
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(HostProcess.Platform, "linux"),
          Layer.succeed(HostProcess.Architecture, "x64"),
        ),
      ),
    ),
  );

  it("derives macOS passkey signing configuration from the Clerk publishable key", () => {
    const configuration = resolveMacPasskeySigningConfiguration({
      COBYTE_APPLE_TEAM_ID: "abc1234567",
      COBYTE_MACOS_PROVISIONING_PROFILE: "/tmp/cobyte.provisionprofile",
      COBYTE_CLERK_PUBLISHABLE_KEY: `pk_test_${btoa("example.clerk.accounts.dev$")}`,
    });

    assert.deepStrictEqual(configuration, {
      appId: "dev.cobyte.desktop",
      teamId: "ABC1234567",
      rpDomains: ["example.clerk.accounts.dev"],
      provisioningProfilePath: "/tmp/cobyte.provisionprofile",
    });
  });

  it("normalizes explicit macOS passkey RP domains and renders required entitlements", () => {
    const configuration = resolveMacPasskeySigningConfiguration({
      COBYTE_APPLE_TEAM_ID: "ABC1234567",
      COBYTE_MACOS_PROVISIONING_PROFILE: "/tmp/cobyte.provisionprofile",
      COBYTE_CLERK_PASSKEY_RP_DOMAINS:
        " Clerk.Example.com,example.clerk.accounts.dev,clerk.example.com ",
    });
    const entitlements = renderMacPasskeyEntitlements(configuration, {
      touchIdKeychainAccessGroup: undefined,
      browserPasskeys: false,
    });

    assert.deepStrictEqual(configuration.rpDomains, [
      "clerk.example.com",
      "example.clerk.accounts.dev",
    ]);
    assert.include(entitlements, "<string>ABC1234567.dev.cobyte.desktop</string>");
    assert.include(entitlements, "<string>webcredentials:clerk.example.com</string>");
    assert.include(entitlements, "<string>webcredentials:example.clerk.accounts.dev</string>");
    assert.include(entitlements, "<key>com.apple.security.cs.allow-jit</key>");
    assert.match(
      entitlements,
      /<key>com\.apple\.security\.automation\.apple-events<\/key>\s*<true\/>/u,
    );
    assert.match(entitlements, /<key>com\.apple\.security\.device\.camera<\/key>\s*<true\/>/u);
    assert.match(entitlements, /<key>com\.apple\.security\.device\.audio-input<\/key>\s*<true\/>/u);
    assert.notInclude(entitlements, "keychain-access-groups");
    assert.notInclude(entitlements, "com.apple.developer.web-browser.public-key-credential");
  });

  it("grants in-app browser passkey entitlements only when the provisioning profile does", () => {
    const configuration = { appId: "dev.cobyte.desktop", teamId: "ABC1234567" };
    const profile = (entitlements: string, outside = "") =>
      `0\x82\x1f\x9a\x06\t*\x86H<?xml version="1.0"?><plist version="1.0"><dict>${outside}<key>Entitlements</key><dict>${entitlements}</dict></dict></plist>\x00\x01`;
    const teamWildcardGroups = `<key>keychain-access-groups</key>
      <array>
        <string>ABC1234567.*</string>
        <string>com.apple.token</string>
      </array>`;

    assert.deepStrictEqual(resolveMacWebAuthnEntitlements(profile(""), configuration), {
      touchIdKeychainAccessGroup: undefined,
      browserPasskeys: false,
    });
    assert.deepStrictEqual(
      resolveMacWebAuthnEntitlements(
        profile("<key>keychain-access-groups</key><array><string>OTHERTEAM1.*</string></array>"),
        configuration,
      ),
      { touchIdKeychainAccessGroup: undefined, browserPasskeys: false },
    );
    assert.deepStrictEqual(
      resolveMacWebAuthnEntitlements(
        profile(
          `<!-- ${teamWildcardGroups}
          <key>com.apple.developer.web-browser.public-key-credential</key><true/> -->
          <key>com.apple.developer.web-browser.public-key-credential</key><false/>`,
          teamWildcardGroups,
        ),
        configuration,
      ),
      { touchIdKeychainAccessGroup: undefined, browserPasskeys: false },
    );
    assert.deepStrictEqual(
      resolveMacWebAuthnEntitlements(
        profile(
          `${teamWildcardGroups}
          <key>com.apple.developer.web-browser.public-key-credential</key>
          <true/>`,
        ),
        configuration,
      ),
      {
        touchIdKeychainAccessGroup: "ABC1234567.dev.cobyte.desktop.webauthn",
        browserPasskeys: true,
      },
    );

    const entitlements = renderMacPasskeyEntitlements(
      { ...configuration, rpDomains: ["clerk.example.com"], provisioningProfilePath: "" },
      resolveMacWebAuthnEntitlements(
        profile(
          `${teamWildcardGroups}<key>com.apple.developer.web-browser.public-key-credential</key><true/>`,
        ),
        configuration,
      ),
    );
    assert.match(
      entitlements,
      /<key>keychain-access-groups<\/key>\s*<array>\s*<string>ABC1234567\.dev\.cobyte\.desktop\.webauthn<\/string>\s*<\/array>/u,
    );
    assert.match(
      entitlements,
      /<key>com\.apple\.developer\.web-browser\.public-key-credential<\/key>\s*<true\/>/u,
    );
  });

  it("rejects incomplete macOS passkey signing configuration", () => {
    const captureError = (env: Readonly<Record<string, string | undefined>>) => {
      try {
        resolveMacPasskeySigningConfiguration(env);
      } catch (error) {
        return error;
      }
      return assert.fail("Expected passkey signing configuration to fail.");
    };

    const missingProfileError = captureError({
      COBYTE_APPLE_TEAM_ID: "ABC1234567",
      COBYTE_CLERK_PASSKEY_RP_DOMAINS: "example.clerk.accounts.dev",
    });
    assert.instanceOf(missingProfileError, MissingMacPasskeyProvisioningProfileError);
    assert.equal(
      missingProfileError.message,
      "COBYTE_MACOS_PROVISIONING_PROFILE must point to an Associated Domains provisioning profile.",
    );

    const unsafeDomain =
      "https://domain-user:domain-secret@example.clerk.accounts.dev/path?token=query-secret";
    const invalidDomainError = captureError({
      COBYTE_APPLE_TEAM_ID: "ABC1234567",
      COBYTE_MACOS_PROVISIONING_PROFILE: "/tmp/cobyte.provisionprofile",
      COBYTE_CLERK_PASSKEY_RP_DOMAINS: unsafeDomain,
    });
    assert.instanceOf(invalidDomainError, InvalidMacPasskeyRpDomainError);
    assert.equal(invalidDomainError.reason, "scheme-not-allowed");
    assert.equal(invalidDomainError.inputLength, unsafeDomain.length);
    assert.equal(invalidDomainError.message, "Invalid passkey RP domain (scheme-not-allowed).");
    assert.notProperty(invalidDomainError, "domain");
    assert.notProperty(invalidDomainError, "cause");
    const serializedInvalidDomainError = JSON.stringify(invalidDomainError);
    assert.notInclude(serializedInvalidDomainError, unsafeDomain);
    assert.notInclude(serializedInvalidDomainError, "domain-user");
    assert.notInclude(serializedInvalidDomainError, "domain-secret");
    assert.notInclude(serializedInvalidDomainError, "query-secret");
    assert.throws(
      () =>
        resolveMacPasskeySigningConfiguration({
          COBYTE_APPLE_TEAM_ID: "ABC1234567",
          COBYTE_MACOS_PROVISIONING_PROFILE: "/tmp/cobyte.provisionprofile",
          COBYTE_CLERK_PASSKEY_RP_DOMAINS: "example.clerk.accounts.dev:8443",
        }),
      /Invalid passkey RP domain/u,
    );
    const invalidPublishableKeyError = captureError({
      COBYTE_APPLE_TEAM_ID: "ABC1234567",
      COBYTE_MACOS_PROVISIONING_PROFILE: "/tmp/cobyte.provisionprofile",
      COBYTE_CLERK_PUBLISHABLE_KEY: "pk_test_%",
    });
    assert.instanceOf(invalidPublishableKeyError, InvalidMacPasskeyPublishableKeyError);
    assert.ok(invalidPublishableKeyError.cause);
    assert.equal(invalidPublishableKeyError.message, "COBYTE_CLERK_PUBLISHABLE_KEY is invalid.");
    assert.notProperty(invalidPublishableKeyError, "publishableKey");
    assert.notInclude(invalidPublishableKeyError.message, "pk_test_%");
  });

  it("wraps unknown passkey signing configuration defects without copying cause text", () => {
    const secret = "pk_test_do-not-retain";
    const cause = new Error(secret);
    const error = MacPasskeySigningConfigurationResolutionError.fromCause(cause);

    assert.instanceOf(error, MacPasskeySigningConfigurationResolutionError);
    assert.strictEqual(error.cause, cause);
    assert.equal(error.message, "Failed to resolve macOS passkey signing configuration.");
    assert.notInclude(error.message, secret);
  });

  it.effect("signs Windows builds with signtool on Windows and the jsign hook elsewhere", () =>
    Effect.gen(function* () {
      const signedWinConfig = (hostPlatform: string) =>
        createBuildConfig(
          "win",
          "nsis",
          "1.2.3",
          true,
          false,
          undefined,
          undefined,
          false,
          "x64",
          "kaku1210/CoByte",
        ).pipe(
          Effect.map((config) => {
            // Running the final EXE before resource editing leaves it locked on Windows.
            assert.notProperty(config, "afterPack");
            assert.isString(config.afterSign);
            return config.win as Record<string, unknown>;
          }),
          Effect.provideService(HostProcess.Platform, hostPlatform),
        );

      const onWindows = yield* signedWinConfig("win32");
      assert.equal((onWindows.azureSignOptions as Record<string, unknown>).publisherName, "T3");
      assert.notProperty(onWindows, "signtoolOptions");

      const onLinux = yield* signedWinConfig("linux");
      assert.notProperty(onLinux, "azureSignOptions");
      const signtoolOptions = onLinux.signtoolOptions as Record<string, unknown>;
      assert.match(signtoolOptions.sign as string, /scripts[\\/]lib[\\/]windows-jsign\.ts$/);
      assert.deepStrictEqual(signtoolOptions.signingHashAlgorithms, ["sha256"]);
      assert.deepStrictEqual(signtoolOptions.publisherName, ["T3"]);
    }).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({
            env: {
              AZURE_TRUSTED_SIGNING_PUBLISHER_NAME: "T3",
              AZURE_TRUSTED_SIGNING_ENDPOINT: "https://eus.codesigning.azure.net/",
              AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME: "profile",
              AZURE_TRUSTED_SIGNING_ACCOUNT_NAME: "account",
            },
          }),
        ),
      ),
    ),
  );

  it("parses Windows bsdtar member listings with CRLF line endings", () => {
    assert.deepStrictEqual(
      parseWslRuntimeArchiveMembers("./t3-1.2.3-linux-x64/t3\r\nt3-1.2.3-linux-x64/client/\r\n"),
      ["t3-1.2.3-linux-x64/t3", "t3-1.2.3-linux-x64/client"],
    );
  });

  it.effect("stages the Linux CLI archive verbatim with its SHA-256 sidecar", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wsl-runtime-stage-" });
        const sourceArchivePath = yield* makeLinuxCliArchiveFixture({
          root,
          stem: "t3-1.2.3-linux-x64",
        });
        const stageAppDir = path.join(root, "app");
        const archivePath = path.join(stageAppDir, WSL_RUNTIME_ARCHIVE_EXTRA_RESOURCE.from);
        const hashPath = path.join(stageAppDir, WSL_RUNTIME_ARCHIVE_HASH_EXTRA_RESOURCE.from);

        yield* stageWslRuntimeArchive({ sourceArchivePath, archivePath, hashPath });

        const [source, staged] = yield* Effect.all([
          fs.readFile(sourceArchivePath),
          fs.readFile(archivePath),
        ]);
        assert.deepStrictEqual(staged, source);
        const hash = yield* fs.readFileString(hashPath);
        assert.equal(hash, `${NodeCrypto.createHash("sha256").update(source).digest("hex")}\n`);
      }),
    ),
  );

  it.effect("rejects universal builds on macOS, Linux, and Windows before staging binaries", () =>
    Effect.gen(function* () {
      for (const [platform, expectedArches] of [
        ["mac", ["arm64", "x64"]],
        ["linux", ["x64", "arm64"]],
        ["win", ["x64", "arm64"]],
      ] as const) {
        const error = yield* Effect.flip(
          resolveBuildOptions({
            platform: Option.some(platform),
            target: Option.none(),
            arch: Option.some("universal"),
            buildVersion: Option.none(),
            outputDir: Option.none(),
            skipBuild: Option.none(),
            keepStage: Option.none(),
            signed: Option.none(),
            verbose: Option.none(),
            mockUpdates: Option.none(),
            mockUpdateServerPort: Option.none(),
            wslRuntime: Option.none(),
          }),
        );

        assert.instanceOf(error, UnsupportedDesktopBuildArchitectureError);
        assert.deepStrictEqual(error.supportedArchitectures, [...expectedArches]);
        if (platform === "mac") {
          assert.include(error.message, "independent per-architecture macOS packages");
        }
      }
    }),
  );

  it.effect("preserves explicit false boolean flags over true env defaults", () =>
    Effect.gen(function* () {
      const resolved = yield* resolveBuildOptions({
        platform: Option.some("mac"),
        target: Option.none(),
        arch: Option.some("arm64"),
        buildVersion: Option.none(),
        outputDir: Option.some("release-test"),
        skipBuild: Option.some(false),
        keepStage: Option.some(false),
        signed: Option.some(false),
        verbose: Option.some(false),
        mockUpdates: Option.some(false),
        mockUpdateServerPort: Option.none(),
        wslRuntime: Option.none(),
      }).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: {
                COBYTE_DESKTOP_SKIP_BUILD: "true",
                COBYTE_DESKTOP_KEEP_STAGE: "true",
                COBYTE_DESKTOP_SIGNED: "true",
                COBYTE_DESKTOP_VERBOSE: "true",
                COBYTE_DESKTOP_MOCK_UPDATES: "true",
              },
            }),
          ),
        ),
      );

      assert.equal(resolved.skipBuild, false);
      assert.equal(resolved.keepStage, false);
      assert.equal(resolved.signed, false);
      assert.equal(resolved.verbose, false);
      assert.equal(resolved.mockUpdates, false);
    }),
  );
});

it("keeps the prefix of a UNC path instead of going relative", () => {
  const paths = ancestorNodeModulesPaths("\\\\server\\share\\tmp\\app", "\\");
  for (const candidate of paths) {
    assert.ok(candidate.startsWith("\\\\server\\share"), candidate);
  }
  assert.deepStrictEqual(paths[0], "\\\\server\\share\\tmp\\node_modules");
});

it.effect.skipIf(!symlinksSupported)("rebases packaged links into the isolated tree", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "cobyte-copy-symlinks-" });
    const source = path.join(root, "source");
    const destination = path.join(root, "destination");
    const packageDir = path.join(source, "node_modules/.pnpm/example@1/node_modules/example");
    const relativePackageLink = path.join(source, "node_modules/example-relative");
    const absolutePackageLink = path.join(source, "node_modules/example-absolute");

    yield* fs.makeDirectory(packageDir, { recursive: true });
    yield* fs.writeFileString(path.join(packageDir, "index.js"), "module.exports = true;\n");
    yield* fs.symlink(
      path.join(".pnpm", "example@1", "node_modules", "example"),
      relativePackageLink,
    );
    yield* fs.symlink(packageDir, absolutePackageLink);

    yield* copyDirectoryPreservingSymlinks(source, destination);

    const copiedPackage = path.join(
      destination,
      "node_modules/.pnpm/example@1/node_modules/example",
    );
    const resolvedCopiedPackage = yield* fs.realPath(copiedPackage);
    assert.equal(
      yield* fs.readLink(path.join(destination, "node_modules/example-relative")),
      copiedPackage,
    );
    assert.equal(
      yield* fs.readLink(path.join(destination, "node_modules/example-absolute")),
      copiedPackage,
    );
    assert.equal(
      yield* fs.realPath(path.join(destination, "node_modules/example-relative")),
      resolvedCopiedPackage,
    );
    assert.equal(
      yield* fs.realPath(path.join(destination, "node_modules/example-absolute")),
      resolvedCopiedPackage,
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.each([
  ["first package of the day", [], "0.1.7-plus.20261113.1"],
  [
    "after local installers and published tags",
    [
      "CoByte-Plus-0.1.7-plus.20261113.2-x64.exe",
      "CoByte-Plus-0.1.7-plus.20261113.2-x64.exe.blockmap",
      "v0.1.7-plus.20261113.4",
      "CoByte-Plus-0.1.7-plus.20261112.9-x64.exe",
    ],
    "0.1.7-plus.20261113.5",
  ],
  [
    "ignoring other upstream versions",
    ["v10.1.7-plus.20261113.8", "v0.1.17-plus.20261113.6", "v0.1.7-plus.202611130.3"],
    "0.1.7-plus.20261113.1",
  ],
] as const)("numbers Plus build versions: %s", (_name, existing, expected) => {
  assert.equal(nextPlusBuildVersion("0.1.7", "20261113", existing), expected);
});

it.effect("preserves packaged app directories from the dir target", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-dir-artifact-" });
    const stage = path.join(root, "stage");
    const output = path.join(root, "output");
    const app = path.join("mac-arm64", "CoByte.app", "Contents");
    yield* fs.makeDirectory(path.join(stage, app), { recursive: true });
    yield* fs.writeFileString(path.join(stage, app, "Info.plist"), "built-app");
    yield* fs.writeFileString(path.join(stage, "builder-debug.yml"), "debug");
    const copied = yield* copyDesktopBuildArtifacts(stage, output, true);
    assert.include(copied, path.join(output, "mac-arm64"));
    assert.equal(yield* fs.readFileString(path.join(output, app, "Info.plist")), "built-app");
    assert.equal(yield* fs.readFileString(path.join(stage, app, "Info.plist")), "built-app");
    yield* fs.remove(path.join(stage, app, "Info.plist"));
    yield* fs.writeFileString(path.join(stage, app, "New.plist"), "rebuilt-app");
    yield* copyDesktopBuildArtifacts(stage, output, true);
    assert.isFalse(yield* fs.exists(path.join(output, app, "Info.plist")));
    assert.equal(yield* fs.readFileString(path.join(output, app, "New.plist")), "rebuilt-app");
    const filesOnly = yield* copyDesktopBuildArtifacts(stage, path.join(root, "files-only"));
    assert.deepEqual(filesOnly, [path.join(root, "files-only", "builder-debug.yml")]);
    assert.isFalse(yield* fs.exists(path.join(root, "files-only", "mac-arm64")));
    yield* fs.remove(path.join(stage, "mac-arm64"), { recursive: true });
    yield* fs.writeFileString(path.join(stage, "mac-arm64"), "flattened");
    yield* copyDesktopBuildArtifacts(stage, output, true);
    assert.equal(yield* fs.readFileString(path.join(output, "mac-arm64")), "flattened");
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect.skipIf(!symlinksSupported)("preserves relative links when replacing dir artifacts", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-dir-artifact-links-" });
    const stage = path.join(root, "stage");
    const output = path.join(root, "output");
    const app = path.join("mac-arm64", "CoByte.app", "Contents");
    yield* fs.makeDirectory(path.join(stage, app), { recursive: true });
    yield* fs.writeFileString(path.join(stage, app, "Info.plist"), "built-app");
    yield* fs.symlink("Info.plist", path.join(stage, app, "Current"));
    yield* copyDesktopBuildArtifacts(stage, output, true);
    assert.equal(yield* fs.readLink(path.join(output, app, "Current")), "Info.plist");
    assert.equal(yield* fs.readFileString(path.join(output, app, "Current")), "built-app");

    yield* fs.remove(path.join(stage, app, "Current"));
    yield* fs.writeFileString(path.join(stage, app, "New.plist"), "rebuilt-app");
    yield* fs.symlink("New.plist", path.join(stage, app, "Current"));
    yield* copyDesktopBuildArtifacts(stage, output, true);
    assert.equal(yield* fs.readLink(path.join(output, app, "Current")), "New.plist");
    assert.equal(yield* fs.readFileString(path.join(output, app, "Current")), "rebuilt-app");
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("publishes local-unpacked atomically and records unpackedDir in local-package.json", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const decodeLocalPackage = Schema.decodeUnknownEffect(
      Schema.fromJsonString(DesktopLocalPackageInfo),
    );
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "cobyte-local-unpacked-" });
    const sourceV1 = path.join(root, "win-unpacked-v1");
    const sourceV2 = path.join(root, "win-unpacked-v2");
    const output = path.join(root, "release");
    yield* fs.makeDirectory(path.join(sourceV1, "resources"), { recursive: true });
    yield* fs.writeFileString(path.join(sourceV1, "CoByte.exe"), "exe-v1");
    yield* fs.writeFileString(path.join(sourceV1, "resources", "stale.txt"), "old");

    yield* fs.makeDirectory(path.join(sourceV2, "resources"), { recursive: true });
    yield* fs.writeFileString(path.join(sourceV2, "CoByte.exe"), "exe-v2");
    yield* fs.writeFileString(path.join(sourceV2, "resources", "fresh.txt"), "new");

    const published1 = yield* publishLocalUnpackedPayload(sourceV1, output);
    assert.equal(published1, path.join(output, LOCAL_UNPACKED_DIR_NAME));
    assert.equal(yield* fs.readFileString(path.join(published1, "CoByte.exe")), "exe-v1");

    // Re-publishing replaces previous contents cleanly without leaving stale files or scratch dirs.
    const published2 = yield* publishLocalUnpackedPayload(sourceV2, output);
    assert.equal(yield* fs.readFileString(path.join(published2, "CoByte.exe")), "exe-v2");
    assert.isFalse(yield* fs.exists(path.join(published2, "resources", "stale.txt")));
    assert.equal(yield* fs.readFileString(path.join(published2, "resources", "fresh.txt")), "new");
    assert.isFalse(yield* fs.exists(path.join(output, `.${LOCAL_UNPACKED_DIR_NAME}.staging`)));
    assert.isFalse(yield* fs.exists(path.join(output, `.${LOCAL_UNPACKED_DIR_NAME}.old`)));

    const buildInfo = {
      artifactVersion: "0.1.7-plus.20261204.2",
      upstreamVersion: "0.1.7",
      repository: "kaku1210/CoByte",
      sourceBranch: "develop",
      sourceRevision: "b".repeat(40),
      sourceDirty: false,
      builtAt: "2026-12-04T00:00:00Z",
      platform: "win32" as const,
      arch: "x64",
    };
    yield* fs.writeFileString(
      path.join(output, `CoByte-${buildInfo.artifactVersion}-x64.exe`),
      "installer",
    );
    yield* writeLocalPackageInfo(output, buildInfo, LOCAL_UNPACKED_DIR_NAME);
    const manifestWithUnpacked = yield* decodeLocalPackage(
      yield* fs.readFileString(path.join(output, LOCAL_PACKAGE_INFO_FILE)),
    );
    assert.equal(manifestWithUnpacked.unpackedDir, LOCAL_UNPACKED_DIR_NAME);

    // Omitting unpackedDir (or pointing at a missing dir) omits unpackedDir from local-package.json.
    yield* writeLocalPackageInfo(output, buildInfo, "missing-dir");
    const manifestWithoutUnpacked = yield* decodeLocalPackage(
      yield* fs.readFileString(path.join(output, LOCAL_PACKAGE_INFO_FILE)),
    );
    assert.isUndefined(manifestWithoutUnpacked.unpackedDir);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("resolves Beta and Internal app-update.yml feed URLs and omits them on previews", () =>
  Effect.gen(function* () {
    const derived = yield* resolveAppUpdateFeedUrls("kaku1210/CoByte").pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({
            env: {
              COBYTE_DESKTOP_BETA_UPDATE_URL: "",
              COBYTE_DESKTOP_INTERNAL_UPDATE_URL: "https://relay.cobyte.internal/desktop/",
              COBYTE_DESKTOP_INTERNAL_UPDATE_FEED_URL: "",
            },
          }),
        ),
      ),
    );
    assert.deepStrictEqual(derived, {
      betaUpdateFeedUrl:
        "https://github.com/kaku1210/CoByte/releases/download/update-feed/beta.json",
      internalUpdateFeedUrl: "https://relay.cobyte.internal/desktop/internal.json",
      stableUpdateRepository: "kaku1210/CoByte",
    });

    const unifiedRelayFallback = yield* resolveAppUpdateFeedUrls("kaku1210/CoByte").pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({
            env: {
              COBYTE_INTERNAL_RELEASE_URL: "https://updates-internal.example.com",
            },
          }),
        ),
      ),
    );
    assert.deepStrictEqual(unifiedRelayFallback, {
      betaUpdateFeedUrl:
        "https://github.com/kaku1210/CoByte/releases/download/update-feed/beta.json",
      internalUpdateFeedUrl: "https://updates-internal.example.com/internal.json",
      stableUpdateRepository: "kaku1210/CoByte",
    });

    const explicit = yield* resolveAppUpdateFeedUrls("kaku1210/CoByte").pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({
            env: {
              COBYTE_DESKTOP_BETA_UPDATE_URL: "https://updates.example.com/channels/beta",
              COBYTE_DESKTOP_INTERNAL_UPDATE_URL: "https://relay.cobyte.internal/desktop",
              COBYTE_DESKTOP_INTERNAL_UPDATE_FEED_URL:
                "https://relay.cobyte.internal/update-feed/internal.json",
            },
          }),
        ),
      ),
    );
    assert.deepStrictEqual(explicit, {
      betaUpdateFeedUrl: "https://updates.example.com/channels/beta/beta.json",
      internalUpdateFeedUrl: "https://relay.cobyte.internal/update-feed/internal.json",
      stableUpdateRepository: "kaku1210/CoByte",
    });

    const preview = yield* resolveAppUpdateFeedUrls("kaku1210/CoByte", true).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({
            env: {
              COBYTE_DESKTOP_BETA_UPDATE_URL: "https://updates.example.com/beta.json",
              COBYTE_DESKTOP_INTERNAL_UPDATE_URL: "https://relay.cobyte.internal/desktop",
            },
          }),
        ),
      ),
    );
    assert.deepStrictEqual(preview, {
      betaUpdateFeedUrl: undefined,
      internalUpdateFeedUrl: undefined,
      stableUpdateRepository: undefined,
    });

    const invalidExit = yield* Effect.exit(
      resolveAppUpdateFeedUrls("kaku1210/CoByte").pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: {
                COBYTE_DESKTOP_INTERNAL_UPDATE_URL: "https://relay.cobyte.internal/desktop?token=1",
              },
            }),
          ),
        ),
      ),
    );
    assert.isTrue(Exit.isFailure(invalidExit));
    if (Exit.isFailure(invalidExit)) {
      const reason = invalidExit.cause.reasons[0];
      assert.isDefined(reason);
      assert.equal(reason?._tag, "Fail");
      if (reason?._tag === "Fail") {
        assert.instanceOf(reason.error, InvalidDesktopUpdateFeedUrlError);
      }
    }
  }),
);

it.effect("injects betaUpdateFeedUrl and internalUpdateFeedUrl into packaged app-update.yml", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const resourcesDir = yield* fs.makeTempDirectoryScoped({ prefix: "cobyte-app-update-yml-" });
    const helper = NodeModule.createRequire(import.meta.url)(
      "./prepare-server-compile-cache.cjs",
    ) as {
      injectAppUpdateFeedUrls: (dir: string, env?: Record<string, string | undefined>) => boolean;
    };

    // Preview builds have no app-update.yml and must stay without one.
    assert.isFalse(
      helper.injectAppUpdateFeedUrls(resourcesDir, {
        COBYTE_APP_UPDATE_BETA_FEED_URL:
          "https://github.com/kaku1210/CoByte/releases/download/update-feed/beta.json",
      }),
    );
    assert.isFalse(yield* fs.exists(path.join(resourcesDir, "app-update.yml")));

    const ymlPath = path.join(resourcesDir, "app-update.yml");
    yield* fs.writeFileString(
      ymlPath,
      "provider: github\nowner: kaku1210\nrepo: CoByte\nupdaterCacheDirName: cobyte-updater\n",
    );
    assert.isTrue(
      helper.injectAppUpdateFeedUrls(resourcesDir, {
        COBYTE_APP_UPDATE_BETA_FEED_URL:
          "https://github.com/kaku1210/CoByte/releases/download/update-feed/beta.json",
        COBYTE_APP_UPDATE_INTERNAL_FEED_URL: "https://relay.cobyte.internal/desktop/internal.json",
        COBYTE_APP_UPDATE_STABLE_REPOSITORY: "kaku1210/CoByte",
      }),
    );
    const updated = yield* fs.readFileString(ymlPath);
    assert.include(
      updated,
      "betaUpdateFeedUrl: https://github.com/kaku1210/CoByte/releases/download/update-feed/beta.json\n",
    );
    assert.include(
      updated,
      "internalUpdateFeedUrl: https://relay.cobyte.internal/desktop/internal.json\n",
    );
    assert.include(updated, "stableUpdateRepository: kaku1210/CoByte\n");

    assert.throws(() =>
      helper.injectAppUpdateFeedUrls(resourcesDir, {
        COBYTE_APP_UPDATE_STABLE_REPOSITORY: "not a repo",
      }),
    );

    // Non-GitHub app-update.yml (for example Internal generic provider) must fail fast if stableUpdateRepository is missing.
    yield* fs.writeFileString(
      ymlPath,
      "provider: generic\nurl: https://updates-internal.example.com/\nchannel: internal\nupdaterCacheDirName: cobyte-updater\n",
    );
    assert.throws(() =>
      helper.injectAppUpdateFeedUrls(resourcesDir, {
        COBYTE_APP_UPDATE_INTERNAL_FEED_URL: "https://updates-internal.example.com/internal.json",
      }),
    );
    assert.isTrue(
      helper.injectAppUpdateFeedUrls(resourcesDir, {
        COBYTE_APP_UPDATE_INTERNAL_FEED_URL: "https://updates-internal.example.com/internal.json",
        COBYTE_APP_UPDATE_STABLE_REPOSITORY: "kaku1210/CoByte",
      }),
    );
    const updatedInternal = yield* fs.readFileString(ymlPath);
    assert.include(updatedInternal, "stableUpdateRepository: kaku1210/CoByte\n");
    assert.include(
      updatedInternal,
      "internalUpdateFeedUrl: https://updates-internal.example.com/internal.json\n",
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "resolves non-preview default update repositories and Internal generic publish fallbacks",
  () =>
    Effect.gen(function* () {
      assert.equal(
        resolveDefaultUpdateRepository("0.1.7-plus.20261208.1", "kaku1210/CoByte"),
        "kaku1210/CoByte",
      );
      assert.equal(
        resolveDefaultUpdateRepository("0.1.8-beta.20261208.1", "kaku1210/CoByte"),
        "kaku1210/CoByte",
      );
      assert.isUndefined(resolveDefaultUpdateRepository("0.1.8-pr.42.1", "kaku1210/CoByte"));
      assert.isUndefined(
        resolveDefaultUpdateRepository("0.1.8-preview.20261208.1", "kaku1210/CoByte"),
      );

      const betaConfig = yield* createBuildConfig(
        "win",
        "nsis",
        "0.1.8-beta.20261208.1",
        false,
        false,
        undefined,
        undefined,
        false,
        "x64",
        "kaku1210/CoByte",
        "beta",
      ).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))));
      assert.deepStrictEqual(betaConfig.publish, [
        {
          provider: "github",
          owner: "kaku1210",
          repo: "CoByte",
          releaseType: "prerelease",
          channel: "beta",
        },
      ]);

      const fromUnifiedRelay = yield* createBuildConfig(
        "win",
        "nsis",
        "0.1.8-internal.20261208.1",
        false,
        false,
        undefined,
        undefined,
        false,
        "x64",
        "kaku1210/CoByte",
        "internal",
      ).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: {
                COBYTE_INTERNAL_RELEASE_URL: "https://updates-internal.example.com",
              },
            }),
          ),
        ),
      );
      assert.deepStrictEqual(fromUnifiedRelay.publish, [
        {
          provider: "generic",
          url: "https://updates-internal.example.com/",
          channel: "internal",
        },
      ]);

      const fromFeedOnly = yield* resolveDesktopPublishConfig("internal").pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: {
                COBYTE_DESKTOP_INTERNAL_UPDATE_FEED_URL:
                  "https://updates-internal.example.com/channels/internal.json",
              },
            }),
          ),
        ),
      );
      assert.deepStrictEqual(fromFeedOnly, {
        provider: "generic",
        url: "https://updates-internal.example.com/channels/",
        channel: "internal",
      });

      const explicitBaseWins = yield* resolveDesktopPublishConfig("internal").pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: {
                COBYTE_DESKTOP_INTERNAL_UPDATE_URL: "https://explicit.example.com/desktop",
                COBYTE_INTERNAL_RELEASE_URL: "https://fallback.example.com",
              },
            }),
          ),
        ),
      );
      assert.deepStrictEqual(explicitBaseWins, {
        provider: "generic",
        url: "https://explicit.example.com/desktop",
        channel: "internal",
      });

      const previewStaysNull = yield* createBuildConfig(
        "win",
        "nsis",
        "0.1.8-preview.20261208.1",
        false,
        false,
        undefined,
        undefined,
        false,
        "x64",
        "kaku1210/CoByte",
        "internal",
      ).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: {
                COBYTE_INTERNAL_RELEASE_URL: "https://updates-internal.example.com",
              },
            }),
          ),
        ),
      );
      assert.isNull(previewStaysNull.publish);

      // Short preview version (0.1.0-preview.1) also succeeds without stableUpdateRepository or app-update.yml.
      const shortPreviewPreflight = yield* preflightDesktopUpdatePublishConfig({
        channel: "internal",
        version: "0.1.0-preview.1",
      }).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: {
                COBYTE_INTERNAL_RELEASE_URL: "https://updates-internal.example.com",
              },
            }),
          ),
        ),
      );
      assert.isUndefined(shortPreviewPreflight.publishConfig);
      assert.isUndefined(shortPreviewPreflight.feedUrls.stableUpdateRepository);
      const shortPreviewConfig = yield* createBuildConfig(
        "win",
        "nsis",
        "0.1.0-preview.1",
        false,
        false,
        undefined,
        undefined,
        false,
        "x64",
        undefined,
        "internal",
      ).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: {
                COBYTE_INTERNAL_RELEASE_URL: "https://updates-internal.example.com",
              },
            }),
          ),
        ),
      );
      assert.isNull(shortPreviewConfig.publish);

      // Non-preview internal build with valid Relay URL AND valid stableUpdateRepository succeeds.
      const validInternalPreflight = yield* preflightDesktopUpdatePublishConfig({
        channel: "internal",
        version: "0.1.8-internal.20261208.1",
        defaultRepository: "kaku1210/CoByte",
      }).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: {
                COBYTE_INTERNAL_RELEASE_URL: "https://updates-internal.example.com",
              },
            }),
          ),
        ),
      );
      assert.deepStrictEqual(validInternalPreflight.publishConfig, {
        provider: "generic",
        url: "https://updates-internal.example.com/",
        channel: "internal",
      });
      assert.equal(validInternalPreflight.feedUrls.stableUpdateRepository, "kaku1210/CoByte");

      // Non-preview internal build with valid Relay URL but missing/empty stableUpdateRepository fails fast.
      const internalMissingStableRepoExit = yield* Effect.exit(
        preflightDesktopUpdatePublishConfig({
          channel: "internal",
          version: "0.1.8-internal.20261208.1",
          defaultRepository: "",
        }).pipe(
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: {
                  COBYTE_INTERNAL_RELEASE_URL: "https://updates-internal.example.com",
                },
              }),
            ),
          ),
        ),
      );
      assert.isTrue(Exit.isFailure(internalMissingStableRepoExit));
      if (Exit.isFailure(internalMissingStableRepoExit)) {
        const reason = internalMissingStableRepoExit.cause.reasons[0];
        assert.equal(reason?._tag, "Fail");
        if (reason?._tag === "Fail") {
          assert.instanceOf(reason.error, MissingDesktopUpdatePublishConfigError);
        }
      }

      const internalCreateConfigMissingRepoExit = yield* Effect.exit(
        createBuildConfig(
          "win",
          "nsis",
          "0.1.8-internal.20261208.1",
          false,
          false,
          undefined,
          undefined,
          false,
          "x64",
          undefined,
          "internal",
        ).pipe(
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: {
                  COBYTE_INTERNAL_RELEASE_URL: "https://updates-internal.example.com",
                },
              }),
            ),
          ),
        ),
      );
      assert.isTrue(Exit.isFailure(internalCreateConfigMissingRepoExit));
      if (Exit.isFailure(internalCreateConfigMissingRepoExit)) {
        const reason = internalCreateConfigMissingRepoExit.cause.reasons[0];
        assert.equal(reason?._tag, "Fail");
        if (reason?._tag === "Fail") {
          assert.instanceOf(reason.error, MissingDesktopUpdatePublishConfigError);
        }
      }

      const missingInternalUrlExit = yield* Effect.exit(
        createBuildConfig(
          "win",
          "nsis",
          "0.1.8-internal.20261208.1",
          false,
          false,
          undefined,
          undefined,
          false,
          "x64",
          "kaku1210/CoByte",
          "internal",
        ).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })))),
      );
      assert.isTrue(Exit.isFailure(missingInternalUrlExit));
      if (Exit.isFailure(missingInternalUrlExit)) {
        const reason = missingInternalUrlExit.cause.reasons[0];
        assert.equal(reason?._tag, "Fail");
        if (reason?._tag === "Fail") {
          assert.instanceOf(reason.error, MissingDesktopUpdatePublishConfigError);
        }
      }

      const missingStableRepoExit = yield* Effect.exit(
        createBuildConfig(
          "win",
          "nsis",
          "0.1.8",
          false,
          false,
          undefined,
          undefined,
          false,
          "x64",
          undefined,
          "stable",
        ).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })))),
      );
      assert.isTrue(Exit.isFailure(missingStableRepoExit));
      if (Exit.isFailure(missingStableRepoExit)) {
        const reason = missingStableRepoExit.cause.reasons[0];
        assert.equal(reason?._tag, "Fail");
        if (reason?._tag === "Fail") {
          assert.instanceOf(reason.error, MissingDesktopUpdatePublishConfigError);
        }
      }

      // Non-preview builds (stable, beta, internal) must STILL fail preflight when
      // mockUpdates: true and either publishConfig or stableUpdateRepository is missing.
      for (const testCase of [
        {
          channel: "stable" as const,
          version: "0.1.8",
          env: {} as Record<string, string>,
          defaultRepository: undefined,
        },
        {
          channel: "beta" as const,
          version: "0.1.8-beta.20261208.1",
          env: {} as Record<string, string>,
          defaultRepository: undefined,
        },
        {
          channel: "internal" as const,
          version: "0.1.8-internal.20261208.1",
          env: {} as Record<string, string>,
          defaultRepository: "kaku1210/CoByte",
        },
        {
          channel: "internal" as const,
          version: "0.1.8-internal.20261208.1",
          env: {
            COBYTE_INTERNAL_RELEASE_URL: "https://updates-internal.example.com",
          },
          defaultRepository: undefined,
        },
      ]) {
        const preflightExit = yield* Effect.exit(
          preflightDesktopUpdatePublishConfig({
            channel: testCase.channel,
            version: testCase.version,
            ...(testCase.defaultRepository !== undefined
              ? { defaultRepository: testCase.defaultRepository }
              : {}),
            mockUpdates: true,
          }).pipe(
            Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: testCase.env }))),
          ),
        );
        assert.isTrue(
          Exit.isFailure(preflightExit),
          `expected mockUpdates preflight failure for ${testCase.channel} (${testCase.version})`,
        );
        if (Exit.isFailure(preflightExit)) {
          const reason = preflightExit.cause.reasons[0];
          assert.equal(reason?._tag, "Fail");
          if (reason?._tag === "Fail") {
            assert.instanceOf(reason.error, MissingDesktopUpdatePublishConfigError);
          }
        }

        const createConfigExit = yield* Effect.exit(
          createBuildConfig(
            "win",
            "nsis",
            testCase.version,
            false,
            true,
            4141,
            undefined,
            false,
            "x64",
            testCase.defaultRepository,
            testCase.channel,
          ).pipe(
            Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: testCase.env }))),
          ),
        );
        assert.isTrue(
          Exit.isFailure(createConfigExit),
          `expected mockUpdates createBuildConfig failure for ${testCase.channel} (${testCase.version})`,
        );
        if (Exit.isFailure(createConfigExit)) {
          const reason = createConfigExit.cause.reasons[0];
          assert.equal(reason?._tag, "Fail");
          if (reason?._tag === "Fail") {
            assert.instanceOf(reason.error, MissingDesktopUpdatePublishConfigError);
          }
        }
      }

      // Preview builds remain exempt from publish/stableUpdateRepository preflight even with mockUpdates.
      const previewWithMockUpdates = yield* createBuildConfig(
        "win",
        "nsis",
        "0.1.8-preview.20261208.1",
        false,
        true,
        4141,
        undefined,
        false,
        "x64",
        undefined,
        "stable",
      ).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))));
      assert.deepStrictEqual(previewWithMockUpdates.publish, [
        {
          provider: "generic",
          url: "http://localhost:4141",
        },
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("resolves head databaseMigration from apps/server/src/persistence/Migrations.ts", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const repoRoot = path.join(import.meta.dirname, "..");
    const head = yield* resolveHeadDatabaseMigration(repoRoot);
    assert.isAbove(head, 0);

    const migrationsSource = yield* fs.readFileString(
      path.join(repoRoot, "apps/server/src/persistence/Migrations.ts"),
    );
    const ids = [
      ...migrationsSource.matchAll(/\[\s*(\d+)\s*,\s*"[^"]+"\s*,\s*Migration\d+\s*\]/g),
    ].map((match) => Number.parseInt(match[1] ?? "0", 10));
    assert.equal(head, Math.max(...ids));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("injects databaseMigration into generated electron-builder YAML update manifests", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const outputDir = yield* fs.makeTempDirectoryScoped({
      prefix: "cobyte-inject-manifest-migration-",
    });
    const baseYaml = (file: string) =>
      [
        "version: 0.1.9",
        "files:",
        `  - url: ${file}`,
        "    sha512: abcdef",
        "    size: 1234",
        `path: ${file}`,
        "sha512: abcdef",
        "releaseDate: '2026-12-08T00:00:00.000Z'",
        "",
      ].join("\n");

    yield* fs.writeFileString(path.join(outputDir, "latest.yml"), baseYaml("CoByte-0.1.9-x64.exe"));
    yield* fs.writeFileString(
      path.join(outputDir, "latest-win-x64.yml"),
      baseYaml("CoByte-0.1.9-x64.exe"),
    );
    yield* fs.writeFileString(
      path.join(outputDir, "latest-mac.yml"),
      baseYaml("CoByte-0.1.9-arm64.zip"),
    );
    yield* fs.writeFileString(
      path.join(outputDir, "latest-linux.yml"),
      baseYaml("CoByte-0.1.9-x64.AppImage"),
    );
    yield* fs.writeFileString(
      path.join(outputDir, "beta-win-x64.yml"),
      baseYaml("CoByte-0.1.9-beta.1-x64.exe"),
    );
    yield* fs.writeFileString(
      path.join(outputDir, "internal-mac.yml"),
      baseYaml("CoByte-0.1.9-internal.1-arm64.zip"),
    );
    yield* fs.writeFileString(path.join(outputDir, "builder-debug.yml"), "electronVersion: 44\n");

    const updated = yield* injectDatabaseMigrationIntoUpdateManifests(outputDir, 124);
    assert.equal(updated.length, 6);

    for (const fileName of [
      "latest.yml",
      "latest-win-x64.yml",
      "latest-mac.yml",
      "latest-linux.yml",
      "beta-win-x64.yml",
      "internal-mac.yml",
    ]) {
      const content = yield* fs.readFileString(path.join(outputDir, fileName));
      assert.include(content, "databaseMigration: 124\n");
    }

    const debugYaml = yield* fs.readFileString(path.join(outputDir, "builder-debug.yml"));
    assert.notInclude(debugYaml, "databaseMigration");

    // Re-injecting updates the existing value in place without duplicating the key.
    const reinjected = injectDatabaseMigrationIntoUpdateManifestYaml(
      yield* fs.readFileString(path.join(outputDir, "latest.yml")),
      130,
    );
    assert.equal(reinjected.match(/^databaseMigration:/gm)?.length, 1);
    assert.include(reinjected, "databaseMigration: 130\n");

    assert.throws(() => injectDatabaseMigrationIntoUpdateManifestYaml("version: 1.0.0\n", -1));
  }).pipe(Effect.provide(NodeServices.layer)),
);
