// @effect-diagnostics nodeBuiltinImport:off -- Tests real SQLite migration inspection and electron-updater require resolution.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { assert, describe, it } from "@effect/vitest";
import { DESKTOP_UPDATE_RESTART_MARKER_FILE } from "@cobyte/contracts";
import { computeReleaseNotes } from "electron-updater/out/providers/GitHubProvider.js";
import { parseUpdateInfo } from "electron-updater/out/providers/Provider.js";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as ElectronUpdater from "../electron/ElectronUpdater.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopWslEnvironment from "../wsl/DesktopWslEnvironment.ts";
import * as DesktopUpdates from "./DesktopUpdates.ts";
import { flushCallbacks, makeHarness } from "./updatesTestHarness.ts";

type ReleaseFeed = Parameters<typeof computeReleaseNotes>[2];
type RunningVersion = Parameters<typeof computeReleaseNotes>[0];

const BETA_OFFER = "1.2.5-beta.20261028.1";
const isCheckForUpdatesError = Schema.is(ElectronUpdater.ElectronUpdaterCheckForUpdatesError);

// electron-updater's own dependencies, which apps/desktop does not declare.
const requireFromUpdater = NodeModule.createRequire(
  NodeModule.createRequire(import.meta.url).resolve("electron-updater"),
);
const { parseXml } = requireFromUpdater("builder-util-runtime") as {
  parseXml: (xml: string) => ReleaseFeed;
};
const semver = requireFromUpdater("semver") as { parse: (version: string) => RunningVersion };

const releaseTitle = (version: string) =>
  version.includes("-beta.") ? `CoByte Beta ${version} (0123456789ab)` : `CoByte v${version}`;

const releaseFeed = (...versions: ReadonlyArray<string>) =>
  parseXml(
    `<feed xmlns="http://www.w3.org/2005/Atom">${versions
      .map(
        (version) =>
          `<entry><link rel="alternate" type="text/html" href="https://github.com/kaku1210/CoByte/releases/tag/v${version}"/><title>${releaseTitle(version)}</title><content type="html">&lt;ul&gt;&lt;li&gt;${version} change&lt;/li&gt;&lt;/ul&gt;</content></entry>`,
      )
      .join("")}</feed>`,
  );

/** The update info electron-updater's GitHub provider reports when /releases/latest names `version`. */
const stableUpdateInfo = (
  feed: ReleaseFeed,
  version: string,
  runningVersion: string,
  fullChangelog: boolean,
) => {
  const latestRelease =
    feed
      .getElements("entry")
      .find((entry) => entry.element("link").attribute("href").endsWith(`/tag/v${version}`)) ??
    feed.element("entry");
  return {
    version,
    releaseName: latestRelease.elementValueOrEmpty("title"),
    releaseNotes: computeReleaseNotes(
      semver.parse(runningVersion),
      fullChangelog,
      feed,
      latestRelease,
    ),
  };
};

// Subscribes before emitting, so the state the emit publishes is the one awaited, not a scheduler yield.
const nextPublishedState = (emit: () => void) =>
  Effect.gen(function* () {
    const updates = yield* DesktopUpdates.DesktopUpdates;
    const { changes } = yield* updates.subscribe;
    const published = yield* Stream.runHead(changes).pipe(Effect.forkChild);
    emit();
    yield* Fiber.join(published);
    return yield* updates.getState;
  });

