// @effect-diagnostics nodeBuiltinImport:off -- Read bridge status JSON inside Vitest expect.poll without a manual Effect runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { expect } from "vite-plus/test";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import {
  DESKTOP_SHELL_BRIDGE_REQUEST_FILE,
  DESKTOP_SHELL_BRIDGE_STATUS_FILE,
  type DesktopShellBridgeStatus,
} from "@cobyte/contracts";

import * as DesktopServerExposure from "../backend/DesktopServerExposure.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopUpdates from "../updates/DesktopUpdates.ts";
import * as DesktopWslBackend from "../wsl/DesktopWslBackend.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopLifecycle from "./DesktopLifecycle.ts";
import * as DesktopShellControlBridge from "./DesktopShellControlBridge.ts";
import * as DesktopShutdown from "./DesktopShutdown.ts";
import * as DesktopState from "./DesktopState.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";

it.live(
  "publishes desktop shell settings status and executes approved configure and relaunch requests",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "cobyte-shell-bridge-" });
      const stateDir = NodePath.join(root, "state");
      const statusPath = NodePath.join(stateDir, DESKTOP_SHELL_BRIDGE_STATUS_FILE);
      const requestPath = NodePath.join(stateDir, DESKTOP_SHELL_BRIDGE_REQUEST_FILE);

      let currentSettings = { ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS };
      const relaunchDeferred = yield* Deferred.make<string>();

      const envLayer = Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
        platform: "win32",
        processArch: "x64",
        runtimeArch: "x64",
        isDevelopment: false,
        isPackaged: true,
        isArm64Rosetta: false,
        appVersion: "0.1.0-plus.20261203.5",
        appPath: root,
        resourcesPath: root,
        stateDir,
        desktopSettingsPath: NodePath.join(stateDir, "desktop-settings.json"),
        defaultDesktopSettings: DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
        path: NodePath,
      } as never);

      const settingsLayer = Layer.succeed(DesktopAppSettings.DesktopAppSettings, {
        get: Effect.sync(() => currentSettings),
        setUpdateChannel: (channel: "latest" | "beta") =>
          Effect.sync(() => {
            currentSettings = { ...currentSettings, updateChannel: channel };
            return { settings: currentSettings, changed: true };
          }),
        setServerExposureMode: (mode: "local-only" | "network-accessible") =>
          Effect.sync(() => {
            currentSettings = { ...currentSettings, serverExposureMode: mode };
            return { settings: currentSettings, changed: true };
          }),
        setLocalEnvironmentEnabled: (enabled: boolean) =>
          Effect.sync(() => {
            currentSettings = { ...currentSettings, localEnvironmentEnabled: enabled };
            return { settings: currentSettings, changed: true };
          }),
      } as never);

      const recordedChannelCalls: Array<{
        readonly channel: string;
        readonly minimumVersion?: string | undefined;
      }> = [];
      const updatesLayer = Layer.succeed(DesktopUpdates.DesktopUpdates, {
        setChannel: (
          channel: "latest" | "beta",
          options?: { readonly minimumVersion?: string | undefined },
        ) =>
          Effect.sync(() => {
            recordedChannelCalls.push({ channel, minimumVersion: options?.minimumVersion });
            currentSettings = { ...currentSettings, updateChannel: channel };
            return {} as never;
          }),
      } as never);

      const exposureLayer = Layer.succeed(DesktopServerExposure.DesktopServerExposure, {
        setMode: (mode: "local-only" | "network-accessible") =>
          Effect.sync(() => {
            currentSettings = { ...currentSettings, serverExposureMode: mode };
            return {
              state: {
                mode,
                endpointUrl: null,
                advertisedHost: null,
                tailscaleServeEnabled: currentSettings.tailscaleServeEnabled,
                tailscaleServePort: currentSettings.tailscaleServePort,
              },
              requiresRelaunch: true,
            } as never;
          }),
        setTailscaleServeEnabled: () => Effect.die("unexpected tailscale call"),
      } as never);

      const wslLayer = Layer.succeed(DesktopWslBackend.DesktopWslBackend, {
        reconcile: Effect.void,
      } as never);

      const lifecycleLayer = Layer.succeed(DesktopLifecycle.DesktopLifecycle, {
        relaunch: (reason: string) =>
          Deferred.succeed(relaunchDeferred, reason).pipe(Effect.asVoid),
      } as never);

      yield* Effect.provide(
        Effect.gen(function* () {
          const ready = yield* Deferred.make<void>();
          yield* DesktopShellControlBridge.start(ready);
          yield* Deferred.await(ready);

          const initial = JSON.parse(
            yield* fs.readFileString(statusPath),
          ) as DesktopShellBridgeStatus;
          assert.equal(initial.settings.updateChannel, "latest");
          assert.equal(initial.settings.serverExposureMode, "local-only");

          // 1. Update updateChannel without relaunch.
          yield* fs.writeFileString(
            requestPath,
            JSON.stringify({
              schemaVersion: 1,
              requestId: "shell-req-1",
              action: "configure",
              requestedAt: DateTime.formatIso(yield* DateTime.now),
              requestedBy: "mcp:main",
              patch: { updateChannel: "beta" },
            }),
          );
          yield* Effect.promise(() =>
            expect
              .poll(() => {
                if (!NodeFS.existsSync(statusPath)) return null;
                try {
                  const parsed = JSON.parse(
                    NodeFS.readFileSync(statusPath, "utf8"),
                  ) as DesktopShellBridgeStatus;
                  return parsed.lastResult?.requestId === "shell-req-1" &&
                    parsed.settings.updateChannel === "beta"
                    ? parsed.lastResult.status
                    : null;
                } catch {
                  return null;
                }
              })
              .toBe("applied"),
          );
          assert.deepEqual(recordedChannelCalls, [{ channel: "beta", minimumVersion: "0.0.0" }]);

          // 1b. Switching to Stable via control bridge must not pass an unverified "0.0.0" downgrade floor.
          yield* fs.writeFileString(
            requestPath,
            JSON.stringify({
              schemaVersion: 1,
              requestId: "shell-req-1b",
              action: "configure",
              requestedAt: DateTime.formatIso(yield* DateTime.now),
              requestedBy: "mcp:main",
              patch: { updateChannel: "latest" },
            }),
          );
          yield* Effect.promise(() =>
            expect
              .poll(() => {
                if (!NodeFS.existsSync(statusPath)) return null;
                try {
                  const parsed = JSON.parse(
                    NodeFS.readFileSync(statusPath, "utf8"),
                  ) as DesktopShellBridgeStatus;
                  return parsed.lastResult?.requestId === "shell-req-1b" &&
                    parsed.settings.updateChannel === "latest"
                    ? parsed.lastResult.status
                    : null;
                } catch {
                  return null;
                }
              })
              .toBe("applied"),
          );
          assert.deepEqual(recordedChannelCalls, [
            { channel: "beta", minimumVersion: "0.0.0" },
            { channel: "latest", minimumVersion: undefined },
          ]);

          // 2. Update serverExposureMode -> triggers relaunch.
          yield* fs.writeFileString(
            requestPath,
            JSON.stringify({
              schemaVersion: 1,
              requestId: "shell-req-2",
              action: "configure",
              requestedAt: DateTime.formatIso(yield* DateTime.now),
              requestedBy: "mcp:main",
              patch: { serverExposureMode: "network-accessible" },
            }),
          );
          const relaunchReason = yield* Deferred.await(relaunchDeferred);
          assert.equal(relaunchReason, "serverExposureMode=network-accessible");
        }),
        Layer.mergeAll(
          envLayer,
          settingsLayer,
          updatesLayer,
          exposureLayer,
          wslLayer,
          lifecycleLayer,
          Layer.mock(DesktopShutdown.DesktopShutdown, {}),
          DesktopState.layer,
          Layer.mock(DesktopWindow.DesktopWindow, {}),
          Layer.mock(ElectronApp.ElectronApp, {}),
          Layer.mock(ElectronTheme.ElectronTheme, {}),
          Layer.mock(ElectronWindow.ElectronWindow, {}),
        ),
      );
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);
