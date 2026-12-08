import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE,
  DESKTOP_UPDATE_RESTART_MARKER_FILE,
  type DesktopUpdateState,
} from "@cobyte/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as PlatformError from "effect/PlatformError";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as ElectronUpdater from "../electron/ElectronUpdater.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopSshEnvironment from "../ssh/DesktopSshEnvironment.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopWslEnvironment from "../wsl/DesktopWslEnvironment.ts";
import * as DesktopUpdates from "./DesktopUpdates.ts";

export const flushCallbacks = Effect.yieldNow;

export interface UpdatesHarnessOptions {
  readonly checkForUpdates?: Effect.Effect<
    void,
    ElectronUpdater.ElectronUpdaterCheckForUpdatesError
  >;
  readonly beforeSetUpdateChannel?: Effect.Effect<void>;
  readonly beforeClearInternalDeviceRegistration?: Effect.Effect<void>;
  readonly setUpdateChannelError?: DesktopAppSettings.DesktopSettingsWriteError;
  readonly clearInternalDeviceRegistrationError?: DesktopAppSettings.DesktopSettingsWriteError;
  readonly settingsLayer?:
    | typeof DesktopAppSettings.layer
    | Layer.Layer<DesktopAppSettings.DesktopAppSettings>;
  readonly setDisableDifferentialDownload?: Effect.Effect<void>;
  readonly downloadUpdate?: Effect.Effect<void, ElectronUpdater.ElectronUpdaterDownloadUpdateError>;
  readonly quitAndInstall?: Effect.Effect<void, ElectronUpdater.ElectronUpdaterQuitAndInstallError>;
  readonly stopBackend?: Effect.Effect<void>;
  readonly startBackend?: Effect.Effect<void>;
  readonly backendDesiredRunning?: boolean;
  readonly backendInstances?: ReadonlyArray<DesktopBackendPool.DesktopBackendInstance>;
  readonly env?: Record<string, string | undefined>;
  readonly platform?: NodeJS.Platform;
  readonly processArch?: NodeJS.Architecture;
  readonly packageType?: string | undefined;
  readonly installRecord?: string | undefined;
  readonly appUpdateYml?: string | undefined;
  readonly packageJson?: string | undefined;
  readonly appVersion?: string;
  /** Starts from in-memory settings with this track saved, as after a restart. */
  readonly savedChannel?: DesktopAppSettings.DesktopSettings["updateChannel"];
  /** Starts from in-memory settings with this persisted cross-track release floor. */
  readonly savedReleaseFloor?: string | undefined;
  /** Overrides initial settings fields when using the in-memory settings harness. */
  readonly initialSettings?: Partial<DesktopAppSettings.DesktopSettings>;
  /** Custom ElectronSafeStorage implementation for testing encryption/decryption flows. */
  readonly safeStorage?: ElectronSafeStorage.ElectronSafeStorage["Service"];
  /** Custom fetch used for Internal Release Relay enrollment and revocation HTTP calls. */
  readonly relayFetch?: (input: string, init?: RequestInit) => Promise<Response>;
  /** Explicit loopback HTTP override for Internal Release Relay tests. */
  readonly allowLoopbackInternalRelay?: boolean;
  /** Mock local database migration inspection result or path-aware inspector for compatibility checks. */
  readonly localDatabaseMigration?:
    | number
    | DesktopUpdates.LocalDatabaseMigrationInspection
    | ((databasePath: string) => DesktopUpdates.LocalDatabaseMigrationInspection)
    | undefined;
  /** Optional custom resolver for managed SQLite database targets. */
  readonly managedDatabaseTargets?:
    | Effect.Effect<ReadonlyArray<DesktopUpdates.ManagedDatabaseTarget>>
    | undefined;
  /** Optional WSL environment stub for cross-platform Windows + WSL database inspection tests. */
  readonly wslEnvironment?: DesktopWslEnvironment.DesktopWslEnvironmentTestStub | undefined;
  /** Optional resolver returning the database migration floor for Stable candidate versions. */
  readonly stableReleaseDatabaseMigration?: (version: string) => number | undefined;
  /** Adds a WSL backend beside the primary, as on a Windows host with WSL enabled. */
  readonly wslBackend?: boolean;
}

