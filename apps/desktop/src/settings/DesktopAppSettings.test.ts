import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { symlinksSupported } from "@cobyte/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Tracer from "effect/Tracer";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { InternalDeviceTokenCiphertext } from "../electron/ElectronSafeStorage.ts";
import * as DesktopAppSettings from "./DesktopAppSettings.ts";

const DesktopSettingsPatch = Schema.Struct({
  linuxPasswordStore: Schema.optionalKey(
    Schema.Literals(["auto", "gnome-libsecret", "kwallet", "kwallet5", "kwallet6"]),
  ),
  mainWindowBounds: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        x: Schema.Number,
        y: Schema.Number,
        width: Schema.Number,
        height: Schema.Number,
      }),
    ),
  ),
  mainWindowMaximized: Schema.optionalKey(Schema.Boolean),
  serverExposureMode: Schema.optionalKey(Schema.Literals(["local-only", "network-accessible"])),
  tailscaleServeEnabled: Schema.optionalKey(Schema.Boolean),
  tailscaleServePort: Schema.optionalKey(Schema.Number),
  updateChannel: Schema.optionalKey(Schema.Literals(["latest", "stable", "beta", "internal"])),
  updateChannelConfiguredByUser: Schema.optionalKey(Schema.Boolean),
  wslBackendEnabled: Schema.optionalKey(Schema.Boolean),
  wslMode: Schema.optionalKey(Schema.Literals(["local", "wsl"])),
  wslDistro: Schema.optionalKey(Schema.NullOr(Schema.String)),
  wslOnly: Schema.optionalKey(Schema.Boolean),
});

const decodeDesktopSettingsPatch = Schema.decodeEffect(Schema.fromJsonString(DesktopSettingsPatch));
const encodeDesktopSettingsPatch = Schema.encodeEffect(Schema.fromJsonString(DesktopSettingsPatch));
const decodeInternalDeviceTokenCiphertext = Schema.decodeEffect(InternalDeviceTokenCiphertext);

function layerEnvironment(baseDir: string, appVersion = "0.0.17") {
  return DesktopEnvironment.layer({
    dirname: "/repo/apps/desktop/src",
    homeDirectory: baseDir,
    platform: "darwin",
    processArch: "x64",
    appVersion,
    appPath: "/repo",
    isPackaged: true,
    resourcesPath: "/missing/resources",
    runningUnderArm64Translation: false,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        DesktopConfig.layerTest({ COBYTE_HOME: baseDir }),
      ),
    ),
  );
}

const withSettings = <A, E, R>(
  effect: Effect.Effect<
    A,
    E,
    R | DesktopAppSettings.DesktopAppSettings | DesktopEnvironment.DesktopEnvironment
  >,
  options?: { readonly appVersion?: string },
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-desktop-settings-test-",
    });
    return yield* effect.pipe(
      Effect.provide(
        DesktopAppSettings.layer.pipe(
          Layer.provideMerge(layerEnvironment(baseDir, options?.appVersion)),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped);

function writeSettingsPatch(patch: typeof DesktopSettingsPatch.Type) {
  return Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const fileSystem = yield* FileSystem.FileSystem;
    const encoded = yield* encodeDesktopSettingsPatch(patch);
    yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
    yield* fileSystem.writeFileString(environment.desktopSettingsPath, `${encoded}\n`);
  });
}

