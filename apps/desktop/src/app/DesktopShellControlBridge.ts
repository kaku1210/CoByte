import {
  ClientSettingsSchema,
  DEFAULT_CLIENT_SETTINGS,
  DESKTOP_SHELL_BRIDGE_REQUEST_FILE,
  DESKTOP_SHELL_BRIDGE_STATUS_FILE,
  DesktopShellBridgeRequest,
  DesktopShellBridgeStatus,
  normalizeDesktopUpdateChannel,
  type ClientSettingsPatch,
  type DesktopShellBridgeLastResult,
  type DesktopShellSettingsPatch,
} from "@cobyte/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { applyLanguage } from "../i18n/messages.ts";
import * as DesktopServerExposure from "../backend/DesktopServerExposure.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import * as DesktopSnapShot from "../snapShot/DesktopSnapShot.ts";
import * as DesktopUpdates from "../updates/DesktopUpdates.ts";
import * as DesktopWslBackend from "../wsl/DesktopWslBackend.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopLifecycle from "./DesktopLifecycle.ts";

const REQUEST_MAX_AGE_MS = 2 * 60_000;

const encodeBridgeStatus = Schema.encodeEffect(Schema.fromJsonString(DesktopShellBridgeStatus));
const decodeBridgeRequest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(DesktopShellBridgeRequest),
);

function hasAnyPatchKey(patch: DesktopShellSettingsPatch | undefined): boolean {
  if (!patch) return false;
  return (
    patch.updateChannel !== undefined ||
    patch.serverExposureMode !== undefined ||
    patch.tailscaleServeEnabled !== undefined ||
    patch.tailscaleServePort !== undefined ||
    patch.wslBackendEnabled !== undefined ||
    patch.wslDistro !== undefined ||
    patch.wslOnly !== undefined ||
    patch.localEnvironmentEnabled !== undefined
  );
}

const decodeClientSettings = Schema.decodeUnknownEffect(ClientSettingsSchema);

function hasAnyClientSettingsPatchKey(patch: ClientSettingsPatch | undefined): boolean {
  if (!patch) return false;
  return Object.values(patch).some((value) => value !== undefined);
}

/**
 * Exposes live Electron desktop shell settings to the local CoByte server and executes
 * approved local main-session configuration or relaunch requests via atomic files in `stateDir`.
 */
