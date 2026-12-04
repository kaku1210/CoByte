// @effect-diagnostics-next-line nodeBuiltinImport:off -- Read bridge status JSON inside Vitest expect.poll without a manual Effect runtime.
import * as NodeFS from "node:fs";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { expect, vi } from "vite-plus/test";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";
import {
  DesktopBuildInfo,
  DesktopLocalPackageInfo,
  LOCAL_PACKAGE_INFO_FILE,
  LOCAL_UNPACKED_DIR_NAME,
  QUICK_LOCAL_UPDATE_BRIDGE_REQUEST_FILE,
  QUICK_LOCAL_UPDATE_BRIDGE_STATUS_FILE,
  type DesktopUpdateCenterState,
  type QuickLocalUpdateBridgeStatus,
} from "@cobyte/contracts";
import * as HostProcess from "@cobyte/shared/HostProcess";
import * as Electron from "electron";
import * as DesktopAssets from "../app/DesktopAssets.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopShutdown from "../app/DesktopShutdown.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import { LocalUpdateRequest, WindowsLocalUpdateError } from "../electron/WindowsLocalUpdate.ts";
import { LocalUpdateCoordinatorLauncher, make } from "./DesktopUpdateCenter.ts";

vi.mock("electron", () => ({ net: { fetch: vi.fn() }, app: {} }));
const encodePackageInfo = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Struct({ cobyteBuildInfo: DesktopBuildInfo })),
);
const encodeLocalPackage = Schema.encodeEffect(Schema.fromJsonString(DesktopLocalPackageInfo));
const buildInfo = (sourceBranch: string): DesktopBuildInfo => ({
  artifactVersion: "0.1.7-plus.20261109.3",
  upstreamVersion: "0.1.7",
  repository: "kaku1210/CoByte",
  sourceBranch,
  sourceRevision: "a".repeat(40),
  sourceDirty: true,
  builtAt: "2026-11-09T00:00:00Z",
  platform: "win32",
  arch: "x64",
});
const escapeXml = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const feed = (...entries: string[]) => `<?xml version="1.0"?><feed>${entries.join("")}</feed>`;
const releaseEntry = (repository: string, tag: string, html: string) =>
  `<entry><id>tag:github.com,2008:Repository/1/${tag}</id><updated>2026-11-10T00:00:00Z</updated>` +
  `<link rel="alternate" type="text/html" href="https://github.com/${repository}/releases/tag/${tag}"/>` +
  `<title>${tag}</title><content type="html">${escapeXml(html)}</content></entry>`;
// GitHub escapes the message as HTML inside <pre>, then escapes that HTML for the feed.
const commitEntry = (sha: string, message: string) =>
  `<entry><id>tag:github.com,2008:Grit::Commit/${sha}</id>` +
  `<link type="text/html" rel="alternate" href="https://github.com/kaku1210/CoByte/commit/${sha}"/>` +
  `<title>${escapeXml(message.split("\n")[0]!)}</title><content type="html">` +
  escapeXml(`<pre style='white-space:pre-wrap;width:81ex'>${escapeXml(message)}</pre>`) +
  `</content></entry>`;
/** Serves github.com pages by path suffix; anything else is a 404. */
const githubPages = (pages: Record<string, string>, requests: string[] = []) =>
  vi.spyOn(Electron.net, "fetch").mockImplementation(async (url) => {
    requests.push(String(url));
    const page = Object.entries(pages).find(([suffix]) => String(url).endsWith(suffix));
    return page ? new Response(page[1]) : new Response(null, { status: 404 });
  });

const fixture = Effect.fn("updateCenterTest.fixture")(function* (
  sourceBranch: string,
  events: DesktopUpdateCenterState[],
  folder: string | null = null,
) {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-center-test-" });
  const build = buildInfo(sourceBranch);
  yield* fs.writeFileString(
    `${root}/package.json`,
    yield* encodePackageInfo({ cobyteBuildInfo: build }),
  );
  const environment = DesktopEnvironment.layer({
    dirname: root,
    homeDirectory: root,
    platform: "win32",
    processArch: "x64",
    appVersion: build.artifactVersion,
    appPath: root,
    isPackaged: true,
    resourcesPath: root,
    runningUnderArm64Translation: false,
  }).pipe(Layer.provide(DesktopConfig.layerTest({ COBYTE_HOME: root })));
  const windows = Layer.succeed(ElectronWindow.ElectronWindow, {
    create: () => Effect.die("unexpected window create"),
    main: Effect.succeedNone,
    currentMainOrFirst: Effect.succeedNone,
    focusedMainOrFirst: Effect.succeedNone,
    setMain: () => Effect.void,
    clearMain: () => Effect.void,
    prepareReveal: () => Effect.die("unexpected reveal"),
    reveal: () => Effect.void,
    sendAll: (_channel, state) =>
      Effect.sync(() => {
        events.push(state as DesktopUpdateCenterState);
      }),
    destroyAll: Effect.void,
    syncAllAppearance: () => Effect.void,
  });
  return yield* make.pipe(
    Effect.provide(
      Layer.mergeAll(
        DesktopAppSettings.layerTest(),
        windows,
        ElectronApp.layer,
        Layer.succeed(ElectronDialog.ElectronDialog, {
          ...ElectronDialog.make,
          pickFolder: () => Effect.succeed(Option.fromNullishOr(folder)),
        }),
        DesktopAssets.layer,
      ).pipe(Layer.provideMerge(environment)),
    ),
  );
});