export function makeHarness(options: UpdatesHarnessOptions = {}) {
  let checkCount = 0;
  let quitAndInstallCount = 0;
  let downloadCount = 0;
  let allowDowngrade = false;
  const checkAllowedDowngrade: boolean[] = [];
  let fullChangelog = false;
  const feedUrls: ElectronUpdater.ElectronUpdaterFeedUrl[] = [];
  const listeners = new Map<string, Set<(...args: readonly unknown[]) => void>>();
  const sentStates: DesktopUpdateState[] = [];
  const installSteps: string[] = [];

  const addListener = (eventName: string, listener: (...args: readonly unknown[]) => void) => {
    const eventListeners = listeners.get(eventName) ?? new Set();
    eventListeners.add(listener);
    listeners.set(eventName, eventListeners);
  };

  const removeListener = (eventName: string, listener: (...args: readonly unknown[]) => void) => {
    const eventListeners = listeners.get(eventName);
    if (!eventListeners) {
      return;
    }
    eventListeners.delete(listener);
    if (eventListeners.size === 0) {
      listeners.delete(eventName);
    }
  };

  const layerUpdater = Layer.succeed(ElectronUpdater.ElectronUpdater, {
    setFeedURL: (options) =>
      Effect.sync(() => {
        feedUrls.push(options);
      }),
    setAutoDownload: () => Effect.void,
    setAutoInstallOnAppQuit: () => Effect.void,
    setChannel: () => Effect.void,
    setAllowPrerelease: () => Effect.void,
    allowDowngrade: Effect.sync(() => allowDowngrade),
    setAllowDowngrade: (value) =>
      Effect.sync(() => {
        allowDowngrade = value;
      }),
    setFullChangelog: (value) =>
      Effect.sync(() => {
        fullChangelog = value;
      }),
    setDisableDifferentialDownload: () => options.setDisableDifferentialDownload ?? Effect.void,
    checkForUpdates: Effect.sync(() => {
      checkCount += 1;
      checkAllowedDowngrade.push(allowDowngrade);
    }).pipe(Effect.andThen(options.checkForUpdates ?? Effect.void)),
    downloadUpdate: Effect.sync(() => {
      downloadCount += 1;
    }).pipe(Effect.andThen(options.downloadUpdate ?? Effect.void)),
    quitAndInstall: () =>
      Effect.sync(() => {
        quitAndInstallCount += 1;
        installSteps.push("quitAndInstall");
      }).pipe(Effect.andThen(options.quitAndInstall ?? Effect.void)),
    on: (eventName, listener) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          addListener(eventName, listener as unknown as (...args: readonly unknown[]) => void);
        }),
        () =>
          Effect.sync(() => {
            removeListener(eventName, listener as unknown as (...args: readonly unknown[]) => void);
          }),
      ).pipe(Effect.asVoid),
  } satisfies ElectronUpdater.ElectronUpdater["Service"]);

  const layerWindow = Layer.succeed(ElectronWindow.ElectronWindow, {
    create: () => Effect.die("unexpected BrowserWindow creation"),
    main: Effect.succeedNone,
    currentMainOrFirst: Effect.succeedNone,
    focusedMainOrFirst: Effect.succeedNone,
    setMain: () => Effect.void,
    clearMain: () => Effect.void,
    prepareReveal: () => Effect.succeed(false),
    reveal: () => Effect.void,
    sendAll: (_channel, state) =>
      Effect.sync(() => {
        sentStates.push(state as DesktopUpdateState);
      }),
    destroyAll: Effect.sync(() => {
      installSteps.push("destroyAll");
    }),
    syncAllAppearance: () => Effect.void,
  } satisfies ElectronWindow.ElectronWindow["Service"]);

  const layerSshEnvironment = Layer.mock(DesktopSshEnvironment.DesktopSshEnvironment, {
    closeAllTunnels: Effect.sync(() => {
      installSteps.push("closeSshTunnels");
    }),
  });

  let backendDesiredRunning = options.backendDesiredRunning ?? true;
  const stubBackendInstance: DesktopBackendPool.DesktopBackendInstance = {
    id: DesktopBackendPool.PRIMARY_INSTANCE_ID,
    label: Effect.succeed("Windows"),
    start: Effect.sync(() => {
      backendDesiredRunning = true;
      installSteps.push("startBackend");
    }).pipe(Effect.andThen(options.startBackend ?? Effect.void)),
    stop: () =>
      Effect.sync(() => {
        backendDesiredRunning = false;
      }).pipe(Effect.andThen(options.stopBackend ?? Effect.void)),
    currentConfig: Effect.succeedNone,
    snapshot: Effect.sync(() => ({
      desiredRunning: backendDesiredRunning,
      ready: false,
      activePid: Option.none(),
      restartAttempt: 0,
      restartScheduled: false,
    })),
    waitForReady: () => Effect.succeed(true),
  };
  const layerBackend = DesktopBackendPool.layerTest(
    options.backendInstances ??
      (options.wslBackend
        ? [
            stubBackendInstance,
            {
              ...stubBackendInstance,
              id: DesktopBackendPool.BackendInstanceId("wsl:Ubuntu"),
              label: Effect.succeed("Ubuntu"),
            },
          ]
        : [stubBackendInstance]),
  );

  const layerEnvironment = DesktopEnvironment.layer({
    dirname: "/repo/apps/desktop/src",
    homeDirectory: `/tmp/t3-desktop-updates-home-${process.pid}`,
    platform: options.platform ?? "darwin",
    processArch: options.processArch ?? "x64",
    appVersion: options.appVersion ?? "1.2.3",
    appPath: "/repo",
    isPackaged: true,
    resourcesPath: "/missing/resources",
    runningUnderArm64Translation: false,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        DesktopConfig.layerTest({
          COBYTE_HOME: `/tmp/t3-desktop-updates-test-${process.pid}`,
          COBYTE_DESKTOP_MOCK_UPDATES: "true",
          COBYTE_DESKTOP_MOCK_UPDATE_SERVER_PORT: "4141",
          ...options.env,
        }),
      ),
    ),
  );

  let nextTestDeviceId = 0;
  let testSettings: DesktopAppSettings.DesktopSettings = {
    ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
    ...(options.savedChannel === undefined
      ? {}
      : { updateChannel: options.savedChannel, updateChannelConfiguredByUser: true }),
    ...(options.savedReleaseFloor === undefined
      ? {}
      : { updateReleaseFloor: options.savedReleaseFloor }),
    ...options.initialSettings,
  };
  const setUpdateChannelError = options.setUpdateChannelError;
  const clearInternalDeviceRegistrationError = options.clearInternalDeviceRegistrationError;
  const useInMemorySettings = Boolean(
    setUpdateChannelError ||
    clearInternalDeviceRegistrationError ||
    options.beforeSetUpdateChannel ||
    options.beforeClearInternalDeviceRegistration ||
    options.savedChannel ||
    options.savedReleaseFloor !== undefined ||
    options.initialSettings !== undefined,
  );
  const layerSettings = options.settingsLayer
    ? options.settingsLayer
    : useInMemorySettings
      ? Layer.succeed(DesktopAppSettings.DesktopAppSettings, {
          get: Effect.sync(() => testSettings),
          load: Effect.sync(() => testSettings),
          setUpdateCenter: () => Effect.die("unexpected update center settings change"),
          setMainWindowBounds: () => Effect.die("unexpected main window bounds update"),
          setServerExposureMode: () => Effect.die("unexpected server exposure update"),
          setTailscaleServe: () => Effect.die("unexpected Tailscale Serve update"),
          setUpdateChannel: (channel, channelOptions) =>
            setUpdateChannelError
              ? Effect.fail(setUpdateChannelError)
              : (options.beforeSetUpdateChannel ?? Effect.void).pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      let next =
                        testSettings.updateChannel === channel
                          ? testSettings
                          : {
                              ...testSettings,
                              updateChannel: channel,
                              updateChannelConfiguredByUser: true,
                            };
                      if (channelOptions !== undefined && "releaseFloor" in channelOptions) {
                        const normalized = channelOptions.releaseFloor?.trim() || undefined;
                        if (next.updateReleaseFloor !== normalized) {
                          if (normalized === undefined) {
                            const { updateReleaseFloor: _floor, ...rest } = next;
                            next = rest;
                          } else {
                            next = { ...next, updateReleaseFloor: normalized };
                          }
                        }
                      }
                      const changed = next !== testSettings;
                      testSettings = next;
                      return { settings: testSettings, changed };
                    }),
                  ),
                ),
          setUpdateReleaseFloor: (floor) =>
            Effect.sync(() => {
              const normalized = floor?.trim() || undefined;
              const changed = testSettings.updateReleaseFloor !== normalized;
              if (normalized === undefined) {
                const { updateReleaseFloor: _floor, ...rest } = testSettings;
                testSettings = rest;
              } else {
                testSettings = { ...testSettings, updateReleaseFloor: normalized };
              }
              return { settings: testSettings, changed };
            }),
          getOrCreateInternalDeviceId: Effect.sync(() => {
            if (testSettings.internalDeviceId) return testSettings.internalDeviceId;
            const generated = `00000000-0000-4000-8000-${String(++nextTestDeviceId).padStart(12, "0")}`;
            testSettings = { ...testSettings, internalDeviceId: generated };
            return generated;
          }),
          setInternalDeviceRegistration: ({ token, metadata }) =>
            Effect.sync(() => {
              testSettings = {
                ...testSettings,
                internalDeviceToken: token,
                internalDeviceRegistration: metadata,
              };
              return { settings: testSettings, changed: true };
            }),
          clearInternalDeviceRegistration: (clearOptions) =>
            clearInternalDeviceRegistrationError
              ? Effect.fail(clearInternalDeviceRegistrationError)
              : (options.beforeClearInternalDeviceRegistration ?? Effect.void).pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      const {
                        internalDeviceToken: _token,
                        internalDeviceRegistration: _registration,
                        ...rest
                      } = testSettings;
                      let next: DesktopAppSettings.DesktopSettings = rest;
                      if (clearOptions?.nextChannel !== undefined) {
                        next = {
                          ...next,
                          updateChannel: clearOptions.nextChannel,
                          updateChannelConfiguredByUser: true,
                        };
                      }
                      if (clearOptions !== undefined && "nextReleaseFloor" in clearOptions) {
                        const normalized = clearOptions.nextReleaseFloor?.trim() || undefined;
                        if (normalized === undefined) {
                          const { updateReleaseFloor: _floor, ...withoutFloor } = next;
                          next = withoutFloor;
                        } else {
                          next = { ...next, updateReleaseFloor: normalized };
                        }
                      }
                      testSettings = next;
                      return { settings: testSettings, changed: true };
                    }),
                  ),
                ),
          setWslBackendEnabled: () => Effect.die("unexpected WSL backend toggle"),
          setWslDistro: () => Effect.die("unexpected WSL distro change"),
          setLocalEnvironmentEnabled: () => Effect.die("unexpected local environment toggle"),
          setWslOnly: () => Effect.die("unexpected WSL-only toggle"),
          applyWslWindowsFallback: Effect.die("unexpected WSL Windows fallback"),
          applyWslWindowsFallbackInMemory: Effect.die("unexpected WSL Windows fallback"),
        } satisfies DesktopAppSettings.DesktopAppSettings["Service"])
      : DesktopAppSettings.layer;

  const updateRestartMarkers = new Set<string>();
  const updateMarkerContents = new Map<string, string>();
  const installRecords = new Map<string, string>();
  const deletedFiles = new Set<string>();
  let previousInstallRecord = options.installRecord;
  const isInstallRecord = (path: string) =>
    path.endsWith(DesktopUpdates.DESKTOP_UPDATE_INSTALL_RECORD_FILE);
  const layerFileSystem = FileSystem.layerNoop({
    readFileString: (path) => {
      const normalizedPath = path.replaceAll("\\", "/");
      const content =
        normalizedPath.endsWith("/app-update.yml") && options.appUpdateYml !== undefined
          ? options.appUpdateYml
          : normalizedPath === "/repo/package.json" && options.packageJson !== undefined
            ? options.packageJson
            : isInstallRecord(path)
              ? (installRecords.get(path) ?? previousInstallRecord)
              : normalizedPath === "/missing/resources/package-type"
                ? options.packageType
                : undefined;
      return content !== undefined
        ? Effect.succeed(content)
        : Effect.fail(
            PlatformError.systemError({
              module: "FileSystem",
              method: "readFileString",
              _tag: "NotFound",
              pathOrDescriptor: path,
            }),
          );
    },
    exists: (path) => Effect.succeed(!deletedFiles.has(path)),
    makeDirectory: () => Effect.void,
    writeFileString: (path, data) =>
      Effect.sync(() => {
        if (isInstallRecord(path)) installRecords.set(path, data);
        else {
          if (path.endsWith(DESKTOP_UPDATE_RESTART_MARKER_FILE)) updateRestartMarkers.add(path);
          updateMarkerContents.set(path, data);
        }
      }),
    rename: (from, to) =>
      Effect.sync(() => {
        const contents = updateMarkerContents.get(from);
        if (contents !== undefined) updateMarkerContents.set(to, contents);
        updateMarkerContents.delete(from);
      }),
    remove: (path) =>
      Effect.sync(() => {
        updateRestartMarkers.delete(path);
        updateMarkerContents.delete(path);
        installRecords.delete(path);
        if (isInstallRecord(path)) previousInstallRecord = undefined;
      }),
  });

  const extraLayers = Layer.mergeAll(
    options.safeStorage
      ? Layer.succeed(ElectronSafeStorage.ElectronSafeStorage, options.safeStorage)
      : Layer.empty,
    options.relayFetch
      ? Layer.succeed(DesktopUpdates.InternalRelayFetch, options.relayFetch)
      : Layer.empty,
    options.allowLoopbackInternalRelay !== undefined
      ? Layer.succeed(
          DesktopUpdates.InternalRelayLoopbackAllowed,
          options.allowLoopbackInternalRelay,
        )
      : Layer.empty,
    options.localDatabaseMigration !== undefined
      ? Layer.succeed(DesktopUpdates.LocalDatabaseMigrationReader, (databasePath) => {
          const configured = options.localDatabaseMigration;
          if (typeof configured === "function") {
            return configured(databasePath);
          }
          return typeof configured === "number"
            ? { status: "ok", maxMigration: configured }
            : configured!;
        })
      : Layer.empty,
    options.managedDatabaseTargets !== undefined
      ? Layer.succeed(DesktopUpdates.ManagedDatabaseTargetsResolver, options.managedDatabaseTargets)
      : Layer.empty,
    options.wslEnvironment !== undefined
      ? DesktopWslEnvironment.layerTest(options.wslEnvironment)
      : Layer.empty,
    options.stableReleaseDatabaseMigration !== undefined
      ? Layer.succeed(
          DesktopUpdates.StableReleaseDatabaseMigrationResolver,
          options.stableReleaseDatabaseMigration,
        )
      : Layer.empty,
  );

  const layer = DesktopUpdates.layer.pipe(
    Layer.provide(layerFileSystem),
    Layer.provideMerge(extraLayers),
    Layer.provideMerge(layerUpdater),
    Layer.provideMerge(layerWindow),
    Layer.provideMerge(layerBackend),
    Layer.provideMerge(layerSshEnvironment),
    Layer.provideMerge(DesktopState.layer),
    Layer.provideMerge(layerSettings),
    Layer.provideMerge(
      DesktopConfig.layerTest({
        COBYTE_HOME: `/tmp/t3-desktop-updates-test-${process.pid}`,
        COBYTE_DESKTOP_MOCK_UPDATES: "true",
        COBYTE_DESKTOP_MOCK_UPDATE_SERVER_PORT: "4141",
        ...options.env,
      }),
    ),
    Layer.provideMerge(layerEnvironment),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

  return {
    layer,
    layerSettings,
    checkCount: () => checkCount,
    quitAndInstalls: () => quitAndInstallCount,
    installSteps,
    updateRestartMarkers,
    updateInProgressMarker: () =>
      [...updateMarkerContents].find(([path]) =>
        path.endsWith(DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE),
      )?.[1],
    installRecords,
    /** Paths removed behind the app's back, as by a cache cleaner. */
    deletedFiles,
    previousInstallRecord: () => previousInstallRecord,
    downloadCount: () => downloadCount,
    feedUrls: (): ElectronUpdater.ElectronUpdaterFeedUrl[] => feedUrls,
    fullChangelog: () => fullChangelog,
    /** Whether each feed check could offer an older release, and the flag now. */
    checkAllowedDowngrade,
    allowDowngrade: () => allowDowngrade,
    listenerCount: () =>
      Array.from(listeners.values()).reduce(
        (total, eventListeners) => total + eventListeners.size,
        0,
      ),
    sentStates,
    emit: (eventName: string, payload?: unknown) => {
      for (const listener of listeners.get(eventName) ?? []) {
        listener(payload);
      }
    },
  };
}