describe("DesktopSettings", () => {
  it.effect("persists update-center switches and this machine's source path across reloads", () =>
    withSettings(
      Effect.gen(function* () {
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        assert.deepEqual((yield* settings.load).updateCenter, {
          checkingEnabled: true,
          quickUpdateEnabled: false,
          autoInstallQuickUpdate: false,
          allowRemoteQuickUpdate: false,
          sourcePath: null,
        });
        const preferences = {
          checkingEnabled: false,
          quickUpdateEnabled: true,
          autoInstallQuickUpdate: true,
          allowRemoteQuickUpdate: true,
          sourcePath: "D:\\开发\\cobyteplus",
        };
        yield* settings.setUpdateCenter(preferences);
        assert.deepEqual((yield* settings.load).updateCenter, preferences);
        yield* settings.setUpdateCenter(DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS.updateCenter);
        assert.deepEqual(
          (yield* settings.load).updateCenter,
          DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS.updateCenter,
        );
      }),
    ),
  );
  it.effect("keeps update-center switches saved with the retired CMD path", () =>
    withSettings(
      Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const fileSystem = yield* FileSystem.FileSystem;
        yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
        yield* fileSystem.writeFileString(
          environment.desktopSettingsPath,
          JSON.stringify({
            updateCenter: {
              checkingEnabled: false,
              quickUpdateEnabled: true,
              commandPath: "D:\\开发\\Migrate-CoByte-Plus.cmd",
            },
          }),
        );
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        assert.deepEqual((yield* settings.load).updateCenter, {
          checkingEnabled: false,
          quickUpdateEnabled: true,
          autoInstallQuickUpdate: false,
          allowRemoteQuickUpdate: false,
          sourcePath: null,
        });
      }),
    ),
  );
  it.effect("records one bounds operation span with its input attributes", () =>
    Effect.gen(function* () {
      const spans: Array<Tracer.Span> = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      yield* withSettings(
        Effect.gen(function* () {
          const settings = yield* DesktopAppSettings.DesktopAppSettings;
          yield* settings.setMainWindowBounds({ x: 10, y: 20, width: 900, height: 600 }, true);
        }),
      ).pipe(Effect.provideService(Tracer.Tracer, tracer));
      const operationSpans = spans.filter(
        (span) => span.name === "desktop.settings.setMainWindowBounds",
      );
      assert.lengthOf(operationSpans, 1);
      assert.deepEqual(Object.fromEntries(operationSpans[0]!.attributes), {
        x: 10,
        y: 20,
        width: 900,
        height: 600,
        isMaximized: true,
      });
      assert.equal(operationSpans[0]!.status._tag, "Ended");
    }),
  );

  it.effect(
    "persists disabling and re-enabling local execution without clearing backend settings",
    () =>
      withSettings(
        Effect.gen(function* () {
          const settings = yield* DesktopAppSettings.DesktopAppSettings;
          yield* settings.setWslBackendEnabled(true);
          yield* settings.setWslDistro("Ubuntu");
          yield* settings.setServerExposureMode("network-accessible");
          const before = yield* settings.get;
          assert.isTrue((yield* settings.setLocalEnvironmentEnabled(false)).changed);
          assert.deepEqual(yield* settings.load, { ...before, localEnvironmentEnabled: false });
          assert.isFalse((yield* settings.setLocalEnvironmentEnabled(false)).changed);
          yield* settings.setLocalEnvironmentEnabled(true);
          assert.deepEqual(yield* settings.load, before);
        }),
      ),
  );

  it.effect("falls back to defaults when the settings file is malformed", () =>
    withSettings(
      Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const fileSystem = yield* FileSystem.FileSystem;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
        yield* fileSystem.writeFileString(environment.desktopSettingsPath, "{not-json");

        assert.deepEqual(yield* settings.load, DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS);
      }),
    ),
  );

  it.effect("keeps saved preferences when a read fails before a bounds save", () =>
    withSettings(
      Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const fileSystem = yield* FileSystem.FileSystem;
        yield* writeSettingsPatch({ serverExposureMode: "network-accessible" });
        const cause = PlatformError.systemError({
          _tag: "PermissionDenied",
          module: "FileSystem",
          method: "readFileString",
          pathOrDescriptor: environment.desktopSettingsPath,
        });
        let failRead = true;
        const settings = yield* DesktopAppSettings.make.pipe(
          Effect.provideService(
            FileSystem.FileSystem,
            FileSystem.FileSystem.of({
              ...fileSystem,
              readFileString: (path) =>
                Effect.suspend(() => {
                  if (failRead && path === environment.desktopSettingsPath) {
                    failRead = false;
                    return Effect.fail(cause);
                  }
                  return fileSystem.readFileString(path);
                }),
            }),
          ),
        );

        yield* Effect.exit(settings.load);
        yield* Effect.exit(
          settings.setMainWindowBounds({ x: 10, y: 20, width: 900, height: 600 }, false),
        );

        const persisted = yield* decodeDesktopSettingsPatch(
          yield* fileSystem.readFileString(environment.desktopSettingsPath),
        );
        assert.equal(persisted.serverExposureMode, "network-accessible");
      }),
    ),
  );

  it.effect("loads lenient persisted desktop settings JSON", () =>
    withSettings(
      Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const fileSystem = yield* FileSystem.FileSystem;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
        yield* fileSystem.writeFileString(
          environment.desktopSettingsPath,
          `{
            // JSONC-style comments and trailing commas match server settings parsing.
            "serverExposureMode": "network-accessible",
            "tailscaleServeEnabled": true,
            "tailscaleServePort": 8443,
            "mainWindowBounds": { "x": 120, "y": 80, "width": 1280, "height": 900 },
          }\n`,
        );

        assert.deepEqual(yield* settings.load, {
          updateCenter: DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS.updateCenter,
          linuxPasswordStore: "auto",
          localEnvironmentEnabled: true,
          mainWindowBounds: { x: 120, y: 80, width: 1280, height: 900 },
          mainWindowMaximized: false,
          serverExposureMode: "network-accessible",
          tailscaleServeEnabled: true,
          tailscaleServePort: 8443,
          updateChannel: "latest",
          updateChannelConfiguredByUser: false,
          wslBackendEnabled: false,
          wslOnly: false,
          wslDistro: null,
        } satisfies DesktopAppSettings.DesktopSettings);
      }),
    ),
  );

  it.effect("keeps Local environment off when another value in the file is unreadable", () =>
    withSettings(
      Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const fileSystem = yield* FileSystem.FileSystem;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
        yield* fileSystem.writeFileString(
          environment.desktopSettingsPath,
          `{ "localEnvironmentEnabled": false, "serverExposureMode": "tailnet" }\n`,
        );

        assert.isFalse((yield* settings.load).localEnvironmentEnabled);
        yield* settings.setMainWindowBounds({ x: 10, y: 20, width: 800, height: 600 }, false);
        assert.include(
          yield* fileSystem.readFileString(environment.desktopSettingsPath),
          `"localEnvironmentEnabled":false`,
        );
      }),
    ),
  );

  it.effect("rejects window bounds that do not satisfy the domain schema", () =>
    withSettings(
      Effect.gen(function* () {
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        for (const bounds of [
          { x: 10.5, y: 20, width: 400, height: 360 },
          { x: 10, y: 20, width: 399, height: 360 },
          { x: 10, y: 20, width: 400, height: 359 },
        ]) {
          yield* writeSettingsPatch({
            mainWindowBounds: bounds,
            mainWindowMaximized: true,
            serverExposureMode: "network-accessible",
          });

          const loaded = yield* settings.load;
          assert.isNull(loaded.mainWindowBounds);
          assert.isFalse(loaded.mainWindowMaximized);
          assert.equal(loaded.serverExposureMode, "network-accessible");
        }
      }),
    ),
  );

  it.effect("persists sparse desktop settings documents", () =>
    withSettings(
      Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const fileSystem = yield* FileSystem.FileSystem;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;

        yield* settings.setMainWindowBounds({ x: -1200, y: 40, width: 400, height: 360 }, true);
        yield* settings.setServerExposureMode("network-accessible");

        const persisted = yield* decodeDesktopSettingsPatch(
          yield* fileSystem.readFileString(environment.desktopSettingsPath),
        );
        assert.deepEqual(persisted, {
          mainWindowBounds: { x: -1200, y: 40, width: 400, height: 360 },
          mainWindowMaximized: true,
          serverExposureMode: "network-accessible",
        } satisfies typeof DesktopSettingsPatch.Type);

        const restored = yield* Effect.gen(function* () {
          const freshSettings = yield* DesktopAppSettings.DesktopAppSettings;
          return yield* freshSettings.load;
        }).pipe(Effect.provide(DesktopAppSettings.layer));
        assert.deepEqual(restored.mainWindowBounds, persisted.mainWindowBounds);
        assert.isTrue(restored.mainWindowMaximized);
      }),
    ),
  );

  it.effect.skipIf(!symlinksSupported)(
    "saves through a symlinked settings file without replacing the link",
    () =>
      withSettings(
        Effect.gen(function* () {
          const environment = yield* DesktopEnvironment.DesktopEnvironment;
          const fileSystem = yield* FileSystem.FileSystem;
          const settings = yield* DesktopAppSettings.DesktopAppSettings;
          const dotfiles = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3-desktop-settings-dotfiles-",
          });
          const linkedSettingsPath = environment.path.join(dotfiles, "desktop-settings.json");
          yield* fileSystem.writeFileString(linkedSettingsPath, "{}\n");
          yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
          yield* fileSystem.symlink(linkedSettingsPath, environment.desktopSettingsPath);

          yield* settings.setServerExposureMode("network-accessible");

          assert.equal(
            yield* fileSystem.readLink(environment.desktopSettingsPath),
            linkedSettingsPath,
          );
          const persisted = yield* decodeDesktopSettingsPatch(
            yield* fileSystem.readFileString(linkedSettingsPath),
          );
          assert.equal(persisted.serverExposureMode, "network-accessible");
        }),
      ),
  );

  it.effect("removes its temporary file when replacing the settings file fails", () =>
    withSettings(
      Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const fileSystem = yield* FileSystem.FileSystem;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        yield* fileSystem.makeDirectory(`${environment.desktopSettingsPath}/occupied`, {
          recursive: true,
        });

        const error = yield* settings.setServerExposureMode("network-accessible").pipe(Effect.flip);

        assert.equal(error.operation, "replace-settings-file");
        assert.deepEqual(
          (yield* fileSystem.readDirectory(environment.stateDir)).filter((name) =>
            name.endsWith(".tmp"),
          ),
          [],
        );
      }),
    ),
  );

  it.effect("migrates legacy implicit update channels to the runtime default", () =>
    withSettings(
      Effect.gen(function* () {
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        yield* writeSettingsPatch({
          serverExposureMode: "local-only",
          updateChannel: "latest",
        });

        assert.deepEqual(yield* settings.load, {
          updateCenter: DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS.updateCenter,
          linuxPasswordStore: "auto",
          localEnvironmentEnabled: true,
          mainWindowBounds: null,
          mainWindowMaximized: false,
          serverExposureMode: "local-only",
          tailscaleServeEnabled: false,
          tailscaleServePort: 443,
          updateChannel: "beta",
          updateChannelConfiguredByUser: false,
          wslBackendEnabled: false,
          wslOnly: false,
          wslDistro: null,
        } satisfies DesktopAppSettings.DesktopSettings);
      }),
      { appVersion: "0.0.17-beta.20260415.1" },
    ),
  );

  it.effect("preserves explicit stable update channel on beta builds", () =>
    withSettings(
      Effect.gen(function* () {
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        yield* writeSettingsPatch({
          serverExposureMode: "local-only",
          updateChannel: "latest",
          updateChannelConfiguredByUser: true,
        });

        assert.deepEqual(yield* settings.load, {
          updateCenter: DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS.updateCenter,
          linuxPasswordStore: "auto",
          localEnvironmentEnabled: true,
          mainWindowBounds: null,
          mainWindowMaximized: false,
          serverExposureMode: "local-only",
          tailscaleServeEnabled: false,
          tailscaleServePort: 443,
          updateChannel: "latest",
          updateChannelConfiguredByUser: true,
          wslBackendEnabled: false,
          wslOnly: false,
          wslDistro: null,
        } satisfies DesktopAppSettings.DesktopSettings);
      }),
      { appVersion: "0.0.17-beta.20260415.1" },
    ),
  );

  it.effect("drops legacy nightly updateChannel and preserves other settings", () =>
    withSettings(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        yield* fileSystem.makeDirectory(environment.path.dirname(environment.desktopSettingsPath), {
          recursive: true,
        });
        yield* fileSystem.writeFileString(
          environment.desktopSettingsPath,
          JSON.stringify({
            serverExposureMode: "network-accessible",
            updateChannel: "nightly",
            updateChannelConfiguredByUser: true,
          }),
        );

        const loaded = yield* settings.load;
        assert.equal(loaded.serverExposureMode, "network-accessible");
        assert.equal(loaded.updateChannel, "stable");
      }),
      { appVersion: "0.1.0" },
    ),
  );

  it.effect("persists wsl backend toggle and normalizes invalid distro names", () =>
    withSettings(
      Effect.gen(function* () {
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        const enable = yield* settings.setWslBackendEnabled(true);
        assert.isTrue(enable.changed);
        assert.equal(enable.settings.wslBackendEnabled, true);

        const distro = yield* settings.setWslDistro("Ubuntu-22.04");
        assert.isTrue(distro.changed);
        assert.equal(distro.settings.wslDistro, "Ubuntu-22.04");

        const reloaded = yield* settings.load;
        assert.equal(reloaded.wslBackendEnabled, true);
        assert.equal(reloaded.wslDistro, "Ubuntu-22.04");

        const reject = yield* settings.setWslDistro("bad name!");
        assert.equal(reject.settings.wslDistro, null);

        const noop = yield* settings.setWslDistro(null);
        assert.isFalse(noop.changed);
      }),
    ),
  );

  it.effect("applies WSL Windows fallback with persisted and volatile updates", () =>
    withSettings(
      Effect.gen(function* () {
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        yield* settings.setWslBackendEnabled(true);
        yield* settings.setWslOnly(true);

        const persistedFallback = yield* settings.applyWslWindowsFallback;
        assert.isTrue(persistedFallback.changed);
        assert.equal(persistedFallback.settings.wslBackendEnabled, false);
        assert.equal(persistedFallback.settings.wslOnly, false);

        const persistedReload = yield* settings.load;
        assert.equal(persistedReload.wslBackendEnabled, false);
        assert.equal(persistedReload.wslOnly, false);

        yield* settings.setWslBackendEnabled(true);
        yield* settings.setWslOnly(true);

        const volatileFallback = yield* settings.applyWslWindowsFallbackInMemory;
        assert.isTrue(volatileFallback.changed);
        assert.equal(volatileFallback.settings.wslBackendEnabled, false);
        assert.equal(volatileFallback.settings.wslOnly, false);

        const current = yield* settings.get;
        assert.equal(current.wslBackendEnabled, false);
        assert.equal(current.wslOnly, false);

        const diskReload = yield* settings.load;
        assert.equal(diskReload.wslBackendEnabled, true);
        assert.equal(diskReload.wslOnly, true);
      }),
    ),
  );

  it.effect("migrates legacy wslMode=wsl to wslBackendEnabled on load", () =>
    withSettings(
      Effect.gen(function* () {
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        yield* writeSettingsPatch({
          wslMode: "wsl",
          wslDistro: "Ubuntu-22.04",
        });
        const loaded = yield* settings.load;
        assert.equal(loaded.wslBackendEnabled, true);
        assert.equal(loaded.wslDistro, "Ubuntu-22.04");
      }),
    ),
  );

  it.effect("persists and clears encrypted Internal device registration metadata", () =>
    withSettings(
      Effect.gen(function* () {
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        const token = yield* decodeInternalDeviceTokenCiphertext("safeStorage:v1:Y2lwaGVydGV4dA==");
        const metadata = {
          deviceId: "device-01",
          registeredAt: "2026-12-06T12:00:00.000Z",
          expiresAt: "2026-12-13T12:00:00.000Z",
          relayOrigin: "https://relay.cobyte.internal",
        };

        const saved = yield* settings.setInternalDeviceRegistration({ token, metadata });
        assert.isTrue(saved.changed);
        assert.equal(saved.settings.internalDeviceToken, token);
        assert.deepEqual(saved.settings.internalDeviceRegistration, metadata);

        const reloaded = yield* settings.load;
        assert.equal(reloaded.internalDeviceToken, token);
        assert.deepEqual(reloaded.internalDeviceRegistration, metadata);

        const cleared = yield* settings.clearInternalDeviceRegistration();
        assert.isTrue(cleared.changed);
        assert.isUndefined(cleared.settings.internalDeviceToken);
        assert.isUndefined(cleared.settings.internalDeviceRegistration);

        const afterClear = yield* settings.load;
        assert.isUndefined(afterClear.internalDeviceToken);
        assert.isUndefined(afterClear.internalDeviceRegistration);
      }),
    ),
  );

  it.effect(
    "generates a stable internalDeviceId once and persists updateReleaseFloor across reloads",
    () =>
      withSettings(
        Effect.gen(function* () {
          const settings = yield* DesktopAppSettings.DesktopAppSettings;
          const firstId = yield* settings.getOrCreateInternalDeviceId;
          assert.match(firstId, /^[0-9a-f-]{36}$/i);
          assert.equal(yield* settings.getOrCreateInternalDeviceId, firstId);
          assert.equal((yield* settings.load).internalDeviceId, firstId);

          const savedFloor = yield* settings.setUpdateReleaseFloor("1.2.5-beta.20261208.1");
          assert.isTrue(savedFloor.changed);
          assert.equal((yield* settings.load).updateReleaseFloor, "1.2.5-beta.20261208.1");

          const clearedFloor = yield* settings.setUpdateReleaseFloor(null);
          assert.isTrue(clearedFloor.changed);
          assert.isUndefined((yield* settings.load).updateReleaseFloor);
          assert.isFalse((yield* settings.setUpdateReleaseFloor(null)).changed);
        }),
      ),
  );

  it.effect(
    "persists updateChannel and updateReleaseFloor atomically and rolls back both on write failure",
    () =>
      withSettings(
        Effect.gen(function* () {
          const environment = yield* DesktopEnvironment.DesktopEnvironment;
          const fileSystem = yield* FileSystem.FileSystem;
          let failNextRename = false;
          let renameCount = 0;

          const settings = yield* DesktopAppSettings.make.pipe(
            Effect.provideService(
              FileSystem.FileSystem,
              FileSystem.FileSystem.of({
                ...fileSystem,
                rename: (oldPath, newPath) =>
                  Effect.suspend(() => {
                    renameCount += 1;
                    if (failNextRename && newPath === environment.desktopSettingsPath) {
                      failNextRename = false;
                      return Effect.fail(
                        PlatformError.systemError({
                          _tag: "PermissionDenied",
                          module: "FileSystem",
                          method: "rename",
                          pathOrDescriptor: newPath,
                        }),
                      );
                    }
                    return fileSystem.rename(oldPath, newPath);
                  }),
              }),
            ),
          );

          const initial = yield* settings.setUpdateChannel("beta", {
            releaseFloor: "1.2.5-beta.20261208.1",
          });
          assert.isTrue(initial.changed);
          assert.equal(renameCount, 1);
          assert.equal(initial.settings.updateChannel, "beta");
          assert.equal(initial.settings.updateReleaseFloor, "1.2.5-beta.20261208.1");

          // Inject a failure during atomic replace; neither in-memory nor persisted state may tear.
          failNextRename = true;
          const writeError = yield* settings
            .setUpdateChannel("stable", { releaseFloor: "1.2.3" })
            .pipe(Effect.flip);
          assert.equal(writeError._tag, "DesktopSettingsWriteError");
          assert.equal(writeError.operation, "replace-settings-file");

          const inMemory = yield* settings.get;
          assert.equal(inMemory.updateChannel, "beta");
          assert.equal(inMemory.updateReleaseFloor, "1.2.5-beta.20261208.1");

          const reloaded = yield* settings.load;
          assert.equal(reloaded.updateChannel, "beta");
          assert.equal(reloaded.updateReleaseFloor, "1.2.5-beta.20261208.1");
        }),
      ),
  );

  it.effect(
    "clears Internal device registration and switches channel/floor in one atomic write with rollback on failure",
    () =>
      withSettings(
        Effect.gen(function* () {
          const environment = yield* DesktopEnvironment.DesktopEnvironment;
          const fileSystem = yield* FileSystem.FileSystem;
          const token = yield* decodeInternalDeviceTokenCiphertext(
            "safeStorage:v1:Y2lwaGVydGV4dA==",
          );
          const metadata = {
            deviceId: "device-atomic-clear",
            registeredAt: "2026-12-08T12:00:00.000Z",
            relayOrigin: "https://relay.cobyte.internal",
          };
          let failNextRename = false;
          let renameCount = 0;

          const settings = yield* DesktopAppSettings.make.pipe(
            Effect.provideService(
              FileSystem.FileSystem,
              FileSystem.FileSystem.of({
                ...fileSystem,
                rename: (oldPath, newPath) =>
                  Effect.suspend(() => {
                    renameCount += 1;
                    if (failNextRename && newPath === environment.desktopSettingsPath) {
                      failNextRename = false;
                      return Effect.fail(
                        PlatformError.systemError({
                          _tag: "PermissionDenied",
                          module: "FileSystem",
                          method: "rename",
                          pathOrDescriptor: newPath,
                        }),
                      );
                    }
                    return fileSystem.rename(oldPath, newPath);
                  }),
              }),
            ),
          );

          yield* settings.setUpdateChannel("internal", {
            releaseFloor: "0.2.0-internal.20261208.1",
          });
          yield* settings.setInternalDeviceRegistration({ token, metadata });
          const renamesBeforeClear = renameCount;

          // Inject disk write failure: neither credentials nor channel/floor may tear.
          failNextRename = true;
          const writeError = yield* settings
            .clearInternalDeviceRegistration({
              nextChannel: "stable",
              nextReleaseFloor: "0.2.0-internal.20261208.1",
            })
            .pipe(Effect.flip);
          assert.equal(writeError._tag, "DesktopSettingsWriteError");
          assert.equal(writeError.operation, "replace-settings-file");

          const inMemoryAfterFailure = yield* settings.get;
          assert.equal(inMemoryAfterFailure.updateChannel, "internal");
          assert.equal(inMemoryAfterFailure.internalDeviceToken, token);
          assert.deepEqual(inMemoryAfterFailure.internalDeviceRegistration, metadata);

          const reloadedAfterFailure = yield* settings.load;
          assert.equal(reloadedAfterFailure.updateChannel, "internal");
          assert.equal(reloadedAfterFailure.internalDeviceToken, token);
          assert.deepEqual(reloadedAfterFailure.internalDeviceRegistration, metadata);

          // On success, credentials clear and channel/floor switch in exactly one atomic rename.
          const renamesBeforeSuccess = renameCount;
          const cleared = yield* settings.clearInternalDeviceRegistration({
            nextChannel: "stable",
            nextReleaseFloor: "0.2.0-internal.20261208.1",
          });
          assert.isTrue(cleared.changed);
          assert.equal(renameCount - renamesBeforeSuccess, 1);
          assert.isAbove(renamesBeforeSuccess, renamesBeforeClear);
          assert.equal(cleared.settings.updateChannel, "stable");
          assert.equal(cleared.settings.updateReleaseFloor, "0.2.0-internal.20261208.1");
          assert.isUndefined(cleared.settings.internalDeviceToken);
          assert.isUndefined(cleared.settings.internalDeviceRegistration);

          const reloadedAfterSuccess = yield* settings.load;
          assert.equal(reloadedAfterSuccess.updateChannel, "stable");
          assert.equal(reloadedAfterSuccess.updateReleaseFloor, "0.2.0-internal.20261208.1");
          assert.isUndefined(reloadedAfterSuccess.internalDeviceToken);
          assert.isUndefined(reloadedAfterSuccess.internalDeviceRegistration);
        }),
      ),
  );
});