it.effect(
  "checks published releases for main builds and source for development builds, only while enabled",
  () =>
    Effect.gen(function* () {
      const requests: string[] = [];
      using _fetch = githubPages(
        {
          "kaku1210/CoByte/releases/latest/download/latest.yml":
            "version: 0.1.7-plus.20261110.1\nfiles: []\n",
          "kaku1210/CoByte/releases.atom": feed(
            releaseEntry(
              "kaku1210/CoByte",
              "v0.1.7-plus.20261110.1",
              "<ul><li>Ship the Plus installer</li></ul>",
            ),
          ),
          "pingdotgg/t3code/releases/latest/download/latest.yml": "version: '0.1.8'\n",
          "pingdotgg/t3code/releases.atom": feed(
            releaseEntry("pingdotgg/t3code", "v0.1.9-nightly.20261111.1", "<p>Nightly</p>"),
            releaseEntry(
              "pingdotgg/t3code",
              "v0.1.8",
              "<h2>Changes</h2><ul><li>Display actual update notes</li><li>Preserve request limits</li></ul>",
            ),
          ),
          "kaku1210/CoByte/commits/develop.atom": feed(
            commitEntry("a".repeat(40), "feat: portable migrations\n\nKeep <backups> & logs."),
          ),
        },
        requests,
      );
      const releaseBuild = yield* fixture("main", []);
      yield* releaseBuild.check;
      const published = yield* releaseBuild.getState;
      assert.equal(published.release.status, "available");
      assert.equal(published.release.latest, "0.1.7-plus.20261110.1");
      assert.include(published.release.releaseNotes?.items ?? [], "Ship the Plus installer");
      assert.isFalse(published.localAllowed);
      assert.equal(published.upstream.status, "idle");
      assert.equal(published.repository.status, "idle");
      assert.isTrue(requests.every((url) => url.startsWith("https://github.com/kaku1210/")));

      requests.length = 0;
      const events: DesktopUpdateCenterState[] = [];
      const center = yield* fixture("develop", events);
      yield* center.check;
      assert.lengthOf(requests, 3);
      assert.isTrue(requests.every((url) => url.startsWith("https://github.com/")));
      assert.equal((yield* center.getState).release.status, "idle");
      assert.isTrue((yield* center.getState).localAllowed);
      assert.equal((yield* center.getState).upstream.status, "available");
      assert.include(
        (yield* center.getState).upstream.releaseNotes?.items ?? [],
        "Display actual update notes",
      );
      assert.equal(
        (yield* center.getState).repository.commits?.[0]?.message,
        "feat: portable migrations\n\nKeep <backups> & logs.",
      );
      assert.equal((yield* center.getState).repository.status, "current");
      yield* center.configure({ checkingEnabled: false });
      yield* center.check;
      yield* TestClock.adjust("31 minutes");
      assert.lengthOf(requests, 3);
      yield* center.configure({ checkingEnabled: true });
      yield* center.check;
      assert.lengthOf(requests, 6);
      yield* center.configure({ checkingEnabled: false });
      assert.isFalse(events.at(-1)!.preferences.checkingEnabled);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);

it.effect("shows the update range's commit messages with an explicit total when truncated", () =>
  Effect.gen(function* () {
    const newer = Array.from({ length: 15 }, (_, index) => ({
      sha: (index + 1).toString(16).padStart(40, "0"),
      message: `Change ${index + 1}\n\nCommit body ${index + 1}`,
    })).reverse();
    using _fetch = githubPages({
      "kaku1210/CoByte/commits/develop.atom": feed(
        ...newer.map((commit) => commitEntry(commit.sha, commit.message)),
        commitEntry("a".repeat(40), "The installed build"),
      ),
    });
    const center = yield* fixture("develop", []);
    yield* center.check;
    const source = (yield* center.getState).repository;
    assert.equal(source.status, "available");
    assert.equal(source.commitCount, 15);
    assert.lengthOf(source.commits ?? [], 12);
    assert.equal(source.commits?.[0]?.message, "Change 15\n\nCommit body 15");
    assert.equal(
      source.commits?.[0]?.url,
      `https://github.com/kaku1210/CoByte/commit/${newer[0]!.sha}`,
    );
    assert.equal(source.commits?.at(-1)?.sha, newer[11]!.sha);
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);

it.effect(
  "keeps quick update disabled on picker cancellation and rejects a folder outside Git",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const events: DesktopUpdateCenterState[] = [];
      const canceled = yield* fixture("develop", events);
      assert.isFalse(
        (yield* canceled.configure({ quickUpdateEnabled: true })).preferences.quickUpdateEnabled,
      );
      const folder = yield* fs.makeTempDirectoryScoped({ prefix: "t3-not-a-checkout-" });
      const center = yield* fixture("develop", events, folder);
      yield* center.configure({ checkingEnabled: false });
      assert.isTrue(
        (yield* Effect.result(center.configure({ quickUpdateEnabled: true })))._tag === "Failure",
      );
      assert.isFalse((yield* center.getState).preferences.quickUpdateEnabled);
      assert.isTrue((yield* Effect.result(center.install))._tag === "Failure");
      assert.isFalse((yield* center.getState).installing);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);

it.effect("coalesces concurrent checks and cancels network work when disabled", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const pending = Promise.withResolvers<Response>();
    let calls = 0;
    let aborts = 0;
    using _fetch = vi.spyOn(Electron.net, "fetch").mockImplementation((_url, options) => {
      calls += 1;
      options?.signal?.addEventListener(
        "abort",
        () => {
          aborts += 1;
        },
        { once: true },
      );
      if (calls === 2) Deferred.doneUnsafe(started, Effect.void);
      return pending.promise;
    });
    const center = yield* fixture("develop", []);
    const first = yield* Effect.forkScoped(center.check);
    yield* Deferred.await(started);
    const second = yield* Effect.forkScoped(center.check, { startImmediately: true });
    assert.equal(calls, 2);
    yield* center.configure({ checkingEnabled: false });
    yield* Fiber.await(first);
    yield* Fiber.await(second);
    assert.equal(aborts, 2);
    const state = yield* center.getState;
    assert.equal(state.upstream.status, "idle");
    assert.equal(state.repository.status, "idle");
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);

it.effect("reports a GitHub refusal on each remote source", () =>
  Effect.gen(function* () {
    using _fetch = vi
      .spyOn(Electron.net, "fetch")
      .mockResolvedValue(new Response(null, { status: 429 }));
    const releaseBuild = yield* fixture("main", []);
    yield* releaseBuild.check;
    const developmentBuild = yield* fixture("develop", []);
    yield* developmentBuild.check;
    const development = yield* developmentBuild.getState;
    for (const source of [
      (yield* releaseBuild.getState).release,
      development.upstream,
      development.repository,
    ]) {
      assert.equal(source.status, "error");
      assert.include(source.message ?? "", "GitHub");
    }
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);

it.effect("falls back to the release API for notes the feed no longer lists", () =>
  Effect.gen(function* () {
    using _fetch = githubPages({
      "pingdotgg/t3code/releases/latest/download/latest.yml": "version: 0.1.8\n",
      "pingdotgg/t3code/releases.atom": feed(
        releaseEntry("pingdotgg/t3code", "v0.1.9-nightly.20261111.1", "<p>Nightly</p>"),
      ),
      "repos/pingdotgg/t3code/releases/tags/v0.1.8": JSON.stringify({
        body: "- Notes from the API",
        published_at: "2026-11-10T00:00:00Z",
      }),
    });
    const center = yield* fixture("develop", []);
    yield* center.check;
    assert.include(
      (yield* center.getState).upstream.releaseNotes?.items ?? [],
      "Notes from the API",
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);

it.effect("reports a repository without releases instead of failing", () =>
  Effect.gen(function* () {
    using _fetch = githubPages({});
    const center = yield* fixture("main", []);
    yield* center.check;
    const release = (yield* center.getState).release;
    assert.equal(release.status, "unsupported");
    assert.include(release.message ?? "", "no published releases yet");
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);

it.effect("a manual refresh joining a local poll still checks the remote sources", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-local-poll-" });
    yield* (yield* spawner.spawn(ChildProcess.make("git", ["init", "-q", directory]))).exitCode;
    const manifestPath = `${directory}/release/${LOCAL_PACKAGE_INFO_FILE}`;
    const target = { ...buildInfo("develop"), artifactVersion: "0.1.7-plus.20261109.4" };
    const installer = `CoByte-Plus-${target.artifactVersion}-x64.exe`;
    const encoded = yield* encodeLocalPackage({
      version: target.artifactVersion,
      installer,
      buildInfo: target,
    });
    yield* fs.makeDirectory(`${directory}/release`);
    yield* fs.writeFileString(`${directory}/release/${installer}`, "installer");
    yield* fs.writeFileString(manifestPath, encoded);
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let reads = 0;
    using fetch = githubPages({
      "latest.yml": "version: 0.1.7\n",
      "kaku1210/CoByte/commits/develop.atom": feed(
        commitEntry("a".repeat(40), "Build portable migrations"),
      ),
    });
    const center = yield* fixture("develop", [], directory).pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        readFileString: (filename, encoding) =>
          filename.replaceAll("\\", "/") === manifestPath.replaceAll("\\", "/")
            ? Effect.gen(function* () {
                reads += 1;
                if (reads === 1) {
                  yield* Deferred.succeed(started, undefined);
                  yield* Deferred.await(release);
                }
                return encoded;
              })
            : fs.readFileString(filename, encoding),
      }),
    );
    yield* center.check;
    yield* center.configure({ quickUpdateEnabled: true });
    yield* Deferred.await(started);
    const manual = yield* Effect.forkScoped(center.check, { startImmediately: true });
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(manual);
    // Two remote checks, each reading the upstream release manifest.
    assert.lengthOf(
      fetch.mock.calls.filter(([url]) => String(url).endsWith("latest.yml")),
      2,
    );
    assert.equal((yield* center.getState).local.status, "available");
    assert.equal(
      (yield* center.getState).local.packageUpdatedAt,
      Option.getOrThrow((yield* fs.stat(`${directory}/release/${installer}`)).mtime).toISOString(),
    );
    yield* center.configure({ checkingEnabled: false });
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);

it.live(
  "refreshes the local source as soon as a fresh clone's first build writes its package",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-local-watch-" });
      yield* (yield* spawner.spawn(ChildProcess.make("git", ["init", "-q", directory]))).exitCode;
      using _fetch = githubPages({});
      const available = yield* Deferred.make<void>();
      let watchingRelease = false;
      const events = {
        push: (state: DesktopUpdateCenterState) => {
          if (state.local.status === "available") Deferred.doneUnsafe(available, Effect.void);
          return 0;
        },
      } as unknown as DesktopUpdateCenterState[];
      const center = yield* fixture("develop", events, directory).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          watch: (filename, options) =>
            fs.watch(filename, {
              ...options,
              onReady: () => {
                if (filename.replaceAll("\\", "/") === `${directory}/release`.replaceAll("\\", "/"))
                  watchingRelease = true;
                options?.onReady?.();
              },
            }),
        }),
      );
      yield* center.configure({ quickUpdateEnabled: true });
      assert.isTrue(watchingRelease);
      // Settle the first check, so only the watcher can see the package; the next poll is 10 minutes out.
      yield* center.check;
      assert.notEqual((yield* center.getState).local.status, "available");

      const target = { ...buildInfo("develop"), artifactVersion: "0.1.7-plus.20261109.4" };
      const installer = `CoByte-Plus-${target.artifactVersion}-x64.exe`;
      // The build creates the folder when missing, as electron-builder does.
      yield* fs.makeDirectory(`${directory}/release`, { recursive: true });
      yield* fs.writeFileString(`${directory}/release/${installer}`, "installer");
      yield* fs.writeFileString(
        `${directory}/release/${LOCAL_PACKAGE_INFO_FILE}`,
        yield* encodeLocalPackage({
          version: target.artifactVersion,
          installer,
          buildInfo: target,
        }),
      );
      yield* Deferred.await(available);
      yield* center.configure({ checkingEnabled: false });
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);

it.live("compares the checkout again as soon as a commit lands", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-local-commit-" });
    const commit = (message: string) =>
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(
            "git",
            [
              "-c",
              "user.name=t",
              "-c",
              "user.email=t@t",
              "commit",
              "-q",
              "--allow-empty",
              "-m",
              message,
            ],
            { cwd: directory },
          ),
        );
        assert.equal(Number(yield* handle.exitCode), 0);
      });
    yield* (yield* spawner.spawn(ChildProcess.make("git", ["init", "-q", directory]))).exitCode;
    yield* commit("initial");
    using _fetch = githubPages({});
    let committed = false;
    let watchingHead = false;
    const rechecked = yield* Deferred.make<void>();
    const events = {
      push: (state: DesktopUpdateCenterState) => {
        if (committed && state.local.status === "checking")
          Deferred.doneUnsafe(rechecked, Effect.void);
        return 0;
      },
    } as unknown as DesktopUpdateCenterState[];
    const center = yield* fixture("develop", events, directory).pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        watch: (filename, options) =>
          fs.watch(filename, {
            ...options,
            onReady: () => {
              if (filename.replaceAll("\\", "/") === `${directory}/.git/logs`.replaceAll("\\", "/"))
                watchingHead = true;
              options?.onReady?.();
            },
          }),
      }),
    );
    yield* center.configure({ quickUpdateEnabled: true });
    assert.isTrue(watchingHead);
    // Settle the first check; the next poll is 10 minutes out, so only the watcher can check again.
    yield* center.check;
    committed = true;
    yield* commit("second");
    yield* Deferred.await(rechecked);
    yield* center.configure({ checkingEnabled: false });
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);

