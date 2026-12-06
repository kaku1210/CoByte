// @effect-diagnostics nodeBuiltinImport:off -- Intercepts the spawn electron-updater requires natively.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as HostProcess from "@cobyte/shared/HostProcess";
import { autoUpdater } from "electron-updater";
import type * as NodeChildProcess from "node:child_process";
import * as NodeModule from "node:module";
import { vi } from "vite-plus/test";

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
    safeStorage: {
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => "gnome_libsecret",
      decryptString: (buffer: Buffer) => buffer.toString("utf8"),
    },
  };
  require.cache[electronPath] = electronModule;
});

import * as Schema from "effect/Schema";
import { InternalDeviceTokenCiphertext } from "./ElectronSafeStorage.ts";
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
});
