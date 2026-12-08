// @effect-diagnostics nodeBuiltinImport:off -- Intercepts the spawn electron-updater requires natively.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as HostProcess from "@cobyte/shared/HostProcess";
import { autoUpdater } from "electron-updater";
import type * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeModule from "node:module";
import { vi } from "vite-plus/test";

const electronSafeStorageState = vi.hoisted(() => ({
  encryptionAvailable: true,
  backend: "gnome_libsecret",
}));

const electronNetFetchState = vi.hoisted(() => ({
  impl: null as null | ((input: string, init?: RequestInit) => Promise<Response>),
}));

// electron-updater requires Electron natively, outside vi.mock's reach, and builds its
// autoUpdater singleton as soon as it is imported.
vi.hoisted(() => {
  const NodeModule = process.getBuiltinModule("node:module");
  const NodeEvents = process.getBuiltinModule("node:events");
  const require = NodeModule.createRequire(import.meta.url);
  const electronPath = NodeModule.createRequire(require.resolve("electron-updater")).resolve(
    "electron",
  );
  const electronModule = new NodeModule.Module(electronPath);
  electronModule.filename = electronPath;
  electronModule.loaded = true;
  electronModule.exports = {
    app: {
      getVersion: () => "1.0.0",
      getName: () => "CoByte",
      isPackaged: true,
      quit: () => undefined,
      once: () => undefined,
    },
    autoUpdater: new NodeEvents.EventEmitter(),
    net: {
      fetch: (input: string, init?: RequestInit) => {
        if (!electronNetFetchState.impl) {
          return Promise.reject(new Error("Electron.net.fetch mock not configured"));
        }
        return electronNetFetchState.impl(input, init);
      },
    },
    safeStorage: {
      isEncryptionAvailable: () => electronSafeStorageState.encryptionAvailable,
      getSelectedStorageBackend: () => electronSafeStorageState.backend,
      encryptString: (plaintext: string) => Buffer.from(`enc:${plaintext}`, "utf8"),
      decryptString: (buffer: Buffer) => {
        const raw = buffer.toString("utf8");
        return raw.startsWith("enc:") ? raw.slice(4) : raw;
      },
    },
    session: {
      fromPartition: () => ({
        webRequest: {
          onBeforeSendHeaders: () => undefined,
          onHeadersReceived: () => undefined,
        },
      }),
    },
  };
  require.cache[electronPath] = electronModule;
});

import * as Schema from "effect/Schema";
import {
  InternalDeviceTokenCiphertext,
  decryptInternalDeviceToken,
  encryptInternalDeviceToken,
  isInternalTokenEncryptionAvailable,
} from "./ElectronSafeStorage.ts";
import * as ElectronUpdater from "./ElectronUpdater.ts";

const decodeInternalDeviceTokenCiphertext = Schema.decodeSync(InternalDeviceTokenCiphertext);