it.effect(
  "auto-installs a newly available local build after the grace delay without blocking dialogs",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-auto-install-root-" });
      const repo = yield* fs.makeTempDirectoryScoped({ prefix: "t3-auto-install-repo-" });
      yield* (yield* spawner.spawn(ChildProcess.make("git", ["init", "-q", repo]))).exitCode;
      yield* fs.writeFileString(`${root}/local-update.ps1`, "# stub");
      const build = buildInfo("develop");
      yield* fs.writeFileString(
        `${root}/package.json`,
        yield* encodePackageInfo({ cobyteBuildInfo: build }),
      );

      const target = { ...build, artifactVersion: "0.1.7-plus.20261109.9" };
      const installer = `CoByte-${target.artifactVersion}-x64.exe`;
      yield* fs.makeDirectory(`${repo}/release`, { recursive: true });
      yield* fs.writeFileString(`${repo}/release/${installer}`, "installer-bytes");
      yield* fs.writeFileString(
        `${repo}/release/${LOCAL_PACKAGE_INFO_FILE}`,
        yield* encodeLocalPackage({
          version: target.artifactVersion,
          installer,
          buildInfo: target,
        }),
      );

      using _fetch = githubPages({});
      const launchedDeferred = yield* Deferred.make<{
        readonly script: string;
        readonly requestPath: string;
        readonly unattended?: boolean | undefined;
      }>();
      const quitDeferred = yield* Deferred.make<void>();
      let launchedCount = 0;
      let dialogCalls = 0;

      const environment = DesktopEnvironment.layer({
        dirname: root,
        homeDirectory: root,
        platform: "win32",
        processArch: "x64",
        appVersion: build.artifactVersion,
        appPath: root,
        isPackaged: true,
        resourcesPath: root,
        runningUnderArm64Translation: false,
      }).pipe(Layer.provide(DesktopConfig.layerTest({ COBYTE_HOME: root })));

      const center = yield* make.pipe(
        Effect.provideService(LocalUpdateCoordinatorLauncher, (input) =>
          Effect.gen(function* () {
            launchedCount += 1;
            yield* Deferred.succeed(launchedDeferred, input);
          }),
        ),
        Effect.provide(
          Layer.mergeAll(
            DesktopAppSettings.layerTest(),
            Layer.succeed(ElectronWindow.ElectronWindow, {
              create: () => Effect.die("unexpected"),
              main: Effect.succeedNone,
              currentMainOrFirst: Effect.succeedNone,
              focusedMainOrFirst: Effect.succeedNone,
              setMain: () => Effect.void,
              clearMain: () => Effect.void,
              prepareReveal: () => Effect.die("unexpected"),
              reveal: () => Effect.void,
              sendAll: () => Effect.void,
              destroyAll: Effect.void,
              syncAllAppearance: () => Effect.void,
            }),
            Layer.succeed(ElectronApp.ElectronApp, {
              ...ElectronApp.make,
              quit: Deferred.succeed(quitDeferred, undefined).pipe(Effect.asVoid),
            }),
            Layer.succeed(ElectronDialog.ElectronDialog, {
              ...ElectronDialog.make,
              pickFolder: () => Effect.succeedSome(repo),
              showMessageBox: () =>
                Effect.sync(() => {
                  dialogCalls += 1;
                  return { response: 0, checkboxChecked: false };
                }),
            }),
            DesktopAssets.layer,
          ).pipe(Layer.provideMerge(environment)),
        ),
      );

      yield* center.configure({ quickUpdateEnabled: true, autoInstallQuickUpdate: true });
      yield* center.check;
      assert.equal((yield* center.getState).autoInstallPending?.version, target.artifactVersion);
      assert.equal(launchedCount, 0);

      yield* TestClock.adjust("10 seconds");
      const launched = yield* Deferred.await(launchedDeferred);
      yield* Deferred.await(quitDeferred);
      assert.equal(launchedCount, 1);
      assert.isTrue(launched.unattended === true);
      assert.equal(dialogCalls, 0);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);

