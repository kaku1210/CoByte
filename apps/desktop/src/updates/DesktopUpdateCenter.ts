import {
  DesktopBuildInfo,
  DesktopLocalPackageInfo,
  isReleaseBuild,
  LOCAL_PACKAGE_INFO_FILE,
  LOCAL_UPDATE_REFRESH_FILE,
  QUICK_LOCAL_UPDATE_BRIDGE_REQUEST_FILE,
  QUICK_LOCAL_UPDATE_BRIDGE_STATUS_FILE,
  QuickLocalUpdateBridgeRequest,
  QuickLocalUpdateBridgeStatus,
  type DesktopUpdateCenterChange,
  type DesktopUpdateCenterState,
  type DesktopUpdateSource,
  type QuickLocalUpdateLastResult,
} from "@cobyte/contracts";
import * as HostProcess from "@cobyte/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Electron from "electron";
import * as DesktopAssets from "../app/DesktopAssets.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopShutdown from "../app/DesktopShutdown.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import {
  LocalUpdateRequest,
  startLocalUpdateCoordinator,
  type WindowsLocalUpdateError,
} from "../electron/WindowsLocalUpdate.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as IpcChannels from "../ipc/channels.ts";
import {
  branchFeedCommits,
  compareBranchCommits,
  compareLocalSource,
  compareRelease,
  compareUpstream,
  releaseFeedEntry,
  releaseManifestVersion,
  supportsLocalUpdate,
  updateSource,
} from "./updateCenterSources.ts";
import { normalizeDesktopUpdateReleaseNotes } from "./releaseNotes.ts";
import { prepareStagedLocalUpdate } from "./localUpdateStaging.ts";

export class UpdateCenterError extends Schema.TaggedError<UpdateCenterError>()(
  "UpdateCenterError",
  { detail: Schema.String },
) {
  override get message() {
    return this.detail;
  }
}
const fail = (detail: string) => Effect.fail(new UpdateCenterError({ detail }));
const PackageInfo = Schema.Struct({ cobyteBuildInfo: DesktopBuildInfo });
const GITHUB_REPOSITORY = /^[\w.-]+\/[\w.-]+$/;
const REMOTE_CHECK_INTERVAL_MS = 30 * 60 * 1000;
const LOCAL_CHECK_INTERVAL = "10 minutes";
const AUTO_INSTALL_GRACE_DELAY = "10 seconds";
const REMOTE_REQUEST_MAX_AGE_MS = 2 * 60 * 1000;
const LOCAL_WATCH_FILES = new Set([LOCAL_PACKAGE_INFO_FILE, LOCAL_UPDATE_REFRESH_FILE]);
const decodeApiRelease = Schema.decodeUnknownEffect(
  Schema.Struct({ body: Schema.NullOr(Schema.String), published_at: Schema.NullOr(Schema.String) }),
);
const decodeLocalPackage = Schema.decodeUnknownEffect(
  Schema.fromJsonString(DesktopLocalPackageInfo),
);
const decodeBridgeRequest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(QuickLocalUpdateBridgeRequest),
);
const encodeBridgeStatus = Schema.encodeEffect(Schema.fromJsonString(QuickLocalUpdateBridgeStatus));
const isRevision = (value: string | null): value is string =>
  value !== null && /^[a-f0-9]{40}$/i.test(value);
const encodeLocalUpdateRequest = Schema.encodeEffect(Schema.fromJsonString(LocalUpdateRequest));
const isUpdateCenterError = Schema.is(UpdateCenterError);
const asUpdateError = (error: unknown) =>
  isUpdateCenterError(error)
    ? error
    : new UpdateCenterError({ detail: error instanceof Error ? error.message : String(error) });

/** Injectable launcher reference so tests can verify unattended coordinator invocation cleanly. */
export const LocalUpdateCoordinatorLauncher = Context.Reference<
  (input: {
    readonly script: string;
    readonly requestPath: string;
    readonly unattended?: boolean | undefined;
  }) => Effect.Effect<void, WindowsLocalUpdateError>
>("@cobyte/desktop/updates/LocalUpdateCoordinatorLauncher", {
  defaultValue: () => startLocalUpdateCoordinator,
});

export class DesktopUpdateCenter extends Context.Service<
  DesktopUpdateCenter,
  {
    readonly start: Effect.Effect<void>;
    readonly getState: Effect.Effect<DesktopUpdateCenterState>;
    readonly configure: (
      change: DesktopUpdateCenterChange,
    ) => Effect.Effect<DesktopUpdateCenterState, UpdateCenterError>;
    readonly chooseSource: Effect.Effect<DesktopUpdateCenterState, UpdateCenterError>;
    readonly check: Effect.Effect<DesktopUpdateCenterState>;
    readonly install: Effect.Effect<boolean, UpdateCenterError>;
  }
>()("@cobyte/desktop/updates/DesktopUpdateCenter") {}