export const start = Effect.fn("desktop.shellControlBridge.start")(function* (
  onReady?: Deferred.Deferred<void>,
) {
  const scope = yield* Scope.Scope;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const appSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const maybeClientSettings = yield* Effect.serviceOption(
    DesktopClientSettings.DesktopClientSettings,
  );
  const maybeSnapShot = yield* Effect.serviceOption(DesktopSnapShot.DesktopSnapShot);
  const updates = yield* DesktopUpdates.DesktopUpdates;
  const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
  const wslBackend = yield* DesktopWslBackend.DesktopWslBackend;
  const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;

  const statusPath = path.join(environment.stateDir, DESKTOP_SHELL_BRIDGE_STATUS_FILE);
  const requestPath = path.join(environment.stateDir, DESKTOP_SHELL_BRIDGE_REQUEST_FILE);
  const lastResultRef = yield* Ref.make<DesktopShellBridgeLastResult | null>(null);
  const actionGate = yield* Semaphore.make(1);
  const processedRequestIds = new Set<string>();

  const readEffectiveClientSettings = Effect.fn(
    "desktop.shellControlBridge.readEffectiveClientSettings",
  )(function* () {
    if (Option.isNone(maybeClientSettings)) return undefined;
    const stored = yield* maybeClientSettings.value.get.pipe(
      Effect.orElseSucceed(() => Option.none()),
    );
    return Option.getOrElse(stored, () => DEFAULT_CLIENT_SETTINGS);
  });

  const writeStatus = Effect.fn("desktop.shellControlBridge.writeStatus")(function* () {
    const current = yield* appSettings.get;
    const currentClientSettings = yield* readEffectiveClientSettings();
    const lastResult = yield* Ref.get(lastResultRef);
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const payload = yield* encodeBridgeStatus({
      schemaVersion: 1,
      pid: Math.trunc(process.pid),
      platform: environment.platform,
      arch: environment.processArch ?? "other",
      appVersion: environment.appVersion ?? "0.0.0",
      isPackaged: Boolean(environment.isPackaged),
      settings: {
        updateChannel: current.updateChannel ?? "latest",
        serverExposureMode: current.serverExposureMode ?? "local-only",
        tailscaleServeEnabled: Boolean(current.tailscaleServeEnabled),
        tailscaleServePort: Math.trunc(current.tailscaleServePort ?? 443),
        wslBackendEnabled: Boolean(current.wslBackendEnabled),
        wslDistro: current.wslDistro ?? null,
        wslOnly: Boolean(current.wslOnly),
        localEnvironmentEnabled: current.localEnvironmentEnabled ?? true,
      },
      ...(currentClientSettings !== undefined ? { clientSettings: currentClientSettings } : {}),
      lastResult,
      updatedAt: nowIso,
    });
    const suffix = yield* Clock.currentTimeMillis;
    const tmpPath = `${statusPath}.tmp-${process.pid}-${suffix}`;
    yield* fs.makeDirectory(environment.stateDir, { recursive: true });
    yield* fs.writeFileString(tmpPath, `${payload}\n`);
    yield* fs.rename(tmpPath, statusPath);
  });

  const recordResult = Effect.fn("desktop.shellControlBridge.recordResult")(function* (
    result: DesktopShellBridgeLastResult,
  ) {
    yield* Ref.set(lastResultRef, result);
    yield* writeStatus().pipe(Effect.ignore);
  });

  const applyPatch = Effect.fn("desktop.shellControlBridge.applyPatch")(function* (
    requestId: string,
    patch: DesktopShellSettingsPatch,
  ) {
    const appliedKeys: Array<string> = [];
    let relaunchReason: string | null = null;
    let shouldReconcileWsl = false;

    if (patch.updateChannel !== undefined) {
      if (normalizeDesktopUpdateChannel(patch.updateChannel) === "stable") {
        // Never pass an unverified "0.0.0" downgrade floor for Stable switches.
        yield* updates.setChannel(patch.updateChannel);
      } else {
        yield* updates.setChannel(patch.updateChannel, { minimumVersion: "0.0.0" });
      }
      appliedKeys.push("updateChannel");
    }

    if (patch.serverExposureMode !== undefined) {
      const change = yield* serverExposure.setMode(patch.serverExposureMode);
      appliedKeys.push("serverExposureMode");
      if (change.requiresRelaunch) {
        relaunchReason = `serverExposureMode=${patch.serverExposureMode}`;
      }
    }

    if (patch.tailscaleServeEnabled !== undefined || patch.tailscaleServePort !== undefined) {
      const current = yield* appSettings.get;
      const change = yield* serverExposure.setTailscaleServeEnabled({
        enabled: patch.tailscaleServeEnabled ?? current.tailscaleServeEnabled,
        ...(patch.tailscaleServePort !== undefined ? { port: patch.tailscaleServePort } : {}),
      });
      if (patch.tailscaleServeEnabled !== undefined) appliedKeys.push("tailscaleServeEnabled");
      if (patch.tailscaleServePort !== undefined) appliedKeys.push("tailscaleServePort");
      if (change.requiresRelaunch) {
        relaunchReason = change.state.tailscaleServeEnabled
          ? "tailscale-serve-enabled"
          : "tailscale-serve-disabled";
      }
    }

    if (patch.wslOnly !== undefined) {
      const change = yield* appSettings.setWslOnly(patch.wslOnly);
      appliedKeys.push("wslOnly");
      const after = yield* appSettings.get;
      if (after.wslBackendEnabled && change.changed) {
        relaunchReason = `wslOnly=${patch.wslOnly}`;
      }
    }

    if (patch.wslDistro !== undefined) {
      const change = yield* appSettings.setWslDistro(patch.wslDistro);
      appliedKeys.push("wslDistro");
      const after = yield* appSettings.get;
      if (after.wslBackendEnabled && after.wslOnly && change.changed) {
        relaunchReason = `wslDistro=${patch.wslDistro ?? "default"}`;
      } else {
        shouldReconcileWsl = true;
      }
    }

    if (patch.wslBackendEnabled !== undefined) {
      const previous = yield* appSettings.get;
      const change = patch.wslBackendEnabled
        ? yield* appSettings.setWslBackendEnabled(true)
        : yield* appSettings.applyWslWindowsFallback;
      appliedKeys.push("wslBackendEnabled");
      const after = yield* appSettings.get;
      const changedWslOnlyPrimary = patch.wslBackendEnabled
        ? after.wslOnly
        : previous.wslBackendEnabled && previous.wslOnly;
      if (changedWslOnlyPrimary && change.changed) {
        relaunchReason = `wslBackendEnabled=${patch.wslBackendEnabled}`;
      } else {
        shouldReconcileWsl = true;
      }
    }

    if (patch.localEnvironmentEnabled !== undefined) {
      const change = yield* appSettings.setLocalEnvironmentEnabled(patch.localEnvironmentEnabled);
      appliedKeys.push("localEnvironmentEnabled");
      if (change.changed) {
        relaunchReason = `localEnvironmentEnabled=${patch.localEnvironmentEnabled}`;
      }
    }

    if (shouldReconcileWsl && relaunchReason === null) {
      yield* wslBackend.reconcile;
    }

    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    yield* recordResult({
      requestId,
      status: relaunchReason ? "relaunching" : "applied",
      message: relaunchReason
        ? `Applied desktop shell settings (${appliedKeys.join(", ")}); relaunching CoByte Desktop.`
        : `Applied desktop shell settings (${appliedKeys.join(", ")}).`,
      updatedAt,
    });

    if (relaunchReason) {
      yield* lifecycle.relaunch(relaunchReason);
    }
  });

  const handleRequest = Effect.fn("desktop.shellControlBridge.handleRequest")(function* () {
    if (!(yield* fs.exists(requestPath))) return;
    const raw = yield* fs.readFileString(requestPath).pipe(Effect.option);
    yield* fs.remove(requestPath, { force: true }).pipe(Effect.ignore);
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
    if (!Number.isFinite(reqMs) || Math.abs(nowMs - reqMs) > REQUEST_MAX_AGE_MS) {
      yield* recordResult({
        requestId: request.requestId,
        status: "rejected",
        message: "Desktop shell control request expired.",
        updatedAt: nowIso,
      });
      return;
    }

    if (request.action === "configure" && !hasAnyPatchKey(request.patch)) {
      yield* recordResult({
        requestId: request.requestId,
        status: "rejected",
        message: "No desktop shell settings were provided.",
        updatedAt: nowIso,
      });
      return;
    }

    if (
      request.action === "patch_client_settings" &&
      !hasAnyClientSettingsPatchKey(request.clientSettingsPatch)
    ) {
      yield* recordResult({
        requestId: request.requestId,
        status: "rejected",
        message: "No desktop client settings were provided.",
        updatedAt: nowIso,
      });
      return;
    }

    yield* Effect.forkIn(
      actionGate.withPermits(1)(
        Effect.gen(function* () {
          if (request.action === "relaunch") {
            yield* recordResult({
              requestId: request.requestId,
              status: "relaunching",
              message: "Relaunching CoByte Desktop.",
              updatedAt: DateTime.formatIso(yield* DateTime.now),
            });
            yield* lifecycle.relaunch("ai-approved-relaunch");
            return;
          }
          if (request.action === "patch_client_settings" && request.clientSettingsPatch) {
            if (Option.isNone(maybeClientSettings)) {
              yield* recordResult({
                requestId: request.requestId,
                status: "error",
                message: "DesktopClientSettings service is unavailable.",
                updatedAt: DateTime.formatIso(yield* DateTime.now),
              });
              return;
            }
            const current = (yield* readEffectiveClientSettings()) ?? DEFAULT_CLIENT_SETTINGS;
            const mergedRaw: Record<string, unknown> = { ...current };
            const appliedKeys: Array<string> = [];
            for (const [key, value] of Object.entries(request.clientSettingsPatch)) {
              if (value !== undefined) {
                mergedRaw[key] = value;
                appliedKeys.push(key);
              }
            }
            const next = yield* decodeClientSettings(mergedRaw);
            yield* maybeClientSettings.value.set(next);
            if (Option.isSome(maybeSnapShot)) {
              yield* maybeSnapShot.value.configure(next).pipe(Effect.ignore);
            }
            if (request.clientSettingsPatch.language !== undefined) {
              yield* applyLanguage(next.language).pipe(Effect.ignore);
            }
            yield* recordResult({
              requestId: request.requestId,
              status: "applied",
              message: `Applied desktop client settings (${appliedKeys.join(", ")}).`,
              updatedAt: DateTime.formatIso(yield* DateTime.now),
            });
            return;
          }
          if (request.patch) {
            yield* applyPatch(request.requestId, request.patch);
          }
        }).pipe(
          Effect.catch((err) =>
            recordResult({
              requestId: request.requestId,
              status: "error",
              message: err instanceof Error ? err.message : String(err),
              updatedAt: nowIso,
            }),
          ),
        ),
      ),
      scope,
    );
  });

  yield* fs.makeDirectory(environment.stateDir, { recursive: true }).pipe(Effect.ignoreCause);
  yield* writeStatus().pipe(Effect.ignoreCause);
  yield* handleRequest().pipe(Effect.ignoreCause);

  yield* Effect.forkIn(
    Effect.suspend(() =>
      fs
        .watch(
          environment.stateDir,
          onReady ? { onReady: () => Deferred.doneUnsafe(onReady, Effect.void) } : undefined,
        )
        .pipe(
          Stream.filter((event) => path.basename(event.path) === DESKTOP_SHELL_BRIDGE_REQUEST_FILE),
          Stream.ignore,
          Stream.ensuring(onReady ? Deferred.succeed(onReady, undefined) : Effect.void),
          Stream.runForEach(() => handleRequest().pipe(Effect.ignoreCause)),
        ),
    ).pipe(Effect.ignoreCause),
    scope,
  );
});

export const listen = start();