it.live(
  "enforces allowRemoteQuickUpdate opt-in and launches unattended install on remote bridge request",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-remote-qlu-root-" });
      const repo = yield* fs.makeTempDirectoryScoped({ prefix: "t3-remote-qlu-repo-" });
      yield* (yield* spawner.spawn(ChildProcess.make("git", ["init", "-q", repo]))).exitCode;
      yield* fs.writeFileString(`${root}/local-update.ps1`, "# stub");
      const build = buildInfo("develop");
      yield* fs.writeFileString(
        `${root}/package.json`,
        yield* encodePackageInfo({ cobyteBuildInfo: build }),
      );

      const target = { ...build, artifactVersion: "0.1.7-plus.20261109.10" };
      const installer = `CoByte-${target.artifactVersion}-x64.exe`;
      yield* fs.makeDirectory(`${repo}/release`, { recursive: true });
      yield* fs.writeFileString(`${repo}/release/${installer}`, "installer-bytes");
      yield* fs.writeFileString(
        `${repo}/release/${LOCAL_PACKAGE_INFO_FILE}`,
        yield* encodeLocalPackage({
          version: target.artifactVersion,
          installer,
          buildInfo: target,
        }),
      );

      using _fetch = githubPages({});
      const launchedDeferred = yield* Deferred.make<{
        readonly unattended?: boolean | undefined;
      }>();
      const quitDeferred = yield* Deferred.make<void>();
      let quitCount = 0;

      const environment = DesktopEnvironment.layer({
        dirname: root,
        homeDirectory: root,
        platform: "win32",
        processArch: "x64",
        appVersion: build.artifactVersion,
        appPath: root,
        isPackaged: true,
        resourcesPath: root,
        runningUnderArm64Translation: false,
      }).pipe(Layer.provide(DesktopConfig.layerTest({ COBYTE_HOME: root })));

      const envSvc = yield* DesktopEnvironment.DesktopEnvironment.pipe(Effect.provide(environment));
      const statusPath = `${envSvc.stateDir}/${QUICK_LOCAL_UPDATE_BRIDGE_STATUS_FILE}`;
      const requestPath = `${envSvc.stateDir}/${QUICK_LOCAL_UPDATE_BRIDGE_REQUEST_FILE}`;

      const center = yield* make.pipe(
        Effect.provideService(LocalUpdateCoordinatorLauncher, (input) =>
          Deferred.succeed(launchedDeferred, { unattended: input.unattended }).pipe(Effect.asVoid),
        ),
        Effect.provide(
          Layer.mergeAll(
            DesktopAppSettings.layerTest(),
            Layer.succeed(ElectronWindow.ElectronWindow, {
              create: () => Effect.die("unexpected"),
              main: Effect.succeedNone,
              currentMainOrFirst: Effect.succeedNone,
              focusedMainOrFirst: Effect.succeedNone,
              setMain: () => Effect.void,
              clearMain: () => Effect.void,
              prepareReveal: () => Effect.die("unexpected"),
              reveal: () => Effect.void,
              sendAll: () => Effect.void,
              destroyAll: Effect.void,
              syncAllAppearance: () => Effect.void,
            }),
            Layer.succeed(ElectronApp.ElectronApp, {
              ...ElectronApp.make,
              quit: Effect.gen(function* () {
                quitCount += 1;
                yield* Deferred.succeed(quitDeferred, undefined);
              }),
            }),
            Layer.succeed(ElectronDialog.ElectronDialog, {
              ...ElectronDialog.make,
              pickFolder: () => Effect.succeedSome(repo),
            }),
            DesktopAssets.layer,
          ).pipe(Layer.provideMerge(environment)),
        ),
      );

      // 1. Remote install is rejected while allowRemoteQuickUpdate is false.
      yield* center.configure({ quickUpdateEnabled: true, allowRemoteQuickUpdate: false });
      yield* fs.writeFileString(
        requestPath,
        JSON.stringify({
          schemaVersion: 1,
          requestId: "req-denied-1",
          action: "install",
          requestedAt: DateTime.formatIso(yield* DateTime.now),
          requestedBy: "remote:test",
        }),
      );
      yield* Effect.promise(() =>
        expect
          .poll(() => {
            if (!NodeFS.existsSync(statusPath)) return null;
            try {
              const parsed = JSON.parse(
                NodeFS.readFileSync(statusPath, "utf8"),
              ) as QuickLocalUpdateBridgeStatus;
              return parsed.lastResult?.requestId === "req-denied-1"
                ? parsed.lastResult.status
                : null;
            } catch {
              return null;
            }
          })
          .toBe("rejected"),
      );

      // 2. Enabling allowRemoteQuickUpdate allows remote install without dialog.
      yield* center.configure({ allowRemoteQuickUpdate: true });
      yield* fs.writeFileString(
        requestPath,
        JSON.stringify({
          schemaVersion: 1,
          requestId: "req-allow-2",
          action: "install",
          requestedAt: DateTime.formatIso(yield* DateTime.now),
          requestedBy: "remote:test",
          targetVersion: target.artifactVersion,
        }),
      );
      const launch = yield* Deferred.await(launchedDeferred);
      yield* Deferred.await(quitDeferred);
      assert.isTrue(launch.unattended === true);
      assert.equal(quitCount, 1);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);