describe("DesktopUpdates", () => {
  it.effect(
    "honors the update-center global switch for legacy manual and background checks",
    () => {
      const harness = makeHarness();
      return Effect.scoped(
        Effect.gen(function* () {
          const settings = yield* DesktopAppSettings.DesktopAppSettings;
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* settings.setUpdateCenter({
            checkingEnabled: false,
            quickUpdateEnabled: false,
            autoInstallQuickUpdate: false,
            allowRemoteQuickUpdate: false,
            sourcePath: null,
          });
          yield* updates.configure;
          yield* updates.check("manual");
          yield* TestClock.adjust("5 minutes");
          assert.equal(harness.checkCount(), 0);
          yield* settings.setUpdateCenter({
            checkingEnabled: true,
            quickUpdateEnabled: false,
            autoInstallQuickUpdate: false,
            allowRemoteQuickUpdate: false,
            sourcePath: null,
          });
          yield* updates.check("manual");
          assert.equal(harness.checkCount(), 1);
        }),
      ).pipe(Effect.provide(harness.layer));
    },
  );
  it.effect("updates Linux .deb installs and leaves other non-AppImage installs off", () =>
    Effect.gen(function* () {
      const linuxState = (packageType: string | undefined) =>
        Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            const desktopState = yield* DesktopState.DesktopState;
            yield* updates.configure;
            return {
              state: yield* updates.getState,
              canInstallUpdates: yield* Ref.get(desktopState.canInstallUpdates),
            };
          }),
        ).pipe(Effect.provide(makeHarness({ platform: "linux", packageType }).layer));

      const deb = yield* linuxState("deb\n");
      assert.equal(deb.state.status, "idle");
      assert.isTrue(deb.canInstallUpdates);

      const unmarked = yield* linuxState(undefined);
      assert.equal(unmarked.state.status, "disabled");
      assert.isFalse(unmarked.canInstallUpdates);
    }),
  );

  it.effect("keeps the disabled reason available after configuration and channel changes", () => {
    const harness = makeHarness({ env: { COBYTE_DISABLE_AUTO_UPDATE: "true" } });
    const reason = "Automatic updates are disabled by the COBYTE_DISABLE_AUTO_UPDATE setting.";

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        const configured = yield* updates.getState;
        assert.equal(configured.message, reason);

        const error = yield* updates
          .setChannel("beta", { minimumVersion: BETA_OFFER })
          .pipe(Effect.flip);
        assert.equal(error._tag, "DesktopUpdateChannelSwitchError");
        assert.deepEqual(yield* updates.getState, configured);
        assert.isFalse(configured.enabled);
        assert.equal(configured.status, "disabled");
        assert.equal(harness.sentStates.at(-1)?.message, reason);
        assert.equal(harness.checkCount(), 0);
      }),
    ).pipe(Effect.provide(harness.layer));
  });

  it.effect("re-checks an offered update without announcing it again", () => {
    const harness = makeHarness();

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        harness.emit("update-available", {
          version: "1.2.4",
          releaseNotes: "## What's changed\n- fix: queued update",
        });
        yield* flushCallbacks;
        const offeredStates = harness.sentStates.length;

        yield* updates.check("poll");
        harness.emit("update-available", { version: "1.2.4" });
        yield* flushCallbacks;
        assert.equal(harness.sentStates.length, offeredStates);

        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;
        const downloadedStates = harness.sentStates.length;

        const result = yield* updates.check("poll");
        assert.isTrue(result.checked);

        harness.emit("update-available", { version: "1.2.4" });
        yield* flushCallbacks;
        assert.equal(harness.sentStates.length, downloadedStates);

        const unchangedState = yield* updates.getState;
        assert.equal(unchangedState.status, "downloaded");
        assert.equal(unchangedState.downloadedVersion, "1.2.4");
        assert.deepEqual(unchangedState.releaseNotes, [
          { version: "1.2.4", items: ["fix: queued update"], totalItems: 1 },
        ]);
        assert.equal(unchangedState.omittedReleaseCount, 0);

        const nextResult = yield* updates.check("poll");
        assert.isTrue(nextResult.checked);

        harness.emit("update-available", { version: "1.2.5" });
        yield* flushCallbacks;

        const state = yield* updates.getState;
        assert.equal(state.status, "available");
        assert.equal(state.availableVersion, "1.2.5");
        assert.isNull(state.downloadedVersion);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect.each([
    {
      name: "shows no notes for a Stable release missing from the releases feed",
      runningVersion: "1.2.3",
      feedVersions: ["1.2.5-beta.20261102.1", "1.2.5-beta.20261101.1"],
      expected: [],
    },
    {
      name: "shows a Stable release's own notes from the releases feed",
      runningVersion: "1.2.3",
      feedVersions: ["1.2.5-beta.20261102.1", "1.2.4", "1.2.4-beta.20261030.1"],
      expected: [{ version: "1.2.4", items: ["1.2.4 change"], totalItems: 1 }],
    },
    {
      name: "shows a Stable release's notes when switching down from a newer Beta",
      runningVersion: "1.2.5-beta.20261027.1",
      feedVersions: ["1.2.5-beta.20261102.1", "1.2.4"],
      expected: [{ version: "1.2.4", items: ["1.2.4 change"], totalItems: 1 }],
    },
  ])("$name", ({ runningVersion, feedVersions, expected }) => {
    const harness = makeHarness();

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        harness.emit(
          "update-available",
          stableUpdateInfo(
            releaseFeed(...feedVersions),
            "1.2.4",
            runningVersion,
            harness.fullChangelog(),
          ),
        );
        yield* flushCallbacks;

        const state = yield* updates.getState;
        assert.equal(state.availableVersion, "1.2.4");
        assert.deepEqual(state.releaseNotes, expected);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("preserves a queued installer when the feed has no update", () => {
    const harness = makeHarness();

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        harness.emit("update-available", {
          version: "1.2.4",
          releaseNotes: "## What's changed\n- fix: queued update",
        });
        yield* flushCallbacks;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;

        yield* updates.check("poll");
        harness.emit("update-not-available");
        yield* flushCallbacks;

        const state = yield* updates.getState;
        assert.equal(state.status, "downloaded");
        assert.equal(state.availableVersion, "1.2.4");
        assert.equal(state.downloadedVersion, "1.2.4");
        assert.deepEqual(state.releaseNotes, [
          { version: "1.2.4", items: ["fix: queued update"], totalItems: 1 },
        ]);
        assert.equal(state.omittedReleaseCount, 0);
        assert.equal(state.downloadPercent, 100);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("checks shortly after startup and then every four hours", () => {
    const harness = makeHarness();

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        yield* TestClock.adjust("15 seconds");
        assert.equal(harness.checkCount(), 1);

        yield* TestClock.adjust("3 hours");
        assert.equal(harness.checkCount(), 1);

        yield* TestClock.adjust("1 hour");
        assert.equal(harness.checkCount(), 2);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect.each([
    { action: "download", offer: "update-available", found: null, accepted: true },
    { action: "install", offer: "update-downloaded", found: null, accepted: true },
    { action: "download", offer: "update-available", found: "1.2.5", accepted: true },
    { action: "install", offer: "update-downloaded", found: "1.2.5", accepted: false },
  ] as const)(
    "a $action waiting out a refresh check acts on what it found ($found)",
    ({ action, offer, found, accepted }) =>
      Effect.gen(function* () {
        const checkStarted = yield* Deferred.make<void>();
        const releaseCheck = yield* Deferred.make<void>();
        const harness = makeHarness({
          checkForUpdates: Deferred.succeed(checkStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseCheck)),
            // electron-updater emits the check's outcome before its promise resolves.
            Effect.andThen(
              Effect.sync(() => {
                if (found !== null) harness.emit("update-available", { version: found });
              }),
            ),
          ),
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;
            harness.emit(offer, { version: "1.2.4" });
            yield* flushCallbacks;

            const checkFiber = yield* updates.check("poll").pipe(Effect.forkScoped);
            yield* Deferred.await(checkStarted);
            const actionFiber = yield* updates[action].pipe(Effect.forkScoped);
            yield* flushCallbacks;

            yield* Deferred.succeed(releaseCheck, undefined);
            assert.isTrue((yield* Fiber.join(checkFiber)).checked);
            assert.equal((yield* Fiber.join(actionFiber)).accepted, accepted);
            const state = yield* updates.getState;
            assert.equal(state.availableVersion, found ?? "1.2.4");
            if (action === "download") assert.equal(state.status, "downloading");
          }),
        ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
      }),
  );

  it.effect("rejects refresh checks while install is in progress", () =>
    Effect.gen(function* () {
      const installStarted = yield* Deferred.make<void>();
      const releaseInstall = yield* Deferred.make<void>();
      const harness = makeHarness({
        stopBackend: Deferred.succeed(installStarted, undefined).pipe(
          Effect.andThen(Deferred.await(releaseInstall)),
        ),
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;
          harness.emit("update-downloaded", { version: "1.2.4" });
          yield* flushCallbacks;

          const installFiber = yield* updates.install.pipe(Effect.forkScoped);
          yield* Deferred.await(installStarted);
          const checksBefore = harness.checkCount();

          const checkResult = yield* updates.check("manual");
          assert.isFalse(checkResult.checked);
          assert.equal(harness.checkCount(), checksBefore);

          yield* Deferred.succeed(releaseInstall, undefined);
          const installResult = yield* Fiber.join(installFiber);
          assert.isTrue(installResult.accepted);
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    }),
  );

  it.effect("preserves a queued installer after a background updater error", () => {
    const harness = makeHarness({
      checkForUpdates: Effect.sync(() => harness.emit("update-not-available")),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;

        harness.emit("error", new Error("background updater failure"));
        yield* flushCallbacks;

        const state = yield* updates.getState;
        assert.equal(state.status, "error");
        assert.equal(state.downloadedVersion, "1.2.4");
        assert.isNull(state.errorContext);

        const result = yield* updates.install;
        assert.isTrue(result.accepted);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("logs the redacted cause of a rejected update check", () => {
    const cause = Object.assign(
      new Error("request failed for https://user:secret@example.com/update?token=secret"),
      { code: "ERR_UPDATER_LATEST_VERSION_NOT_FOUND" },
    );
    const updaterError = new ElectronUpdater.ElectronUpdaterCheckForUpdatesError({
      channel: null,
      cause,
    });
    const harness = makeHarness({ checkForUpdates: Effect.fail(updaterError) });
    const loggedAnnotations: Array<Record<string, unknown>> = [];
    const logger = Logger.make(({ fiber }) => {
      const annotations = fiber.getRef(References.CurrentLogAnnotations);
      if (annotations.errorTag === "ElectronUpdaterCheckForUpdatesError") {
        loggedAnnotations.push(annotations);
      }
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        yield* updates.check("manual");

        const state = yield* updates.getState;
        const loggedAnnotation = loggedAnnotations.at(-1);
        assert.isDefined(loggedAnnotation);
        assert.equal(loggedAnnotation.errorTag, "ElectronUpdaterCheckForUpdatesError");
        assert.isNull(loggedAnnotation.channel);
        assert.equal(
          loggedAnnotation.cause,
          "Error [ERR_UPDATER_LATEST_VERSION_NOT_FOUND]: request failed for [redacted URL]",
        );
        assert.notProperty(loggedAnnotation, "error");
        assert.notInclude(Object.values(loggedAnnotation).map(String).join(" "), "secret");
        assert.equal(
          state.message,
          "Electron updater failed to check for updates on channel default.",
        );
        assert.notInclude(state.message ?? "", "secret");
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          TestClock.layer(),
          harness.layer,
          Logger.layer([logger], { mergeWithExisting: false }),
        ),
      ),
    );
  });

  it.effect("recovers download state after an unexpected setup failure", () => {
    let disableDifferentialCalls = 0;
    const harness = makeHarness({
      checkForUpdates: Effect.sync(() =>
        harness.emit("update-available", {
          version: harness.allowDowngrade() ? BETA_OFFER : "1.2.4",
        }),
      ),
      setDisableDifferentialDownload: Effect.suspend(() => {
        disableDifferentialCalls += 1;
        return disableDifferentialCalls === 1
          ? Effect.void
          : Effect.die(new Error("download setup failed"));
      }),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-available", { version: "1.2.4" });
        yield* flushCallbacks;

        const result = yield* updates.download;
        assert.isTrue(result.accepted);
        assert.isFalse(result.completed);

        const failedState = yield* updates.getState;
        assert.equal(failedState.status, "available");
        assert.equal(failedState.errorContext, "download");
        assert.equal(failedState.message, "Desktop update download action failed unexpectedly.");

        const changedState = yield* updates.setChannel("beta", {
          minimumVersion: BETA_OFFER,
        });
        assert.equal(changedState.channel, "beta");
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("shows why a download failed, not only the channel", () => {
    const harness = makeHarness({
      downloadUpdate: Effect.fail(
        new ElectronUpdater.ElectronUpdaterDownloadUpdateError({
          channel: "beta",
          cause: new Error("net::ERR_CONTENT_LENGTH_MISMATCH"),
        }),
      ),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-available", { version: "1.2.4" });
        yield* flushCallbacks;

        const result = yield* updates.download;
        assert.isFalse(result.completed);

        const state = yield* updates.getState;
        assert.equal(state.errorContext, "download");
        assert.include(state.message ?? "", "ERR_CONTENT_LENGTH_MISMATCH");
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("downloads the newest release published since the last check", () => {
    // electron-updater downloads the release its last checkForUpdates found.
    let published = "1.2.4";
    let lastChecked: string | undefined;
    const harness = makeHarness({
      checkForUpdates: Effect.sync(() => {
        lastChecked = published;
        harness.emit("update-available", { version: published });
      }),
      downloadUpdate: Effect.sync(() => {
        harness.emit("update-downloaded", { version: lastChecked });
      }),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        yield* updates.check("poll");
        yield* flushCallbacks;
        assert.equal((yield* updates.getState).availableVersion, "1.2.4");

        published = "1.2.5";
        const result = yield* updates.download;
        yield* flushCallbacks;
        assert.isTrue(result.completed);
        assert.equal((yield* updates.getState).downloadedVersion, "1.2.5");
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("installs a release published after the retained download", () => {
    let published = "1.2.4";
    let lastChecked: string | undefined;
    let installedVersion: string | null | undefined;
    const harness = makeHarness({
      checkForUpdates: Effect.sync(() => {
        lastChecked = published;
        harness.emit("update-available", { version: published });
      }),
      downloadUpdate: Effect.sync(() => {
        harness.emit("update-downloaded", { version: lastChecked });
      }),
      quitAndInstall: Effect.sync(() => {
        installedVersion = harness.sentStates.at(-1)?.downloadedVersion;
      }),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        yield* updates.check("poll");
        yield* flushCallbacks;
        yield* updates.download;
        yield* flushCallbacks;
        assert.equal((yield* updates.getState).downloadedVersion, "1.2.4");

        published = "1.2.5";
        const checksBefore = harness.checkCount();
        const result = yield* updates.installPrepared("1.2.4");
        assert.isTrue(result.accepted);
        // A second check before downloading could find a stale feed's older release.
        assert.equal(harness.checkCount(), checksBefore + 1);
        assert.equal(harness.quitAndInstalls(), 1);
        assert.equal(installedVersion, "1.2.5");
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("downloads the known offer when the check before downloading fails", () => {
    let checks = 0;
    const harness = makeHarness({
      checkForUpdates: Effect.suspend(() => {
        checks += 1;
        if (checks > 1) {
          return Effect.fail(
            new ElectronUpdater.ElectronUpdaterCheckForUpdatesError({
              channel: null,
              cause: new Error("offline"),
            }),
          );
        }
        harness.emit("update-available", { version: "1.2.4" });
        return Effect.void;
      }),
      downloadUpdate: Effect.sync(() => {
        harness.emit("update-downloaded", { version: "1.2.4" });
      }),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        yield* updates.check("poll");
        yield* flushCallbacks;

        const result = yield* updates.download;
        yield* flushCallbacks;
        assert.isTrue(result.completed);
        assert.equal((yield* updates.getState).downloadedVersion, "1.2.4");
        // Remote requests treat a published error after their own check as final.
        assert.notInclude(
          harness.sentStates.map((state) => state.status),
          "error",
        );
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("installs the retained download when a stale feed offers an older release", () => {
    let published = "1.2.5";
    let installedVersion: string | null | undefined;
    const harness = makeHarness({
      checkForUpdates: Effect.sync(() => harness.emit("update-available", { version: published })),
      downloadUpdate: Effect.sync(() => harness.emit("update-downloaded", { version: "1.2.5" })),
      quitAndInstall: Effect.sync(() => {
        installedVersion = harness.sentStates.at(-1)?.downloadedVersion;
      }),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        yield* updates.check("poll");
        yield* updates.download;
        yield* flushCallbacks;

        published = "1.2.4";
        const result = yield* updates.installPrepared("1.2.5");
        assert.isTrue(result.accepted);
        assert.equal(harness.downloadCount(), 1);
        assert.equal(installedVersion, "1.2.5");
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("downloads again when the downloaded update file was deleted before install", () => {
    const downloadedFile = "/cache/pending/CoByte-1.2.4-arm64.zip";
    let installedFileExists: boolean | undefined;
    const harness = makeHarness({
      checkForUpdates: Effect.sync(() => harness.emit("update-available", { version: "1.2.4" })),
      downloadUpdate: Effect.sync(() => {
        harness.deletedFiles.delete(downloadedFile);
        harness.emit("update-downloaded", { version: "1.2.4", downloadedFile });
      }),
      quitAndInstall: Effect.sync(() => {
        installedFileExists = !harness.deletedFiles.has(downloadedFile);
      }),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        yield* updates.check("poll");
        yield* updates.download;
        yield* flushCallbacks;
        assert.equal(harness.downloadCount(), 1);

        harness.deletedFiles.add(downloadedFile);
        const result = yield* updates.installPrepared("1.2.4");
        assert.isTrue(result.accepted);
        assert.equal(harness.downloadCount(), 2);
        assert.equal(harness.quitAndInstalls(), 1);
        assert.isTrue(installedFileExists);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("restores download state and permits retry after interruption", () =>
    Effect.gen(function* () {
      const actionStarted = yield* Deferred.make<void>();
      let disableDifferentialCalls = 0;
      const harness = makeHarness({
        setDisableDifferentialDownload: Effect.suspend(() => {
          disableDifferentialCalls += 1;
          if (disableDifferentialCalls === 1) {
            return Effect.void;
          }
          if (disableDifferentialCalls === 2) {
            return Deferred.succeed(actionStarted, undefined).pipe(Effect.andThen(Effect.never));
          }
          return Effect.void;
        }),
        downloadUpdate: Effect.sync(() => harness.emit("update-downloaded", { version: "1.2.4" })),
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;
          harness.emit("update-available", { version: "1.2.4" });
          yield* flushCallbacks;

          const downloadFiber = yield* updates.download.pipe(Effect.forkScoped);
          yield* Deferred.await(actionStarted);
          yield* Fiber.interrupt(downloadFiber);

          const interruptedState = yield* updates.getState;
          assert.equal(interruptedState.status, "available");
          assert.isNull(interruptedState.message);

          const retry = yield* updates.download;
          assert.isTrue(retry.accepted);
          assert.isTrue(retry.completed);
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    }),
  );

  it.effect("clears quitting state after an unexpected install setup failure", () => {
    const harness = makeHarness({
      checkForUpdates: Effect.sync(() => harness.emit("update-available", { version: BETA_OFFER })),
      stopBackend: Effect.die(new Error("backend stop failed")),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const desktopState = yield* DesktopState.DesktopState;
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;

        const result = yield* updates.install;
        assert.isTrue(result.accepted);
        assert.isFalse(result.completed);
        assert.isFalse(yield* Ref.get(desktopState.quitting));

        const failedState = yield* updates.getState;
        assert.equal(failedState.status, "downloaded");
        assert.equal(failedState.errorContext, "install");
        assert.equal(failedState.message, "Desktop update install action failed unexpectedly.");

        const changedState = yield* updates.setChannel("beta", {
          minimumVersion: BETA_OFFER,
        });
        assert.equal(changedState.channel, "beta");
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("marks the backend stop for an install as an update restart", () => {
    let markersAtStop: ReadonlyArray<string> = [];
    let inProgressAtStop: string | undefined;
    const harness = makeHarness({
      stopBackend: Effect.sync(() => {
        markersAtStop = [...harness.updateRestartMarkers];
        inProgressAtStop = harness.updateInProgressMarker();
      }),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(1_000);
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;

        assert.isTrue((yield* updates.install).accepted);
        assert.deepEqual(markersAtStop, [
          environment.path.join(environment.baseDir, "runtime", DESKTOP_UPDATE_RESTART_MARKER_FILE),
        ]);
        // SSH launchers wait on this until the replacement backend publishes its runtime.
        assert.deepEqual(JSON.parse(inProgressAtStop ?? "null"), {
          startedAt: 1_000,
          expiresAt: 61_000,
        });
        assert.isDefined(harness.updateInProgressMarker());
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("records the version an install hands to the installer", () => {
    let recordsAtStop: ReadonlyArray<string> = [];
    const harness = makeHarness({
      stopBackend: Effect.sync(() => {
        recordsAtStop = [...harness.installRecords.values()];
      }),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;

        assert.isTrue((yield* updates.install).accepted);
        assert.deepEqual(
          recordsAtStop.map((record) => JSON.parse(record)),
          [{ fromVersion: "1.2.3", targetVersion: "1.2.4" }],
        );
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("flags an install that did not apply and keeps the flag through checks", () => {
    const harness = makeHarness({
      installRecord: JSON.stringify({ fromVersion: "1.2.3", targetVersion: "1.2.4" }),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        assert.equal((yield* updates.getState).notAppliedVersion, "1.2.4");
        assert.isDefined(harness.previousInstallRecord());

        harness.emit("update-available", { version: "1.2.4" });
        yield* flushCallbacks;
        const state = yield* updates.getState;
        assert.equal(state.status, "available");
        assert.equal(state.notAppliedVersion, "1.2.4");
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  // regression: #19291 an install that did apply was still flagged as not applied
  it.effect("does not flag an install that applied", () => {
    const harness = makeHarness({
      installRecord: JSON.stringify({ fromVersion: "1.2.2", targetVersion: "1.2.3" }),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        assert.isUndefined((yield* updates.getState).notAppliedVersion);
        assert.isUndefined(harness.previousInstallRecord());
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("drops the update restart marker when an install is interrupted", () =>
    Effect.gen(function* () {
      const stopping = yield* Deferred.make<void>();
      const harness = makeHarness({
        stopBackend: Deferred.succeed(stopping, undefined).pipe(Effect.andThen(Effect.never)),
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;
          harness.emit("update-downloaded", { version: "1.2.4" });
          yield* flushCallbacks;

          const installFiber = yield* updates.install.pipe(Effect.forkScoped);
          yield* Deferred.await(stopping);
          assert.equal(harness.updateRestartMarkers.size, 1);
          assert.isDefined(harness.updateInProgressMarker());

          yield* Fiber.interrupt(installFiber);
          assert.equal(harness.updateRestartMarkers.size, 0);
          assert.isUndefined(harness.updateInProgressMarker());
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    }),
  );

  it.effect("keeps windows and restarts backends when quitAndInstall fails", () => {
    const harness = makeHarness({
      quitAndInstall: Effect.fail(
        new ElectronUpdater.ElectronUpdaterQuitAndInstallError({
          channel: "latest",
          isSilent: true,
          isForceRunAfter: true,
          cause: new Error("installer refused"),
        }),
      ),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const desktopState = yield* DesktopState.DesktopState;
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;

        const result = yield* updates.install;
        assert.isTrue(result.accepted);
        assert.isFalse(yield* Ref.get(desktopState.quitting));
        assert.deepEqual(harness.installSteps, [
          "closeSshTunnels",
          "quitAndInstall",
          "startBackend",
        ]);
        assert.equal(harness.updateRestartMarkers.size, 0);
        assert.isUndefined(harness.updateInProgressMarker());
        assert.equal(harness.installRecords.size, 0);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("keeps the disabled primary stopped when quitAndInstall fails", () => {
    const harness = makeHarness({
      backendDesiredRunning: false,
      quitAndInstall: Effect.fail(
        new ElectronUpdater.ElectronUpdaterQuitAndInstallError({
          channel: "latest",
          isSilent: true,
          isForceRunAfter: true,
          cause: new Error("installer refused"),
        }),
      ),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        const pool = yield* DesktopBackendPool.DesktopBackendPool;
        yield* updates.configure;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;

        const result = yield* updates.install;
        assert.equal(result.state.errorContext, "install");
        assert.deepEqual(harness.installSteps, ["closeSshTunnels", "quitAndInstall"]);
        assert.isFalse((yield* (yield* pool.primary).snapshot).desiredRunning);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("restores only desired-running instances after an installer error event", () => {
    const starts: string[] = [];
    const stops: string[] = [];
    const makeInstance = (id: DesktopBackendPool.BackendInstanceId, initiallyRunning: boolean) => {
      let desiredRunning = initiallyRunning;
      return {
        id,
        label: Effect.succeed(id),
        currentConfig: Effect.succeedNone,
        start: Effect.sync(() => {
          starts.push(id);
          desiredRunning = true;
        }),
        stop: () =>
          Effect.sync(() => {
            stops.push(id);
            desiredRunning = false;
          }),
        snapshot: Effect.sync(() => ({
          desiredRunning,
          ready: false,
          activePid: Option.none(),
          restartAttempt: 0,
          restartScheduled: false,
        })),
        waitForReady: () => Effect.succeed(true),
      } satisfies DesktopBackendPool.DesktopBackendInstance;
    };
    const primary = makeInstance(DesktopBackendPool.PRIMARY_INSTANCE_ID, false);
    const wsl = makeInstance(DesktopBackendPool.BackendInstanceId("wsl:default"), true);
    const harness = makeHarness({ backendInstances: [primary, wsl] });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;

        yield* updates.install;
        assert.sameMembers(stops, [primary.id, wsl.id]);
        assert.isFalse((yield* wsl.snapshot).desiredRunning);
        const { changes } = yield* updates.subscribe;
        const recovered = yield* Stream.runHead(changes).pipe(Effect.forkChild);
        yield* flushCallbacks;
        harness.emit("error", new Error("native installer refused"));
        assert.equal(Option.getOrThrow(yield* Fiber.join(recovered)).errorContext, "install");

        assert.deepEqual(starts, [wsl.id]);
        assert.isFalse((yield* primary.snapshot).desiredRunning);
        assert.isTrue((yield* wsl.snapshot).desiredRunning);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("holds the install reservation until failed-install recovery finishes", () => {
    const recoveryStarted = Deferred.makeUnsafe<void>();
    const releaseRecovery = Deferred.makeUnsafe<void>();
    const harness = makeHarness({
      quitAndInstall: Effect.fail(
        new ElectronUpdater.ElectronUpdaterQuitAndInstallError({
          channel: "latest",
          isSilent: true,
          isForceRunAfter: true,
          cause: new Error("installer refused"),
        }),
      ),
      startBackend: Deferred.succeed(recoveryStarted, undefined).pipe(
        Effect.andThen(Deferred.await(releaseRecovery)),
      ),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;

        const failedInstall = yield* updates.install.pipe(Effect.forkChild);
        yield* Deferred.await(recoveryStarted);
        assert.isFalse(yield* updates.isInstallActive);

        const overlappingInstall = yield* updates.install;
        assert.isFalse(overlappingInstall.accepted);
        assert.equal(harness.quitAndInstalls(), 1);
        harness.emit("error", new Error("duplicate native installer error"));
        yield* flushCallbacks;
        assert.deepEqual(harness.installSteps, [
          "closeSshTunnels",
          "quitAndInstall",
          "startBackend",
        ]);

        yield* Deferred.succeed(releaseRecovery, undefined);
        const failedResult = yield* Fiber.join(failedInstall);
        assert.equal(failedResult.state.errorContext, "install");

        const retry = yield* updates.install;
        assert.isTrue(retry.accepted);
        assert.equal(harness.quitAndInstalls(), 2);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("rejects a prepared install when the downloaded version changed", () => {
    const harness = makeHarness();

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-downloaded", { version: "1.2.5" });
        yield* flushCallbacks;

        const result = yield* updates.installPrepared("1.2.4");
        assert.isFalse(result.accepted);
        assert.equal(harness.quitAndInstalls(), 0);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("persists confirmed channel changes through the settings service", () => {
    const harness = makeHarness({
      checkForUpdates: Effect.sync(() => harness.emit("update-available", { version: BETA_OFFER })),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        const unconfirmed = yield* updates.setChannel("beta").pipe(Effect.flip);
        assert.equal(unconfirmed._tag, "DesktopUpdateChannelSwitchError");
        assert.isFalse((yield* settings.get).updateChannelConfiguredByUser);

        const state = yield* updates.setChannel("beta", { minimumVersion: BETA_OFFER });
        const persistedSettings = yield* settings.get;

        assert.equal(state.channel, "beta");
        assert.equal(persistedSettings.updateChannel, "beta");
        assert.equal(persistedSettings.updateChannelConfiguredByUser, true);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("ignores a finished download from a track it no longer follows", () => {
    const harness = makeHarness();

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        // A backed-out switch's download keeps reporting progress until it finishes.
        harness.emit("download-progress", { percent: 40 });
        yield* flushCallbacks;
        harness.emit("update-downloaded", { version: "1.2.4-beta.20261027.1" });
        yield* flushCallbacks;

        const state = yield* updates.getState;
        assert.equal(state.downloadedVersion, null);
        assert.notEqual(state.status, "downloading");
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("offers older releases only to checks that leave the running build's track", () => {
    const harness = makeHarness({
      beforeSetUpdateChannel: Effect.void,
      checkForUpdates: Effect.sync(() => {
        harness.emit("update-available", {
          version: harness.allowDowngrade() ? BETA_OFFER : "1.2.4",
        });
      }),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        const before = harness.checkAllowedDowngrade.length;
        yield* updates.setChannel("beta", { minimumVersion: BETA_OFFER });
        yield* updates.setChannel("latest");
        yield* updates.check("remote-update", { allowDowngrade: true });

        // Back on its own Stable track the build never needs an older release.
        assert.deepEqual(harness.checkAllowedDowngrade.slice(before), [true, false, false]);
        assert.isFalse(harness.allowDowngrade());
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("re-checks a saved track that differs from the running build's track", () => {
    const harness = makeHarness({
      appVersion: "1.2.4-beta.20261027.1",
      savedChannel: "latest",
      checkForUpdates: Effect.sync(() => harness.emit("update-available", { version: "1.2.3" })),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        yield* updates.setChannel("latest", { minimumVersion: "1.2.3" });
        const checks = harness.checkCount();

        yield* updates.setChannel("latest", { minimumVersion: "1.2.3" });

        assert.equal(harness.checkCount(), checks + 1);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("does not persist an unchanged update channel as a user preference", () => {
    const harness = makeHarness();

    return Effect.scoped(
      Effect.gen(function* () {
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        const state = yield* updates.setChannel("latest");
        const persistedSettings = yield* settings.get;

        assert.equal(state.channel, "latest");
        assert.equal(persistedSettings.updateChannel, "latest");
        assert.equal(persistedSettings.updateChannelConfiguredByUser, false);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("offers nothing below a track switch's checked release", () => {
    let published = "1.2.2";
    const harness = makeHarness({
      appVersion: "1.2.4-beta.20261027.1",
      savedChannel: "beta",
      checkForUpdates: Effect.sync(() => harness.emit("update-available", { version: published })),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        const error = yield* updates
          .setChannel("latest", { minimumVersion: "1.2.3" })
          .pipe(Effect.flip);
        assert.equal(error._tag, "DesktopUpdateChannelSwitchError");
        assert.equal((yield* settings.get).updateChannel, "beta");
        assert.isNull((yield* updates.getState).availableVersion);

        published = "1.2.3";
        const switched = yield* updates.setChannel("latest", { minimumVersion: "1.2.3" });
        assert.equal(switched.availableVersion, "1.2.3");
        harness.emit("update-downloaded", { version: "1.2.2" });
        yield* flushCallbacks;
        assert.isNull((yield* updates.getState).downloadedVersion);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("keeps the current track's offers when a track switch fails to save", () => {
    const harness = makeHarness({
      checkForUpdates: Effect.sync(() => harness.emit("update-available", { version: BETA_OFFER })),
      setUpdateChannelError: new DesktopAppSettings.DesktopSettingsWriteError({
        operation: "replace-settings-file",
        path: "desktop-settings.json",
        cause: new Error("rename failed"),
      }),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        const error = yield* updates
          .setChannel("beta", { minimumVersion: BETA_OFFER })
          .pipe(Effect.flip);
        assert.equal(error._tag, "DesktopUpdateChannelPersistenceError");
        assert.equal((yield* updates.getState).channel, "latest");

        harness.emit("update-available", { version: "1.2.4" });
        yield* flushCallbacks;
        assert.equal((yield* updates.getState).availableVersion, "1.2.4");
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("keeps a saved Stable track across a restart without offering an older release", () => {
    // A Beta build whose switch to Stable did not finish before the app quit.
    const harness = makeHarness({ appVersion: "1.2.4-beta.20261027.1", savedChannel: "latest" });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        yield* updates.check("startup");

        assert.equal((yield* updates.getState).channel, "latest");
        assert.deepEqual(harness.checkAllowedDowngrade, [false]);
        // Semver ranks Stable 1.2.4 above this Beta, but a Beta built before the release's
        // version bump can hold migrations 1.2.4 lacks. Crossing needs a guarded switch.
        harness.emit("update-available", { version: "1.2.4" });
        yield* flushCallbacks;
        assert.isNull((yield* updates.getState).availableVersion);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("keeps a saved Beta track across a restart without crossing on its own", () => {
    // A Stable build whose switch to Beta was refused before the app quit; its floor is gone.
    const harness = makeHarness({ savedChannel: "beta" });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        yield* updates.check("startup");
        const state = yield* nextPublishedState(() =>
          harness.emit("update-available", { version: "1.2.4-beta.20261027.1" }),
        );
        assert.equal(state.channel, "beta");
        assert.isNull(state.availableVersion);
        assert.equal(state.status, "error");
        assert.equal(state.errorContext, "check");
        assert.isTrue(state.canRetry);
        assert.deepEqual(state.trackMismatch, { buildChannel: "latest" });
        assert.deepEqual(harness.checkAllowedDowngrade, [false]);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("reports a track mismatch when the feed offers no release at all", () => {
    const harness = makeHarness({ savedChannel: "beta" });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        yield* updates.check("startup");
        const state = yield* nextPublishedState(() => harness.emit("update-not-available"));
        assert.equal(state.status, "error");
        assert.equal(state.errorContext, "check");
        assert.isTrue(state.canRetry);
        assert.deepEqual(state.trackMismatch, { buildChannel: "latest" });

        // A later failure has its own reason, so the mismatch must not stay attached to it.
        const failed = yield* nextPublishedState(() =>
          harness.emit("error", new Error("background updater failure")),
        );
        assert.isUndefined(failed.trackMismatch);

        const mismatched = yield* nextPublishedState(() => harness.emit("update-not-available"));
        assert.isDefined(mismatched.trackMismatch);
        yield* updates.check("menu");
        assert.equal((yield* updates.getState).status, "checking");
        assert.isUndefined((yield* updates.getState).trackMismatch);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("never offers an older Beta to a Beta build's own checks", () => {
    const harness = makeHarness({ appVersion: "1.2.4-beta.20261027.1" });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        yield* updates.check("poll");

        assert.equal((yield* updates.getState).channel, "beta");
        assert.deepEqual(harness.checkAllowedDowngrade, [false]);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("waits out a background check instead of refusing a track change", () =>
    Effect.gen(function* () {
      const checkStarted = yield* Deferred.make<void>();
      const releaseCheck = yield* Deferred.make<void>();
      const harness = makeHarness({
        beforeSetUpdateChannel: Effect.void,
        checkForUpdates: Deferred.succeed(checkStarted, undefined).pipe(
          Effect.andThen(Deferred.await(releaseCheck)),
          Effect.andThen(
            Effect.sync(() => {
              if (harness.allowDowngrade())
                harness.emit("update-available", { version: BETA_OFFER });
            }),
          ),
        ),
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;
          yield* updates.check("poll").pipe(Effect.forkScoped);
          yield* Deferred.await(checkStarted);

          const channelFiber = yield* updates
            .setChannel("beta", { minimumVersion: BETA_OFFER })
            .pipe(Effect.forkScoped);
          yield* Deferred.succeed(releaseCheck, undefined);
          yield* TestClock.adjust(Duration.seconds(2));
          const state = yield* Fiber.join(channelFiber);

          assert.equal(state.channel, "beta");
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    }),
  );

  it.effect("rejects checks while an update channel change is being persisted", () =>
    Effect.gen(function* () {
      const channelChangeStarted = yield* Deferred.make<void>();
      const releaseChannelChange = yield* Deferred.make<void>();
      const harness = makeHarness({
        checkForUpdates: Effect.sync(() =>
          harness.emit("update-available", { version: BETA_OFFER }),
        ),
        beforeSetUpdateChannel: Deferred.succeed(channelChangeStarted, undefined).pipe(
          Effect.andThen(Deferred.await(releaseChannelChange)),
        ),
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;

          const channelFiber = yield* updates
            .setChannel("beta", { minimumVersion: BETA_OFFER })
            .pipe(Effect.forkScoped);
          yield* Deferred.await(channelChangeStarted);

          const checkResult = yield* updates.check("manual");
          assert.isFalse(checkResult.checked);
          assert.equal(harness.checkCount(), 1);

          yield* Deferred.succeed(releaseChannelChange, undefined);
          const state = yield* Fiber.join(channelFiber);

          assert.equal(state.channel, "beta");
          assert.equal(harness.checkCount(), 1);
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    }),
  );

  it.effect(
    "enrolls an Internal device, encrypts its token, clears startup unrecoverable state, and enables immediate checks",
    () => {
      const fetchCalls: Array<{
        readonly url: string;
        readonly auth: string | null;
        readonly body: Record<string, unknown>;
      }> = [];
      const mockSafeStorage: ElectronSafeStorage.ElectronSafeStorage["Service"] = {
        isEncryptionAvailable: Effect.succeed(true),
        encryptString: (value) => Effect.succeed(Buffer.from(`sealed:${value}`, "utf8")),
        decryptString: (value) => {
          const text = Buffer.from(value).toString("utf8");
          return Effect.succeed(text.startsWith("sealed:") ? text.slice(7) : text);
        },
        selectedStorageBackend: Effect.succeedNone,
      };
      const harness = makeHarness({
        appVersion: "1.2.4-internal.20261208.1",
        savedChannel: "internal",
        safeStorage: mockSafeStorage,
        relayFetch: async (url, init) => {
          const headers = new Headers(init?.headers);
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          fetchCalls.push({ url, auth: headers.get("Authorization"), body });
          return new Response(
            JSON.stringify({
              deviceId: body.deviceId,
              deviceToken: "internal-device-secret-token",
              registeredAt: "2026-12-08T06:00:00.000Z",
              expiresAt: "2027-01-08T06:00:00.000Z",
              relayOrigin: "https://relay.cobyte.internal",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        },
        checkForUpdates: Effect.sync(() =>
          harness.emit("update-available", { version: "1.2.4-internal.20261208.2" }),
        ),
      });

      return Effect.scoped(
        Effect.gen(function* () {
          const settings = yield* DesktopAppSettings.DesktopAppSettings;
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;

          // Missing registration at startup leaves the updater terminally errored on Internal.
          const startupState = yield* updates.getState;
          assert.equal(startupState.status, "error");
          assert.isTrue(startupState.unrecoverable);

          const registered = yield* updates.registerInternalDevice({
            relayUrl: "https://relay.cobyte.internal/",
            enrollmentToken: "enroll-token-xyz",
            deviceName: "Workstation",
          });
          assert.isTrue(registered.registered);
          assert.isTrue(registered.encryptionAvailable);
          assert.equal(registered.defaultRelayOrigin, "https://relay.cobyte.internal");
          assert.equal(registered.registration?.relayOrigin, "https://relay.cobyte.internal");
          assert.notInclude(JSON.stringify(registered), "internal-device-secret-token");

          assert.equal(fetchCalls.length, 1);
          assert.equal(fetchCalls[0]?.url, "https://relay.cobyte.internal/v1/devices/register");
          assert.equal(fetchCalls[0]?.auth, "Bearer enroll-token-xyz");
          assert.equal(fetchCalls[0]?.body.deviceName, "Workstation");

          const stored = yield* settings.get;
          assert.isDefined(stored.internalDeviceToken);
          assert.isTrue(stored.internalDeviceToken?.startsWith("safeStorage:v1:"));
          assert.notInclude(stored.internalDeviceToken ?? "", "internal-device-secret-token");

          const recoveredState = yield* updates.getState;
          assert.isUndefined(recoveredState.unrecoverable);
          assert.equal(recoveredState.status, "idle");

          const checkResult = yield* updates.check("manual");
          yield* flushCallbacks;
          assert.isTrue(checkResult.checked);
          assert.equal((yield* updates.getState).availableVersion, "1.2.4-internal.20261208.2");
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    },
  );

  it.effect(
    "rejects Internal enrollment when relay response origin mismatches target origin",
    () => {
      const mockSafeStorage: ElectronSafeStorage.ElectronSafeStorage["Service"] = {
        isEncryptionAvailable: Effect.succeed(true),
        encryptString: (value) => Effect.succeed(Buffer.from(value, "utf8")),
        decryptString: (value) => Effect.succeed(Buffer.from(value).toString("utf8")),
        selectedStorageBackend: Effect.succeedNone,
      };
      const harness = makeHarness({
        initialSettings: {},
        safeStorage: mockSafeStorage,
        relayFetch: async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          return new Response(
            JSON.stringify({
              deviceId: body.deviceId,
              deviceToken: "evil-token",
              registeredAt: "2026-12-08T06:00:00.000Z",
              expiresAt: null,
              relayOrigin: "https://other.evil.example",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        },
      });

      return Effect.scoped(
        Effect.gen(function* () {
          const settings = yield* DesktopAppSettings.DesktopAppSettings;
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;

          const error = yield* updates
            .registerInternalDevice({
              relayUrl: "https://relay.cobyte.internal",
              enrollmentToken: "enroll-token-xyz",
            })
            .pipe(Effect.flip);
          assert.equal(error._tag, "DesktopInternalDeviceRegistrationError");
          assert.include(error.message, "mismatched relay origin");
          assert.isUndefined((yield* settings.get).internalDeviceToken);
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    },
  );

  it.effect(
    "revokes remotely best-effort on disconnect, clears credentials, and switches Internal back to Stable",
    () => {
      const revokeCalls: Array<{
        readonly url: string;
        readonly auth: string | null;
        readonly deviceId: unknown;
      }> = [];
      const mockSafeStorage: ElectronSafeStorage.ElectronSafeStorage["Service"] = {
        isEncryptionAvailable: Effect.succeed(true),
        encryptString: (value) => Effect.succeed(Buffer.from(`sealed:${value}`, "utf8")),
        decryptString: (value) => {
          const text = Buffer.from(value).toString("utf8");
          return Effect.succeed(text.startsWith("sealed:") ? text.slice(7) : text);
        },
        selectedStorageBackend: Effect.succeedNone,
      };
      const token = ElectronSafeStorage.encodeInternalDeviceTokenCiphertext(
        Buffer.from("sealed:device-bearer-999", "utf8"),
      );
      const harness = makeHarness({
        appVersion: "1.2.3",
        savedChannel: "internal",
        initialSettings: {
          internalDeviceId: "dev-123",
          internalDeviceToken: token,
          internalDeviceRegistration: {
            deviceId: "dev-123",
            registeredAt: "2026-12-08T06:00:00.000Z",
            relayOrigin: "https://relay.cobyte.internal",
          },
        },
        safeStorage: mockSafeStorage,
        relayFetch: async (url, init) => {
          const headers = new Headers(init?.headers);
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          revokeCalls.push({ url, auth: headers.get("Authorization"), deviceId: body.deviceId });
          throw new Error("relay offline");
        },
        checkForUpdates: Effect.sync(() => harness.emit("update-not-available")),
      });

      return Effect.scoped(
        Effect.gen(function* () {
          const settings = yield* DesktopAppSettings.DesktopAppSettings;
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;

          const cleared = yield* updates.clearInternalDeviceRegistration();
          assert.isFalse(cleared.registered);
          assert.isNull(cleared.registration);
          assert.equal(revokeCalls.length, 1);
          assert.equal(revokeCalls[0]?.url, "https://relay.cobyte.internal/v1/devices/revoke");
          assert.equal(revokeCalls[0]?.auth, "Bearer device-bearer-999");
          assert.equal(revokeCalls[0]?.deviceId, "dev-123");

          assert.isUndefined((yield* settings.get).internalDeviceToken);
          assert.equal((yield* settings.get).updateChannel, "stable");
          assert.equal((yield* updates.getState).channel, "stable");
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    },
  );

  it.effect(
    "retries applying the active channel during manual check after a startup channel-apply failure",
    () => {
      const token = ElectronSafeStorage.encodeInternalDeviceTokenCiphertext(
        Buffer.from("sealed:recovered-token", "utf8"),
      );
      const harness = makeHarness({
        appVersion: "1.2.4-internal.20261208.1",
        savedChannel: "internal",
        initialSettings: {},
        checkForUpdates: Effect.sync(() =>
          harness.emit("update-available", { version: "1.2.4-internal.20261208.2" }),
        ),
      });

      return Effect.scoped(
        Effect.gen(function* () {
          const settings = yield* DesktopAppSettings.DesktopAppSettings;
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;
          assert.isTrue((yield* updates.getState).unrecoverable);

          // Simulate credentials appearing in settings before manual retry.
          yield* settings.setInternalDeviceRegistration({
            token,
            metadata: {
              deviceId: "dev-retry",
              registeredAt: "2026-12-08T06:00:00.000Z",
              relayOrigin: "https://relay.cobyte.internal",
            },
          });

          const result = yield* updates.check("manual");
          yield* flushCallbacks;
          assert.isTrue(result.checked);
          const state = yield* updates.getState;
          assert.isUndefined(state.unrecoverable);
          assert.equal(state.availableVersion, "1.2.4-internal.20261208.2");
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    },
  );

  it.effect(
    "keeps JSON channel transient network and download errors retryable while marking registration and manifest errors unrecoverable",
    () => {
      let checkBehavior: "offer" | "network" | "registration" = "network";
      let downloadBehavior: "transient" | "manifest" = "transient";
      const harness = makeHarness({
        appVersion: "1.2.4-beta.20261208.1",
        savedChannel: "beta",
        checkForUpdates: Effect.suspend(() => {
          if (checkBehavior === "network") {
            return Effect.fail(
              new ElectronUpdater.ElectronUpdaterCheckForUpdatesError({
                channel: "beta",
                cause: new ElectronUpdater.ElectronUpdateFeedError({
                  reason: "network",
                  message: "Could not reach the desktop update feed.",
                }),
              }),
            );
          }
          if (checkBehavior === "registration") {
            return Effect.fail(
              new ElectronUpdater.ElectronUpdaterCheckForUpdatesError({
                channel: "beta",
                cause: new ElectronUpdater.ElectronUpdateFeedError({
                  reason: "registration",
                  message: "Register this device again to access Internal updates.",
                }),
              }),
            );
          }
          harness.emit("update-available", { version: "1.2.4-beta.20261208.2" });
          return Effect.void;
        }),
        downloadUpdate: Effect.suspend(() =>
          downloadBehavior === "transient"
            ? Effect.fail(
                new ElectronUpdater.ElectronUpdaterDownloadUpdateError({
                  channel: "beta",
                  cause: new ElectronUpdater.ElectronUpdateFeedError({
                    reason: "download",
                    message: "Connection reset while downloading.",
                  }),
                }),
              )
            : Effect.fail(
                new ElectronUpdater.ElectronUpdaterDownloadUpdateError({
                  channel: "beta",
                  cause: new ElectronUpdater.ElectronUpdateFeedError({
                    reason: "manifest",
                    message: "The desktop update package failed SHA-256 verification.",
                  }),
                }),
              ),
        ),
      });

      return Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;

          // Transient network check failure must stay retryable and not set unrecoverable.
          yield* updates.check("poll");
          const netErr = yield* updates.getState;
          assert.equal(netErr.status, "error");
          assert.isTrue(netErr.canRetry);
          assert.isUndefined(netErr.unrecoverable);

          // Subsequent check succeeds and offers the update.
          checkBehavior = "offer";
          yield* updates.check("poll");
          yield* flushCallbacks;
          assert.equal((yield* updates.getState).availableVersion, "1.2.4-beta.20261208.2");

          // Transient download failure preserves availableVersion and stays retryable.
          const transientDownload = yield* updates.download;
          assert.isFalse(transientDownload.completed);
          assert.equal(transientDownload.state.status, "available");
          assert.equal(transientDownload.state.availableVersion, "1.2.4-beta.20261208.2");
          assert.equal(transientDownload.state.errorContext, "download");
          assert.isTrue(transientDownload.state.canRetry);
          assert.isUndefined(transientDownload.state.unrecoverable);

          // SHA-256 / manifest failure on download becomes unrecoverable.
          downloadBehavior = "manifest";
          const corruptDownload = yield* updates.download;
          assert.isFalse(corruptDownload.completed);
          assert.equal(corruptDownload.state.status, "error");
          assert.isTrue(corruptDownload.state.unrecoverable);

          // Registration error on check becomes unrecoverable.
          checkBehavior = "registration";
          yield* updates.check("manual");
          const regErr = yield* updates.getState;
          assert.equal(regErr.status, "error");
          assert.isTrue(regErr.unrecoverable);
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    },
  );

  it.effect(
    "hydrates persisted updateReleaseFloor across restarts without false trackMismatch and clears it once caught up",
    () => {
      const restartedMidSwitch = makeHarness({
        appVersion: "1.2.3",
        savedChannel: "beta",
        savedReleaseFloor: "1.2.4-beta.20261208.1",
        checkForUpdates: Effect.sync(() => harnessOffer("1.2.4-beta.20261208.2")),
      });
      const harnessOffer = (version: string) =>
        restartedMidSwitch.emit("update-available", { version });

      const caughtUp = makeHarness({
        appVersion: "1.2.4-beta.20261208.2",
        savedChannel: "beta",
        savedReleaseFloor: "1.2.4-beta.20261208.1",
      });

      return Effect.gen(function* () {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;
            yield* updates.check("startup");
            yield* flushCallbacks;
            const state = yield* updates.getState;
            assert.isUndefined(state.trackMismatch);
            assert.equal(state.status, "available");
            assert.equal(state.availableVersion, "1.2.4-beta.20261208.2");
          }),
        ).pipe(Effect.provide(Layer.merge(TestClock.layer(), restartedMidSwitch.layer)));

        yield* Effect.scoped(
          Effect.gen(function* () {
            const settings = yield* DesktopAppSettings.DesktopAppSettings;
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;
            assert.isUndefined((yield* settings.get).updateReleaseFloor);
          }),
        ).pipe(Effect.provide(Layer.merge(TestClock.layer(), caughtUp.layer)));
      });
    },
  );

  it.effect(
    "parses JSON manifest databaseMigration compatibility and surfaces inline releaseNotes",
    () => {
      const token = ElectronSafeStorage.encodeInternalDeviceTokenCiphertext(
        Buffer.from("sealed:token", "utf8"),
      );
      const harness = makeHarness({
        appVersion: "1.2.4-internal.20261208.1",
        savedChannel: "internal",
        platform: "win32",
        localDatabaseMigration: 80,
        initialSettings: {
          internalDeviceToken: token,
          internalDeviceRegistration: {
            deviceId: "dev-manifest",
            registeredAt: "2026-12-08T06:00:00.000Z",
            relayOrigin: "https://relay.cobyte.internal",
          },
        },
      });

      return Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;

          const jsonFeed = harness
            .feedUrls()
            .find(
              (
                feed,
              ): feed is Extract<
                ElectronUpdater.ElectronUpdaterFeedUrl,
                { provider: "cobyte-json" }
              > =>
                typeof feed === "object" &&
                feed !== null &&
                "provider" in feed &&
                feed.provider === "cobyte-json",
            );
          assert.isDefined(jsonFeed);

          const baseManifest = {
            channel: "internal",
            sourceBranch: "develop",
            version: "1.2.4-internal.20261208.2",
            buildTimestamp: "2026-12-08T06:00:00.000Z",
            channelVisibility: "protected",
            artifacts: [
              {
                platform: "win32",
                arch: "x64",
                url: "https://relay.cobyte.internal/artifacts/CoByte-1.2.4-internal.20261208.2-x64.exe",
                sha256: "a".repeat(64),
                sha512: "b".repeat(128),
              },
            ],
          };

          // Older DB migration floor is rejected to protect local SQLite schema.
          assert.throws(
            () => jsonFeed.parse({ ...baseManifest, databaseMigration: 72 }),
            /older than this machine's database/,
          );

          // Semver downgrade omitting databaseMigration is blocked when local DB has migrations.
          assert.throws(
            () =>
              jsonFeed.parse({
                ...baseManifest,
                version: "1.2.3-internal.20261201.1",
              }),
            /does not declare its database schema version/,
          );

          // Semver downgrade with compatible databaseMigration is allowed.
          const compatibleDowngrade = jsonFeed.parse({
            ...baseManifest,
            version: "1.2.3-internal.20261201.1",
            databaseMigration: 80,
          });
          assert.equal(compatibleDowngrade.version, "1.2.3-internal.20261201.1");

          // Forward upgrade omitting databaseMigration remains allowed.
          const forwardWithoutMigration = jsonFeed.parse(baseManifest);
          assert.equal(forwardWithoutMigration.version, "1.2.4-internal.20261208.2");

          // Compatible DB migration passes and preserves inline releaseNotes into DesktopUpdateState.
          const parsedInfo = jsonFeed.parse({
            ...baseManifest,
            databaseMigration: 80,
            releaseNotes: "- Internal enrollment flow\n- Fixed retry handling",
          });
          assert.equal(
            parsedInfo.releaseNotes,
            "- Internal enrollment flow\n- Fixed retry handling",
          );

          harness.emit("update-available", parsedInfo);
          yield* flushCallbacks;
          const state = yield* updates.getState;
          assert.equal(state.availableVersion, "1.2.4-internal.20261208.2");
          assert.equal(state.releaseNotes.length, 1);
          assert.include(state.releaseNotes[0]?.items ?? [], "Internal enrollment flow");
          assert.include(state.releaseNotes[0]?.items ?? [], "Fixed retry handling");
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    },
  );

  it.effect(
    "switches an Internal-built generic app-update.yml to the GitHub Stable feed on channel switch and disconnect",
    () => {
      const token = ElectronSafeStorage.encodeInternalDeviceTokenCiphertext(
        Buffer.from("sealed:internal-token", "utf8"),
      );
      const internalAppUpdateYml = [
        "provider: generic",
        "channel: internal",
        "url: https://internal.example.com",
        'stableUpdateRepository: "kaku1210/CoByte"',
      ].join("\n");
      const mockSafeStorage: ElectronSafeStorage.ElectronSafeStorage["Service"] = {
        isEncryptionAvailable: Effect.succeed(true),
        encryptString: (value) => Effect.succeed(Buffer.from(`sealed:${value}`, "utf8")),
        decryptString: (value) => {
          const text = Buffer.from(value).toString("utf8");
          return Effect.succeed(text.startsWith("sealed:") ? text.slice(7) : text);
        },
        selectedStorageBackend: Effect.succeedNone,
      };

      const switchHarness = makeHarness({
        appVersion: "1.2.4-internal.20261208.1",
        savedChannel: "internal",
        appUpdateYml: internalAppUpdateYml,
        env: { COBYTE_DESKTOP_MOCK_UPDATES: "false" },
        initialSettings: {
          internalDeviceId: "dev-internal-1",
          internalDeviceToken: token,
          internalDeviceRegistration: {
            deviceId: "dev-internal-1",
            registeredAt: "2026-12-08T06:00:00.000Z",
            relayOrigin: "https://internal.example.com",
          },
        },
        checkForUpdates: Effect.sync(() =>
          switchHarness.emit("update-available", { version: "1.2.3" }),
        ),
      });

      const disconnectHarness = makeHarness({
        appVersion: "1.2.4-internal.20261208.1",
        savedChannel: "internal",
        appUpdateYml: internalAppUpdateYml,
        env: { COBYTE_DESKTOP_MOCK_UPDATES: "false" },
        safeStorage: mockSafeStorage,
        relayFetch: async () => new Response(null, { status: 204 }),
        initialSettings: {
          internalDeviceId: "dev-internal-2",
          internalDeviceToken: token,
          internalDeviceRegistration: {
            deviceId: "dev-internal-2",
            registeredAt: "2026-12-08T06:00:00.000Z",
            relayOrigin: "https://internal.example.com",
          },
        },
        checkForUpdates: Effect.sync(() => disconnectHarness.emit("update-not-available")),
      });

      const buildInfoFallbackHarness = makeHarness({
        appVersion: "1.2.4-internal.20261208.1",
        savedChannel: "internal",
        appUpdateYml: "provider: generic\nchannel: internal\nurl: https://internal.example.com\n",
        packageJson: JSON.stringify({
          cobyteBuildInfo: {
            artifactVersion: "1.2.4-internal.20261208.1",
            upstreamVersion: null,
            repository: "kaku1210/CoByte",
            sourceBranch: "develop",
            sourceRevision: "a".repeat(40),
            sourceDirty: false,
            builtAt: "2026-12-08T06:00:00.000Z",
            channel: "internal",
            platform: "win32",
            arch: "x64",
          },
        }),
        env: { COBYTE_DESKTOP_MOCK_UPDATES: "false" },
        initialSettings: {
          internalDeviceToken: token,
          internalDeviceRegistration: {
            deviceId: "dev-internal-3",
            registeredAt: "2026-12-08T06:00:00.000Z",
            relayOrigin: "https://internal.example.com",
          },
        },
        checkForUpdates: Effect.sync(() =>
          buildInfoFallbackHarness.emit("update-available", { version: "1.2.3" }),
        ),
      });

      const missingRepoHarness = makeHarness({
        appVersion: "1.2.4-internal.20261208.1",
        savedChannel: "internal",
        appUpdateYml: "provider: generic\nchannel: internal\nurl: https://internal.example.com\n",
        env: { COBYTE_DESKTOP_MOCK_UPDATES: "false" },
        initialSettings: {
          internalDeviceToken: token,
          internalDeviceRegistration: {
            deviceId: "dev-internal-4",
            registeredAt: "2026-12-08T06:00:00.000Z",
            relayOrigin: "https://internal.example.com",
          },
        },
      });

      return Effect.gen(function* () {
        // 1. Explicit switch from Internal -> Stable uses GitHub provider from stableUpdateRepository.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;
            const switched = yield* updates.setChannel("stable", { minimumVersion: "1.2.3" });
            assert.equal(switched.channel, "stable");
            assert.deepEqual(switchHarness.feedUrls().at(-1), {
              provider: "github",
              owner: "kaku1210",
              repo: "CoByte",
              channel: "latest",
            });
          }),
        ).pipe(Effect.provide(Layer.merge(TestClock.layer(), switchHarness.layer)));

        // 2. Disconnecting Internal auto-falls back to Stable and sets GitHub feed URL.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;
            yield* updates.clearInternalDeviceRegistration({ revokeRemote: true });
            assert.equal((yield* updates.getState).channel, "stable");
            assert.deepEqual(disconnectHarness.feedUrls().at(-1), {
              provider: "github",
              owner: "kaku1210",
              repo: "CoByte",
              channel: "latest",
            });
          }),
        ).pipe(Effect.provide(Layer.merge(TestClock.layer(), disconnectHarness.layer)));

        // 3. Falls back to cobyteBuildInfo.repository when stableUpdateRepository is absent.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;
            const switched = yield* updates.setChannel("stable", { minimumVersion: "1.2.3" });
            assert.equal(switched.channel, "stable");
            assert.deepEqual(buildInfoFallbackHarness.feedUrls().at(-1), {
              provider: "github",
              owner: "kaku1210",
              repo: "CoByte",
              channel: "latest",
            });
          }),
        ).pipe(Effect.provide(Layer.merge(TestClock.layer(), buildInfoFallbackHarness.layer)));

        // 4. Fails explicitly when no GitHub repo is configured for Stable instead of querying generic URL.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;
            const error = yield* updates
              .setChannel("stable", { minimumVersion: "1.2.3" })
              .pipe(Effect.flip);
            assert.equal(error._tag, "DesktopUpdateChannelSwitchError");
            assert.include(error.message, "no configured GitHub repository");
          }),
        ).pipe(Effect.provide(Layer.merge(TestClock.layer(), missingRepoHarness.layer)));
      });
    },
  );

  it.effect(
    "keeps DesktopUpdates retryable on mid-stream network read errors and unrecoverable on invalid JSON",
    () => {
      let checkError: ElectronUpdater.ElectronUpdateFeedError =
        new ElectronUpdater.ElectronUpdateFeedError({
          reason: "network",
          message: "Could not read the desktop update feed response.",
        });
      const harness = makeHarness({
        appVersion: "1.2.4-beta.20261208.1",
        savedChannel: "beta",
        checkForUpdates: Effect.failSync(
          () =>
            new ElectronUpdater.ElectronUpdaterCheckForUpdatesError({
              channel: "beta",
              cause: checkError,
            }),
        ),
      });

      return Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;

          yield* updates.check("manual");
          const networkState = yield* updates.getState;
          assert.equal(networkState.status, "error");
          assert.isTrue(networkState.canRetry);
          assert.isUndefined(networkState.unrecoverable);

          checkError = new ElectronUpdater.ElectronUpdateFeedError({
            reason: "manifest",
            message: "The desktop update feed returned invalid JSON.",
          });
          yield* updates.check("manual");
          const manifestState = yield* updates.getState;
          assert.equal(manifestState.status, "error");
          assert.isTrue(manifestState.unrecoverable);
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    },
  );

  it.effect(
    "enforces tri-state local SQLite migration compatibility across all five downgrade states",
    () => {
      const token = ElectronSafeStorage.encodeInternalDeviceTokenCiphertext(
        Buffer.from("sealed:tri-state-token", "utf8"),
      );
      const makeInternalFeedHarness = (
        localDatabaseMigration: DesktopUpdates.LocalDatabaseMigrationInspection,
      ) =>
        makeHarness({
          appVersion: "1.2.4-internal.20261208.1",
          savedChannel: "internal",
          platform: "win32",
          localDatabaseMigration,
          initialSettings: {
            internalDeviceToken: token,
            internalDeviceRegistration: {
              deviceId: "dev-tri-state",
              registeredAt: "2026-12-08T06:00:00.000Z",
              relayOrigin: "https://relay.cobyte.internal",
            },
          },
        });

      const downgradeManifest = {
        channel: "internal",
        sourceBranch: "develop",
        version: "1.2.3-internal.20261201.1",
        buildTimestamp: "2026-12-01T06:00:00.000Z",
        channelVisibility: "protected",
        artifacts: [
          {
            platform: "win32",
            arch: "x64",
            url: "https://relay.cobyte.internal/artifacts/CoByte-1.2.3-internal.20261201.1-x64.exe",
            sha256: "a".repeat(64),
            sha512: "b".repeat(128),
          },
        ],
      };

      const extractJsonFeed = (harness: ReturnType<typeof makeHarness>) => {
        const feed = harness
          .feedUrls()
          .find(
            (
              entry,
            ): entry is Extract<
              ElectronUpdater.ElectronUpdaterFeedUrl,
              { provider: "cobyte-json" }
            > =>
              typeof entry === "object" &&
              entry !== null &&
              "provider" in entry &&
              entry.provider === "cobyte-json",
          );
        assert.isDefined(feed);
        return feed;
      };

      return Effect.gen(function* () {
        // 1. Confirmed no DB file on disk -> downgrade allowed with or without databaseMigration.
        const absentHarness = makeInternalFeedHarness({ status: "absent" });
        yield* Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;
            const jsonFeed = extractJsonFeed(absentHarness);
            assert.equal(jsonFeed.parse(downgradeManifest).version, downgradeManifest.version);
            assert.equal(
              jsonFeed.parse({ ...downgradeManifest, databaseMigration: 10 }).version,
              downgradeManifest.version,
            );
          }),
        ).pipe(Effect.provide(Layer.merge(TestClock.layer(), absentHarness.layer)));

        // 2, 3, 4. Readable local DB with maxMigration 80: >=80 allowed, <80 blocked, missing blocked.
        const okHarness = makeInternalFeedHarness({ status: "ok", maxMigration: 80 });
        yield* Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;
            const jsonFeed = extractJsonFeed(okHarness);
            assert.equal(
              jsonFeed.parse({ ...downgradeManifest, databaseMigration: 80 }).version,
              downgradeManifest.version,
            );
            assert.throws(
              () => jsonFeed.parse({ ...downgradeManifest, databaseMigration: 72 }),
              /older than this machine's database/,
            );
            assert.throws(
              () => jsonFeed.parse(downgradeManifest),
              /does not declare its database schema version/,
            );
          }),
        ).pipe(Effect.provide(Layer.merge(TestClock.layer(), okHarness.layer)));

        // 4b. Readable local DB with 0 applied migrations still allows downgrade omitting databaseMigration.
        const zeroHarness = makeInternalFeedHarness({ status: "ok", maxMigration: 0 });
        yield* Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;
            const jsonFeed = extractJsonFeed(zeroHarness);
            assert.equal(jsonFeed.parse(downgradeManifest).version, downgradeManifest.version);
          }),
        ).pipe(Effect.provide(Layer.merge(TestClock.layer(), zeroHarness.layer)));

        // 5. Existing DB file unreadable/locked (status: "error") -> downgrade blocked with diagnostic reason.
        const errorHarness = makeInternalFeedHarness({
          status: "error",
          message: "Error [ERR_SQLITE_ERROR]: SQLITE_BUSY: database is locked",
        });
        yield* Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;
            const jsonFeed = extractJsonFeed(errorHarness);
            assert.throws(
              () => jsonFeed.parse({ ...downgradeManifest, databaseMigration: 999 }),
              /SQLITE_BUSY: database is locked/,
            );
            assert.throws(
              () => jsonFeed.parse(downgradeManifest),
              /SQLITE_BUSY: database is locked/,
            );
            // Forward upgrade remains allowed even if the read-only local check fails transiently.
            const upgrade = jsonFeed.parse({
              ...downgradeManifest,
              version: "1.2.4-internal.20261208.2",
              databaseMigration: 90,
            });
            assert.equal(upgrade.version, "1.2.4-internal.20261208.2");
          }),
        ).pipe(Effect.provide(Layer.merge(TestClock.layer(), errorHarness.layer)));
      });
    },
  );

  it.effect(
    "guards all Stable downgrade paths (disconnect, setChannel, persisted floor, and downloads) against incompatible local SQLite schemas",
    () => {
      const token = ElectronSafeStorage.encodeInternalDeviceTokenCiphertext(
        Buffer.from("sealed:internal-token", "utf8"),
      );
      const mockSafeStorage: ElectronSafeStorage.ElectronSafeStorage["Service"] = {
        isEncryptionAvailable: Effect.succeed(true),
        encryptString: (value) => Effect.succeed(Buffer.from(`sealed:${value}`, "utf8")),
        decryptString: (value) => {
          const text = Buffer.from(value).toString("utf8");
          return Effect.succeed(text.startsWith("sealed:") ? text.slice(7) : text);
        },
        selectedStorageBackend: Effect.succeedNone,
      };

      // 1. Disconnecting an Internal build falls back to Stable with releaseFloor = null and allowDowngrade = false.
      const disconnectHarness = makeHarness({
        appVersion: "1.2.4-internal.20261208.1",
        savedChannel: "internal",
        localDatabaseMigration: { status: "ok", maxMigration: 80 },
        safeStorage: mockSafeStorage,
        relayFetch: async () => new Response(null, { status: 204 }),
        initialSettings: {
          internalDeviceId: "dev-disconnect",
          internalDeviceToken: token,
          internalDeviceRegistration: {
            deviceId: "dev-disconnect",
            registeredAt: "2026-12-08T06:00:00.000Z",
            relayOrigin: "https://internal.example.com",
          },
        },
        checkForUpdates: Effect.sync(() =>
          disconnectHarness.emit("update-available", { version: "1.2.3" }),
        ),
      });

      // 2. Restarting with a legacy persisted "0.0.0" Stable floor clears it and never enables allowDowngrade.
      const legacyFloorHarness = makeHarness({
        appVersion: "1.2.4-internal.20261208.1",
        savedChannel: "stable",
        savedReleaseFloor: "0.0.0",
        localDatabaseMigration: { status: "ok", maxMigration: 80 },
        checkForUpdates: Effect.sync(() =>
          legacyFloorHarness.emit("update-available", { version: "1.2.3" }),
        ),
      });

      // 3. Persisted Stable release floor across restart still enforces central DB compatibility gate.
      let persistedCandidate: { readonly version: string; readonly databaseMigration?: number } = {
        version: "1.2.3",
      };
      const persistedFloorHarness = makeHarness({
        appVersion: "1.2.4-beta.20261208.1",
        savedChannel: "stable",
        savedReleaseFloor: "1.2.3",
        localDatabaseMigration: { status: "ok", maxMigration: 80 },
        checkForUpdates: Effect.sync(() =>
          persistedFloorHarness.emit("update-available", persistedCandidate),
        ),
      });

      // 4. Unreadable/locked local DB blocks Stable downgrade even when Stable declares databaseMigration.
      const lockedDbStableHarness = makeHarness({
        appVersion: "1.2.4-beta.20261208.1",
        savedChannel: "beta",
        localDatabaseMigration: { status: "error", message: "SQLITE_BUSY: database is locked" },
        stableReleaseDatabaseMigration: () => 90,
        checkForUpdates: Effect.sync(() =>
          lockedDbStableHarness.emit("update-available", { version: "1.2.3" }),
        ),
      });

      // 5. Compatible Stable downgrade with verified databaseMigration via resolver succeeds.
      const compatibleStableHarness = makeHarness({
        appVersion: "1.2.4-beta.20261208.1",
        savedChannel: "beta",
        localDatabaseMigration: { status: "ok", maxMigration: 80 },
        stableReleaseDatabaseMigration: (version) => (version === "1.2.3" ? 80 : undefined),
        checkForUpdates: Effect.sync(() =>
          compatibleStableHarness.emit("update-available", { version: "1.2.3" }),
        ),
      });

      return Effect.gen(function* () {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const settings = yield* DesktopAppSettings.DesktopAppSettings;
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;

            // Blind "0.0.0" Stable switch is rejected outright.
            const rejectedZero = yield* updates
              .setChannel("stable", { minimumVersion: "0.0.0" })
              .pipe(Effect.flip);
            assert.equal(rejectedZero._tag, "DesktopUpdateChannelSwitchError");

            // Disconnect auto-falls back to Stable with current-version non-downgrade floor and allowDowngrade = false.
            yield* updates.clearInternalDeviceRegistration({ revokeRemote: true });
            const afterDisconnectSettings = yield* settings.get;
            assert.equal(afterDisconnectSettings.updateChannel, "stable");
            assert.equal(afterDisconnectSettings.updateReleaseFloor, "1.2.4-internal.20261208.1");

            yield* updates.check("manual");
            yield* flushCallbacks;
            assert.deepEqual(disconnectHarness.checkAllowedDowngrade, [false]);
            assert.isNull((yield* updates.getState).availableVersion);
          }),
        ).pipe(Effect.provide(Layer.merge(TestClock.layer(), disconnectHarness.layer)));

        yield* Effect.scoped(
          Effect.gen(function* () {
            const settings = yield* DesktopAppSettings.DesktopAppSettings;
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;
            assert.isUndefined((yield* settings.get).updateReleaseFloor);
            yield* updates.check("startup");
            yield* flushCallbacks;
            assert.deepEqual(legacyFloorHarness.checkAllowedDowngrade, [false]);
            assert.isNull((yield* updates.getState).availableVersion);
          }),
        ).pipe(Effect.provide(Layer.merge(TestClock.layer(), legacyFloorHarness.layer)));

        yield* Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;

            // Missing databaseMigration on Stable downgrade -> blocked!
            yield* updates.check("startup");
            yield* flushCallbacks;
            const missingMigrationState = yield* updates.getState;
            assert.equal(missingMigrationState.status, "error");
            assert.isNull(missingMigrationState.availableVersion);
            assert.include(
              missingMigrationState.message ?? "",
              "does not declare its database schema version",
            );
            assert.isFalse((yield* updates.download).accepted);

            // Older databaseMigration on Stable downgrade -> blocked!
            persistedCandidate = { version: "1.2.3", databaseMigration: 72 };
            yield* updates.check("manual");
            yield* flushCallbacks;
            const olderMigrationState = yield* updates.getState;
            assert.equal(olderMigrationState.status, "error");
            assert.isNull(olderMigrationState.availableVersion);
            assert.include(olderMigrationState.message ?? "", "older than this machine's database");

            // Incompatible update-downloaded event on Stable downgrade is also blocked.
            persistedFloorHarness.emit("update-downloaded", {
              version: "1.2.3",
              databaseMigration: 72,
            });
            yield* flushCallbacks;
            const blockedDownloadState = yield* updates.getState;
            assert.equal(blockedDownloadState.status, "error");
            assert.isNull(blockedDownloadState.downloadedVersion);
            assert.isFalse((yield* updates.install).accepted);

            // Compatible databaseMigration on Stable downgrade -> offered!
            persistedCandidate = { version: "1.2.3", databaseMigration: 80 };
            yield* updates.check("manual");
            yield* flushCallbacks;
            const compatibleState = yield* updates.getState;
            assert.equal(compatibleState.status, "available");
            assert.equal(compatibleState.availableVersion, "1.2.3");
          }),
        ).pipe(Effect.provide(Layer.merge(TestClock.layer(), persistedFloorHarness.layer)));

        yield* Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;
            const error = yield* updates
              .setChannel("stable", { minimumVersion: "1.2.3" })
              .pipe(Effect.flip);
            assert.equal(error._tag, "DesktopUpdateChannelSwitchError");
            assert.include(error.message, "SQLITE_BUSY: database is locked");
            assert.equal((yield* updates.getState).channel, "beta");
          }),
        ).pipe(Effect.provide(Layer.merge(TestClock.layer(), lockedDbStableHarness.layer)));

        yield* Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;
            const switched = yield* updates.setChannel("stable", { minimumVersion: "1.2.3" });
            assert.equal(switched.channel, "stable");
            assert.equal(switched.status, "available");
            assert.equal(switched.availableVersion, "1.2.3");
          }),
        ).pipe(Effect.provide(Layer.merge(TestClock.layer(), compatibleStableHarness.layer)));
      });
    },
  );

  it.effect(
    "enforces native Windows and WSL SQLite migration compatibility across check, download, install, and restart",
    () => {
      const wslDistro = "Ubuntu";
      const expectedWslDbPath = DesktopUpdates.buildWslStateDatabaseUncPath(
        wslDistro,
        "/home/dev/.cobyte",
        "userdata",
      );
      const wslEnvStub = {
        isAvailable: true,
        distros: [{ name: wslDistro, isDefault: true, version: 2 as const }],
        probeRuntime: () => ({ ok: true as const, resolvedPath: "/usr/bin", cobyteHome: null }),
        getUserHome: () => Option.some("/home/dev"),
      };

      const makeWslHarness = (input: {
        readonly wslOnly: boolean;
        readonly savedChannel: DesktopAppSettings.DesktopSettings["updateChannel"];
        readonly savedReleaseFloor?: string;
        readonly inspectNative: () => DesktopUpdates.LocalDatabaseMigrationInspection;
        readonly inspectWsl: () => DesktopUpdates.LocalDatabaseMigrationInspection;
        readonly candidate: () => { readonly version: string; readonly databaseMigration?: number };
        readonly onDownload?: (harness: ReturnType<typeof makeHarness>) => void;
      }) => {
        const seenPaths: string[] = [];
        const harness: ReturnType<typeof makeHarness> = makeHarness({
          appVersion: "1.2.4-beta.20261208.1",
          platform: "win32",
          savedChannel: input.savedChannel,
          ...(input.savedReleaseFloor === undefined
            ? {}
            : { savedReleaseFloor: input.savedReleaseFloor }),
          initialSettings: {
            wslBackendEnabled: true,
            wslOnly: input.wslOnly,
            wslDistro,
          },
          wslEnvironment: wslEnvStub,
          localDatabaseMigration: (databasePath) => {
            seenPaths.push(databasePath);
            return databasePath === expectedWslDbPath ? input.inspectWsl() : input.inspectNative();
          },
          checkForUpdates: Effect.sync(() => harness.emit("update-available", input.candidate())),
          downloadUpdate: Effect.sync(() => {
            if (input.onDownload) {
              input.onDownload(harness);
            } else {
              harness.emit("update-downloaded", input.candidate());
            }
          }),
        });
        return { harness, seenPaths };
      };

      return Effect.gen(function* () {
        // (a) WSL-only mode: native Windows DB absent; WSL DB schema dictates compatibility.
        let wslOnlyDb: DesktopUpdates.LocalDatabaseMigrationInspection = {
          status: "ok",
          maxMigration: 90,
        };
        let wslOnlyCandidate: { readonly version: string; readonly databaseMigration?: number } = {
          version: "1.2.3",
          databaseMigration: 80,
        };
        const wslOnlyHigher = makeWslHarness({
          wslOnly: true,
          savedChannel: "stable",
          savedReleaseFloor: "1.2.3",
          inspectNative: () => ({ status: "absent" }),
          inspectWsl: () => wslOnlyDb,
          candidate: () => wslOnlyCandidate,
        });
        yield* Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;

            // WSL DB (90) > target (80) -> downgrade blocked even though Windows DB is absent.
            yield* updates.check("startup");
            yield* flushCallbacks;
            assert.include(wslOnlyHigher.seenPaths, expectedWslDbPath);
            assert.equal((yield* updates.getState).status, "error");
            assert.include(
              (yield* updates.getState).message ?? "",
              "older than this machine's database (90)",
            );
            assert.isFalse((yield* updates.download).accepted);

            // WSL DB locked/unreadable -> downgrade blocked regardless of target migration.
            wslOnlyDb = { status: "error", message: "SQLITE_BUSY: wsl database locked" };
            wslOnlyCandidate = { version: "1.2.3", databaseMigration: 999 };
            yield* updates.check("manual");
            yield* flushCallbacks;
            assert.equal((yield* updates.getState).status, "error");
            assert.include(
              (yield* updates.getState).message ?? "",
              "SQLITE_BUSY: wsl database locked",
            );
            assert.isFalse((yield* updates.download).accepted);

            // WSL DB compatible (80 <= 80) -> allowed across check, download, and install.
            wslOnlyDb = { status: "ok", maxMigration: 80 };
            wslOnlyCandidate = { version: "1.2.3", databaseMigration: 80 };
            yield* updates.check("manual");
            yield* flushCallbacks;
            assert.equal((yield* updates.getState).status, "available");
            assert.equal((yield* updates.getState).availableVersion, "1.2.3");
            const downloaded = yield* updates.download;
            yield* flushCallbacks;
            assert.isTrue(downloaded.completed);
            assert.equal((yield* updates.getState).downloadedVersion, "1.2.3");
            const installed = yield* updates.install;
            assert.isTrue(installed.accepted);
            assert.equal(wslOnlyHigher.harness.quitAndInstalls(), 1);
          }),
        ).pipe(Effect.provide(Layer.merge(TestClock.layer(), wslOnlyHigher.harness.layer)));

        // Simulated restart in WSL-only mode preserves the same compatibility enforcement.
        const wslOnlyRestart = makeWslHarness({
          wslOnly: true,
          savedChannel: "stable",
          savedReleaseFloor: "1.2.3",
          inspectNative: () => ({ status: "absent" }),
          inspectWsl: () => ({ status: "ok", maxMigration: 80 }),
          candidate: () => ({ version: "1.2.3", databaseMigration: 80 }),
        });
        yield* Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;
            yield* updates.check("startup");
            yield* flushCallbacks;
            assert.equal((yield* updates.getState).availableVersion, "1.2.3");
            const downloaded = yield* updates.download;
            yield* flushCallbacks;
            assert.isTrue(downloaded.completed);
            assert.isTrue((yield* updates.install).accepted);
          }),
        ).pipe(Effect.provide(Layer.merge(TestClock.layer(), wslOnlyRestart.harness.layer)));

        // (b) Windows + WSL dual mode: native DB compatible (70), WSL DB higher (90) or unreadable -> blocked.
        let dualWslDb: DesktopUpdates.LocalDatabaseMigrationInspection = {
          status: "ok",
          maxMigration: 90,
        };
        const dualMode = makeWslHarness({
          wslOnly: false,
          savedChannel: "stable",
          savedReleaseFloor: "1.2.3",
          inspectNative: () => ({ status: "ok", maxMigration: 70 }),
          inspectWsl: () => dualWslDb,
          candidate: () => ({ version: "1.2.3", databaseMigration: 80 }),
        });
        yield* Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;

            // Native (70) <= 80, but WSL (90) > 80 -> rejected!
            yield* updates.check("startup");
            yield* flushCallbacks;
            assert.equal((yield* updates.getState).status, "error");
            assert.include(
              (yield* updates.getState).message ?? "",
              "older than this machine's database (90)",
            );

            // Native (70) ok, WSL unreadable -> rejected!
            dualWslDb = { status: "error", message: "EACCES: wsl db unreadable" };
            yield* updates.check("manual");
            yield* flushCallbacks;
            assert.equal((yield* updates.getState).status, "error");
            assert.include((yield* updates.getState).message ?? "", "EACCES: wsl db unreadable");

            // Both native (70) and WSL (80) <= 80 -> check & download succeed.
            dualWslDb = { status: "ok", maxMigration: 80 };
            yield* updates.check("manual");
            yield* flushCallbacks;
            assert.equal((yield* updates.getState).status, "available");
            const downloaded = yield* updates.download;
            yield* flushCallbacks;
            assert.isTrue(downloaded.completed);
            assert.equal((yield* updates.getState).downloadedVersion, "1.2.3");

            // If WSL DB migrates to 95 after download, install blocks instead of quitting!
            dualWslDb = { status: "ok", maxMigration: 95 };
            const blockedInstall = yield* updates.install;
            assert.isFalse(blockedInstall.accepted);
            assert.equal(dualMode.harness.quitAndInstalls(), 0);
            assert.equal((yield* updates.getState).status, "error");
            assert.include(
              (yield* updates.getState).message ?? "",
              "older than this machine's database (95)",
            );
          }),
        ).pipe(Effect.provide(Layer.merge(TestClock.layer(), dualMode.harness.layer)));

        // Simulated restart in Windows + WSL dual mode when both DBs are compatible -> allowed.
        const dualModeRestart = makeWslHarness({
          wslOnly: false,
          savedChannel: "stable",
          savedReleaseFloor: "1.2.3",
          inspectNative: () => ({ status: "ok", maxMigration: 70 }),
          inspectWsl: () => ({ status: "ok", maxMigration: 80 }),
          candidate: () => ({ version: "1.2.3", databaseMigration: 80 }),
        });
        yield* Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;
            yield* updates.check("startup");
            yield* flushCallbacks;
            assert.equal((yield* updates.getState).availableVersion, "1.2.3");
            assert.isTrue((yield* updates.download).completed);
            yield* flushCallbacks;
            assert.isTrue((yield* updates.install).accepted);
            assert.equal(dualModeRestart.harness.quitAndInstalls(), 1);
          }),
        ).pipe(Effect.provide(Layer.merge(TestClock.layer(), dualModeRestart.harness.layer)));
      });
    },
  );

  it.effect(
    "reads databaseMigration directly from electron-updater parsed latest.yml with the default production resolver",
    () => {
      const renderLatestYml = (databaseMigration?: number) =>
        [
          "version: '1.2.3'",
          "files:",
          "  - url: CoByte-1.2.3-x64.exe",
          "    sha512: test-sha512-x64",
          "    size: 12345",
          "  - url: CoByte-1.2.3-arm64.exe",
          "    sha512: test-sha512-arm64",
          "    size: 12346",
          ...(databaseMigration === undefined ? [] : [`databaseMigration: ${databaseMigration}`]),
          "releaseDate: '2026-12-01T00:00:00.000Z'",
          "",
        ].join("\n");

      const parseLatestYml = (databaseMigration?: number) =>
        parseUpdateInfo(
          renderLatestYml(databaseMigration),
          "latest.yml",
          new URL("https://github.com/kaku1210/CoByte/releases/latest/download/latest.yml"),
        );

      let activeUpdateInfo = parseLatestYml(80);
      let activeDb: DesktopUpdates.LocalDatabaseMigrationInspection = {
        status: "ok",
        maxMigration: 80,
      };
      // Notice: NO stableReleaseDatabaseMigration override is provided (default production resolver).
      const harness = makeHarness({
        appVersion: "1.2.4-beta.20261208.1",
        savedChannel: "stable",
        savedReleaseFloor: "1.2.3",
        localDatabaseMigration: () => activeDb,
        checkForUpdates: Effect.sync(() => harness.emit("update-available", activeUpdateInfo)),
        downloadUpdate: Effect.sync(() => harness.emit("update-downloaded", activeUpdateInfo)),
      });

      return Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;

          // 1. Missing databaseMigration in latest.yml -> blocked!
          activeUpdateInfo = parseLatestYml(undefined);
          yield* updates.check("startup");
          yield* flushCallbacks;
          assert.equal((yield* updates.getState).status, "error");
          assert.include(
            (yield* updates.getState).message ?? "",
            "does not declare its database schema version",
          );

          // 2. Lower databaseMigration (72 < 80) in latest.yml -> blocked!
          activeUpdateInfo = parseLatestYml(72);
          yield* updates.check("manual");
          yield* flushCallbacks;
          assert.equal((yield* updates.getState).status, "error");
          assert.include(
            (yield* updates.getState).message ?? "",
            "older than this machine's database (80)",
          );

          // 3. Unreadable DB blocks even when latest.yml declares compatible databaseMigration.
          activeUpdateInfo = parseLatestYml(80);
          activeDb = { status: "error", message: "SQLITE_CORRUPT: unreadable database" };
          yield* updates.check("manual");
          yield* flushCallbacks;
          assert.equal((yield* updates.getState).status, "error");
          assert.include((yield* updates.getState).message ?? "", "SQLITE_CORRUPT");

          // 4. Compatible databaseMigration (80 >= 80) parsed from latest.yml downloads & installs!
          activeDb = { status: "ok", maxMigration: 80 };
          yield* updates.check("manual");
          yield* flushCallbacks;
          assert.equal((yield* updates.getState).status, "available");
          assert.equal((yield* updates.getState).availableVersion, "1.2.3");
          assert.isTrue((yield* updates.download).completed);
          yield* flushCallbacks;
          assert.equal((yield* updates.getState).downloadedVersion, "1.2.3");
          assert.isTrue((yield* updates.install).accepted);
          assert.equal(harness.quitAndInstalls(), 1);
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    },
  );

  it.effect(
    "allows non-downgrade Stable candidates immediately and after restart when disconnecting an Internal build",
    () => {
      const token = ElectronSafeStorage.encodeInternalDeviceTokenCiphertext(
        Buffer.from("sealed:r3-3-internal-token", "utf8"),
      );
      const mockSafeStorage: ElectronSafeStorage.ElectronSafeStorage["Service"] = {
        isEncryptionAvailable: Effect.succeed(true),
        encryptString: (value) => Effect.succeed(Buffer.from(`sealed:${value}`, "utf8")),
        decryptString: (value) => {
          const text = Buffer.from(value).toString("utf8");
          return Effect.succeed(text.startsWith("sealed:") ? text.slice(7) : text);
        },
        selectedStorageBackend: Effect.succeedNone,
      };
      const internalVersion = "0.1.0-internal.20261208.1";

      const makeSessionHarness = (input: {
        readonly savedChannel: DesktopAppSettings.DesktopSettings["updateChannel"];
        readonly savedReleaseFloor?: string;
        readonly candidate: () => { readonly version: string; readonly databaseMigration?: number };
      }) => {
        const harness: ReturnType<typeof makeHarness> = makeHarness({
          appVersion: internalVersion,
          savedChannel: input.savedChannel,
          ...(input.savedReleaseFloor === undefined
            ? {}
            : { savedReleaseFloor: input.savedReleaseFloor }),
          appUpdateYml: [
            "provider: generic",
            "channel: internal",
            "url: https://internal.example.com",
            "stableUpdateRepository: kaku1210/CoByte",
          ].join("\n"),
          env: { COBYTE_DESKTOP_MOCK_UPDATES: "false" },
          safeStorage: mockSafeStorage,
          relayFetch: async () => new Response(null, { status: 204 }),
          localDatabaseMigration: { status: "ok", maxMigration: 80 },
          initialSettings:
            input.savedChannel === "internal"
              ? {
                  internalDeviceId: "dev-r3-3",
                  internalDeviceToken: token,
                  internalDeviceRegistration: {
                    deviceId: "dev-r3-3",
                    registeredAt: "2026-12-08T06:00:00.000Z",
                    relayOrigin: "https://internal.example.com",
                  },
                }
              : {},
          checkForUpdates: Effect.sync(() => harness.emit("update-available", input.candidate())),
          downloadUpdate: Effect.sync(() => harness.emit("update-downloaded", input.candidate())),
        });
        return harness;
      };

      return Effect.gen(function* () {
        // Phase 1: Current session right after clearInternalDeviceRegistration().
        let candidate: { readonly version: string; readonly databaseMigration?: number } = {
          version: "0.0.9",
          databaseMigration: 80,
        };
        const currentSession = makeSessionHarness({
          savedChannel: "internal",
          candidate: () => candidate,
        });
        let persistedFloor: string | undefined;

        yield* Effect.scoped(
          Effect.gen(function* () {
            const settings = yield* DesktopAppSettings.DesktopAppSettings;
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;

            yield* updates.clearInternalDeviceRegistration({ revokeRemote: true });
            const saved = yield* settings.get;
            assert.equal(saved.updateChannel, "stable");
            assert.equal(saved.updateReleaseFloor, internalVersion);
            persistedFloor = saved.updateReleaseFloor;

            // Older Stable 0.0.9 without a verified downgrade floor -> rejected!
            yield* updates.check("manual");
            yield* flushCallbacks;
            assert.deepEqual(currentSession.checkAllowedDowngrade, [false]);
            assert.isNull((yield* updates.getState).availableVersion);
            assert.isFalse((yield* updates.download).accepted);
            assert.isFalse((yield* updates.install).accepted);

            // Same-base Stable 0.1.0 (> 0.1.0-internal.20261208.1 in semver) -> accepted, downloadable, installable!
            candidate = { version: "0.1.0", databaseMigration: 80 };
            yield* updates.check("manual");
            yield* flushCallbacks;
            assert.equal((yield* updates.getState).status, "available");
            assert.equal((yield* updates.getState).availableVersion, "0.1.0");
            assert.isTrue((yield* updates.download).completed);
            yield* flushCallbacks;
            assert.equal((yield* updates.getState).downloadedVersion, "0.1.0");
            assert.isTrue((yield* updates.install).accepted);
            assert.equal(currentSession.quitAndInstalls(), 1);
            assert.isTrue(currentSession.checkAllowedDowngrade.every((allowed) => !allowed));
          }),
        ).pipe(Effect.provide(Layer.merge(TestClock.layer(), currentSession.layer)));

        // Phase 2: Simulated restart with persisted settings (updateChannel: "stable", updateReleaseFloor: internalVersion).
        let restartCandidate: { readonly version: string; readonly databaseMigration?: number } = {
          version: "0.0.9",
          databaseMigration: 80,
        };
        const restartedSession = makeSessionHarness({
          savedChannel: "stable",
          ...(persistedFloor === undefined ? {} : { savedReleaseFloor: persistedFloor }),
          candidate: () => restartCandidate,
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;

            // Older Stable 0.0.9 remains rejected after restart.
            yield* updates.check("startup");
            yield* flushCallbacks;
            assert.isNull((yield* updates.getState).availableVersion);
            assert.deepEqual(restartedSession.checkAllowedDowngrade, [false]);

            // Same-base Stable 0.1.0 is accepted after restart.
            restartCandidate = { version: "0.1.0", databaseMigration: 80 };
            yield* updates.check("manual");
            yield* flushCallbacks;
            assert.equal((yield* updates.getState).availableVersion, "0.1.0");

            // Newer Stable 0.2.0 is accepted, downloadable, and installable after restart.
            restartCandidate = { version: "0.2.0", databaseMigration: 85 };
            yield* updates.check("manual");
            yield* flushCallbacks;
            assert.equal((yield* updates.getState).availableVersion, "0.2.0");
            assert.isTrue((yield* updates.download).completed);
            yield* flushCallbacks;
            assert.equal((yield* updates.getState).downloadedVersion, "0.2.0");
            assert.isTrue((yield* updates.install).accepted);
            assert.equal(restartedSession.quitAndInstalls(), 1);
            assert.isTrue(restartedSession.checkAllowedDowngrade.every((allowed) => !allowed));
          }),
        ).pipe(Effect.provide(Layer.merge(TestClock.layer(), restartedSession.layer)));
      });
    },
  );

  it.effect(
    "waits for delayed async WSL probes during setChannel/download and discards stale-epoch events after channel switches",
    () =>
      Effect.gen(function* () {
        const wslDistro = "Ubuntu";
        const expectedWslDbPath = DesktopUpdates.buildWslStateDatabaseUncPath(
          wslDistro,
          "/home/dev/.cobyte",
          "userdata",
        );

        // (a) setChannel waits for a delayed WSL probe resolving AFTER checkForUpdates resolves and does not roll back.
        let switchCheckTriggered = false;
        const switchProbeStarted = yield* Deferred.make<void>();
        const switchProbeRelease = yield* Deferred.make<void>();
        const switchHarness = makeHarness({
          appVersion: "1.2.4-beta.20261208.1",
          platform: "win32",
          savedChannel: "beta",
          initialSettings: { wslBackendEnabled: true, wslDistro },
          wslEnvironment: {
            isAvailable: true,
            probeDistros: Effect.suspend(() =>
              switchCheckTriggered
                ? Deferred.succeed(switchProbeStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(switchProbeRelease)),
                    Effect.as([{ name: wslDistro, isDefault: true, version: 2 as const }]),
                  )
                : Effect.succeed([{ name: wslDistro, isDefault: true, version: 2 as const }]),
            ),
            probeRuntime: () => ({ ok: true as const, resolvedPath: "/usr/bin", cobyteHome: null }),
            getUserHome: () => Option.some("/home/dev"),
          },
          localDatabaseMigration: (databasePath) =>
            databasePath === expectedWslDbPath
              ? { status: "ok", maxMigration: 80 }
              : { status: "ok", maxMigration: 70 },
          checkForUpdates: Effect.sync(() => {
            switchCheckTriggered = true;
            switchHarness.emit("update-available", { version: "1.2.3", databaseMigration: 80 });
          }),
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;

            const switchFiber = yield* updates
              .setChannel("stable", { minimumVersion: "1.2.3" })
              .pipe(Effect.forkScoped);
            yield* Deferred.await(switchProbeStarted);
            // checkForUpdates already resolved synchronously, while WSL probe is still pending.
            yield* Deferred.succeed(switchProbeRelease, undefined);
            const switched = yield* Fiber.join(switchFiber);

            assert.equal(switched.channel, "stable");
            assert.equal(switched.status, "available");
            assert.equal(switched.availableVersion, "1.2.3");
          }),
        ).pipe(Effect.provide(Layer.merge(TestClock.layer(), switchHarness.layer)));

        // (b) downloadUpdate waits for a delayed WSL probe on update-downloaded and never reports completed: true when blocked.
        let downloadPhase = false;
        let wslMigration = 80;
        const downloadProbeStarted = yield* Deferred.make<void>();
        const downloadProbeRelease = yield* Deferred.make<void>();
        const downloadHarness = makeHarness({
          appVersion: "1.2.4-beta.20261208.1",
          platform: "win32",
          savedChannel: "stable",
          savedReleaseFloor: "1.2.3",
          initialSettings: { wslBackendEnabled: true, wslDistro },
          wslEnvironment: {
            isAvailable: true,
            probeDistros: Effect.suspend(() =>
              downloadPhase
                ? Deferred.succeed(downloadProbeStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(downloadProbeRelease)),
                    Effect.as([{ name: wslDistro, isDefault: true, version: 2 as const }]),
                  )
                : Effect.succeed([{ name: wslDistro, isDefault: true, version: 2 as const }]),
            ),
            probeRuntime: () => ({ ok: true as const, resolvedPath: "/usr/bin", cobyteHome: null }),
            getUserHome: () => Option.some("/home/dev"),
          },
          localDatabaseMigration: (databasePath) =>
            databasePath === expectedWslDbPath
              ? { status: "ok", maxMigration: wslMigration }
              : { status: "ok", maxMigration: 70 },
          checkForUpdates: Effect.sync(() =>
            downloadHarness.emit("update-available", { version: "1.2.3", databaseMigration: 80 }),
          ),
          downloadUpdate: Effect.sync(() => {
            downloadPhase = true;
            wslMigration = 95;
            downloadHarness.emit("update-downloaded", { version: "1.2.3", databaseMigration: 80 });
          }),
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;
            yield* updates.check("startup");
            assert.equal((yield* updates.getState).status, "available");

            const downloadFiber = yield* updates.download.pipe(Effect.forkScoped);
            yield* Deferred.await(downloadProbeStarted);
            yield* Deferred.succeed(downloadProbeRelease, undefined);
            const downloadResult = yield* Fiber.join(downloadFiber);

            assert.isTrue(downloadResult.accepted);
            assert.isFalse(downloadResult.completed);
            assert.equal(downloadResult.state.status, "error");
            assert.isNull(downloadResult.state.downloadedVersion);
            assert.include(
              downloadResult.state.message ?? "",
              "older than this machine's database (95)",
            );
          }),
        ).pipe(Effect.provide(Layer.merge(TestClock.layer(), downloadHarness.layer)));

        // (c) A delayed WSL probe completing after switching to another channel never overwrites the new channel's state.
        const staleProbeStarted = yield* Deferred.make<void>();
        const staleProbeRelease = yield* Deferred.make<void>();
        let probeCalls = 0;
        const staleHarness = makeHarness({
          appVersion: "1.2.4-beta.20261208.1",
          platform: "win32",
          savedChannel: "stable",
          savedReleaseFloor: "1.2.3",
          initialSettings: { wslBackendEnabled: true, wslDistro },
          wslEnvironment: {
            isAvailable: true,
            probeDistros: Effect.suspend(() => {
              probeCalls += 1;
              if (probeCalls === 1) {
                return Deferred.succeed(staleProbeStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(staleProbeRelease)),
                  Effect.as([{ name: wslDistro, isDefault: true, version: 2 as const }]),
                );
              }
              return Effect.succeed([{ name: wslDistro, isDefault: true, version: 2 as const }]);
            }),
            probeRuntime: () => ({ ok: true as const, resolvedPath: "/usr/bin", cobyteHome: null }),
            getUserHome: () => Option.some("/home/dev"),
          },
          localDatabaseMigration: { status: "ok", maxMigration: 80 },
          checkForUpdates: Effect.sync(() =>
            staleHarness.emit("update-available", {
              version: "1.2.5-beta.20261208.2",
              databaseMigration: 85,
            }),
          ),
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;

            // Emit an update-available event on Stable whose WSL probe stays in-flight across a channel switch.
            staleHarness.emit("update-available", { version: "1.2.3", databaseMigration: 80 });
            yield* Deferred.await(staleProbeStarted);

            const switched = yield* updates.setChannel("beta", {
              minimumVersion: "1.2.5-beta.20261208.2",
            });
            assert.equal(switched.channel, "beta");
            assert.equal(switched.status, "available");
            assert.equal(switched.availableVersion, "1.2.5-beta.20261208.2");

            // Now release the stale Stable probe; it must be discarded without mutating Beta's state.
            yield* Deferred.succeed(staleProbeRelease, undefined);
            yield* flushCallbacks;
            yield* flushCallbacks;

            const finalState = yield* updates.getState;
            assert.equal(finalState.channel, "beta");
            assert.equal(finalState.status, "available");
            assert.equal(finalState.availableVersion, "1.2.5-beta.20261208.2");
          }),
        ).pipe(Effect.provide(Layer.merge(TestClock.layer(), staleHarness.layer)));
      }),
  );

  it.effect(
    "never treats cold-start wslEnvironment.isAvailable=false as WSL DB absent when WSL is configured",
    () => {
      const wslDistro = "Ubuntu";
      const expectedWslDbPath = DesktopUpdates.buildWslStateDatabaseUncPath(
        wslDistro,
        "/home/dev/.cobyte",
        "userdata",
      );

      const makeColdStartWslHarness = (input: {
        readonly distroListError?: DesktopWslEnvironment.DesktopWslDistroListError;
        readonly distros?: DesktopWslEnvironment.DesktopWslEnvironmentTestStub["distros"];
        readonly inspectWsl?: () => DesktopUpdates.LocalDatabaseMigrationInspection;
      }) => {
        const harness: ReturnType<typeof makeHarness> = makeHarness({
          appVersion: "1.2.4-beta.20261208.1",
          platform: "win32",
          savedChannel: "stable",
          savedReleaseFloor: "1.2.3",
          // WSL is configured in settings, no WSL backend is running in backendPool, and cold-start isAvailable is false.
          initialSettings: { wslBackendEnabled: true, wslDistro },
          wslEnvironment: {
            isAvailable: false,
            ...(input.distroListError === undefined
              ? { distros: input.distros ?? [] }
              : { distroListError: input.distroListError }),
            probeRuntime: () => ({ ok: true as const, resolvedPath: "/usr/bin", cobyteHome: null }),
            getUserHome: () => Option.some("/home/dev"),
          },
          localDatabaseMigration: (databasePath) =>
            databasePath === expectedWslDbPath && input.inspectWsl
              ? input.inspectWsl()
              : { status: "ok", maxMigration: 70 },
          checkForUpdates: Effect.sync(() =>
            harness.emit("update-available", { version: "1.2.3", databaseMigration: 80 }),
          ),
          downloadUpdate: Effect.sync(() =>
            harness.emit("update-downloaded", { version: "1.2.3", databaseMigration: 80 }),
          ),
        });
        return harness;
      };

      return Effect.gen(function* () {
        const timeoutError = new DesktopWslEnvironment.DesktopWslDistroListError({
          reason: "wsl.exe --list --verbose timed out",
        });

        // 1. Cold-start isAvailable=false + probeDistros timeout -> check, download, install ALL block downgrade.
        for (const phase of ["initial", "after-restart"] as const) {
          const timeoutHarness = makeColdStartWslHarness({ distroListError: timeoutError });
          yield* Effect.scoped(
            Effect.gen(function* () {
              const updates = yield* DesktopUpdates.DesktopUpdates;
              yield* updates.configure;

              yield* updates.check(phase === "initial" ? "manual" : "startup");
              const checkedState = yield* updates.getState;
              assert.equal(checkedState.status, "error");
              assert.isNull(checkedState.availableVersion);
              assert.include(checkedState.message ?? "", "wsl.exe --list --verbose timed out");
              assert.isFalse((yield* updates.download).accepted);

              // Even an out-of-band update-downloaded event is blocked and cannot install.
              timeoutHarness.emit("update-downloaded", { version: "1.2.3", databaseMigration: 80 });
              yield* flushCallbacks;
              assert.equal((yield* updates.getState).status, "error");
              assert.isNull((yield* updates.getState).downloadedVersion);
              assert.isFalse((yield* updates.install).accepted);
              assert.equal(timeoutHarness.quitAndInstalls(), 0);
            }),
          ).pipe(Effect.provide(Layer.merge(TestClock.layer(), timeoutHarness.layer)));
        }

        // 2. Cold-start isAvailable=false, but probeDistros succeeds and discovers higher WSL DB (95 > 80) -> still blocks!
        const recoveredProbeHarness = makeColdStartWslHarness({
          distros: [{ name: wslDistro, isDefault: true, version: 2 }],
          inspectWsl: () => ({ status: "ok", maxMigration: 95 }),
        });
        yield* Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;

            yield* updates.check("manual");
            const checkedState = yield* updates.getState;
            assert.equal(checkedState.status, "error");
            assert.include(checkedState.message ?? "", "older than this machine's database (95)");
            assert.isFalse((yield* updates.download).accepted);
            assert.isFalse((yield* updates.install).accepted);
          }),
        ).pipe(Effect.provide(Layer.merge(TestClock.layer(), recoveredProbeHarness.layer)));
      });
    },
  );

  it.effect(
    "blocks higher-version candidates with older databaseMigration when dual DBs contain ok(95) and error in either order",
    () =>
      Effect.gen(function* () {
        const wslDistro = "Ubuntu";
        const expectedWslDbPath = DesktopUpdates.buildWslStateDatabaseUncPath(
          wslDistro,
          "/home/dev/.cobyte",
          "userdata",
        );

        const scenarios = [
          {
            label: "[ok(95), error]",
            inspectNative: (): DesktopUpdates.LocalDatabaseMigrationInspection => ({
              status: "ok",
              maxMigration: 95,
            }),
            inspectWsl: (): DesktopUpdates.LocalDatabaseMigrationInspection => ({
              status: "error",
              message: "SQLITE_BUSY: wsl db locked",
            }),
          },
          {
            label: "[error, ok(95)]",
            inspectNative: (): DesktopUpdates.LocalDatabaseMigrationInspection => ({
              status: "error",
              message: "SQLITE_BUSY: native db locked",
            }),
            inspectWsl: (): DesktopUpdates.LocalDatabaseMigrationInspection => ({
              status: "ok",
              maxMigration: 95,
            }),
          },
        ] as const;

        for (const scenario of scenarios) {
          let enforceIncompatible = true;
          const harness: ReturnType<typeof makeHarness> = makeHarness({
            appVersion: "0.2.0",
            platform: "win32",
            savedChannel: "stable",
            initialSettings: { wslBackendEnabled: true, wslDistro },
            wslEnvironment: {
              isAvailable: true,
              distros: [{ name: wslDistro, isDefault: true, version: 2 }],
              probeRuntime: () => ({
                ok: true as const,
                resolvedPath: "/usr/bin",
                cobyteHome: null,
              }),
              getUserHome: () => Option.some("/home/dev"),
            },
            localDatabaseMigration: (databasePath) => {
              if (!enforceIncompatible) {
                return { status: "ok", maxMigration: 70 };
              }
              return databasePath === expectedWslDbPath
                ? scenario.inspectWsl()
                : scenario.inspectNative();
            },
            checkForUpdates: Effect.sync(() =>
              harness.emit("update-available", { version: "0.3.0", databaseMigration: 80 }),
            ),
            downloadUpdate: Effect.sync(() =>
              harness.emit("update-downloaded", { version: "0.3.0", databaseMigration: 80 }),
            ),
          });

          yield* Effect.scoped(
            Effect.gen(function* () {
              const updates = yield* DesktopUpdates.DesktopUpdates;
              yield* updates.configure;

              // Check blocks higher-version 0.3.0 with older databaseMigration 80 < 95.
              yield* updates.check("manual");
              const checkState = yield* updates.getState;
              assert.equal(checkState.status, "error", scenario.label);
              assert.isNull(checkState.availableVersion, scenario.label);
              assert.include(
                checkState.message ?? "",
                "older than this machine's database (95)",
                scenario.label,
              );
              assert.isFalse((yield* updates.download).accepted, scenario.label);

              // Allow check & download while DBs are 70, then flip to [ok(95), error] / [error, ok(95)] before install.
              enforceIncompatible = false;
              yield* updates.check("manual");
              assert.equal((yield* updates.getState).status, "available", scenario.label);
              const downloaded = yield* updates.download;
              assert.isTrue(downloaded.completed, scenario.label);
              assert.equal((yield* updates.getState).downloadedVersion, "0.3.0", scenario.label);

              enforceIncompatible = true;
              const blockedInstall = yield* updates.install;
              assert.isFalse(blockedInstall.accepted, scenario.label);
              assert.equal(harness.quitAndInstalls(), 0, scenario.label);
              assert.equal((yield* updates.getState).status, "error", scenario.label);
              assert.include(
                (yield* updates.getState).message ?? "",
                "older than this machine's database (95)",
                scenario.label,
              );
            }),
          ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
        }
      }),
  );

  it.effect(
    "fails cleanly without half-cleared state when clearInternalDeviceRegistration cannot persist to disk",
    () => {
      const token = ElectronSafeStorage.encodeInternalDeviceTokenCiphertext(
        Buffer.from("sealed:r4-4-token", "utf8"),
      );
      const mockSafeStorage: ElectronSafeStorage.ElectronSafeStorage["Service"] = {
        isEncryptionAvailable: Effect.succeed(true),
        encryptString: (value) => Effect.succeed(Buffer.from(`sealed:${value}`, "utf8")),
        decryptString: (value) => {
          const text = Buffer.from(value).toString("utf8");
          return Effect.succeed(text.startsWith("sealed:") ? text.slice(7) : text);
        },
        selectedStorageBackend: Effect.succeedNone,
      };
      const internalVersion = "0.2.0-internal.20261208.1";

      const failingHarness = makeHarness({
        appVersion: internalVersion,
        savedChannel: "internal",
        safeStorage: mockSafeStorage,
        relayFetch: async () => new Response(null, { status: 204 }),
        clearInternalDeviceRegistrationError: new DesktopAppSettings.DesktopSettingsWriteError({
          operation: "replace-settings-file",
          path: "/tmp/desktop-settings.json",
          cause: new Error("EACCES: read-only filesystem"),
        }),
        initialSettings: {
          internalDeviceId: "dev-r4-4",
          internalDeviceToken: token,
          internalDeviceRegistration: {
            deviceId: "dev-r4-4",
            registeredAt: "2026-12-08T06:00:00.000Z",
            relayOrigin: "https://internal.example.com",
          },
        },
      });

      return Effect.scoped(
        Effect.gen(function* () {
          const settings = yield* DesktopAppSettings.DesktopAppSettings;
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;

          const error = yield* updates
            .clearInternalDeviceRegistration({ revokeRemote: false })
            .pipe(Effect.flip);
          assert.equal(error._tag, "DesktopInternalDeviceRegistrationError");
          assert.include(error.message, "Failed to clear stored Internal device credentials");

          // Neither settings nor updater state may claim fallback succeeded.
          const persisted = yield* settings.get;
          assert.equal(persisted.updateChannel, "internal");
          assert.equal(persisted.internalDeviceToken, token);
          assert.isDefined(persisted.internalDeviceRegistration);
          assert.equal((yield* updates.getState).channel, "internal");
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), failingHarness.layer)));
    },
  );

  it.effect(
    "isolates Stable state from a late Internal registration check failure after clearInternalDeviceRegistration",
    () =>
      Effect.gen(function* () {
        const token = ElectronSafeStorage.encodeInternalDeviceTokenCiphertext(
          Buffer.from("sealed:r5-2-check-token", "utf8"),
        );
        const mockSafeStorage: ElectronSafeStorage.ElectronSafeStorage["Service"] = {
          isEncryptionAvailable: Effect.succeed(true),
          encryptString: (value) => Effect.succeed(Buffer.from(`sealed:${value}`, "utf8")),
          decryptString: (value) => {
            const text = Buffer.from(value).toString("utf8");
            return Effect.succeed(text.startsWith("sealed:") ? text.slice(7) : text);
          },
          selectedStorageBackend: Effect.succeedNone,
        };
        const checkStarted = yield* Deferred.make<void>();
        const releaseInternalCheck = yield* Deferred.make<void>();
        let checkAttempt = 0;

        const harness = makeHarness({
          appVersion: "1.2.4-internal.20261208.1",
          savedChannel: "internal",
          safeStorage: mockSafeStorage,
          relayFetch: async () => new Response(null, { status: 204 }),
          initialSettings: {
            internalDeviceId: "dev-r5-2-check",
            internalDeviceToken: token,
            internalDeviceRegistration: {
              deviceId: "dev-r5-2-check",
              registeredAt: "2026-12-08T06:00:00.000Z",
              relayOrigin: "https://internal.example.com",
            },
          },
          checkForUpdates: Effect.suspend(() => {
            checkAttempt += 1;
            if (checkAttempt === 1) {
              const registrationError = new ElectronUpdater.ElectronUpdateFeedError({
                reason: "registration",
                message: "Register this device again to access Internal updates.",
              });
              return Deferred.succeed(checkStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseInternalCheck)),
                Effect.andThen(Effect.sync(() => harness.emit("error", registrationError))),
                Effect.andThen(
                  Effect.fail(
                    new ElectronUpdater.ElectronUpdaterCheckForUpdatesError({
                      channel: "internal",
                      cause: registrationError,
                    }),
                  ),
                ),
              );
            }
            return Effect.sync(() => harness.emit("update-available", { version: "1.2.5" }));
          }),
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const settings = yield* DesktopAppSettings.DesktopAppSettings;
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;

            const staleCheckFiber = yield* Effect.forkChild(updates.check("manual"));
            yield* Deferred.await(checkStarted);

            // Disconnect Internal while the earlier Internal check is still in flight.
            yield* updates.clearInternalDeviceRegistration({ revokeRemote: true });
            assert.equal((yield* settings.get).updateChannel, "stable");
            assert.equal((yield* updates.getState).channel, "stable");
            assert.isUndefined((yield* updates.getState).unrecoverable);

            // Release the delayed Internal 401/403 registration rejection and late error event.
            yield* Deferred.succeed(releaseInternalCheck, undefined);
            yield* Fiber.join(staleCheckFiber);
            yield* flushCallbacks;

            const stateAfterStaleFailure = yield* updates.getState;
            assert.equal((yield* settings.get).updateChannel, "stable");
            assert.equal(stateAfterStaleFailure.channel, "stable");
            assert.equal(stateAfterStaleFailure.status, "idle");
            assert.isNull(stateAfterStaleFailure.message);
            assert.isUndefined(stateAfterStaleFailure.unrecoverable);

            // A subsequent Stable check must execute and succeed cleanly.
            const stableCheck = yield* updates.check("manual");
            yield* flushCallbacks;
            assert.isTrue(stableCheck.checked);
            const stateAfterStableCheck = yield* updates.getState;
            assert.equal(stateAfterStableCheck.channel, "stable");
            assert.equal(stateAfterStableCheck.status, "available");
            assert.equal(stateAfterStableCheck.availableVersion, "1.2.5");
            assert.isUndefined(stateAfterStableCheck.unrecoverable);
          }),
        ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
      }),
  );

  it.effect(
    "isolates Stable state from a late Internal registration download failure after clearInternalDeviceRegistration",
    () =>
      Effect.gen(function* () {
        const token = ElectronSafeStorage.encodeInternalDeviceTokenCiphertext(
          Buffer.from("sealed:r5-2-download-token", "utf8"),
        );
        const mockSafeStorage: ElectronSafeStorage.ElectronSafeStorage["Service"] = {
          isEncryptionAvailable: Effect.succeed(true),
          encryptString: (value) => Effect.succeed(Buffer.from(`sealed:${value}`, "utf8")),
          decryptString: (value) => {
            const text = Buffer.from(value).toString("utf8");
            return Effect.succeed(text.startsWith("sealed:") ? text.slice(7) : text);
          },
          selectedStorageBackend: Effect.succeedNone,
        };
        const downloadStarted = yield* Deferred.make<void>();
        const releaseInternalDownload = yield* Deferred.make<void>();
        let checkAttempt = 0;

        const harness = makeHarness({
          appVersion: "1.2.4-internal.20261208.1",
          savedChannel: "internal",
          safeStorage: mockSafeStorage,
          relayFetch: async () => new Response(null, { status: 204 }),
          initialSettings: {
            internalDeviceId: "dev-r5-2-download",
            internalDeviceToken: token,
            internalDeviceRegistration: {
              deviceId: "dev-r5-2-download",
              registeredAt: "2026-12-08T06:00:00.000Z",
              relayOrigin: "https://internal.example.com",
            },
          },
          checkForUpdates: Effect.suspend(() => {
            checkAttempt += 1;
            if (checkAttempt <= 2) {
              return Effect.sync(() =>
                harness.emit("update-available", { version: "1.2.4-internal.20261208.2" }),
              );
            }
            return Effect.sync(() => harness.emit("update-available", { version: "1.2.5" }));
          }),
          downloadUpdate: Effect.suspend(() => {
            const registrationError = new ElectronUpdater.ElectronUpdateFeedError({
              reason: "registration",
              message: "Register this device again to access Internal updates.",
            });
            return Deferred.succeed(downloadStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseInternalDownload)),
              Effect.andThen(Effect.sync(() => harness.emit("error", registrationError))),
              Effect.andThen(
                Effect.fail(
                  new ElectronUpdater.ElectronUpdaterDownloadUpdateError({
                    channel: "internal",
                    cause: registrationError,
                  }),
                ),
              ),
            );
          }),
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const settings = yield* DesktopAppSettings.DesktopAppSettings;
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;

            // Offer an Internal update first so updates.download is admitted.
            yield* updates.check("manual");
            yield* flushCallbacks;
            assert.equal((yield* updates.getState).status, "available");

            const staleDownloadFiber = yield* Effect.forkChild(updates.download);
            yield* Deferred.await(downloadStarted);
            assert.equal((yield* updates.getState).status, "downloading");

            // Disconnect Internal while the Internal download is still in flight.
            yield* updates.clearInternalDeviceRegistration({ revokeRemote: true });
            assert.equal((yield* settings.get).updateChannel, "stable");
            assert.equal((yield* updates.getState).channel, "stable");
            assert.equal((yield* updates.getState).status, "idle");
            assert.isUndefined((yield* updates.getState).unrecoverable);

            // Release the delayed Internal 401/403 registration rejection and late error event.
            yield* Deferred.succeed(releaseInternalDownload, undefined);
            const downloadResult = yield* Fiber.join(staleDownloadFiber);
            yield* flushCallbacks;
            assert.isFalse(downloadResult.completed);

            const stateAfterStaleFailure = yield* updates.getState;
            assert.equal((yield* settings.get).updateChannel, "stable");
            assert.equal(stateAfterStaleFailure.channel, "stable");
            assert.equal(stateAfterStaleFailure.status, "idle");
            assert.isNull(stateAfterStaleFailure.message);
            assert.isUndefined(stateAfterStaleFailure.unrecoverable);

            // A subsequent Stable check must execute and succeed cleanly.
            const stableCheck = yield* updates.check("manual");
            yield* flushCallbacks;
            assert.isTrue(stableCheck.checked);
            const stateAfterStableCheck = yield* updates.getState;
            assert.equal(stateAfterStableCheck.channel, "stable");
            assert.equal(stateAfterStableCheck.status, "available");
            assert.equal(stateAfterStableCheck.availableVersion, "1.2.5");
            assert.isUndefined(stateAfterStableCheck.unrecoverable);
          }),
        ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
      }),
  );

  it.effect(
    "awaits stale Internal check settlement before starting an overlapping Stable check so coalescing never poisons Stable",
    () =>
      Effect.gen(function* () {
        const token = ElectronSafeStorage.encodeInternalDeviceTokenCiphertext(
          Buffer.from("sealed:r6-1-overlap-token", "utf8"),
        );
        const mockSafeStorage: ElectronSafeStorage.ElectronSafeStorage["Service"] = {
          isEncryptionAvailable: Effect.succeed(true),
          encryptString: (value) => Effect.succeed(Buffer.from(`sealed:${value}`, "utf8")),
          decryptString: (value) => {
            const text = Buffer.from(value).toString("utf8");
            return Effect.succeed(text.startsWith("sealed:") ? text.slice(7) : text);
          },
          selectedStorageBackend: Effect.succeedNone,
        };
        const internalCheckStarted = yield* Deferred.make<void>();
        let rejectInternalNative!: () => void;
        let inFlightNativePromise: Promise<void> | null = null;
        let coalescedCalls = 0;
        let distinctNativeCalls = 0;

        const harness = makeHarness({
          appVersion: "1.2.4-internal.20261208.1",
          savedChannel: "internal",
          safeStorage: mockSafeStorage,
          relayFetch: async () => new Response(null, { status: 204 }),
          initialSettings: {
            internalDeviceId: "dev-r6-1-overlap",
            internalDeviceToken: token,
            internalDeviceRegistration: {
              deviceId: "dev-r6-1-overlap",
              registeredAt: "2026-12-08T06:00:00.000Z",
              relayOrigin: "https://internal.example.com",
            },
          },
          // Simulate electron-updater@6.8.9 AppUpdater.checkForUpdates() Promise coalescing:
          // concurrent overlapping calls return the same shared in-flight Promise.
          checkForUpdates: Effect.suspend(() => {
            if (inFlightNativePromise !== null) {
              coalescedCalls += 1;
              const sharedPromise = inFlightNativePromise;
              return Effect.tryPromise({
                try: () => sharedPromise,
                catch: (cause) =>
                  isCheckForUpdatesError(cause)
                    ? cause
                    : new ElectronUpdater.ElectronUpdaterCheckForUpdatesError({
                        channel: "latest",
                        cause,
                      }),
              });
            }
            distinctNativeCalls += 1;
            const callNumber = distinctNativeCalls;
            if (callNumber === 1) {
              const registrationError = new ElectronUpdater.ElectronUpdateFeedError({
                reason: "registration",
                message: "Register this device again to access Internal updates.",
              });
              const nativeError = new ElectronUpdater.ElectronUpdaterCheckForUpdatesError({
                channel: "internal",
                cause: registrationError,
              });
              const pendingPromise = new Promise<void>((_resolve, reject) => {
                rejectInternalNative = () => {
                  harness.emit("error", registrationError);
                  reject(nativeError);
                };
              });
              // Prevent unhandled rejection noise while the promise is managed by Effect.
              pendingPromise.catch(() => undefined);
              inFlightNativePromise = pendingPromise;
              return Deferred.succeed(internalCheckStarted, undefined).pipe(
                Effect.andThen(
                  Effect.tryPromise({
                    try: () =>
                      pendingPromise.finally(() => {
                        if (inFlightNativePromise === pendingPromise) {
                          inFlightNativePromise = null;
                        }
                      }),
                    catch: () => nativeError,
                  }),
                ),
              );
            }
            const offeredVersion = callNumber === 2 ? "1.2.5" : "1.2.6";
            const freshPromise = Promise.resolve().then(() => {
              harness.emit("update-available", { version: offeredVersion });
            });
            inFlightNativePromise = freshPromise;
            return Effect.tryPromise({
              try: () =>
                freshPromise.finally(() => {
                  if (inFlightNativePromise === freshPromise) {
                    inFlightNativePromise = null;
                  }
                }),
              catch: (cause) =>
                new ElectronUpdater.ElectronUpdaterCheckForUpdatesError({
                  channel: "latest",
                  cause,
                }),
            });
          }),
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const settings = yield* DesktopAppSettings.DesktopAppSettings;
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;

            const staleInternalCheckFiber = yield* Effect.forkChild(updates.check("manual"));
            yield* Deferred.await(internalCheckStarted);
            assert.equal(distinctNativeCalls, 1);

            // Switch back to Stable while the Internal native check Promise is still in flight.
            yield* updates.clearInternalDeviceRegistration({ revokeRemote: true });
            assert.equal((yield* settings.get).updateChannel, "stable");
            assert.equal((yield* updates.getState).channel, "stable");

            // Trigger a Stable check IMMEDIATELY BEFORE the pending Internal request settles.
            const overlappingStableCheckFiber = yield* Effect.forkChild(updates.check("manual"));
            yield* flushCallbacks;
            yield* flushCallbacks;
            assert.equal(coalescedCalls, 0);
            assert.equal(distinctNativeCalls, 1);

            // Now reject the pending Internal request with a 401/403 registration error.
            rejectInternalNative();
            yield* Fiber.join(staleInternalCheckFiber);
            const stableResult = yield* Fiber.join(overlappingStableCheckFiber);
            yield* flushCallbacks;

            assert.equal(coalescedCalls, 0);
            assert.equal(distinctNativeCalls, 2);
            assert.isTrue(stableResult.checked);
            const stateAfterStableCheck = yield* updates.getState;
            assert.equal(stateAfterStableCheck.channel, "stable");
            assert.equal(stateAfterStableCheck.status, "available");
            assert.equal(stateAfterStableCheck.availableVersion, "1.2.5");
            assert.isNull(stateAfterStableCheck.message);
            assert.isUndefined(stateAfterStableCheck.unrecoverable);

            // Subsequent Stable polling checks continue to succeed cleanly.
            const pollResult = yield* updates.check("poll");
            yield* flushCallbacks;
            assert.equal(distinctNativeCalls, 3);
            assert.isTrue(pollResult.checked);
            const stateAfterPoll = yield* updates.getState;
            assert.equal(stateAfterPoll.channel, "stable");
            assert.equal(stateAfterPoll.status, "available");
            assert.equal(stateAfterPoll.availableVersion, "1.2.6");
            assert.isUndefined(stateAfterPoll.unrecoverable);
          }),
        ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
      }),
  );

  it.effect(
    "skips performSetChannel rollback when clearInternalDeviceRegistration supersedes an in-flight Beta -> Internal switch",
    () =>
      Effect.gen(function* () {
        const runScenario = (outcome: "reject" | "resolve") =>
          Effect.gen(function* () {
            const token = ElectronSafeStorage.encodeInternalDeviceTokenCiphertext(
              Buffer.from(`sealed:r6-2-${outcome}-token`, "utf8"),
            );
            const mockSafeStorage: ElectronSafeStorage.ElectronSafeStorage["Service"] = {
              isEncryptionAvailable: Effect.succeed(true),
              encryptString: (value) => Effect.succeed(Buffer.from(`sealed:${value}`, "utf8")),
              decryptString: (value) => {
                const text = Buffer.from(value).toString("utf8");
                return Effect.succeed(text.startsWith("sealed:") ? text.slice(7) : text);
              },
              selectedStorageBackend: Effect.succeedNone,
            };
            const verificationStarted = yield* Deferred.make<void>();
            const releaseVerification = yield* Deferred.make<void>();
            let checkAttempt = 0;

            const harness = makeHarness({
              appVersion: "1.2.4-beta.20261208.1",
              savedChannel: "beta",
              safeStorage: mockSafeStorage,
              relayFetch: async () => new Response(null, { status: 204 }),
              initialSettings: {
                internalDeviceId: `dev-r6-2-${outcome}`,
                internalDeviceToken: token,
                internalDeviceRegistration: {
                  deviceId: `dev-r6-2-${outcome}`,
                  registeredAt: "2026-12-08T06:00:00.000Z",
                  relayOrigin: "https://internal.example.com",
                },
              },
              checkForUpdates: Effect.suspend(() => {
                checkAttempt += 1;
                if (checkAttempt === 1) {
                  return Deferred.succeed(verificationStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseVerification)),
                    Effect.andThen(
                      outcome === "reject"
                        ? Effect.fail(
                            new ElectronUpdater.ElectronUpdaterCheckForUpdatesError({
                              channel: "internal",
                              cause: new ElectronUpdater.ElectronUpdateFeedError({
                                reason: "registration",
                                message: "Register this device again to access Internal updates.",
                              }),
                            }),
                          )
                        : Effect.sync(() =>
                            harness.emit("update-available", {
                              version: "1.2.5-internal.20261208.1",
                            }),
                          ),
                    ),
                  );
                }
                return Effect.void;
              }),
            });

            yield* Effect.scoped(
              Effect.gen(function* () {
                const settings = yield* DesktopAppSettings.DesktopAppSettings;
                const updates = yield* DesktopUpdates.DesktopUpdates;
                yield* updates.configure;
                assert.equal((yield* updates.getState).channel, "beta");

                const switchFiber = yield* Effect.forkChild(
                  updates
                    .setChannel("internal", { minimumVersion: "1.2.5-internal.20261208.1" })
                    .pipe(Effect.flip),
                );
                yield* Deferred.await(verificationStarted);

                // Clear Internal registration while Beta -> Internal verification is still pending.
                yield* updates.clearInternalDeviceRegistration({ revokeRemote: true });
                const feedsAfterClear = harness.feedUrls();
                const feedCountAfterClear = feedsAfterClear.length;
                const feedAfterClear = feedsAfterClear.at(-1);
                assert.isDefined(feedAfterClear);
                assert.notEqual(
                  typeof feedAfterClear === "object" && "provider" in feedAfterClear
                    ? feedAfterClear.provider
                    : undefined,
                  "cobyte-json",
                );

                // Release the delayed Beta -> Internal verification request.
                yield* Deferred.succeed(releaseVerification, undefined);
                const switchError = yield* Fiber.join(switchFiber);
                yield* flushCallbacks;
                assert.equal(switchError._tag, "DesktopUpdateChannelSwitchError");

                // Persisted settings, live state, active feed, and releaseFloor must stay on Stable.
                const persisted = yield* settings.get;
                assert.equal(persisted.updateChannel, "stable");
                assert.equal(persisted.updateReleaseFloor, "1.2.4-beta.20261208.1");
                assert.isUndefined(persisted.internalDeviceToken);

                const liveState = yield* updates.getState;
                assert.equal(liveState.channel, "stable");
                assert.equal(liveState.status, "idle");
                assert.isUndefined(liveState.unrecoverable);
                assert.equal(harness.feedUrls().length, feedCountAfterClear);

                // Verify the Stable fallback releaseFloor (1.2.4-beta.20261208.1) is still enforced:
                // an older Stable (1.2.3) is rejected, while a newer Stable (1.2.5) is offered.
                harness.emit("update-available", { version: "1.2.3" });
                yield* flushCallbacks;
                assert.equal((yield* updates.getState).status, "up-to-date");
                assert.isNull((yield* updates.getState).availableVersion);

                harness.emit("update-available", { version: "1.2.5" });
                yield* flushCallbacks;
                assert.equal((yield* updates.getState).status, "available");
                assert.equal((yield* updates.getState).availableVersion, "1.2.5");
              }),
            ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
          });

        yield* runScenario("reject");
        yield* runScenario("resolve");
      }),
  );

  it.effect(
    "awaits pending Internal native download before starting Stable check and blocks 401/403 leakage (R7-4)",
    () =>
      Effect.gen(function* () {
        const token = ElectronSafeStorage.encodeInternalDeviceTokenCiphertext(
          Buffer.from("sealed:r7-4-stable-token", "utf8"),
        );
        const mockSafeStorage: ElectronSafeStorage.ElectronSafeStorage["Service"] = {
          isEncryptionAvailable: Effect.succeed(true),
          encryptString: (value) => Effect.succeed(Buffer.from(`sealed:${value}`, "utf8")),
          decryptString: (value) => {
            const text = Buffer.from(value).toString("utf8");
            return Effect.succeed(text.startsWith("sealed:") ? text.slice(7) : text);
          },
          selectedStorageBackend: Effect.succeedNone,
        };
        const downloadStarted = yield* Deferred.make<void>();
        const releaseInternalDownload = yield* Deferred.make<void>();

        const harness = makeHarness({
          appVersion: "1.2.4-internal.20261208.1",
          savedChannel: "internal",
          safeStorage: mockSafeStorage,
          relayFetch: async () => new Response(null, { status: 204 }),
          initialSettings: {
            internalDeviceId: "dev-r7-4-stable",
            internalDeviceToken: token,
            internalDeviceRegistration: {
              deviceId: "dev-r7-4-stable",
              registeredAt: "2026-12-08T06:00:00.000Z",
              relayOrigin: "https://internal.example.com",
            },
          },
          checkForUpdates: Effect.suspend(() => {
            const latestFeed = harness.feedUrls().at(-1);
            const isInternalFeed =
              typeof latestFeed === "object" &&
              "channel" in latestFeed &&
              latestFeed.channel === "internal";
            if (isInternalFeed) {
              harness.emit("update-available", { version: "1.2.5-internal.20261208.1" });
            } else {
              harness.emit("update-available", { version: "1.2.5" });
            }
            return Effect.void;
          }),
          downloadUpdate: Effect.suspend(() => {
            const registrationError = new ElectronUpdater.ElectronUpdateFeedError({
              reason: "registration",
              message: "Register this device again to access Internal updates.",
            });
            return Deferred.succeed(downloadStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseInternalDownload)),
              Effect.andThen(Effect.sync(() => harness.emit("error", registrationError))),
              Effect.andThen(
                Effect.fail(
                  new ElectronUpdater.ElectronUpdaterDownloadUpdateError({
                    channel: "internal",
                    cause: registrationError,
                  }),
                ),
              ),
            );
          }),
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;

            // Offer an Internal update and start downloading it.
            yield* updates.check("manual");
            yield* flushCallbacks;
            assert.equal((yield* updates.getState).status, "available");

            const internalDownloadFiber = yield* Effect.forkChild(updates.download);
            yield* Deferred.await(downloadStarted);
            assert.equal((yield* updates.getState).status, "downloading");
            const checkCountBeforeSwitch = harness.checkCount();

            // Switch to Stable while the Internal native download is still pending.
            yield* updates.clearInternalDeviceRegistration({ revokeRemote: true });
            assert.equal((yield* updates.getState).channel, "stable");

            // Trigger a Stable check BEFORE the pending Internal download settles.
            const stableCheckFiber = yield* Effect.forkChild(updates.check("manual"));
            yield* flushCallbacks;
            yield* flushCallbacks;
            // No new native checkForUpdates may fire while the Internal download is still pending!
            assert.equal(harness.checkCount(), checkCountBeforeSwitch);

            // Reject the pending Internal download with a 401/403 registration error.
            yield* Deferred.succeed(releaseInternalDownload, undefined);
            const downloadResult = yield* Fiber.join(internalDownloadFiber);
            const stableCheckResult = yield* Fiber.join(stableCheckFiber);
            yield* flushCallbacks;

            assert.isFalse(downloadResult.completed);
            assert.isTrue(stableCheckResult.checked);
            assert.equal(harness.checkCount(), checkCountBeforeSwitch + 1);

            const finalState = yield* updates.getState;
            assert.equal(finalState.channel, "stable");
            assert.equal(finalState.status, "available");
            assert.equal(finalState.availableVersion, "1.2.5");
            assert.isNull(finalState.message);
            assert.isUndefined(finalState.unrecoverable);
          }),
        ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
      }),
  );

  it.effect(
    "drains pending Internal download before Beta check and preserves checkedJsonArtifact SHA-256 across Beta download (R7-4)",
    () =>
      Effect.gen(function* () {
        const token = ElectronSafeStorage.encodeInternalDeviceTokenCiphertext(
          Buffer.from("sealed:r7-4-beta-token", "utf8"),
        );
        const mockSafeStorage: ElectronSafeStorage.ElectronSafeStorage["Service"] = {
          isEncryptionAvailable: Effect.succeed(true),
          encryptString: (value) => Effect.succeed(Buffer.from(`sealed:${value}`, "utf8")),
          decryptString: (value) => {
            const text = Buffer.from(value).toString("utf8");
            return Effect.succeed(text.startsWith("sealed:") ? text.slice(7) : text);
          },
          selectedStorageBackend: Effect.succeedNone,
        };
        const downloadStarted = yield* Deferred.make<void>();
        const releaseInternalDownload = yield* Deferred.make<void>();
        let internalDownloadSettled = false;
        let betaCheckedBeforeInternalSettled = false;
        let downloadAttempt = 0;
        let betaFeedCountAtBetaCheck = 0;
        let betaFeedCountAtBetaDownload = 0;

        const harness = makeHarness({
          appVersion: "1.2.4-internal.20261208.1",
          savedChannel: "internal",
          safeStorage: mockSafeStorage,
          relayFetch: async () => new Response(null, { status: 204 }),
          initialSettings: {
            internalDeviceId: "dev-r7-4-beta",
            internalDeviceToken: token,
            internalDeviceRegistration: {
              deviceId: "dev-r7-4-beta",
              registeredAt: "2026-12-08T06:00:00.000Z",
              relayOrigin: "https://internal.example.com",
            },
          },
          checkForUpdates: Effect.suspend(() => {
            const latestFeed = harness.feedUrls().at(-1);
            const isBetaFeed =
              typeof latestFeed === "object" &&
              "channel" in latestFeed &&
              latestFeed.channel === "beta";
            if (!isBetaFeed) {
              harness.emit("update-available", { version: "1.2.5-internal.20261208.1" });
            } else {
              if (!internalDownloadSettled) {
                betaCheckedBeforeInternalSettled = true;
              }
              betaFeedCountAtBetaCheck = harness.feedUrls().length;
              harness.emit("update-available", { version: "1.2.6-beta.20261208.1" });
            }
            return Effect.void;
          }),
          downloadUpdate: Effect.suspend(() => {
            downloadAttempt += 1;
            if (downloadAttempt === 1) {
              const registrationError = new ElectronUpdater.ElectronUpdateFeedError({
                reason: "registration",
                message: "Register this device again to access Internal updates.",
              });
              return Deferred.succeed(downloadStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseInternalDownload)),
                Effect.andThen(
                  Effect.sync(() => {
                    internalDownloadSettled = true;
                    harness.emit("error", registrationError);
                  }),
                ),
                Effect.andThen(
                  Effect.fail(
                    new ElectronUpdater.ElectronUpdaterDownloadUpdateError({
                      channel: "internal",
                      cause: registrationError,
                    }),
                  ),
                ),
              );
            }
            betaFeedCountAtBetaDownload = harness.feedUrls().length;
            // Verify setFeedURL was NOT redundantly re-called between Beta's checkForUpdates
            // and downloadUpdate (which would have cleared checkedJsonArtifact SHA-256).
            if (betaFeedCountAtBetaDownload !== betaFeedCountAtBetaCheck) {
              return Effect.fail(
                new ElectronUpdater.ElectronUpdaterDownloadUpdateError({
                  channel: "beta",
                  cause: new ElectronUpdater.ElectronUpdateFeedError({
                    reason: "download",
                    message: "The downloaded update could not be verified.",
                  }),
                }),
              );
            }
            harness.emit("update-downloaded", { version: "1.2.6-beta.20261208.1" });
            return Effect.void;
          }),
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;

            // Offer Internal update and hold its download pending.
            yield* updates.check("manual");
            yield* flushCallbacks;
            const internalDownloadFiber = yield* Effect.forkChild(updates.download);
            yield* Deferred.await(downloadStarted);
            const checkCountBeforeSwitch = harness.checkCount();

            // Clear Internal registration (releases stale download action) and switch to Beta
            // while the old Internal native download is STILL pending.
            yield* updates.clearInternalDeviceRegistration({ revokeRemote: true });
            const switchToBetaFiber = yield* Effect.forkChild(
              updates.setChannel("beta", { minimumVersion: "1.2.6-beta.20261208.1" }),
            );
            yield* flushCallbacks;
            yield* flushCallbacks;
            // Beta checkForUpdates must NOT have started yet while Internal download is pending.
            assert.equal(harness.checkCount(), checkCountBeforeSwitch);

            // Now reject the pending Internal download with 401/403.
            yield* Deferred.succeed(releaseInternalDownload, undefined);
            yield* Fiber.join(internalDownloadFiber);
            const betaStateAfterSwitch = yield* Fiber.join(switchToBetaFiber);
            yield* flushCallbacks;

            assert.isFalse(betaCheckedBeforeInternalSettled);
            assert.equal(harness.checkCount(), checkCountBeforeSwitch + 1);
            assert.equal(betaStateAfterSwitch.channel, "beta");
            assert.equal(betaStateAfterSwitch.status, "available");
            assert.equal(betaStateAfterSwitch.availableVersion, "1.2.6-beta.20261208.1");
            assert.isUndefined(betaStateAfterSwitch.unrecoverable);

            // Download the Beta update: checkedJsonArtifact SHA-256 must remain intact (no redundant setFeedURL).
            const betaDownloadResult = yield* updates.download;
            yield* flushCallbacks;
            assert.isTrue(betaDownloadResult.completed);
            assert.equal(betaFeedCountAtBetaDownload, betaFeedCountAtBetaCheck);
            const finalState = yield* updates.getState;
            assert.equal(finalState.channel, "beta");
            assert.equal(finalState.status, "downloaded");
            assert.equal(finalState.downloadedVersion, "1.2.6-beta.20261208.1");
          }),
        ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
      }),
  );

  it.effect(
    "serializes performSetChannel rollback with clearInternalDeviceRegistration so late rollback cannot revert Stable fallback (R7-5)",
    () =>
      Effect.gen(function* () {
        const token = ElectronSafeStorage.encodeInternalDeviceTokenCiphertext(
          Buffer.from("sealed:r7-5-rollback-token", "utf8"),
        );
        const mockSafeStorage: ElectronSafeStorage.ElectronSafeStorage["Service"] = {
          isEncryptionAvailable: Effect.succeed(true),
          encryptString: (value) => Effect.succeed(Buffer.from(`sealed:${value}`, "utf8")),
          decryptString: (value) => {
            const text = Buffer.from(value).toString("utf8");
            return Effect.succeed(text.startsWith("sealed:") ? text.slice(7) : text);
          },
          selectedStorageBackend: Effect.succeedNone,
        };
        const rollbackPaused = yield* Deferred.make<void>();
        const releaseRollback = yield* Deferred.make<void>();
        let armRollbackPause = false;
        let pausedOnce = false;

        const harness = makeHarness({
          appVersion: "1.2.4-internal.20261208.1",
          savedChannel: "internal",
          safeStorage: mockSafeStorage,
          relayFetch: async () => new Response(null, { status: 204 }),
          env: {
            COBYTE_DESKTOP_MOCK_UPDATES: "false",
          },
          appUpdateYml: [
            "provider: generic",
            "channel: internal",
            "url: https://internal.example.com",
            "stableUpdateRepository: kaku1210/CoByte",
          ].join("\n"),
          initialSettings: {
            internalDeviceId: "dev-r7-5-rollback",
            internalDeviceToken: token,
            internalDeviceRegistration: {
              deviceId: "dev-r7-5-rollback",
              registeredAt: "2026-12-08T06:00:00.000Z",
              relayOrigin: "https://internal.example.com",
            },
          },
          managedDatabaseTargets: Effect.suspend(() => {
            if (armRollbackPause && !pausedOnce) {
              pausedOnce = true;
              return Deferred.succeed(rollbackPaused, undefined).pipe(
                Effect.andThen(Deferred.await(releaseRollback)),
                Effect.as([]),
              );
            }
            return Effect.succeed([]);
          }),
          checkForUpdates: Effect.suspend(() => {
            // Arm the pause right before failing the Stable switch so rollback's
            // applyAutoUpdaterChannel("internal") -> refreshManagedDatabaseTargets pauses!
            armRollbackPause = true;
            return Effect.fail(
              new ElectronUpdater.ElectronUpdaterCheckForUpdatesError({
                channel: "latest",
                cause: new Error("simulated Stable switch verification failure"),
              }),
            );
          }),
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const settings = yield* DesktopAppSettings.DesktopAppSettings;
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;
            assert.equal((yield* updates.getState).channel, "internal");

            // Trigger a failing switch out of Internal so rollback to Internal starts and pauses.
            const switchFiber = yield* Effect.forkChild(
              updates.setChannel("stable", { minimumVersion: "1.2.5" }).pipe(Effect.flip),
            );
            yield* Deferred.await(rollbackPaused);

            // Invoke clearInternalDeviceRegistration concurrently while rollback is paused.
            const clearFiber = yield* Effect.forkChild(
              updates.clearInternalDeviceRegistration({ revokeRemote: true }),
            );
            yield* flushCallbacks;
            yield* flushCallbacks;

            // Release the paused rollback promise and await both operations.
            yield* Deferred.succeed(releaseRollback, undefined);
            const switchError = yield* Fiber.join(switchFiber);
            yield* Fiber.join(clearFiber);
            yield* flushCallbacks;

            assert.equal(switchError._tag, "DesktopUpdateChannelSwitchError");

            // Disk settings MUST remain on Stable with cleared credentials and fallback floor.
            const persisted = yield* settings.get;
            assert.equal(persisted.updateChannel, "stable");
            assert.equal(persisted.updateReleaseFloor, "1.2.4-internal.20261208.1");
            assert.isUndefined(persisted.internalDeviceToken);
            assert.isUndefined(persisted.internalDeviceRegistration);

            // In-memory state MUST remain on Stable.
            const liveState = yield* updates.getState;
            assert.equal(liveState.channel, "stable");
            assert.equal(liveState.status, "idle");
            assert.isUndefined(liveState.unrecoverable);

            // Active feed MUST be the Stable GitHub feed (never reverted to Internal).
            const activeFeed = harness.feedUrls().at(-1);
            assert.deepStrictEqual(activeFeed, {
              provider: "github",
              owner: "kaku1210",
              repo: "CoByte",
              channel: "latest",
            });

            // releaseFloor (1.2.4-internal.20261208.1) MUST remain enforced on Stable.
            harness.emit("update-available", { version: "1.2.3" });
            yield* flushCallbacks;
            assert.equal((yield* updates.getState).status, "up-to-date");
            assert.isNull((yield* updates.getState).availableVersion);

            harness.emit("update-available", { version: "1.2.5" });
            yield* flushCallbacks;
            assert.equal((yield* updates.getState).status, "available");
            assert.equal((yield* updates.getState).availableVersion, "1.2.5");
          }),
        ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
      }),
  );

  it.effect(
    "re-reads state, epoch, and Internal credentials inside channelTransitionSemaphore so a queued same-channel setChannel('internal') cannot overwrite Stable after disconnect (R8-4)",
    () =>
      Effect.gen(function* () {
        const token = ElectronSafeStorage.encodeInternalDeviceTokenCiphertext(
          Buffer.from("sealed:r8-4-same-channel-token", "utf8"),
        );
        const mockSafeStorage: ElectronSafeStorage.ElectronSafeStorage["Service"] = {
          isEncryptionAvailable: Effect.succeed(true),
          encryptString: (value) => Effect.succeed(Buffer.from(`sealed:${value}`, "utf8")),
          decryptString: (value) => {
            const text = Buffer.from(value).toString("utf8");
            return Effect.succeed(text.startsWith("sealed:") ? text.slice(7) : text);
          },
          selectedStorageBackend: Effect.succeedNone,
        };
        const clearHoldingSemaphore = yield* Deferred.make<void>();
        const releaseClear = yield* Deferred.make<void>();

        const sharedAppUpdateYml = [
          "provider: generic",
          "channel: internal",
          "url: https://internal.example.com",
          "stableUpdateRepository: kaku1210/CoByte",
        ].join("\n");

        const harness1 = makeHarness({
          appVersion: "1.2.4-internal.20261208.1",
          savedChannel: "internal",
          safeStorage: mockSafeStorage,
          relayFetch: async () => new Response(null, { status: 204 }),
          env: {
            COBYTE_DESKTOP_MOCK_UPDATES: "false",
          },
          appUpdateYml: sharedAppUpdateYml,
          initialSettings: {
            internalDeviceId: "dev-r8-4",
            internalDeviceToken: token,
            internalDeviceRegistration: {
              deviceId: "dev-r8-4",
              registeredAt: "2026-12-08T06:00:00.000Z",
              relayOrigin: "https://internal.example.com",
            },
          },
          beforeClearInternalDeviceRegistration: Deferred.succeed(
            clearHoldingSemaphore,
            undefined,
          ).pipe(Effect.andThen(Deferred.await(releaseClear))),
        });

        // Session 1: clearInternalDeviceRegistration acquires channelTransitionSemaphore first and pauses
        // before bumping epoch or clearing credentials. While it holds the lock, state.channel is still
        // "internal", so a same-channel setChannel("internal") queues behind it on the semaphore.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const settings = yield* DesktopAppSettings.DesktopAppSettings;
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;
            assert.equal((yield* updates.getState).channel, "internal");

            const clearFiber = yield* Effect.forkChild(
              updates.clearInternalDeviceRegistration({ revokeRemote: true }),
            );
            yield* Deferred.await(clearHoldingSemaphore);

            // State still appears to be "internal" while clearInternalDeviceRegistration holds the semaphore.
            assert.equal((yield* updates.getState).channel, "internal");
            const sameChannelFiber = yield* Effect.forkChild(
              updates.setChannel("internal").pipe(Effect.flip),
            );
            yield* flushCallbacks;
            yield* flushCallbacks;

            yield* Deferred.succeed(releaseClear, undefined);
            yield* Fiber.join(clearFiber);
            const setChannelError = yield* Fiber.join(sameChannelFiber);
            yield* flushCallbacks;

            assert.equal(setChannelError._tag, "DesktopUpdateChannelSwitchError");

            // Persisted disk channel, in-memory state, and active feed MUST all remain Stable.
            const persisted = yield* settings.get;
            assert.equal(persisted.updateChannel, "stable");
            assert.equal(persisted.updateReleaseFloor, "1.2.4-internal.20261208.1");
            assert.isUndefined(persisted.internalDeviceToken);
            assert.isUndefined(persisted.internalDeviceRegistration);

            const liveState = yield* updates.getState;
            assert.equal(liveState.channel, "stable");
            assert.equal(liveState.status, "idle");
            assert.isUndefined(liveState.unrecoverable);

            assert.deepStrictEqual(harness1.feedUrls().at(-1), {
              provider: "github",
              owner: "kaku1210",
              repo: "CoByte",
              channel: "latest",
            });
          }),
        ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness1.layer)));

        // Session 2 (restart): instantiate a fresh DesktopUpdates against the exact same DesktopAppSettings.
        const harness2 = makeHarness({
          appVersion: "1.2.4-internal.20261208.1",
          settingsLayer: harness1.layerSettings,
          safeStorage: mockSafeStorage,
          env: {
            COBYTE_DESKTOP_MOCK_UPDATES: "false",
          },
          appUpdateYml: sharedAppUpdateYml,
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const settings = yield* DesktopAppSettings.DesktopAppSettings;
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;

            const persisted = yield* settings.get;
            assert.equal(persisted.updateChannel, "stable");
            assert.isUndefined(persisted.internalDeviceToken);
            assert.isUndefined(persisted.internalDeviceRegistration);

            const restartedState = yield* updates.getState;
            assert.equal(restartedState.channel, "stable");
            assert.equal(restartedState.status, "idle");
            assert.isUndefined(restartedState.unrecoverable);

            assert.deepStrictEqual(harness2.feedUrls().at(-1), {
              provider: "github",
              owner: "kaku1210",
              repo: "CoByte",
              channel: "latest",
            });
          }),
        ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness2.layer)));
      }),
  );

  it.effect(
    "selects the native win32/arm64 NSIS installer from both beta.json and internal.json and rejects manifests missing win32/arm64 (R8-5)",
    () =>
      Effect.gen(function* () {
        const token = ElectronSafeStorage.encodeInternalDeviceTokenCiphertext(
          Buffer.from("sealed:r8-5-win-arm64-token", "utf8"),
        );
        const mockSafeStorage: ElectronSafeStorage.ElectronSafeStorage["Service"] = {
          isEncryptionAvailable: Effect.succeed(true),
          encryptString: (value) => Effect.succeed(Buffer.from(`sealed:${value}`, "utf8")),
          decryptString: (value) => {
            const text = Buffer.from(value).toString("utf8");
            return Effect.succeed(text.startsWith("sealed:") ? text.slice(7) : text);
          },
          selectedStorageBackend: Effect.succeedNone,
        };

        const betaVersion = "1.2.5-beta.20261208.1";
        const internalVersion = "1.2.5-internal.20261208.1";
        const betaArm64Sha256 = "a".repeat(64);
        const internalArm64Sha256 = "b".repeat(64);
        const validSha512 = Buffer.alloc(64, 0x42).toString("base64");

        let nextFeedOffer: { readonly version: string; readonly manifest: unknown } | null = null;
        let lastParsedFile: { readonly url?: string; readonly sha2?: string } | undefined;

        const harness = makeHarness({
          platform: "win32",
          processArch: "arm64",
          appVersion: "1.2.4",
          safeStorage: mockSafeStorage,
          env: {
            COBYTE_DESKTOP_MOCK_UPDATES: "false",
          },
          appUpdateYml: [
            "provider: github",
            "owner: kaku1210",
            "repo: CoByte",
            "betaUpdateUrl: https://github.com/kaku1210/CoByte/releases/download/update-feed/beta.json",
            "internalUpdateUrl: https://internal.example.com",
          ].join("\n"),
          initialSettings: {
            internalDeviceId: "dev-win-arm64-r8-5",
            internalDeviceToken: token,
            internalDeviceRegistration: {
              deviceId: "dev-win-arm64-r8-5",
              registeredAt: "2026-12-08T06:00:00.000Z",
              relayOrigin: "https://internal.example.com",
            },
          },
          checkForUpdates: Effect.suspend(() => {
            const feed = harness.feedUrls().at(-1);
            if (
              feed &&
              typeof feed === "object" &&
              "provider" in feed &&
              feed.provider === "cobyte-json" &&
              nextFeedOffer !== null
            ) {
              const parsed = feed.parse(nextFeedOffer.manifest);
              lastParsedFile = parsed.files[0] as
                | { readonly url?: string; readonly sha2?: string }
                | undefined;
              harness.emit("update-available", parsed);
            }
            return Effect.void;
          }),
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;

            // 1. Beta channel: native win32/arm64 selects win32/arm64 .exe from beta.json.
            const betaManifest = {
              channel: "beta",
              channelVisibility: "public",
              version: betaVersion,
              sourceBranch: "develop",
              buildTimestamp: "2026-12-08T06:00:00.000Z",
              databaseMigration: 124,
              artifacts: [
                {
                  platform: "win32",
                  arch: "x64",
                  url: `https://github.com/kaku1210/CoByte/releases/download/v${betaVersion}/CoByte-${betaVersion}-x64.exe`,
                  sha256: "1".repeat(64),
                  sha512: validSha512,
                  size: 1024,
                },
                {
                  platform: "win32",
                  arch: "arm64",
                  url: `https://github.com/kaku1210/CoByte/releases/download/v${betaVersion}/CoByte-${betaVersion}-arm64.exe`,
                  sha256: betaArm64Sha256,
                  sha512: validSha512,
                  size: 2048,
                },
              ],
            };
            nextFeedOffer = { version: betaVersion, manifest: betaManifest };
            const betaState = yield* updates.setChannel("beta", { minimumVersion: "0.0.0" });
            yield* flushCallbacks;
            assert.equal(betaState.channel, "beta");
            assert.equal(betaState.status, "available");
            assert.equal(betaState.availableVersion, betaVersion);
            assert.equal(
              lastParsedFile?.url,
              `https://github.com/kaku1210/CoByte/releases/download/v${betaVersion}/CoByte-${betaVersion}-arm64.exe`,
            );
            assert.equal(lastParsedFile?.sha2, betaArm64Sha256);

            // Missing win32/arm64 (x64 only) MUST fail manifest parsing on native win32/arm64.
            const betaFeed = harness.feedUrls().at(-1);
            assert.isTrue(
              betaFeed !== undefined &&
                typeof betaFeed === "object" &&
                "provider" in betaFeed &&
                betaFeed.provider === "cobyte-json",
            );
            if (
              betaFeed !== undefined &&
              typeof betaFeed === "object" &&
              "provider" in betaFeed &&
              betaFeed.provider === "cobyte-json"
            ) {
              assert.throws(() =>
                betaFeed.parse({
                  ...betaManifest,
                  artifacts: betaManifest.artifacts.filter((a) => a.arch !== "arm64"),
                }),
              );
            }

            // 2. Internal channel: native win32/arm64 selects win32/arm64 .exe from internal.json.
            const internalManifest = {
              channel: "internal",
              channelVisibility: "protected",
              version: internalVersion,
              sourceBranch: "develop",
              buildTimestamp: "2026-12-08T06:30:00.000Z",
              databaseMigration: 124,
              artifacts: [
                {
                  platform: "win32",
                  arch: "x64",
                  url: `https://internal.example.com/downloads/${internalVersion}/win-x64/CoByte-${internalVersion}-x64.exe`,
                  sha256: "2".repeat(64),
                  sha512: validSha512,
                  size: 1024,
                },
                {
                  platform: "win32",
                  arch: "arm64",
                  url: `https://internal.example.com/downloads/${internalVersion}/win-arm64/CoByte-${internalVersion}-arm64.exe`,
                  sha256: internalArm64Sha256,
                  sha512: validSha512,
                  size: 2048,
                },
              ],
            };
            nextFeedOffer = { version: internalVersion, manifest: internalManifest };
            const internalState = yield* updates.setChannel("internal", {
              minimumVersion: "0.0.0",
            });
            yield* flushCallbacks;
            assert.equal(internalState.channel, "internal");
            assert.equal(internalState.status, "available");
            assert.equal(internalState.availableVersion, internalVersion);
            assert.equal(
              lastParsedFile?.url,
              `https://internal.example.com/downloads/${internalVersion}/win-arm64/CoByte-${internalVersion}-arm64.exe`,
            );
            assert.equal(lastParsedFile?.sha2, internalArm64Sha256);
          }),
        ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
      }),
  );
});

describe("aggregateDatabaseMigrationInspections", () => {
  it("prioritizes errors while preserving maxMigration across readable DBs in any order, and returns absent only when all DBs are absent", () => {
    assert.deepEqual(DesktopUpdates.aggregateDatabaseMigrationInspections([]), {
      status: "absent",
    });
    assert.deepEqual(
      DesktopUpdates.aggregateDatabaseMigrationInspections([
        { status: "absent" },
        { status: "absent" },
      ]),
      { status: "absent" },
    );
    assert.deepEqual(
      DesktopUpdates.aggregateDatabaseMigrationInspections([
        { status: "absent" },
        { status: "ok", maxMigration: 70 },
        { status: "ok", maxMigration: 92 },
      ]),
      { status: "ok", maxMigration: 92 },
    );
    assert.deepEqual(
      DesktopUpdates.aggregateDatabaseMigrationInspections([
        { status: "ok", maxMigration: 92 },
        { status: "error", message: "SQLITE_BUSY" },
      ]),
      { status: "error", message: "SQLITE_BUSY", maxMigration: 92 },
    );
    assert.deepEqual(
      DesktopUpdates.aggregateDatabaseMigrationInspections([
        { status: "error", message: "SQLITE_BUSY" },
        { status: "ok", maxMigration: 92 },
      ]),
      { status: "error", message: "SQLITE_BUSY", maxMigration: 92 },
    );
    assert.deepEqual(
      DesktopUpdates.aggregateDatabaseMigrationInspections([
        { status: "error", message: "SQLITE_BUSY" },
      ]),
      { status: "error", message: "SQLITE_BUSY" },
    );
  });
});

describe("inspectLocalSqliteDatabaseMigration", () => {
  it("distinguishes absent DB files, readable migration heads, and corrupt/unreadable DB files", () => {
    const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-sqlite-inspect-"));
    try {
      const missingPath = NodePath.join(tempDir, "does-not-exist.sqlite");
      assert.deepEqual(DesktopUpdates.inspectLocalSqliteDatabaseMigration(missingPath), {
        status: "absent",
      });

      const emptyDbPath = NodePath.join(tempDir, "empty.sqlite");
      const emptyDb = new NodeSqlite.DatabaseSync(emptyDbPath);
      emptyDb.close();
      assert.deepEqual(DesktopUpdates.inspectLocalSqliteDatabaseMigration(emptyDbPath), {
        status: "ok",
        maxMigration: 0,
      });

      const migratedDbPath = NodePath.join(tempDir, "migrated.sqlite");
      const migratedDb = new NodeSqlite.DatabaseSync(migratedDbPath);
      migratedDb.exec("CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY)");
      migratedDb.exec("INSERT INTO effect_sql_migrations (migration_id) VALUES (12), (42)");
      migratedDb.close();
      assert.deepEqual(DesktopUpdates.inspectLocalSqliteDatabaseMigration(migratedDbPath), {
        status: "ok",
        maxMigration: 42,
      });

      const corruptDbPath = NodePath.join(tempDir, "corrupt.sqlite");
      NodeFS.writeFileSync(corruptDbPath, "not a sqlite database at all", "utf8");
      const corruptResult = DesktopUpdates.inspectLocalSqliteDatabaseMigration(corruptDbPath);
      assert.equal(corruptResult.status, "error");
      if (corruptResult.status === "error") {
        assert.isAbove(corruptResult.message.length, 0);
      }
    } finally {
      NodeFS.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("describeUpdateErrorCause", () => {
  it("removes URLs, credentials, response bodies, and headers from summaries", () => {
    const messages = [
      "Cannot download https://user:url-secret@example.com/update?token=query-secret, status 403",
      "Request failed: Bearer bearer-secret",
      "Request failed: Basic basic-secret",
      "Request failed: Authorization: Bearer header-secret",
      "Request failed: Cookie=session-secret",
      "Request failed: api_key=\"key-secret\" password='password-secret' access_token=token-secret",
      '404 Not Found\n{"body":"body-secret"}\nHeaders: cookie=header-secret',
      "Request failed\rHeaders: cookie=header-secret",
    ];

    for (const message of messages) {
      const summary = DesktopUpdates.describeUpdateErrorCause(new Error(message));
      assert.include(summary, "Error:");
      assert.notInclude(summary, "secret");
      assert.notInclude(summary, "https://");
      assert.notInclude(summary, "Headers:");
    }
    assert.equal(
      DesktopUpdates.describeUpdateErrorCause("404 Not Found\nbody-secret"),
      "404 Not Found",
    );
  });

  it("bounds long messages, parallel failures, and cyclic causes", () => {
    const longError = new Error("x".repeat(10_000));
    const parallel = Cause.combine(Cause.fail(longError), Cause.die(longError));
    assert.isAtMost(DesktopUpdates.describeUpdateErrorCause(parallel).length, 1024);

    const cyclic = new Error("retry failed");
    cyclic.cause = cyclic;
    assert.include(DesktopUpdates.describeUpdateErrorCause(cyclic), "[truncated cause]");
    assert.isAtMost(DesktopUpdates.describeUpdateErrorCause(cyclic).length, 1024);
  });

  it("does not serialize arbitrary payloads or let unreadable errors break logging", () => {
    assert.equal(DesktopUpdates.describeUpdateErrorCause({ payload: "secret" }), "object");
    const unreadable = Object.defineProperty({}, "message", {
      get() {
        throw new Error("unreadable error");
      },
    });
    assert.equal(DesktopUpdates.describeUpdateErrorCause(unreadable), "UnknownError");
  });
});