const childProcess = NodeModule.createRequire(import.meta.url)("node:child_process") as {
  spawn: (
    command: string,
    args: ReadonlyArray<string>,
    options: NodeChildProcess.SpawnOptions,
  ) => NodeChildProcess.ChildProcess;
};

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "ElectronUpdater AppImage install",
  () => {
    it.live("relaunches the installed AppImage without the updating process's descriptors", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-appimage-install-" });
        const appImagePath = path.join(dir, "T3-Code.AppImage");
        const stagedPath = path.join(dir, "CoByte-1.0.1.AppImage");
        const fdReportPath = path.join(dir, "relaunched-fds.txt");
        yield* fileSystem.writeFileString(appImagePath, "old AppImage");
        yield* fileSystem.writeFileString(
          stagedPath,
          `#!/bin/sh\nls /proc/self/fd > '${fdReportPath}'\n`,
        );
        yield* fileSystem.chmod(stagedPath, 0o755);

        yield* Effect.acquireRelease(
          Effect.sync(() => vi.stubEnv("APPIMAGE", appImagePath)),
          () => Effect.sync(() => vi.unstubAllEnvs()),
        );

        autoUpdater.logger = null;
        Object.assign(autoUpdater, {
          downloadedUpdateHelper: {
            file: stagedPath,
            downloadedFileInfo: { isAdminRightsRequired: false },
          },
        });

        // Electron's main process holds the AppImage runtime's keepalive pipe and some
        // Chromium files without O_CLOEXEC. Node cannot hold such a descriptor, so the
        // relaunch runs with fd 7 opened that way to stand in for them.
        const relaunched = yield* Deferred.make<void>();
        const realSpawn = childProcess.spawn;
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            childProcess.spawn = (command, args, options) => {
              const child = realSpawn(
                "bash",
                ["-c", 'exec 7</dev/null; exec "$@"', "leaky-parent", command, ...args],
                options,
              );
              child.once("exit", () => Deferred.doneUnsafe(relaunched, Effect.void));
              return child;
            };
            NodeModule.syncBuiltinESMExports();
          }),
          () =>
            Effect.sync(() => {
              childProcess.spawn = realSpawn;
              NodeModule.syncBuiltinESMExports();
            }),
        );

        const electronUpdater = yield* ElectronUpdater.ElectronUpdater;
        yield* electronUpdater.quitAndInstall({ isSilent: true, isForceRunAfter: true });
        yield* Deferred.await(relaunched);

        const descriptors = (yield* fileSystem.readFileString(fdReportPath)).trim().split("\n");
        assert.notInclude(
          descriptors,
          "7",
          `relaunched AppImage inherited the updating process's fd 7 (open fds: ${descriptors.join(" ")})`,
        );
      }).pipe(Effect.provide([ElectronUpdater.layer, NodeServices.layer])),
    );
  },
);