it.live(
  "allows local-ai bridge configure and direct local-ai install without allowRemoteQuickUpdate, while rejecting remote configure",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "cobyte-local-ai-qlu-root-" });
      const repo = yield* fs.makeTempDirectoryScoped({ prefix: "cobyte-local-ai-qlu-repo-" });
      yield* (yield* spawner.spawn(ChildProcess.make("git", ["init", "-q", repo]))).exitCode;
      yield* fs.writeFileString(`${root}/local-update.ps1`, "# stub");
      const build = buildInfo("develop");
      yield* fs.writeFileString(
        `${root}/package.json`,
        yield* encodePackageInfo({ cobyteBuildInfo: build }),
      );
      const target = {
        ...build,
        artifactVersion: "0.1.7-plus.20261115.1",
      };
      const installer = `CoByte-${target.artifactVersion}-x64.exe`;
      yield* fs.makeDirectory(`${repo}/release`, { recursive: true });
      yield* fs.writeFileString(`${repo}/release/${installer}`, "exe");
      yield* fs.writeFileString(
        `${repo}/release/${LOCAL_PACKAGE_INFO_FILE}`,
        yield* encodeLocalPackage({
          version: target.artifactVersion,
          installer,
          buildInfo: target,
        }),
      );

      using _fetch = githubPages({});
      const launchedDeferred = yield* Deferred.make<{
        readonly unattended?: boolean | undefined;
      }>();
      const quitDeferred = yield* Deferred.make<void>();
      let pickFolderCalls = 0;

      const environment = DesktopEnvironment.layer({
        dirname: root,
        homeDirectory: root,
        platform: "win32",
        processArch: "x64",
        appVersion: build.artifactVersion,
        appPath: root,
        isPackaged: true,
        resourcesPath: root,
        runningUnderArm64Translation: false,
      }).pipe(Layer.provide(DesktopConfig.layerTest({ COBYTE_HOME: root })));
      const envSvc = yield* DesktopEnvironment.DesktopEnvironment.pipe(Effect.provide(environment));
      const statusPath = `${envSvc.stateDir}/${QUICK_LOCAL_UPDATE_BRIDGE_STATUS_FILE}`;
      const requestPath = `${envSvc.stateDir}/${QUICK_LOCAL_UPDATE_BRIDGE_REQUEST_FILE}`;

      const center = yield* make.pipe(
        Effect.provideService(LocalUpdateCoordinatorLauncher, (input) =>
          Deferred.succeed(launchedDeferred, { unattended: input.unattended }).pipe(Effect.asVoid),
        ),
        Effect.provide(
          Layer.mergeAll(
            DesktopAppSettings.layerTest(),
            Layer.succeed(ElectronWindow.ElectronWindow, {
              create: () => Effect.die("unexpected"),
              main: Effect.succeedNone,
              currentMainOrFirst: Effect.succeedNone,
              focusedMainOrFirst: Effect.succeedNone,
              setMain: () => Effect.void,
              clearMain: () => Effect.void,
              prepareReveal: () => Effect.die("unexpected"),
              reveal: () => Effect.void,
              sendAll: () => Effect.void,
              destroyAll: Effect.void,
              syncAllAppearance: () => Effect.void,
            }),
            Layer.succeed(ElectronApp.ElectronApp, {
              ...ElectronApp.make,
              quit: Deferred.succeed(quitDeferred, undefined).pipe(Effect.asVoid),
            }),
            Layer.succeed(ElectronDialog.ElectronDialog, {
              ...ElectronDialog.make,
              pickFolder: () => {
                pickFolderCalls += 1;
                return Effect.succeedSome(repo);
              },
            }),
            DesktopAssets.layer,
          ).pipe(Layer.provideMerge(environment)),
        ),
      );
      yield* center.start;

      // 1. Remote origin cannot configure switches.
      yield* fs.writeFileString(
        requestPath,
        JSON.stringify({
          schemaVersion: 1,
          requestId: "req-remote-cfg-deny",
          action: "configure",
          triggerOrigin: "remote",
          requestedAt: DateTime.formatIso(yield* DateTime.now),
          requestedBy: "remote:test",
          preferences: { allowRemoteQuickUpdate: true },
        }),
      );
      yield* Effect.promise(() =>
        expect
          .poll(() => {
            if (!NodeFS.existsSync(statusPath)) return null;
            try {
              const parsed = JSON.parse(
                NodeFS.readFileSync(statusPath, "utf8"),
              ) as QuickLocalUpdateBridgeStatus;
              return parsed.lastResult?.requestId === "req-remote-cfg-deny"
                ? parsed.lastResult.status
                : null;
            } catch {
              return null;
            }
          })
          .toBe("rejected"),
      );

      // 2. Approved local-ai configure enables quickUpdateEnabled + sourcePath without pickFolder,
      //    leaving allowRemoteQuickUpdate false and autoInstallQuickUpdate false.
      yield* fs.writeFileString(
        requestPath,
        JSON.stringify({
          schemaVersion: 1,
          requestId: "req-local-cfg-ok",
          action: "configure",
          triggerOrigin: "local-ai",
          requestedAt: DateTime.formatIso(yield* DateTime.now),
          requestedBy: "mcp:main",
          preferences: {
            quickUpdateEnabled: true,
            autoInstallQuickUpdate: false,
            allowRemoteQuickUpdate: false,
            sourcePath: repo,
          },
        }),
      );
      yield* Effect.promise(() =>
        expect
          .poll(() => {
            if (!NodeFS.existsSync(statusPath)) return null;
            try {
              const parsed = JSON.parse(
                NodeFS.readFileSync(statusPath, "utf8"),
              ) as QuickLocalUpdateBridgeStatus;
              return parsed.lastResult?.requestId === "req-local-cfg-ok" &&
                parsed.quickUpdateEnabled &&
                !parsed.allowRemoteQuickUpdate
                ? parsed.lastResult.status
                : null;
            } catch {
              return null;
            }
          })
          .toBe("configured"),
      );
      assert.equal(pickFolderCalls, 0);

      // 3. Approved local-ai install succeeds even while allowRemoteQuickUpdate is false.
      yield* fs.writeFileString(
        requestPath,
        JSON.stringify({
          schemaVersion: 1,
          requestId: "req-local-install-ok",
          action: "install",
          triggerOrigin: "local-ai",
          requestedAt: DateTime.formatIso(yield* DateTime.now),
          requestedBy: "mcp:main",
          targetVersion: target.artifactVersion,
        }),
      );
      const launch = yield* Deferred.await(launchedDeferred);
      yield* Deferred.await(quitDeferred);
      assert.isTrue(launch.unattended === true);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);

