// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalFetchInEffect:off globalDate:off globalTimers:off processEnvInEffect:off -- Loopback E2E test spawns the standalone Internal Release Relay over HTTP with a loopback OIDC JWKS server and toggles COBYTE_ALLOW_LOOPBACK_INTERNAL_RELAY.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as TestClock from "effect/testing/TestClock";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as ElectronUpdater from "../electron/ElectronUpdater.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopSshEnvironment from "../ssh/DesktopSshEnvironment.ts";
import * as DesktopUpdates from "./DesktopUpdates.ts";
import { flushCallbacks } from "./updatesTestHarness.ts";

async function reserveEphemeralLoopbackPort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = NodeNet.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Could not allocate an ephemeral loopback port.")));
        return;
      }
      const { port } = address;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

async function startMockOidcServer() {
  const { publicKey, privateKey } = NodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const kid = "desktop-e2e-oidc-key-1";
  const jwk = {
    ...publicKey.export({ format: "jwk" }),
    kid,
    use: "sig",
    alg: "RS256",
  };
  const jwksPayload = JSON.stringify({ keys: [jwk] });

  const server = NodeHttp.createServer((req, res) => {
    if (req.url === "/.well-known/jwks") {
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "content-length": Buffer.byteLength(jwksPayload),
      });
      res.end(jwksPayload);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected mock OIDC server to listen on a TCP port.");
  }
  const issuer = "https://token.actions.githubusercontent.com";
  const audience = "cobyte-internal-release";

  const signJwt = (claims: Record<string, unknown>) => {
    // oxlint-disable-next-line cobyte/no-wall-clock-in-tests -- Spawned relay verifies JWT timestamps against OS clock.
    const nowSec = Math.floor(Date.now() / 1000);
    const header = { alg: "RS256", typ: "JWT", kid };
    const payload = {
      iss: issuer,
      aud: audience,
      sub: "repo:kaku1210/CoByte:environment:desktop-internal-build",
      repository: "kaku1210/CoByte",
      job_workflow_ref: "kaku1210/CoByte/.github/workflows/release.yml@refs/heads/main",
      iat: nowSec,
      nbf: nowSec - 5,
      exp: nowSec + 300,
      ...claims,
    };
    const encodedHeader = Buffer.from(JSON.stringify(header)).toString("base64url");
    const encodedPayload = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const signingInput = `${encodedHeader}.${encodedPayload}`;
    const signature = NodeCrypto.sign(
      "RSA-SHA256",
      Buffer.from(signingInput, "ascii"),
      privateKey,
    ).toString("base64url");
    return `${signingInput}.${signature}`;
  };

  return {
    jwksUrl: `http://127.0.0.1:${address.port}/.well-known/jwks`,
    issuer,
    audience,
    signJwt,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

async function startLoopbackRelay(options: {
  readonly enrollmentToken: string;
  readonly oidcJwksUrl: string;
  readonly oidcIssuer: string;
  readonly oidcAudience: string;
}) {
  const port = await reserveEphemeralLoopbackPort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const dataDir = await NodeFSP.mkdtemp(
    NodePath.join(NodeOS.tmpdir(), "cobyte-desktop-relay-e2e-"),
  );
  const scriptPath = NodePath.resolve(
    import.meta.dirname,
    "../../../../infra/internal-release-relay/server.mjs",
  );
  const enrollmentTokenSha256 = NodeCrypto.createHash("sha256")
    .update(options.enrollmentToken, "utf8")
    .digest("hex");

  const child = NodeChildProcess.spawn(process.execPath, [scriptPath], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      INTERNAL_RELAY_HOST: "127.0.0.1",
      INTERNAL_RELAY_PORT: String(port),
      INTERNAL_RELAY_DATA_DIR: dataDir,
      INTERNAL_RELAY_PUBLIC_BASE_URL: baseUrl,
      INTERNAL_RELAY_ENROLLMENT_TOKEN_SHA256S: `sha256:${enrollmentTokenSha256}`,
      INTERNAL_RELAY_OIDC_JWKS_URL: options.oidcJwksUrl,
      INTERNAL_RELAY_OIDC_ISSUER: options.oidcIssuer,
      INTERNAL_RELAY_OIDC_AUDIENCE: options.oidcAudience,
      INTERNAL_RELAY_GITHUB_REPOSITORY: "kaku1210/CoByte",
      INTERNAL_RELAY_BUILD_ENVIRONMENT: "desktop-internal-build",
      INTERNAL_RELAY_PUBLISH_ENVIRONMENT: "desktop-internal-publish",
      INTERNAL_RELAY_DEVICE_TTL_DAYS: "30",
    },
  });

  await new Promise<void>((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    // oxlint-disable-next-line cobyte/no-real-time-wait-in-tests -- Bound relay process startup wait.
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for relay startup.\nstdout=${stdout}\nstderr=${stderr}`));
    }, 10_000);

    const onExit = (code: number | null) => {
      clearTimeout(timer);
      reject(
        new Error(`Relay exited early with code ${code}.\nstdout=${stdout}\nstderr=${stderr}`),
      );
    };

    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", onExit);

    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      if (stdout.includes(`Listening on ${baseUrl}`)) {
        clearTimeout(timer);
        child.off("exit", onExit);
        resolve();
      }
    });
  });

  const close = async () => {
    if (child.exitCode === null && !child.killed) {
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        // oxlint-disable-next-line cobyte/no-real-time-wait-in-tests -- Escalate to SIGKILL if child ignores SIGTERM.
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          resolve();
        }, 3_000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    await NodeFSP.rm(dataDir, { recursive: true, force: true });
  };

  return { baseUrl, dataDir, close };
}

function makeLoopbackSafeStorage(): ElectronSafeStorage.ElectronSafeStorage["Service"] {
  const prefix = "e2e-sealed:";
  return {
    isEncryptionAvailable: Effect.succeed(true),
    selectedStorageBackend: Effect.succeedSome("gnome_libsecret"),
    encryptString: (plaintext) => Effect.sync(() => Buffer.from(`${prefix}${plaintext}`, "utf8")),
    decryptString: (ciphertext) =>
      Effect.try({
        try: () => {
          const decoded = Buffer.from(ciphertext).toString("utf8");
          if (!decoded.startsWith(prefix)) {
            throw new Error("Invalid test ciphertext.");
          }
          return decoded.slice(prefix.length);
        },
        catch: (cause) => new ElectronSafeStorage.ElectronSafeStorageDecryptError({ cause }),
      }),
  };
}

function makeLoopbackDesktopLayer(
  safeStorage: ElectronSafeStorage.ElectronSafeStorage["Service"],
  options?: {
    readonly platform?: NodeJS.Platform;
    readonly processArch?: NodeJS.Architecture;
  },
) {
  let activeFeed: ElectronUpdater.ElectronUpdaterFeedUrl | null = null;
  let activeChannel: string | null = null;
  let allowDowngrade = false;
  let lastParsedArtifactUrl: string | null = null;
  let lastParsedSha256: string | null = null;
  const listeners = new Map<string, Set<(...args: readonly unknown[]) => void>>();

  const emit = (eventName: string, payload?: unknown) => {
    for (const listener of listeners.get(eventName) ?? []) {
      listener(payload);
    }
  };

  let settings: DesktopAppSettings.DesktopSettings = {
    ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
  };
  let nextDeviceSeq = 0;

  const layerSettings = Layer.succeed(DesktopAppSettings.DesktopAppSettings, {
    get: Effect.sync(() => settings),
    load: Effect.sync(() => settings),
    setUpdateCenter: () => Effect.die("unexpected update center settings change"),
    setMainWindowBounds: () => Effect.die("unexpected main window bounds update"),
    setServerExposureMode: () => Effect.die("unexpected server exposure update"),
    setTailscaleServe: () => Effect.die("unexpected Tailscale Serve update"),
    setUpdateChannel: (channel, channelOptions) =>
      Effect.sync(() => {
        let next =
          settings.updateChannel === channel
            ? settings
            : {
                ...settings,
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
        const changed = next !== settings;
        settings = next;
        return { settings, changed };
      }),
    setUpdateReleaseFloor: (floor) =>
      Effect.sync(() => {
        const normalized = floor?.trim() || undefined;
        const changed = settings.updateReleaseFloor !== normalized;
        if (normalized === undefined) {
          const { updateReleaseFloor: _floor, ...rest } = settings;
          settings = rest;
        } else {
          settings = { ...settings, updateReleaseFloor: normalized };
        }
        return { settings, changed };
      }),
    getOrCreateInternalDeviceId: Effect.sync(() => {
      if (settings.internalDeviceId) return settings.internalDeviceId;
      const generated = `00000000-0000-4000-8000-${String(++nextDeviceSeq).padStart(12, "0")}`;
      settings = { ...settings, internalDeviceId: generated };
      return generated;
    }),
    setInternalDeviceRegistration: ({ token, metadata }) =>
      Effect.sync(() => {
        settings = {
          ...settings,
          internalDeviceToken: token,
          internalDeviceRegistration: metadata,
        };
        return { settings, changed: true };
      }),
    clearInternalDeviceRegistration: (clearOptions) =>
      Effect.sync(() => {
        const {
          internalDeviceToken: _token,
          internalDeviceRegistration: _registration,
          ...rest
        } = settings;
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
        settings = next;
        return { settings, changed: true };
      }),
    setWslBackendEnabled: () => Effect.die("unexpected WSL backend toggle"),
    setWslDistro: () => Effect.die("unexpected WSL distro change"),
    setLocalEnvironmentEnabled: () => Effect.die("unexpected local environment toggle"),
    setWslOnly: () => Effect.die("unexpected WSL-only toggle"),
    applyWslWindowsFallback: Effect.die("unexpected WSL Windows fallback"),
    applyWslWindowsFallbackInMemory: Effect.die("unexpected WSL Windows fallback"),
  } satisfies DesktopAppSettings.DesktopAppSettings["Service"]);

  const layerUpdater = Layer.succeed(ElectronUpdater.ElectronUpdater, {
    setFeedURL: (options) =>
      Effect.sync(() => {
        activeFeed = options;
      }),
    setAutoDownload: () => Effect.void,
    setAutoInstallOnAppQuit: () => Effect.void,
    setChannel: (channel) =>
      Effect.sync(() => {
        activeChannel = channel;
      }),
    setAllowPrerelease: () => Effect.void,
    allowDowngrade: Effect.sync(() => allowDowngrade),
    setAllowDowngrade: (value) =>
      Effect.sync(() => {
        allowDowngrade = value;
      }),
    setFullChangelog: () => Effect.void,
    setDisableDifferentialDownload: () => Effect.void,
    checkForUpdates: Effect.gen(function* () {
      const feed = activeFeed;
      if (
        !feed ||
        typeof feed !== "object" ||
        !("provider" in feed) ||
        feed.provider !== "cobyte-json"
      ) {
        emit("update-not-available");
        return;
      }

      const headers: Record<string, string> = { "X-CoByte-Update-Channel": feed.channel };
      if (feed.channel === "internal") {
        if (feed.deviceToken === null) {
          return yield* new ElectronUpdater.ElectronUpdaterCheckForUpdatesError({
            channel: activeChannel,
            cause: new ElectronUpdater.ElectronUpdateFeedError({
              reason: "registration",
              message: "Register this device again to access Internal updates.",
            }),
          });
        }
        const plaintextToken = yield* safeStorage
          .decryptString(ElectronSafeStorage.decodeInternalDeviceTokenPayload(feed.deviceToken))
          .pipe(
            Effect.mapError(
              () =>
                new ElectronUpdater.ElectronUpdaterCheckForUpdatesError({
                  channel: activeChannel,
                  cause: new ElectronUpdater.ElectronUpdateFeedError({
                    reason: "registration",
                    message: "Register this device again to access Internal updates.",
                  }),
                }),
            ),
          );
        headers.Authorization = `Bearer ${plaintextToken}`;
      }

      const response = yield* Effect.tryPromise({
        try: () =>
          fetch(feed.url.href, {
            headers,
            credentials: "omit",
            redirect: feed.channel === "internal" ? "error" : "follow",
          }),
        catch: (cause) =>
          new ElectronUpdater.ElectronUpdaterCheckForUpdatesError({
            channel: activeChannel,
            cause,
          }),
      });

      if (feed.channel === "internal" && (response.status === 401 || response.status === 403)) {
        return yield* new ElectronUpdater.ElectronUpdaterCheckForUpdatesError({
          channel: activeChannel,
          cause: new ElectronUpdater.ElectronUpdateFeedError({
            reason: "registration",
            message: "Register this device again to access Internal updates.",
          }),
        });
      }
      if (!response.ok) {
        return yield* new ElectronUpdater.ElectronUpdaterCheckForUpdatesError({
          channel: activeChannel,
          cause: new ElectronUpdater.ElectronUpdateFeedError({
            reason: "network",
            message: `The desktop update feed returned HTTP ${response.status}.`,
          }),
        });
      }

      const raw = yield* Effect.tryPromise({
        try: () => response.json() as Promise<unknown>,
        catch: (cause) =>
          new ElectronUpdater.ElectronUpdaterCheckForUpdatesError({
            channel: activeChannel,
            cause,
          }),
      });

      const parsed = yield* Effect.try({
        try: () => feed.parse(raw),
        catch: (cause) =>
          new ElectronUpdater.ElectronUpdaterCheckForUpdatesError({
            channel: activeChannel,
            cause,
          }),
      });

      const firstFile = parsed.files[0] as
        | { readonly url?: string; readonly sha2?: string }
        | undefined;
      lastParsedArtifactUrl = firstFile?.url ?? null;
      lastParsedSha256 = firstFile?.sha2 ?? null;
      emit("update-available", parsed);
    }),
    downloadUpdate: Effect.void,
    quitAndInstall: () => Effect.void,
    on: (eventName, listener) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const eventListeners = listeners.get(eventName) ?? new Set();
          eventListeners.add(listener as unknown as (...args: readonly unknown[]) => void);
          listeners.set(eventName, eventListeners);
        }),
        () =>
          Effect.sync(() => {
            listeners
              .get(eventName)
              ?.delete(listener as unknown as (...args: readonly unknown[]) => void);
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
    sendAll: () => Effect.void,
    destroyAll: Effect.void,
    syncAllAppearance: () => Effect.void,
  } satisfies ElectronWindow.ElectronWindow["Service"]);

  const layerSshEnvironment = Layer.mock(DesktopSshEnvironment.DesktopSshEnvironment, {
    closeAllTunnels: Effect.void,
  });

  const stubBackendInstance: DesktopBackendPool.DesktopBackendInstance = {
    id: DesktopBackendPool.PRIMARY_INSTANCE_ID,
    label: Effect.succeed("Windows"),
    start: Effect.void,
    stop: () => Effect.void,
    currentConfig: Effect.succeedNone,
    snapshot: Effect.succeed({
      desiredRunning: false,
      ready: false,
      activePid: Option.none(),
      restartAttempt: 0,
      restartScheduled: false,
    }),
    waitForReady: () => Effect.succeed(true),
  };

  const layerEnvironment = DesktopEnvironment.layer({
    dirname: "/repo/apps/desktop/src",
    homeDirectory: `/tmp/cobyte-relay-e2e-home-${process.pid}`,
    platform: options?.platform ?? "win32",
    processArch: options?.processArch ?? "x64",
    appVersion: "0.1.9",
    appPath: "/repo",
    isPackaged: true,
    resourcesPath: "/missing/resources",
    runningUnderArm64Translation: false,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        DesktopConfig.layerTest({
          COBYTE_HOME: `/tmp/cobyte-relay-e2e-state-${process.pid}`,
        }),
      ),
    ),
  );

  const layerFileSystem = FileSystem.layerNoop({
    readFileString: (path) => {
      if (path.replaceAll("\\", "/").endsWith("/app-update.yml")) {
        return Effect.succeed("provider: github\nowner: kaku1210\nrepo: CoByte\n");
      }
      return Effect.fail(
        PlatformError.systemError({
          module: "FileSystem",
          method: "readFileString",
          _tag: "NotFound",
          pathOrDescriptor: path,
        }),
      );
    },
    exists: () => Effect.succeed(false),
    makeDirectory: () => Effect.void,
    writeFileString: () => Effect.void,
    rename: () => Effect.void,
    remove: () => Effect.void,
  });

  const layer = DesktopUpdates.layer.pipe(
    Layer.provide(layerFileSystem),
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(ElectronSafeStorage.ElectronSafeStorage, safeStorage),
        Layer.succeed(DesktopUpdates.InternalRelayFetch, (input, init) => fetch(input, init)),
      ),
    ),
    Layer.provideMerge(layerUpdater),
    Layer.provideMerge(layerWindow),
    Layer.provideMerge(DesktopBackendPool.layerTest([stubBackendInstance])),
    Layer.provideMerge(layerSshEnvironment),
    Layer.provideMerge(DesktopState.layer),
    Layer.provideMerge(layerSettings),
    Layer.provideMerge(
      DesktopConfig.layerTest({
        COBYTE_HOME: `/tmp/cobyte-relay-e2e-state-${process.pid}`,
      }),
    ),
    Layer.provideMerge(layerEnvironment),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCryptoLayer.layer)),
  );

  return {
    layer,
    getSettings: () => settings,
    getLastParsedArtifact: () => ({
      url: lastParsedArtifactUrl,
      sha256: lastParsedSha256,
    }),
  };
}

async function stageFullInternalMatrix(options: {
  readonly baseUrl: string;
  readonly runId: string;
  readonly buildJwt: string;
  readonly version: string;
  readonly sourceBranch: string;
  readonly sourceRevision: string;
  readonly databaseMigration: number;
  readonly winX64Installer: Buffer<ArrayBuffer>;
  readonly winArm64Installer: Buffer<ArrayBuffer>;
}): Promise<void> {
  const targets = [
    {
      target: "mac-arm64",
      platform: "darwin",
      arch: "arm64",
      fileName: `CoByte-${options.version}-arm64.zip`,
      body: Buffer.from("PK-COBYTE-INTERNAL-E2E-MAC-ARM64"),
    },
    {
      target: "mac-x64",
      platform: "darwin",
      arch: "x64",
      fileName: `CoByte-${options.version}-x64.zip`,
      body: Buffer.from("PK-COBYTE-INTERNAL-E2E-MAC-X64"),
    },
    {
      target: "linux-x64",
      platform: "linux",
      arch: "x64",
      fileName: `CoByte-${options.version}-x64.AppImage`,
      body: Buffer.from("ELF-COBYTE-INTERNAL-E2E-LINUX-X64"),
    },
    {
      target: "linux-arm64",
      platform: "linux",
      arch: "arm64",
      fileName: `CoByte-${options.version}-arm64.AppImage`,
      body: Buffer.from("ELF-COBYTE-INTERNAL-E2E-LINUX-ARM64"),
    },
    {
      target: "win-x64",
      platform: "win32",
      arch: "x64",
      fileName: `CoByte-${options.version}-x64.exe`,
      body: options.winX64Installer,
    },
    {
      target: "win-arm64",
      platform: "win32",
      arch: "arm64",
      fileName: `CoByte-${options.version}-arm64.exe`,
      body: options.winArm64Installer,
    },
  ] as const;

  for (const item of targets) {
    const installerRes = await fetch(
      `${options.baseUrl}/staging/${options.runId}/${item.target}/${encodeURIComponent(item.fileName)}`,
      {
        method: "PUT",
        headers: { authorization: `Bearer ${options.buildJwt}` },
        body: item.body,
      },
    );
    assert.equal(installerRes.status, 201, `failed staging ${item.target}/${item.fileName}`);
    const buildInfoRes = await fetch(
      `${options.baseUrl}/staging/${options.runId}/${item.target}/desktop-build-info.json`,
      {
        method: "PUT",
        headers: { authorization: `Bearer ${options.buildJwt}` },
        body: JSON.stringify({
          artifactVersion: options.version,
          version: options.version,
          platform: item.platform,
          arch: item.arch,
          sourceBranch: options.sourceBranch,
          sourceRevision: options.sourceRevision,
          channel: "internal",
          databaseMigration: options.databaseMigration,
          buildTimestamp: "2026-12-08T06:00:00.000Z",
        }),
      },
    );
    assert.equal(buildInfoRes.status, 201, `failed staging ${item.target}/desktop-build-info.json`);
  }
}

describe("DesktopUpdates <-> infra/internal-release-relay loopback E2E", () => {
  it.effect(
    "enrolls a device, fetches promoted internal manifest and notes, verifies protected download, and revokes on disconnect",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const enrollmentToken = "e2e-enrollment-secret-token";
          const version = "0.2.0-internal.20261208.1";
          const runId = "e2e-run-1";
          const workflowSha = "1".repeat(40);
          const sourceBranch = "develop";
          const sourceRevision = "2".repeat(40);
          const databaseMigration = 124;
          const dummyInstaller = Buffer.from("MZ-COBYTE-INTERNAL-E2E-INSTALLER-PAYLOAD-20261208");
          const dummyArm64Installer = Buffer.from(
            "MZ-COBYTE-INTERNAL-E2E-WIN-ARM64-INSTALLER-20261208",
          );

          yield* Effect.acquireRelease(
            Effect.sync(() => {
              const previous = process.env.COBYTE_ALLOW_LOOPBACK_INTERNAL_RELAY;
              process.env.COBYTE_ALLOW_LOOPBACK_INTERNAL_RELAY = "1";
              return previous;
            }),
            (previous) =>
              Effect.sync(() => {
                if (previous === undefined) {
                  delete process.env.COBYTE_ALLOW_LOOPBACK_INTERNAL_RELAY;
                } else {
                  process.env.COBYTE_ALLOW_LOOPBACK_INTERNAL_RELAY = previous;
                }
              }),
          );

          const oidc = yield* Effect.acquireRelease(
            Effect.promise(() => startMockOidcServer()),
            (running) => Effect.promise(() => running.close()),
          );

          const relay = yield* Effect.acquireRelease(
            Effect.promise(() =>
              startLoopbackRelay({
                enrollmentToken,
                oidcJwksUrl: oidc.jwksUrl,
                oidcIssuer: oidc.issuer,
                oidcAudience: oidc.audience,
              }),
            ),
            (running) => Effect.promise(() => running.close()),
          );

          // Stage installer + desktop-build-info.json and promote via OIDC JWTs on the live loopback relay.
          // workflow_dispatch on main signs OIDC claims.sha with the main workflow commit (workflowSha),
          // while desktop-build-info.json and promote carry the checked-out sourceBranch commit (sourceRevision).
          const buildJwt = oidc.signJwt({
            environment: "desktop-internal-build",
            run_id: runId,
            sha: workflowSha,
            job_workflow_ref: "kaku1210/CoByte/.github/workflows/release.yml@refs/heads/main",
          });
          const publishJwt = oidc.signJwt({
            environment: "desktop-internal-publish",
            run_id: runId,
            sha: workflowSha,
            job_workflow_ref: "kaku1210/CoByte/.github/workflows/release.yml@refs/heads/main",
          });
          yield* Effect.promise(() =>
            stageFullInternalMatrix({
              baseUrl: relay.baseUrl,
              runId,
              buildJwt,
              version,
              sourceBranch,
              sourceRevision,
              databaseMigration,
              winX64Installer: dummyInstaller,
              winArm64Installer: dummyArm64Installer,
            }),
          );

          const promoteStatus = yield* Effect.promise(async () => {
            const promoteRes = await fetch(`${relay.baseUrl}/promote/${runId}`, {
              method: "PUT",
              headers: {
                authorization: `Bearer ${publishJwt}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({
                version,
                sourceBranch,
                sourceRevision,
                databaseMigration,
                releaseNotes: "- Internal E2E notes\n- Verified loopback relay integration",
              }),
            });
            return promoteRes.status;
          });
          assert.equal(promoteStatus, 200);

          const safeStorage = makeLoopbackSafeStorage();
          const desktop = makeLoopbackDesktopLayer(safeStorage);

          const decryptedTokenForRevocationCheck = yield* Effect.scoped(
            Effect.gen(function* () {
              const updates = yield* DesktopUpdates.DesktopUpdates;
              yield* updates.configure;

              // 1. Register this desktop device against the live loopback relay.
              const regState = yield* updates.registerInternalDevice({
                relayUrl: relay.baseUrl,
                enrollmentToken,
              });
              assert.isTrue(regState.registered);
              assert.isTrue(regState.encryptionAvailable);
              assert.equal(regState.registration?.relayOrigin, relay.baseUrl);
              assert.isString(regState.registration?.deviceId);

              const persistedToken = desktop.getSettings().internalDeviceToken;
              assert.isDefined(persistedToken);
              const plaintextDeviceToken = yield* safeStorage.decryptString(
                ElectronSafeStorage.decodeInternalDeviceTokenPayload(persistedToken),
              );
              assert.notInclude(persistedToken, plaintextDeviceToken);

              // 2. Switch to Internal channel and check the live /internal.json feed.
              const switchedState = yield* updates.setChannel("internal", {
                minimumVersion: "0.0.0",
              });
              yield* flushCallbacks;
              assert.equal(switchedState.channel, "internal");
              assert.equal(switchedState.status, "available");
              assert.equal(switchedState.availableVersion, version);
              assert.isAtLeast(switchedState.releaseNotes.length, 1);
              assert.include(
                switchedState.releaseNotes.flatMap((note) => note.items).join("\n"),
                "Internal E2E notes",
              );

              // Also verify manual checkForUpdates against the live relay remains healthy.
              const checkResult = yield* updates.check("manual");
              yield* flushCallbacks;
              assert.isTrue(checkResult.checked);
              assert.equal(checkResult.state.availableVersion, version);

              // Verify ElectronUpdater's protected download authorization and SHA-256 against the relay.
              const parsedArtifact = desktop.getLastParsedArtifact();
              assert.isNotNull(parsedArtifact.url);
              assert.isNotNull(parsedArtifact.sha256);
              const authResult = ElectronUpdater.authorizeProtectedDownloadRequest(
                {
                  url: parsedArtifact.url,
                  method: "GET",
                  requestHeaders: { Cookie: "stale=1" },
                },
                new URL(parsedArtifact.url),
                relay.baseUrl,
                `Bearer ${plaintextDeviceToken}`,
              );
              assert.isTrue("requestHeaders" in authResult);
              if ("requestHeaders" in authResult) {
                assert.isUndefined(authResult.requestHeaders.Cookie);
                const { status, downloadedBytes } = yield* Effect.promise(async () => {
                  const downloadRes = await fetch(parsedArtifact.url!, {
                    headers: authResult.requestHeaders,
                  });
                  return {
                    status: downloadRes.status,
                    downloadedBytes: Buffer.from(await downloadRes.arrayBuffer()),
                  };
                });
                assert.equal(status, 200);
                assert.deepStrictEqual(downloadedBytes, dummyInstaller);
                assert.equal(
                  NodeCrypto.createHash("sha256").update(downloadedBytes).digest("hex"),
                  parsedArtifact.sha256,
                );
              }

              // 3. Clear registration with remote revocation and confirm fallback to stable.
              const clearedState = yield* updates.clearInternalDeviceRegistration({
                revokeRemote: true,
              });
              assert.isFalse(clearedState.registered);
              assert.isNull(clearedState.registration);
              assert.isUndefined(desktop.getSettings().internalDeviceToken);

              const finalUpdateState = yield* updates.getState;
              assert.equal(finalUpdateState.channel, "stable");

              return plaintextDeviceToken;
            }),
          ).pipe(Effect.provide(Layer.merge(TestClock.layer(), desktop.layer)));

          // Verify the live Relay now rejects the revoked device token with 401/403.
          const revokedStatus = yield* Effect.promise(async () => {
            const revokedManifestRes = await fetch(`${relay.baseUrl}/internal.json`, {
              headers: { authorization: `Bearer ${decryptedTokenForRevocationCheck}` },
            });
            return revokedManifestRes.status;
          });
          assert.oneOf(revokedStatus, [401, 403]);
        }),
      ),
  );

  it.effect(
    "enrolls a native win32/arm64 client and checks/downloads the win32/arm64 NSIS installer from internal.json (R8-5)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const enrollmentToken = "e2e-win-arm64-enrollment-secret";
          const version = "0.2.1-internal.20261208.1";
          const runId = "e2e-arm64-run-1";
          const workflowSha = "4".repeat(40);
          const sourceBranch = "develop";
          const sourceRevision = "5".repeat(40);
          const databaseMigration = 124;
          const winX64Installer = Buffer.from("MZ-COBYTE-INTERNAL-E2E-WIN-X64-20261208");
          const winArm64Installer = Buffer.from("MZ-COBYTE-INTERNAL-E2E-WIN-ARM64-20261208");

          yield* Effect.acquireRelease(
            Effect.sync(() => {
              const previous = process.env.COBYTE_ALLOW_LOOPBACK_INTERNAL_RELAY;
              process.env.COBYTE_ALLOW_LOOPBACK_INTERNAL_RELAY = "1";
              return previous;
            }),
            (previous) =>
              Effect.sync(() => {
                if (previous === undefined) {
                  delete process.env.COBYTE_ALLOW_LOOPBACK_INTERNAL_RELAY;
                } else {
                  process.env.COBYTE_ALLOW_LOOPBACK_INTERNAL_RELAY = previous;
                }
              }),
          );

          const oidc = yield* Effect.acquireRelease(
            Effect.promise(() => startMockOidcServer()),
            (running) => Effect.promise(() => running.close()),
          );

          const relay = yield* Effect.acquireRelease(
            Effect.promise(() =>
              startLoopbackRelay({
                enrollmentToken,
                oidcJwksUrl: oidc.jwksUrl,
                oidcIssuer: oidc.issuer,
                oidcAudience: oidc.audience,
              }),
            ),
            (running) => Effect.promise(() => running.close()),
          );

          const buildJwt = oidc.signJwt({
            environment: "desktop-internal-build",
            run_id: runId,
            sha: workflowSha,
            job_workflow_ref: "kaku1210/CoByte/.github/workflows/release.yml@refs/heads/main",
          });
          const publishJwt = oidc.signJwt({
            environment: "desktop-internal-publish",
            run_id: runId,
            sha: workflowSha,
            job_workflow_ref: "kaku1210/CoByte/.github/workflows/release.yml@refs/heads/main",
          });

          yield* Effect.promise(() =>
            stageFullInternalMatrix({
              baseUrl: relay.baseUrl,
              runId,
              buildJwt,
              version,
              sourceBranch,
              sourceRevision,
              databaseMigration,
              winX64Installer,
              winArm64Installer,
            }),
          );

          const promoteStatus = yield* Effect.promise(async () => {
            const promoteRes = await fetch(`${relay.baseUrl}/promote/${runId}`, {
              method: "PUT",
              headers: {
                authorization: `Bearer ${publishJwt}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({
                version,
                sourceBranch,
                sourceRevision,
                databaseMigration,
              }),
            });
            return promoteRes.status;
          });
          assert.equal(promoteStatus, 200);

          const safeStorage = makeLoopbackSafeStorage();
          const desktop = makeLoopbackDesktopLayer(safeStorage, {
            platform: "win32",
            processArch: "arm64",
          });

          yield* Effect.scoped(
            Effect.gen(function* () {
              const updates = yield* DesktopUpdates.DesktopUpdates;
              yield* updates.configure;

              const regState = yield* updates.registerInternalDevice({
                relayUrl: relay.baseUrl,
                enrollmentToken,
              });
              assert.isTrue(regState.registered);

              const persistedToken = desktop.getSettings().internalDeviceToken;
              assert.isDefined(persistedToken);
              const plaintextDeviceToken = yield* safeStorage.decryptString(
                ElectronSafeStorage.decodeInternalDeviceTokenPayload(persistedToken),
              );

              const switchedState = yield* updates.setChannel("internal", {
                minimumVersion: "0.0.0",
              });
              yield* flushCallbacks;
              assert.equal(switchedState.channel, "internal");
              assert.equal(switchedState.status, "available");
              assert.equal(switchedState.availableVersion, version);

              const parsedArtifact = desktop.getLastParsedArtifact();
              assert.isNotNull(parsedArtifact.url);
              assert.include(parsedArtifact.url, `/win-arm64/CoByte-${version}-arm64.exe`);
              assert.equal(
                parsedArtifact.sha256,
                NodeCrypto.createHash("sha256").update(winArm64Installer).digest("hex"),
              );

              const authResult = ElectronUpdater.authorizeProtectedDownloadRequest(
                {
                  url: parsedArtifact.url,
                  method: "GET",
                  requestHeaders: {},
                },
                new URL(parsedArtifact.url),
                relay.baseUrl,
                `Bearer ${plaintextDeviceToken}`,
              );
              assert.isTrue("requestHeaders" in authResult);
              if ("requestHeaders" in authResult) {
                const { status, downloadedBytes } = yield* Effect.promise(async () => {
                  const downloadRes = await fetch(parsedArtifact.url!, {
                    headers: authResult.requestHeaders,
                  });
                  return {
                    status: downloadRes.status,
                    downloadedBytes: Buffer.from(await downloadRes.arrayBuffer()),
                  };
                });
                assert.equal(status, 200);
                assert.deepStrictEqual(downloadedBytes, winArm64Installer);
              }
            }),
          ).pipe(Effect.provide(Layer.merge(TestClock.layer(), desktop.layer)));
        }),
      ),
  );
});