describe("ElectronUpdater channel feed resolution and auth boundaries", () => {
  it("parses quoted and unquoted app-update.yml entries and resolves Beta / Internal feeds", () => {
    const parsed = ElectronUpdater.parseAppUpdateYmlConfig(
      [
        "provider: github",
        "owner: kaku1210",
        "repo: CoByte",
        'betaUpdateFeedUrl: "https://updates.example.com/beta.json"',
        "internalUpdateFeedUrl: 'https://relay.cobyte.internal/update-feed/internal.json'",
      ].join("\r\n"),
    );
    assert.isDefined(parsed);
    assert.equal(
      ElectronUpdater.resolveChannelFeedUrl(parsed, "beta")?.href,
      "https://updates.example.com/beta.json",
    );
    assert.equal(
      ElectronUpdater.resolveChannelFeedUrl(parsed, "internal")?.href,
      "https://relay.cobyte.internal/update-feed/internal.json",
    );

    const githubOnly = ElectronUpdater.parseAppUpdateYmlConfig(
      "provider: github\nowner: acme\nrepo: CoByteFork\n",
    );
    assert.equal(
      ElectronUpdater.resolveChannelFeedUrl(githubOnly, "beta")?.href,
      "https://github.com/acme/CoByteFork/releases/download/update-feed/beta.json",
    );
    // Internal channel must never fall back to a public GitHub repository feed.
    assert.isUndefined(
      ElectronUpdater.resolveChannelFeedUrl(githubOnly, "internal", {
        fallbackBetaRepository: "kaku1210/CoByte",
      }),
    );

    const genericInternal = ElectronUpdater.parseAppUpdateYmlConfig(
      "provider: generic\nchannel: internal\nurl: https://relay.cobyte.internal/desktop/\n",
    );
    assert.equal(
      ElectronUpdater.resolveChannelFeedUrl(genericInternal, "internal")?.href,
      "https://relay.cobyte.internal/desktop/internal.json",
    );
    assert.isUndefined(
      ElectronUpdater.resolveChannelFeedUrl(
        {
          provider: "generic",
          internalUpdateFeedUrl: "https://relay.cobyte.internal/internal.json?token=leak",
        },
        "internal",
      ),
    );
  });

  it("enforces device token auth headers only on Internal and isolates protected downloads", () => {
    const ciphertext = decodeInternalDeviceTokenCiphertext(
      `safeStorage:v1:${Buffer.from("dev-token-123", "utf8").toString("base64")}`,
    );

    assert.deepStrictEqual(
      ElectronUpdater.buildJsonFeedRequestHeaders({
        channel: "beta",
        deviceToken: ciphertext,
        platform: "win32",
      }),
      { "X-CoByte-Update-Channel": "beta" },
    );

    assert.deepStrictEqual(
      ElectronUpdater.buildJsonFeedRequestHeaders({
        channel: "internal",
        deviceToken: ciphertext,
        platform: "win32",
      }),
      {
        "X-CoByte-Update-Channel": "internal",
        Authorization: "Bearer dev-token-123",
      },
    );

    assert.throws(
      () =>
        ElectronUpdater.buildJsonFeedRequestHeaders({
          channel: "internal",
          deviceToken: null,
          platform: "win32",
        }),
      ElectronUpdater.ElectronUpdateFeedError,
    );

    const targetUrl = new URL("https://relay.cobyte.internal/artifacts/CoByte-1.2.3-x64.exe");
    const authorized = ElectronUpdater.authorizeProtectedDownloadRequest(
      {
        url: targetUrl.href,
        method: "GET",
        requestHeaders: {
          "User-Agent": "CoByte",
          Cookie: "session=ambient",
          authorization: "Bearer stale",
          "Proxy-Authorization": "Basic leak",
        },
      },
      targetUrl,
      "https://relay.cobyte.internal",
      "Bearer dev-token-123",
    );
    assert.deepStrictEqual(authorized, {
      requestHeaders: {
        "User-Agent": "CoByte",
        "X-CoByte-Update-Channel": "internal",
        Authorization: "Bearer dev-token-123",
      },
    });

    assert.deepStrictEqual(
      ElectronUpdater.authorizeProtectedDownloadRequest(
        {
          url: "https://evil.example.com/artifacts/CoByte-1.2.3-x64.exe",
          method: "GET",
          requestHeaders: {},
        },
        targetUrl,
        "https://relay.cobyte.internal",
        "Bearer dev-token-123",
      ),
      { cancel: true },
    );

    assert.deepStrictEqual(
      ElectronUpdater.authorizeProtectedDownloadRequest(
        { url: targetUrl.href, method: "POST", requestHeaders: {} },
        targetUrl,
        "https://relay.cobyte.internal",
        "Bearer dev-token-123",
      ),
      { cancel: true },
    );

    assert.deepStrictEqual(ElectronUpdater.filterProtectedDownloadResponse(302), { cancel: true });
    assert.deepStrictEqual(ElectronUpdater.filterProtectedDownloadResponse(401), { cancel: true });
    assert.deepStrictEqual(
      ElectronUpdater.filterProtectedDownloadResponse(200, {
        "Content-Type": ["application/octet-stream"],
        "Set-Cookie": ["sid=secret"],
        Location: ["https://other.example.com"],
      }),
      {
        cancel: false,
        responseHeaders: { "Content-Type": ["application/octet-stream"] },
      },
    );
  });

  it("resolves registered relay origin for Internal when app-update.yml omits internalUpdateFeedUrl and validates relay origins", () => {
    const githubOnly = ElectronUpdater.parseAppUpdateYmlConfig(
      "provider: github\nowner: kaku1210\nrepo: CoByte\n",
    );
    assert.equal(
      ElectronUpdater.resolveChannelFeedUrl(githubOnly, "internal", {
        registeredRelayOrigin: "https://relay.internal.example",
      })?.href,
      "https://relay.internal.example/internal.json",
    );
    // Explicit baked internalUpdateFeedUrl still wins over registeredRelayOrigin.
    assert.equal(
      ElectronUpdater.resolveChannelFeedUrl(
        {
          provider: "github",
          internalUpdateFeedUrl: "https://baked.internal.example/feeds/internal.json",
        },
        "internal",
        { registeredRelayOrigin: "https://relay.internal.example" },
      )?.href,
      "https://baked.internal.example/feeds/internal.json",
    );

    assert.equal(
      ElectronUpdater.parseInternalRelayOrigin("https://relay.internal.example/"),
      "https://relay.internal.example",
    );
    assert.isUndefined(
      ElectronUpdater.parseInternalRelayOrigin("https://user:pass@relay.internal.example"),
    );
    assert.isUndefined(
      ElectronUpdater.parseInternalRelayOrigin("https://relay.internal.example/subpath"),
    );
    assert.isUndefined(
      ElectronUpdater.parseInternalRelayOrigin("https://relay.internal.example?a=1"),
    );
    assert.isUndefined(
      ElectronUpdater.parseInternalRelayOrigin("https://relay.internal.example#frag"),
    );
    assert.isUndefined(ElectronUpdater.parseInternalRelayOrigin("http://127.0.0.1:8787"));
    assert.equal(
      ElectronUpdater.parseInternalRelayOrigin("http://127.0.0.1:8787", {
        allowLoopbackHttp: true,
      }),
      "http://127.0.0.1:8787",
    );
    assert.equal(
      ElectronUpdater.parseInternalRelayOrigin("http://localhost:8787/", {
        allowLoopbackHttp: true,
      }),
      "http://localhost:8787",
    );
    assert.isUndefined(
      ElectronUpdater.parseInternalRelayOrigin("http://192.168.1.5:8787", {
        allowLoopbackHttp: true,
      }),
    );
  });

  it("roundtrips safeStorage Internal device tokens and rejects blank tokens or Linux basic_text", () => {
    try {
      electronSafeStorageState.encryptionAvailable = true;
      electronSafeStorageState.backend = "gnome_libsecret";

      assert.isTrue(isInternalTokenEncryptionAvailable("linux"));
      const encrypted = encryptInternalDeviceToken("device-token-abc.123", "linux");
      assert.isTrue(encrypted.startsWith("safeStorage:v1:"));
      assert.equal(decryptInternalDeviceToken(encrypted, "linux"), "device-token-abc.123");

      assert.throws(() => encryptInternalDeviceToken("   ", "win32"));
      assert.throws(() => encryptInternalDeviceToken("token with spaces", "win32"));

      electronSafeStorageState.backend = "basic_text";
      assert.isFalse(isInternalTokenEncryptionAvailable("linux"));
      assert.isTrue(isInternalTokenEncryptionAvailable("win32"));
      assert.throws(() => encryptInternalDeviceToken("device-token-abc.123", "linux"));
      assert.isUndefined(decryptInternalDeviceToken(encrypted, "linux"));

      electronSafeStorageState.encryptionAvailable = false;
      assert.isFalse(isInternalTokenEncryptionAvailable("win32"));
      assert.throws(() => encryptInternalDeviceToken("device-token-abc.123", "win32"));
      assert.isUndefined(decryptInternalDeviceToken(encrypted, "win32"));
    } finally {
      electronSafeStorageState.encryptionAvailable = true;
      electronSafeStorageState.backend = "gnome_libsecret";
    }
  });

  it("parses stableUpdateRepository and resolves GitHub Stable feed for generic Internal builds", () => {
    const genericInternal = ElectronUpdater.parseAppUpdateYmlConfig(
      [
        "provider: generic",
        "channel: internal",
        "url: https://internal.example.com",
        'stableUpdateRepository: "kaku1210/CoByte"',
      ].join("\n"),
    );
    assert.equal(genericInternal?.stableUpdateRepository, "kaku1210/CoByte");
    assert.deepStrictEqual(ElectronUpdater.resolveStableGitHubFeed(genericInternal), {
      provider: "github",
      owner: "kaku1210",
      repo: "CoByte",
      channel: "latest",
    });
    assert.equal(
      ElectronUpdater.resolveChannelFeedUrl(genericInternal, "beta")?.href,
      "https://github.com/kaku1210/CoByte/releases/download/update-feed/beta.json",
    );

    const genericWithoutStableRepo = ElectronUpdater.parseAppUpdateYmlConfig(
      "provider: generic\nchannel: internal\nurl: https://internal.example.com\n",
    );
    assert.deepStrictEqual(
      ElectronUpdater.resolveStableGitHubFeed(genericWithoutStableRepo, {
        fallbackRepository: "kaku1210/CoByte",
      }),
      {
        provider: "github",
        owner: "kaku1210",
        repo: "CoByte",
        channel: "latest",
      },
    );
    assert.isUndefined(ElectronUpdater.resolveStableGitHubFeed(genericWithoutStableRepo));
    assert.isUndefined(
      ElectronUpdater.resolveStableGitHubFeed(
        { provider: "generic", stableUpdateRepository: "../bad" },
        { fallbackRepository: "not-a-slug" },
      ),
    );
  });

  it("classifies mid-stream body read failures as retryable network errors and invalid JSON as manifest errors", async () => {
    const feed = {
      provider: "cobyte-json" as const,
      url: new URL("https://updates.example.com/beta.json"),
      channel: "beta" as const,
      platform: "win32" as const,
      deviceToken: null,
      parse: () => {
        throw new Error("should not reach parse");
      },
    };

    try {
      electronNetFetchState.impl = async () =>
        ({
          ok: true,
          status: 200,
          text: async () => {
            throw new Error("ECONNRESET mid-stream");
          },
        }) as unknown as Response;

      let midStreamError: unknown;
      try {
        await ElectronUpdater.loadJsonFeed(feed);
      } catch (error) {
        midStreamError = error;
      }
      assert.instanceOf(midStreamError, ElectronUpdater.ElectronUpdateFeedError);
      assert.equal(midStreamError.reason, "network");

      electronNetFetchState.impl = async () =>
        ({
          ok: true,
          status: 200,
          text: async () => "{",
        }) as unknown as Response;

      let invalidJsonError: unknown;
      try {
        await ElectronUpdater.loadJsonFeed(feed);
      } catch (error) {
        invalidJsonError = error;
      }
      assert.instanceOf(invalidJsonError, ElectronUpdater.ElectronUpdateFeedError);
      assert.equal(invalidJsonError.reason, "manifest");
    } finally {
      electronNetFetchState.impl = null;
    }
  });

  it.effect(
    "awaits prior-generation native check settlement before invoking autoUpdater.checkForUpdates for a new feed",
    () =>
      Effect.gen(function* () {
        const originalCheckForUpdates = autoUpdater.checkForUpdates;
        const originalSetFeedURL = autoUpdater.setFeedURL;
        let inFlight: Promise<unknown> | null = null;
        let coalesced = 0;
        let distinctInvocations = 0;
        let releaseFirst!: () => void;
        const receivedErrors: Array<unknown> = [];
        const firstStarted = yield* Deferred.make<void>();

        yield* Effect.acquireRelease(
          Effect.sync(() => {
            autoUpdater.setFeedURL = (() => undefined) as typeof autoUpdater.setFeedURL;
            autoUpdater.checkForUpdates = (() => {
              if (inFlight !== null) {
                coalesced += 1;
                return inFlight as ReturnType<typeof autoUpdater.checkForUpdates>;
              }
              distinctInvocations += 1;
              const call = distinctInvocations;
              if (call === 1) {
                const registrationError = new ElectronUpdater.ElectronUpdateFeedError({
                  reason: "registration",
                  message: "Register this device again to access Internal updates.",
                });
                const promise = new Promise<null>((_res, reject) => {
                  releaseFirst = () => {
                    autoUpdater.emit("error", registrationError);
                    reject(registrationError);
                  };
                }).finally(() => {
                  if (inFlight === promise) {
                    inFlight = null;
                  }
                });
                inFlight = promise;
                Deferred.doneUnsafe(firstStarted, Effect.void);
                return promise as ReturnType<typeof autoUpdater.checkForUpdates>;
              }
              const promise = Promise.resolve(null).finally(() => {
                if (inFlight === promise) {
                  inFlight = null;
                }
              });
              inFlight = promise;
              return promise as ReturnType<typeof autoUpdater.checkForUpdates>;
            }) as typeof autoUpdater.checkForUpdates;
          }),
          () =>
            Effect.sync(() => {
              autoUpdater.checkForUpdates = originalCheckForUpdates;
              autoUpdater.setFeedURL = originalSetFeedURL;
            }),
        );

        const updater = yield* ElectronUpdater.ElectronUpdater;
        yield* updater.on("error", (err: unknown) => {
          receivedErrors.push(err);
        });
        yield* updater.setFeedURL({
          provider: "cobyte-json",
          url: new URL("https://internal.example.com/internal.json"),
          channel: "internal",
          platform: "win32",
          deviceToken: null,
          parse: () => {
            throw new Error("unused");
          },
        });
        const firstCheckFiber = yield* Effect.forkChild(Effect.exit(updater.checkForUpdates));
        yield* Deferred.await(firstStarted);

        yield* updater.setFeedURL({
          provider: "github",
          owner: "kaku1210",
          repo: "CoByte",
          channel: "latest",
        });
        const secondCheckFiber = yield* Effect.forkChild(Effect.exit(updater.checkForUpdates));
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        assert.equal(coalesced, 0);
        assert.equal(distinctInvocations, 1);

        releaseFirst();
        const firstExit = yield* Fiber.join(firstCheckFiber);
        const secondExit = yield* Fiber.join(secondCheckFiber);
        assert.equal(firstExit._tag, "Failure");
        assert.equal(secondExit._tag, "Success");
        assert.equal(coalesced, 0);
        assert.equal(distinctInvocations, 2);
        assert.deepStrictEqual(receivedErrors, []);
      }).pipe(Effect.provide(ElectronUpdater.layer)),
  );

  it.effect(
    "awaits prior-generation native download before new-channel checkForUpdates and preserves Beta checkedJsonArtifact SHA-256 across identical setFeedURL (R7-4)",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "cobyte-r7-4-beta-sha-",
        });
        const betaBinary = Buffer.from("MZ-r7-4-verified-beta-installer-payload", "utf8");
        const betaSha256 = NodeCrypto.createHash("sha256").update(betaBinary).digest("hex");
        const betaFilePath = path.join(tempDir, "CoByte-1.2.6-beta.1-x64.exe");
        yield* fileSystem.writeFile(betaFilePath, betaBinary);

        const originalCheckForUpdates = autoUpdater.checkForUpdates;
        const originalDownloadUpdate = autoUpdater.downloadUpdate;
        const originalSetFeedURL = autoUpdater.setFeedURL;

        const internalDownloadStarted = yield* Deferred.make<void>();
        let rejectInternalDownload!: () => void;
        let checkCount = 0;
        let downloadCount = 0;
        const receivedErrors: Array<unknown> = [];
        const downloadedEvents: Array<unknown> = [];

        yield* Effect.acquireRelease(
          Effect.sync(() => {
            autoUpdater.setFeedURL = (() => undefined) as typeof autoUpdater.setFeedURL;
            autoUpdater.checkForUpdates = (() => {
              checkCount += 1;
              if (checkCount === 1) {
                return Promise.resolve({
                  isUpdateAvailable: true,
                  updateInfo: {
                    version: "1.2.5-internal.1",
                    files: [
                      {
                        url: "https://internal.example.com/downloads/1.2.5-internal.1/win-x64/CoByte.exe",
                        sha2: "a".repeat(64),
                        sha512: "unused",
                      },
                    ],
                  },
                }) as unknown as ReturnType<typeof autoUpdater.checkForUpdates>;
              }
              return Promise.resolve({
                isUpdateAvailable: true,
                updateInfo: {
                  version: "1.2.6-beta.1",
                  files: [
                    {
                      url: "https://github.com/kaku1210/CoByte/releases/download/v1.2.6-beta.1/CoByte-1.2.6-beta.1-x64.exe",
                      sha2: betaSha256,
                      sha512: "unused",
                    },
                  ],
                },
              }) as unknown as ReturnType<typeof autoUpdater.checkForUpdates>;
            }) as typeof autoUpdater.checkForUpdates;

            autoUpdater.downloadUpdate = (() => {
              downloadCount += 1;
              if (downloadCount === 1) {
                const promise = new Promise<Array<string>>((_res, reject) => {
                  rejectInternalDownload = () => {
                    const err = new ElectronUpdater.ElectronUpdateFeedError({
                      reason: "registration",
                      message: "Register this device again to access Internal updates.",
                    });
                    autoUpdater.emit("error", err);
                    reject(err);
                  };
                });
                Deferred.doneUnsafe(internalDownloadStarted, Effect.void);
                return promise as ReturnType<typeof autoUpdater.downloadUpdate>;
              }
              autoUpdater.emit("update-downloaded", {
                version: "1.2.6-beta.1",
                downloadedFile: betaFilePath,
                files: [],
                path: betaFilePath,
                sha512: "unused",
                releaseDate: "2026-12-08T00:00:00.000Z",
              });
              return Promise.resolve([betaFilePath]) as ReturnType<
                typeof autoUpdater.downloadUpdate
              >;
            }) as typeof autoUpdater.downloadUpdate;
          }),
          () =>
            Effect.sync(() => {
              autoUpdater.checkForUpdates = originalCheckForUpdates;
              autoUpdater.downloadUpdate = originalDownloadUpdate;
              autoUpdater.setFeedURL = originalSetFeedURL;
            }),
        );

        const updater = yield* ElectronUpdater.ElectronUpdater;
        yield* updater.on("error", (err: unknown) => {
          receivedErrors.push(err);
        });
        yield* updater.on("update-downloaded", (info: unknown) => {
          downloadedEvents.push(info);
        });

        const internalToken = encryptInternalDeviceToken("r7-4-internal-token", "win32");
        yield* updater.setFeedURL({
          provider: "cobyte-json",
          url: new URL("https://internal.example.com/internal.json"),
          channel: "internal",
          platform: "win32",
          deviceToken: internalToken,
          parse: () => {
            throw new Error("unused");
          },
        });
        yield* updater.checkForUpdates;
        assert.equal(checkCount, 1);

        // Hold Internal download pending.
        const internalDownloadFiber = yield* Effect.forkChild(Effect.exit(updater.downloadUpdate));
        yield* Deferred.await(internalDownloadStarted);
        assert.equal(downloadCount, 1);

        // Switch to Beta and trigger Beta checkForUpdates BEFORE Internal download settles.
        const betaFeed = {
          provider: "cobyte-json" as const,
          url: new URL(
            "https://github.com/kaku1210/CoByte/releases/download/update-feed/beta.json",
          ),
          channel: "beta" as const,
          platform: "win32" as const,
          deviceToken: null,
          parse: () => {
            throw new Error("unused");
          },
        };
        yield* updater.setFeedURL(betaFeed);
        const betaCheckFiber = yield* Effect.forkChild(Effect.exit(updater.checkForUpdates));
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        // Beta checkForUpdates MUST wait until prior Internal download settles.
        assert.equal(checkCount, 1);

        // Reject the old Internal download with 401/403.
        rejectInternalDownload();
        const internalExit = yield* Fiber.join(internalDownloadFiber);
        const betaCheckExit = yield* Fiber.join(betaCheckFiber);
        assert.equal(internalExit._tag, "Failure");
        assert.equal(betaCheckExit._tag, "Success");
        assert.equal(checkCount, 2);
        assert.deepStrictEqual(receivedErrors, []);

        // Re-applying the identical Beta JSON feed MUST NOT wipe checkedJsonArtifact SHA-256.
        yield* updater.setFeedURL({ ...betaFeed });
        yield* updater.downloadUpdate;
        assert.equal(downloadCount, 2);
        assert.equal(downloadedEvents.length, 1);
        assert.equal((downloadedEvents[0] as { version?: string }).version, "1.2.6-beta.1");
      }).pipe(Effect.provide([ElectronUpdater.layer, NodeServices.layer])),
  );
});