it.effect(
  "pre-stages unpacked payload into request.json, registers shutdown ready marker, and cleans up on coordinator launch error",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const decodeRequest = Schema.decodeUnknownEffect(Schema.fromJsonString(LocalUpdateRequest));
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "cobyte-stage-qlu-root-" });
      const repo = yield* fs.makeTempDirectoryScoped({ prefix: "cobyte-stage-qlu-repo-" });
      const installDir = `${root}/install`;
      const executable = `${installDir}/CoByte.exe`;
      yield* fs.makeDirectory(installDir, { recursive: true });
      yield* fs.writeFileString(executable, "old-exe");
      yield* fs.writeFileString(`${installDir}/shared.dll`, "unchanged-dll");
      yield* fs.writeFileString(`${installDir}/Uninstall CoByte.exe`, "uninstaller");

      yield* (yield* spawner.spawn(ChildProcess.make("git", ["init", "-q", repo]))).exitCode;
      yield* fs.writeFileString(`${root}/local-update.ps1`, "# stub");
      const build = buildInfo("develop");
      yield* fs.writeFileString(
        `${root}/package.json`,
        yield* encodePackageInfo({ cobyteBuildInfo: build }),
      );

      const target = { ...build, artifactVersion: "0.1.7-plus.20261115.2" };
      const installer = `CoByte-${target.artifactVersion}-x64.exe`;
      const unpackedDir = `${repo}/release/${LOCAL_UNPACKED_DIR_NAME}`;
      yield* fs.makeDirectory(unpackedDir, { recursive: true });
      yield* fs.writeFileString(`${repo}/release/${installer}`, "installer-bytes");
      yield* fs.writeFileString(`${unpackedDir}/CoByte.exe`, "new-exe-payload");
      yield* fs.writeFileString(`${unpackedDir}/shared.dll`, "unchanged-dll");
      yield* fs.writeFileString(
        `${repo}/release/${LOCAL_PACKAGE_INFO_FILE}`,
        yield* encodeLocalPackage({
          version: target.artifactVersion,
          installer,
          unpackedDir: LOCAL_UNPACKED_DIR_NAME,
          buildInfo: target,
        }),
      );

      using _fetch = githubPages({});
      const environment = DesktopEnvironment.layer({
        dirname: root,
        homeDirectory: root,
        platform: "win32",
        processArch: "x64",
        appVersion: build.artifactVersion,
        appPath: root,
        isPackaged: true,
        resourcesPath: root,
        runningUnderArm64Translation: false,
      }).pipe(Layer.provide(DesktopConfig.layerTest({ COBYTE_HOME: root })));

      const makeCenter = (
        launcher: (input: {
          readonly script: string;
          readonly requestPath: string;
          readonly unattended?: boolean | undefined;
        }) => Effect.Effect<void, WindowsLocalUpdateError>,
        onQuit: Effect.Effect<void>,
      ) =>
        make.pipe(
          Effect.provideService(LocalUpdateCoordinatorLauncher, launcher),
          Effect.provideService(HostProcess.ExecutablePath, executable),
          Effect.provide(
            Layer.mergeAll(
              DesktopAppSettings.layerTest(),
              Layer.succeed(ElectronWindow.ElectronWindow, {
                create: () => Effect.die("unexpected"),
                main: Effect.succeedNone,
                currentMainOrFirst: Effect.succeedNone,
                focusedMainOrFirst: Effect.succeedNone,
                setMain: () => Effect.void,
                clearMain: () => Effect.void,
                prepareReveal: () => Effect.die("unexpected"),
                reveal: () => Effect.void,
                sendAll: () => Effect.void,
                destroyAll: Effect.void,
                syncAllAppearance: () => Effect.void,
              }),
              Layer.succeed(ElectronApp.ElectronApp, {
                ...ElectronApp.make,
                quit: onQuit,
              }),
              Layer.succeed(ElectronDialog.ElectronDialog, {
                ...ElectronDialog.make,
                pickFolder: () => Effect.succeedSome(repo),
                showMessageBox: () => Effect.succeed({ response: 1, checkboxChecked: false }),
              }),
              DesktopAssets.layer,
            ).pipe(Layer.provideMerge(environment)),
          ),
        );

      // 1. Successful launch writes stagedDirectory, parentPid, shutdownReadyPath and registers marker.
      const shutdown = yield* DesktopShutdown.DesktopShutdown;
      let capturedRequestPath: string | null = null;
      let quitCalled = false;
      const center = yield* makeCenter(
        (input) =>
          Effect.sync(() => {
            capturedRequestPath = input.requestPath;
          }),
        Effect.sync(() => {
          quitCalled = true;
        }),
      );
      yield* center.configure({ quickUpdateEnabled: true });
      const installed = yield* center.install;
      assert.isTrue(installed);
      assert.isTrue(quitCalled);
      assert.isNotNull(capturedRequestPath);
      const parsed = yield* decodeRequest(yield* fs.readFileString(capturedRequestPath!));
      assert.isDefined(parsed.stagedDirectory);
      assert.equal(parsed.parentPid, Math.trunc(process.pid));
      assert.isDefined(parsed.shutdownReadyPath);
      assert.equal(yield* shutdown.getReadyMarkerPath, parsed.shutdownReadyPath);
      assert.isTrue(yield* fs.exists(`${parsed.stagedDirectory!}/CoByte.exe`));
      assert.equal(
        yield* fs.readFileString(`${parsed.stagedDirectory!}/CoByte.exe`),
        "new-exe-payload",
      );
      assert.equal(
        yield* fs.readFileString(`${parsed.stagedDirectory!}/Uninstall CoByte.exe`),
        "uninstaller",
      );
      yield* fs.remove(parsed.stagedDirectory!, { recursive: true, force: true });
      yield* shutdown.setReadyMarkerPath(null);

      // 2. Failed coordinator launch removes the pre-staged directory and clears the ready marker.
      let failedRequestPath: string | null = null;
      const failingCenter = yield* makeCenter((input) => {
        failedRequestPath = input.requestPath;
        return Effect.fail(new WindowsLocalUpdateError({ detail: "boom" }));
      }, Effect.die("quit should not run when coordinator launch fails"));
      yield* failingCenter.configure({ quickUpdateEnabled: true });
      const error = yield* Effect.flip(failingCenter.install);
      assert.include(error.message, "boom");
      assert.isNotNull(failedRequestPath);
      const failedRequest = yield* decodeRequest(yield* fs.readFileString(failedRequestPath!));
      assert.isDefined(failedRequest.stagedDirectory);
      assert.isFalse(yield* fs.exists(failedRequest.stagedDirectory!));
      assert.isNull(yield* shutdown.getReadyMarkerPath);
    }).pipe(
      Effect.provide(Layer.mergeAll(DesktopShutdown.layer, NodeServices.layer, NodeCrypto.layer)),
      Effect.scoped,
    ),
);