/** Owns checks in the desktop scope; no timers or executable paths come from a remote environment. */
export const make = Effect.gen(function* () {
  const scope = yield* Scope.Scope;
  const fs = yield* FileSystem.FileSystem;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const settings = yield* DesktopAppSettings.DesktopAppSettings;
  const windows = yield* ElectronWindow.ElectronWindow;
  const dialog = yield* ElectronDialog.ElectronDialog;
  const app = yield* ElectronApp.ElectronApp;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const assets = yield* DesktopAssets.DesktopAssets;
  const executable = yield* HostProcess.ExecutablePath;
  const launchCoordinator = yield* LocalUpdateCoordinatorLauncher;
  const desktopShutdown = yield* Effect.serviceOption(DesktopShutdown.DesktopShutdown);
  const path = environment.path;
  const bridgeStatusPath = path.join(environment.stateDir, QUICK_LOCAL_UPDATE_BRIDGE_STATUS_FILE);
  const bridgeRequestPath = path.join(environment.stateDir, QUICK_LOCAL_UPDATE_BRIDGE_REQUEST_FILE);
  const parsed = yield* fs
    .readFileString(path.join(environment.appPath, "package.json"))
    .pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(PackageInfo))),
      Effect.option,
    );
  const build: DesktopBuildInfo = Option.isSome(parsed)
    ? parsed.value.cobyteBuildInfo
    : {
        artifactVersion: environment.appVersion,
        upstreamVersion: null,
        repository: "",
        sourceBranch: null,
        sourceRevision: null,
        sourceDirty: false,
        builtAt: null,
        platform: environment.platform,
        arch: environment.processArch,
      };
  const stateRef = yield* Ref.make<DesktopUpdateCenterState>({
    supported: environment.platform === "win32",
    localAllowed: supportsLocalUpdate(build, environment.isPackaged),
    preferences: (yield* settings.get).updateCenter,
    build,
    upstream: updateSource(build.upstreamVersion),
    repository: updateSource(build.sourceRevision),
    release: updateSource(build.artifactVersion),
    local: updateSource(build.artifactVersion),
    installing: false,
    autoInstallPending: null,
  });
  const lastResultRef = yield* Ref.make<QuickLocalUpdateLastResult | null>(null);
  const writeBridgeStatus = Effect.fn("desktop.updateCenter.writeBridgeStatus")(function* (
    state: DesktopUpdateCenterState,
  ) {
    if (!state.supported || !state.localAllowed) return;
    const lastResult = yield* Ref.get(lastResultRef);
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    const payload = yield* encodeBridgeStatus({
      schemaVersion: 1,
      pid: Math.trunc(process.pid),
      supported: state.supported,
      localAllowed: state.localAllowed,
      checkingEnabled: state.preferences.checkingEnabled,
      quickUpdateEnabled: state.preferences.quickUpdateEnabled,
      autoInstallQuickUpdate:
        state.preferences.quickUpdateEnabled && state.preferences.autoInstallQuickUpdate,
      allowRemoteQuickUpdate:
        state.preferences.quickUpdateEnabled && state.preferences.allowRemoteQuickUpdate,
      sourcePath: state.preferences.sourcePath,
      installedVersion: state.build.artifactVersion,
      installing: state.installing,
      local: state.local,
      lastResult,
      updatedAt,
    });
    const tempPath = `${bridgeStatusPath}.tmp-${Math.trunc(process.pid)}`;
    yield* fs.makeDirectory(environment.stateDir, { recursive: true });
    yield* fs.writeFileString(tempPath, `${payload}\n`);
    yield* fs.rename(tempPath, bridgeStatusPath);
  });
  const publish = Effect.fn("desktop.updateCenter.publish")(function* (
    change: Partial<DesktopUpdateCenterState>,
  ) {
    const next = yield* Ref.updateAndGet(stateRef, (state) => ({ ...state, ...change }));
    yield* windows.sendAll(IpcChannels.UPDATE_CENTER_STATE_CHANNEL, next);
    yield* writeBridgeStatus(next).pipe(Effect.ignore);
    return next;
  });
  const timerRef = yield* Ref.make<Fiber.Fiber<void> | null>(null);
  const checkRef = yield* Ref.make<{
    readonly fiber: Fiber.Fiber<DesktopUpdateCenterState>;
    readonly remote: boolean;
  } | null>(null);
  const checkGate = yield* Semaphore.make(1);
  const actionGate = yield* Semaphore.make(1);
  const watcherRef = yield* Ref.make<Fiber.Fiber<void> | null>(null);
  const bridgeWatcherRef = yield* Ref.make<Fiber.Fiber<void> | null>(null);
  const autoInstallFiberRef = yield* Ref.make<{
    readonly key: string;
    readonly fiber: Fiber.Fiber<void>;
  } | null>(null);
  const lastAutoInstalledKeyRef = yield* Ref.make<string | null>(null);
  const processedRequestIds = new Set<string>();
  const lastRemote = yield* Ref.make(-REMOTE_CHECK_INTERVAL_MS);

  // Public github.com pages, the ones the built-in updater reads, avoid the REST API's 60
  // requests per hour per IP, which a shared office network can exhaust on its own.
  const github = Effect.fn("desktop.updateCenter.github")(function* (page: string) {
    return yield* Effect.tryPromise({
      try: async (signal) => {
        const response = await Electron.net.fetch(`https://github.com/${page}`, { signal });
        if (response.status === 404) return null;
        if (!response.ok)
          throw new UpdateCenterError({
            detail:
              response.status === 429
                ? "GitHub rate-limited requests temporarily. Please try again later."
                : `GitHub request failed (${response.status}). Check your network, repository, or branch.`,
          });
        return await response.text();
      },
      catch: asUpdateError,
    }).pipe(
      Effect.timeoutOrElse({
        duration: "20 seconds",
        orElse: () => fail("GitHub request timed out. Please check your network or proxy."),
      }),
    );
  });

  const releaseNotesFromApi = Effect.fn("desktop.updateCenter.releaseNotesFromApi")(function* (
    repository: string,
    tag: string,
  ) {
    const release = yield* Effect.tryPromise({
      try: async (signal) => {
        const response = await Electron.net.fetch(
          `https://api.github.com/repos/${repository}/releases/tags/${encodeURIComponent(tag)}`,
          { signal, headers: { Accept: "application/vnd.github+json" } },
        );
        if (!response.ok) throw new Error(`GitHub API ${response.status}`);
        return (await response.json()) as unknown;
      },
      catch: asUpdateError,
    }).pipe(
      Effect.flatMap(decodeApiRelease),
      Effect.timeoutOrElse({ duration: "20 seconds", orElse: () => fail("GitHub API timed out.") }),
    );
    return release.body ? { notesHtml: release.body, updated: release.published_at } : null;
  });

  /** The latest non-prerelease release, from the `latest.yml` the updater also installs from. */
  const latestRelease = Effect.fn("desktop.updateCenter.latestRelease")(function* (
    repository: string,
  ) {
    const manifest = yield* github(`${repository}/releases/latest/download/latest.yml`);
    if (manifest === null) return null;
    const version = releaseManifestVersion(manifest);
    if (!version) return yield* fail("Published latest.yml does not contain a version.");
    const tag = `v${version}`;
    // Notes are optional: the feed only lists recent releases.
    const feed = yield* github(`${repository}/releases.atom`).pipe(
      Effect.orElseSucceed(() => null),
    );
    // Frequent prereleases can push a stable release out of the feed. Only then is the rate-limited
    // REST API asked, and a refusal just leaves the notes out.
    const entry =
      (feed === null ? null : releaseFeedEntry(feed, tag)) ??
      (yield* releaseNotesFromApi(repository, tag).pipe(Effect.orElseSucceed(() => null)));
    const notes = entry
      ? normalizeDesktopUpdateReleaseNotes(
          entry.notesHtml,
          version,
          "latest",
          entry.updated ?? undefined,
          { ignoreChannelFilter: true },
        ).releaseNotes[0]
      : undefined;
    return {
      version,
      url: `https://github.com/${repository}/releases/tag/${tag}`,
      ...(notes ? { releaseNotes: notes } : {}),
    };
  });

  const git = (source: string, args: readonly string[]) =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make("git", ["-C", source, ...args], {
            stdin: "ignore",
            stderr: "ignore",
            forceKillAfter: "1 second",
          }),
        );
        const [stdout, exitCode] = yield* Effect.all(
          [handle.stdout.pipe(Stream.decodeText(), Stream.mkString), handle.exitCode],
          { concurrency: "unbounded" },
        );
        return exitCode === 0 ? Option.some(stdout.trim()) : Option.none<string>();
      }),
    ).pipe(
      Effect.timeoutOrElse({ duration: "20 seconds", orElse: () => Effect.succeedNone }),
      Effect.orElseSucceed(() => Option.none<string>()),
    );
  const commitsSince = (source: string, revision: string | null) =>
    isRevision(revision)
      ? git(source, ["rev-list", "--count", `${revision}..HEAD`]).pipe(
          Effect.map((count) =>
            Option.isSome(count) && /^\d+$/.test(count.value) ? Number(count.value) : null,
          ),
        )
      : Effect.succeed(null);

  const readLocal = Effect.fn("desktop.updateCenter.readLocal")(function* () {
    const state = yield* Ref.get(stateRef);
    const source = state.preferences.sourcePath;
    if (!state.localAllowed || !state.preferences.quickUpdateEnabled || !source)
      return yield* fail("Enable Quick Local Update in Settings and choose a source repository.");
    if (Option.isNone(yield* git(source, ["rev-parse", "--is-inside-work-tree"])))
      return yield* fail(
        "Selected folder is not a Git repository. Choose another folder in Settings.",
      );
    const releaseDirectory = path.join(source, "release");
    const infoPath = path.join(releaseDirectory, LOCAL_PACKAGE_INFO_FILE);
    const local = (yield* fs.exists(infoPath))
      ? yield* fs.readFileString(infoPath).pipe(
          Effect.flatMap(decodeLocalPackage),
          Effect.mapError(
            () =>
              new UpdateCenterError({
                detail: `${LOCAL_PACKAGE_INFO_FILE} is invalid. Run vp run dist:desktop:win to rebuild.`,
              }),
          ),
        )
      : null;
    const installer = local ? path.join(releaseDirectory, local.installer) : null;
    if (
      local &&
      installer &&
      (path.basename(local.installer) !== local.installer || !(yield* fs.exists(installer)))
    )
      return yield* fail(`Installer ${local.installer} was not found. Please rebuild.`);
    const unpackedCandidate =
      local?.unpackedDir && path.basename(local.unpackedDir) === local.unpackedDir
        ? path.join(releaseDirectory, local.unpackedDir)
        : null;
    const unpackedDir =
      unpackedCandidate &&
      (yield* fs.exists(path.join(unpackedCandidate, path.basename(executable))))
        ? unpackedCandidate
        : null;
    const [status, commitsSinceInstalled, commitsSincePackage] = yield* Effect.all(
      [
        git(source, ["status", "--porcelain"]),
        commitsSince(source, build.sourceRevision),
        commitsSince(source, local?.buildInfo.sourceRevision ?? null),
      ],
      { concurrency: "unbounded" },
    );
    if (Option.isNone(status))
      return yield* fail("Could not read Git status for the source repository.");
    const update = compareLocalSource(build, local, {
      dirty: status.value.length > 0,
      commitsSinceInstalled,
      commitsSincePackage,
    });
    const packageUpdatedAt = installer
      ? Option.getOrUndefined((yield* fs.stat(installer)).mtime)?.toISOString()
      : undefined;
    return {
      update: { ...update, ...(packageUpdatedAt ? { packageUpdatedAt } : {}) },
      local,
      installer,
      unpackedDir,
    };
  });

  const checkSources = Effect.fn("desktop.updateCenter.checkSources")(function* (
    checkRemote: boolean,
  ) {
    const state = yield* Ref.get(stateRef);
    if (!state.supported || !state.preferences.checkingEnabled || state.installing) return state;
    const now = yield* Clock.currentTimeMillis;
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const runSource = Effect.fn("desktop.updateCenter.runSource")(function* <E, R>(
      key: "upstream" | "repository" | "release" | "local",
      task: Effect.Effect<DesktopUpdateSource, E, R>,
    ) {
      yield* publish({ [key]: { ...state[key], status: "checking", message: null } });
      const result = yield* task.pipe(
        Effect.catch((error) =>
          Effect.succeed<DesktopUpdateSource>({
            ...state[key],
            status: "error",
            message: error instanceof Error ? error.message : String(error),
            checkedAt,
          }),
        ),
      );
      yield* Effect.annotateCurrentSpan({
        source: key,
        status: result.status,
        current: result.current,
        latest: result.latest,
        majorUpdate: result.majorUpdate,
      });
      yield* publish({ [key]: { ...result, checkedAt } });
    });
    const tasks = [];
    if (checkRemote) yield* Ref.set(lastRemote, now);
    // Release builds follow published releases; development builds follow source.
    if (checkRemote && isReleaseBuild(build)) {
      tasks.push(
        runSource(
          "release",
          Effect.gen(function* () {
            if (!GITHUB_REPOSITORY.test(build.repository))
              return {
                ...state.release,
                status: "unsupported" as const,
                message:
                  "This build does not record a release repository. Install a newer CoByte build.",
              };
            const release = yield* latestRelease(build.repository);
            if (release === null)
              return {
                ...state.release,
                status: "unsupported" as const,
                message: `${build.repository} has no published releases yet.`,
              };
            const { version, ...details } = release;
            return { ...compareRelease(build, version), ...details };
          }),
        ),
      );
    }
    if (checkRemote && !isReleaseBuild(build)) {
      tasks.push(
        runSource(
          "upstream",
          Effect.gen(function* () {
            if (!build.upstreamVersion)
              return {
                ...state.upstream,
                status: "unsupported" as const,
                message: "This build does not record an upstream reference version.",
              };
            const release = yield* latestRelease("pingdotgg/t3code");
            if (release === null)
              return yield* fail(
                "No published release found for upstream reference pingdotgg/t3code.",
              );
            const { version, ...details } = release;
            return { ...compareUpstream(build, version), ...details };
          }),
        ),
      );
      tasks.push(
        runSource(
          "repository",
          Effect.gen(function* () {
            if (
              !GITHUB_REPOSITORY.test(build.repository) ||
              !build.sourceBranch ||
              !build.sourceRevision
            )
              return {
                ...state.repository,
                status: "unsupported" as const,
                message: "This build is missing repository, branch, or commit metadata.",
              };
            const feed = yield* github(
              `${build.repository}/commits/${encodeURIComponent(build.sourceBranch)}.atom`,
            );
            if (feed === null)
              return yield* fail(`Remote branch ${build.sourceBranch} was not found.`);
            const result = compareBranchCommits(build, branchFeedCommits(feed));
            return {
              ...result,
              url:
                result.latest && result.latest !== build.sourceRevision
                  ? `https://github.com/${build.repository}/compare/${build.sourceRevision}...${result.latest}`
                  : `https://github.com/${build.repository}/commit/${build.sourceRevision}`,
            };
          }),
        ),
      );
    }
    if (state.localAllowed && state.preferences.quickUpdateEnabled)
      tasks.push(runSource("local", readLocal().pipe(Effect.map(({ update }) => update))));
    yield* Effect.all(tasks, { concurrency: "unbounded", discard: true });
    return yield* Ref.get(stateRef);
  });

  const recordLastResult = Effect.fn("desktop.updateCenter.recordLastResult")(function* (
    result: QuickLocalUpdateLastResult,
  ) {
    yield* Ref.set(lastResultRef, result);
    yield* writeBridgeStatus(yield* Ref.get(stateRef)).pipe(Effect.ignore);
  });

  const cancelAutoInstall = Effect.gen(function* () {
    const pending = yield* Ref.getAndSet(autoInstallFiberRef, null);
    if (pending) yield* Fiber.interrupt(pending.fiber);
    const state = yield* Ref.get(stateRef);
    if (state.autoInstallPending !== null && state.autoInstallPending !== undefined) {
      yield* publish({ autoInstallPending: null });
    }
  });

  const stop = Effect.gen(function* () {
    yield* cancelAutoInstall;
    const timer = yield* Ref.getAndSet(timerRef, null);
    if (timer) yield* Fiber.interrupt(timer);
    const watcher = yield* Ref.getAndSet(watcherRef, null);
    if (watcher) yield* Fiber.interrupt(watcher);
    const bridgeWatcher = yield* Ref.getAndSet(bridgeWatcherRef, null);
    if (bridgeWatcher) yield* Fiber.interrupt(bridgeWatcher);
    const running = yield* Ref.getAndSet(checkRef, null);
    if (running) yield* Fiber.interrupt(running.fiber);
    const state = yield* Ref.get(stateRef);
    yield* publish(
      Object.fromEntries(
        (["upstream", "repository", "release", "local"] as const)
          .filter((key) => state[key].status === "checking")
          .map((key) => [
            key,
            { ...state[key], status: "idle", message: "Update check canceled." },
          ]),
      ),
    );
  });

  let restartOnLaunchError: Effect.Effect<void> = Effect.void;

  const runInstall = Effect.fn("desktop.updateCenter.runInstall")(function* (options: {
    readonly unattended: boolean;
    readonly source: "local" | "auto" | "remote";
    readonly requestId?: string | undefined;
    readonly expectedVersion?: string | undefined;
  }) {
    const state = yield* Ref.get(stateRef);
    if (
      !state.supported ||
      !state.preferences.checkingEnabled ||
      !state.localAllowed ||
      !state.preferences.quickUpdateEnabled
    )
      return yield* fail("Quick Local Update is not enabled on this client.");
    if (options.source === "remote" && !state.preferences.allowRemoteQuickUpdate)
      return yield* fail(
        "Remote Quick Local Update is disabled in Desktop Settings on this machine.",
      );
    if (options.source === "auto" && !state.preferences.autoInstallQuickUpdate)
      return yield* fail("Auto-install Quick Local Update is disabled on this client.");

    const { update, local, installer, unpackedDir } = yield* readLocal();
    if (update.status !== "available" || !local || !installer)
      return yield* fail(update.message ?? "No installable local update is available.");
    if (options.expectedVersion && local.version !== options.expectedVersion)
      return yield* fail(
        `Available local package version is ${local.version}, not requested ${options.expectedVersion}.`,
      );

    // NSIS installs into the directory that holds the running executable.
    const installDirectory = path.dirname(executable);
    const scriptSource = yield* assets.resolveResourcePath("local-update.ps1");
    if (Option.isNone(scriptSource))
      return yield* fail(
        "This build is missing local-update.ps1. Run the installer manually once.",
      );
    yield* cancelAutoInstall;
    yield* publish({ installing: true });
    const handoff = Effect.gen(function* () {
      if (!options.unattended) {
        const owner = Option.getOrUndefined(yield* windows.focusedMainOrFirst);
        const fastSwitchNote = unpackedDir
          ? "CoByte will prepare the new files while staying open, then restart briefly to switch versions and relaunch automatically."
          : "CoByte and locally managed tasks will exit cleanly, a separate window will show installer progress, and the updated app will relaunch automatically.";
        const answer = yield* dialog.showMessageBox(
          {
            type: "question",
            title: "Update CoByte",
            message: `Quit and update to ${local.version}?`,
            detail: `Current version: ${build.artifactVersion}\nInstall directory: ${installDirectory}\nInstaller: ${installer}\n\n${fastSwitchNote}`,
            buttons: ["Cancel", "Quit & Update"],
            defaultId: 0,
            cancelId: 0,
            noLink: true,
          },
          owner,
        );
        if (answer.response !== 1) return false;
      }
      // Pre-stage unpacked files on the same volume while CoByte stays running so post-quit downtime is minimal.
      const staged = unpackedDir
        ? yield* prepareStagedLocalUpdate({
            unpackedSourceDir: unpackedDir,
            installDirectory,
            executableName: path.basename(executable),
            targetVersion: local.version,
          })
        : Option.none();
      const stagedDirectory = Option.map(staged, (result) => result.stageDirectory);

      // The coordinator outlives this installation, so it runs from a temporary copy.
      const temporary = yield* fs.makeTempDirectory({ prefix: "cobyte-local-update-" });
      const script = path.join(temporary, "local-update.ps1");
      const requestPath = path.join(temporary, "request.json");
      const shutdownReadyPath = path.join(temporary, "shutdown-ready");
      // Windows PowerShell 5 reads a UTF-8 script correctly only with a BOM.
      yield* fs.writeFileString(
        script,
        `﻿${(yield* fs.readFileString(scriptSource.value)).replace(/^﻿/, "")}`,
      );
      yield* fs.writeFileString(
        requestPath,
        yield* encodeLocalUpdateRequest({
          installer,
          installDirectory,
          executable,
          targetVersion: local.version,
          ...(Option.isSome(stagedDirectory) ? { stagedDirectory: stagedDirectory.value } : {}),
          parentPid: Math.trunc(process.pid),
          shutdownReadyPath,
        }),
      );
      yield* recordLastResult({
        requestId: options.requestId ?? null,
        source: options.source,
        status: "launching",
        targetVersion: local.version,
        message: `Launching Quick Local Update to ${local.version}.`,
        updatedAt: DateTime.formatIso(yield* DateTime.now),
      });
      if (Option.isSome(desktopShutdown)) {
        yield* desktopShutdown.value.setReadyMarkerPath(shutdownReadyPath);
      }
      yield* stop;
      yield* launchCoordinator({
        script,
        requestPath,
        unattended: options.unattended,
      }).pipe(
        Effect.mapError(asUpdateError),
        Effect.tapError((err) =>
          Effect.gen(function* () {
            if (Option.isSome(desktopShutdown)) {
              yield* desktopShutdown.value.setReadyMarkerPath(null);
            }
            if (Option.isSome(stagedDirectory)) {
              yield* fs
                .remove(stagedDirectory.value, { recursive: true, force: true })
                .pipe(Effect.ignore);
            }
            yield* recordLastResult({
              requestId: options.requestId ?? null,
              source: options.source,
              status: "error",
              targetVersion: local.version,
              message: err.message,
              updatedAt: DateTime.formatIso(yield* DateTime.now),
            });
            yield* restartOnLaunchError;
          }),
        ),
      );
      yield* app.quit;
      return true;
    });
    return yield* handoff.pipe(Effect.ensuring(publish({ installing: false }).pipe(Effect.asVoid)));
  });

  const scheduleAutoInstallIfNeeded = Effect.fn("desktop.updateCenter.scheduleAutoInstall")(
    function* (state: DesktopUpdateCenterState) {
      if (
        !state.supported ||
        !state.localAllowed ||
        !state.preferences.checkingEnabled ||
        !state.preferences.quickUpdateEnabled ||
        !state.preferences.autoInstallQuickUpdate ||
        state.installing ||
        state.local.status !== "available" ||
        !state.local.latest
      ) {
        yield* cancelAutoInstall;
        return;
      }
      const version = state.local.latest;
      const dedupeKey = `${version}:${state.local.packageUpdatedAt ?? ""}`;
      if ((yield* Ref.get(lastAutoInstalledKeyRef)) === dedupeKey) return;
      const existing = yield* Ref.get(autoInstallFiberRef);
      if (existing && existing.key === dedupeKey) return;
      yield* cancelAutoInstall;

      const scheduledAt = DateTime.formatIso(yield* DateTime.now);
      yield* publish({ autoInstallPending: { version, scheduledAt } });
      const fiber = yield* Effect.forkIn(
        Effect.gen(function* () {
          yield* Effect.sleep(AUTO_INSTALL_GRACE_DELAY);
          // Detach from autoInstallFiberRef before calling runInstall so `stop` inside runInstall never self-interrupts.
          const current = yield* Ref.get(autoInstallFiberRef);
          if (current?.key === dedupeKey) {
            yield* Ref.set(autoInstallFiberRef, null);
          }
          yield* Effect.forkIn(
            actionGate.withPermits(1)(
              Effect.gen(function* () {
                const latest = yield* Ref.get(stateRef);
                if (
                  !latest.supported ||
                  !latest.localAllowed ||
                  !latest.preferences.checkingEnabled ||
                  !latest.preferences.quickUpdateEnabled ||
                  !latest.preferences.autoInstallQuickUpdate ||
                  latest.installing
                ) {
                  return;
                }
                yield* Ref.set(lastAutoInstalledKeyRef, dedupeKey);
                yield* runInstall({
                  unattended: true,
                  source: "auto",
                  expectedVersion: version,
                }).pipe(
                  Effect.catch((err) =>
                    Effect.gen(function* () {
                      yield* recordLastResult({
                        requestId: null,
                        source: "auto",
                        status: "error",
                        targetVersion: version,
                        message: err instanceof Error ? err.message : String(err),
                        updatedAt: DateTime.formatIso(yield* DateTime.now),
                      });
                    }),
                  ),
                );
              }),
            ),
            scope,
          );
        }).pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              const current = yield* Ref.get(autoInstallFiberRef);
              if (current?.key === dedupeKey) {
                yield* Ref.set(autoInstallFiberRef, null);
              }
            }),
          ),
        ),
        scope,
      );
      yield* Ref.set(autoInstallFiberRef, { key: dedupeKey, fiber });
    },
  );

  const check = Effect.fn("desktop.updateCenter.check")(function* (
    remote: boolean,
  ): Effect.fn.Return<DesktopUpdateCenterState> {
    const active = yield* checkGate.withPermits(1)(
      Effect.gen(function* () {
        const running = yield* Ref.get(checkRef);
        if (running) return running;
        const includesRemote =
          remote ||
          (yield* Clock.currentTimeMillis) - (yield* Ref.get(lastRemote)) >=
            REMOTE_CHECK_INTERVAL_MS;
        const fiber = yield* Effect.forkIn(
          checkSources(includesRemote).pipe(Effect.ensuring(Ref.set(checkRef, null))),
          scope,
          { startImmediately: false },
        );
        const next = { fiber, remote: includesRemote };
        yield* Ref.set(checkRef, next);
        return next;
      }),
    );
    const state = yield* Fiber.join(active.fiber);
    // A manual click joining the minute-only local check must still refresh both remote sources.
    if (remote && !active.remote && state.preferences.checkingEnabled && !state.installing)
      return yield* check(true);
    yield* scheduleAutoInstallIfNeeded(state);
    return yield* Ref.get(stateRef);
  });

  const handleBridgeRequest = Effect.fn("desktop.updateCenter.handleBridgeRequest")(function* () {
    if (!(yield* fs.exists(bridgeRequestPath))) return;
    const raw = yield* fs.readFileString(bridgeRequestPath).pipe(Effect.option);
    yield* fs.remove(bridgeRequestPath, { force: true }).pipe(Effect.ignore);
    if (Option.isNone(raw)) return;
    const decoded = yield* decodeBridgeRequest(raw.value).pipe(Effect.option);
    if (Option.isNone(decoded)) return;
    const request = decoded.value;
    if (processedRequestIds.has(request.requestId)) return;
    processedRequestIds.add(request.requestId);
    if (processedRequestIds.size > 64) {
      const oldest = processedRequestIds.values().next().value;
      if (oldest) processedRequestIds.delete(oldest);
    }

    const nowMs = yield* Clock.currentTimeMillis;
    const reqMs = Date.parse(request.requestedAt);
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    if (!Number.isFinite(reqMs) || Math.abs(nowMs - reqMs) > REMOTE_REQUEST_MAX_AGE_MS) {
      yield* recordLastResult({
        requestId: request.requestId,
        source: "remote",
        status: "rejected",
        targetVersion: request.targetVersion ?? null,
        message: "Remote Quick Local Update request expired.",
        updatedAt: nowIso,
      });
      return;
    }

    if (request.action === "check") {
      const next = yield* check(false);
      yield* recordLastResult({
        requestId: request.requestId,
        source: request.triggerOrigin === "local-ai" ? "local" : "remote",
        status: "checked",
        targetVersion: next.local.latest,
        message: next.local.message,
        updatedAt: DateTime.formatIso(yield* DateTime.now),
      });
      return;
    }

    if (request.action === "configure") {
      if (request.triggerOrigin !== "local-ai") {
        yield* recordLastResult({
          requestId: request.requestId,
          source: "remote",
          status: "rejected",
          targetVersion: null,
          message:
            "Configuring Quick Local Update switches requires an approved local host session.",
          updatedAt: nowIso,
        });
        return;
      }
      const patch = request.preferences;
      if (
        !patch ||
        (patch.checkingEnabled === undefined &&
          patch.quickUpdateEnabled === undefined &&
          patch.autoInstallQuickUpdate === undefined &&
          patch.allowRemoteQuickUpdate === undefined &&
          patch.sourcePath === undefined)
      ) {
        yield* recordLastResult({
          requestId: request.requestId,
          source: "local",
          status: "rejected",
          targetVersion: null,
          message: "No Quick Local Update preferences were provided.",
          updatedAt: nowIso,
        });
        return;
      }
      // Fork outside bridgeWatcher's fiber because `restart` calls `stop` which interrupts bridgeWatcher.
      yield* Effect.forkIn(
        actionGate.withPermits(1)(
          Effect.gen(function* () {
            const current = yield* Ref.get(stateRef);
            if (!current.localAllowed) {
              yield* recordLastResult({
                requestId: request.requestId,
                source: "local",
                status: "rejected",
                targetVersion: null,
                message: "Quick Local Update is available only for packaged Windows builds.",
                updatedAt: DateTime.formatIso(yield* DateTime.now),
              });
              return;
            }
            let nextSourcePath = current.preferences.sourcePath;
            if (patch.sourcePath !== undefined) {
              if (patch.sourcePath === null) {
                nextSourcePath = null;
              } else {
                const candidate = patch.sourcePath.trim();
                if (!candidate || !(yield* fs.exists(candidate))) {
                  yield* recordLastResult({
                    requestId: request.requestId,
                    source: "local",
                    status: "rejected",
                    targetVersion: null,
                    message: `Quick Local Update sourcePath does not exist: ${patch.sourcePath}`,
                    updatedAt: DateTime.formatIso(yield* DateTime.now),
                  });
                  return;
                }
                const root = yield* git(candidate, ["rev-parse", "--show-toplevel"]);
                if (Option.isNone(root)) {
                  yield* recordLastResult({
                    requestId: request.requestId,
                    source: "local",
                    status: "rejected",
                    targetVersion: null,
                    message: `Quick Local Update sourcePath is not a Git repository: ${candidate}`,
                    updatedAt: DateTime.formatIso(yield* DateTime.now),
                  });
                  return;
                }
                nextSourcePath = path.normalize(root.value);
              }
            }
            const nextPreferences = {
              ...current.preferences,
              checkingEnabled: patch.checkingEnabled ?? current.preferences.checkingEnabled,
              quickUpdateEnabled:
                patch.quickUpdateEnabled ?? current.preferences.quickUpdateEnabled,
              autoInstallQuickUpdate:
                patch.autoInstallQuickUpdate ?? current.preferences.autoInstallQuickUpdate,
              allowRemoteQuickUpdate:
                patch.allowRemoteQuickUpdate ?? current.preferences.allowRemoteQuickUpdate,
              sourcePath: nextSourcePath,
            };
            if (
              nextPreferences.quickUpdateEnabled &&
              (!nextPreferences.sourcePath || !(yield* fs.exists(nextPreferences.sourcePath)))
            ) {
              yield* recordLastResult({
                requestId: request.requestId,
                source: "local",
                status: "rejected",
                targetVersion: null,
                message:
                  "Provide a valid Git repository sourcePath when enabling Quick Local Update.",
                updatedAt: DateTime.formatIso(yield* DateTime.now),
              });
              return;
            }
            yield* settings.setUpdateCenter(nextPreferences);
            yield* publish({ preferences: nextPreferences });
            yield* Ref.set(lastResultRef, {
              requestId: request.requestId,
              source: "local",
              status: "configured",
              targetVersion: null,
              message: "Updated Quick Local Update preferences.",
              updatedAt: DateTime.formatIso(yield* DateTime.now),
            });
            yield* restartOnLaunchError;
          }).pipe(
            Effect.catch((err) =>
              recordLastResult({
                requestId: request.requestId,
                source: "local",
                status: "error",
                targetVersion: null,
                message: err instanceof Error ? err.message : String(err),
                updatedAt: nowIso,
              }),
            ),
          ),
        ),
        scope,
      );
      return;
    }

    const installSource = request.triggerOrigin === "local-ai" ? "local" : "remote";
    // Fork install outside bridgeWatcher's fiber so `stop` inside runInstall never self-interrupts.
    yield* Effect.forkIn(
      actionGate.withPermits(1)(
        runInstall({
          unattended: true,
          source: installSource,
          requestId: request.requestId,
          expectedVersion: request.targetVersion,
        }).pipe(
          Effect.catch((err) =>
            Effect.gen(function* () {
              const msg = err instanceof Error ? err.message : String(err);
              yield* recordLastResult({
                requestId: request.requestId,
                source: installSource,
                status: msg.includes("disabled") ? "rejected" : "error",
                targetVersion: request.targetVersion ?? null,
                message: msg,
                updatedAt: DateTime.formatIso(yield* DateTime.now),
              });
            }),
          ),
        ),
      ),
      scope,
    );
  });

  const restart = Effect.gen(function* () {
    yield* stop;
    const state = yield* Ref.get(stateRef);
    yield* writeBridgeStatus(state).pipe(Effect.ignore);
    if (!state.supported) return;

    if (state.localAllowed) {
      yield* fs.makeDirectory(environment.stateDir, { recursive: true }).pipe(Effect.ignore);
      const bridgeReady = yield* Deferred.make<void>();
      const bridgeWatcher = yield* Effect.forkIn(
        fs
          .watch(environment.stateDir, {
            onReady: () => Deferred.doneUnsafe(bridgeReady, Effect.void),
          })
          .pipe(
            Stream.filter(
              (event) => path.basename(event.path) === QUICK_LOCAL_UPDATE_BRIDGE_REQUEST_FILE,
            ),
            Stream.ignore,
            Stream.ensuring(Deferred.succeed(bridgeReady, undefined)),
            Stream.runForEach(() => handleBridgeRequest().pipe(Effect.ignore)),
            Effect.ignore,
          ),
        scope,
      );
      yield* Ref.set(bridgeWatcherRef, bridgeWatcher);
      yield* Deferred.await(bridgeReady);
      yield* handleBridgeRequest().pipe(Effect.ignore);
    }

    if (!state.preferences.checkingEnabled) return;
    const timer = yield* Effect.forkIn(
      check(false).pipe(
        Effect.asVoid,
        Effect.repeat(Schedule.spaced(LOCAL_CHECK_INTERVAL)),
        Effect.asVoid,
      ),
      scope,
    );
    yield* Ref.set(timerRef, timer);

    const source = state.preferences.sourcePath;
    if (!state.localAllowed || !state.preferences.quickUpdateEnabled || !source) return;
    // A finished build or a refresh request updates the entry at once instead of on the next poll.
    // The folder is gitignored; creating it lets a fresh clone's first build be noticed too.
    const releaseDirectory = path.join(source, "release");
    yield* fs.makeDirectory(releaseDirectory, { recursive: true }).pipe(Effect.ignore);
    const releaseReady = yield* Deferred.make<void>();
    const headReady = yield* Deferred.make<void>();
    // Git appends to logs/HEAD on every commit, checkout, merge and reset, but not on status.
    const gitDirectory = yield* git(source, ["rev-parse", "--absolute-git-dir"]);
    const headLog = (
      Option.isSome(gitDirectory)
        ? fs.watch(path.join(gitDirectory.value, "logs"), {
            onReady: () => Deferred.doneUnsafe(headReady, Effect.void),
          })
        : Stream.empty
    ).pipe(
      Stream.filter((event) => path.basename(event.path) === "HEAD"),
      Stream.ignore,
      Stream.ensuring(Deferred.succeed(headReady, undefined)),
    );
    const watcher = yield* Effect.forkIn(
      fs
        .watch(releaseDirectory, {
          onReady: () => Deferred.doneUnsafe(releaseReady, Effect.void),
        })
        .pipe(
          Stream.filter((event) => LOCAL_WATCH_FILES.has(path.basename(event.path))),
          // Each watch ends on its own error, such as a missing folder, without stopping the other.
          Stream.ignore,
          Stream.ensuring(Deferred.succeed(releaseReady, undefined)),
          Stream.merge(headLog),
          Stream.debounce("2 seconds"),
          Stream.runForEach(() => check(false)),
          Effect.ignore,
        ),
      scope,
    );
    yield* Ref.set(watcherRef, watcher);
    yield* Deferred.await(releaseReady);
    yield* Deferred.await(headReady);
  });
  restartOnLaunchError = restart;

  const chooseSource = Effect.gen(function* () {
    const state = yield* Ref.get(stateRef);
    if (!state.localAllowed)
      return yield* fail("Quick Local Update is available only for packaged Windows builds.");
    const picked = yield* dialog.pickFolder({
      owner: yield* windows.focusedMainOrFirst,
      defaultPath: Option.fromNullishOr(state.preferences.sourcePath),
    });
    if (Option.isNone(picked)) return state;
    const root = yield* git(picked.value, ["rev-parse", "--show-toplevel"]);
    if (Option.isNone(root)) return yield* fail("Selected folder is not a Git repository.");
    const preferences = {
      ...state.preferences,
      sourcePath: path.normalize(root.value),
      quickUpdateEnabled: true,
    };
    yield* settings.setUpdateCenter(preferences);
    yield* publish({ preferences });
    yield* restart;
    return yield* Ref.get(stateRef);
  });

  const install = runInstall({ unattended: false, source: "local" });

  return DesktopUpdateCenter.of({
    start: Effect.gen(function* () {
      yield* publish({ preferences: (yield* settings.get).updateCenter });
      yield* restart;
    }),
    getState: Ref.get(stateRef),
    check: check(true),
    chooseSource: actionGate.withPermits(1)(chooseSource).pipe(Effect.mapError(asUpdateError)),
    configure: Effect.fn("desktop.updateCenter.configure")(function (change) {
      return actionGate
        .withPermits(1)(
          Effect.gen(function* () {
            const state = yield* Ref.get(stateRef);
            if (
              (change.quickUpdateEnabled ||
                change.autoInstallQuickUpdate ||
                change.allowRemoteQuickUpdate) &&
              !state.localAllowed
            )
              return yield* fail(
                "Quick Local Update is available only for packaged Windows builds.",
              );
            let currentState = state;
            if (
              change.quickUpdateEnabled &&
              (!state.preferences.sourcePath || !(yield* fs.exists(state.preferences.sourcePath)))
            ) {
              currentState = yield* chooseSource;
              if (!currentState.preferences.quickUpdateEnabled) {
                return currentState;
              }
            }
            const preferences = {
              ...currentState.preferences,
              checkingEnabled: change.checkingEnabled ?? currentState.preferences.checkingEnabled,
              quickUpdateEnabled:
                change.quickUpdateEnabled ?? currentState.preferences.quickUpdateEnabled,
              autoInstallQuickUpdate:
                change.autoInstallQuickUpdate ?? currentState.preferences.autoInstallQuickUpdate,
              allowRemoteQuickUpdate:
                change.allowRemoteQuickUpdate ?? currentState.preferences.allowRemoteQuickUpdate,
            };
            yield* settings.setUpdateCenter(preferences);
            yield* publish({ preferences });
            yield* restart;
            return yield* Ref.get(stateRef);
          }),
        )
        .pipe(Effect.mapError(asUpdateError));
    }),
    install: actionGate.withPermits(1)(install).pipe(Effect.mapError(asUpdateError)),
  });
});
export const layer = Layer.effect(DesktopUpdateCenter, make);
