// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalDateInEffect:off globalJsonInEffect:off globalTimers:off globalTimersInEffect:off -- Desktop shell bridge reads/writes atomic desktop status/request files inside ~/.cobyte/userdata and polls wall-clock filesystem acks.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  ClientSettingsSchema,
  DEFAULT_CLIENT_SETTINGS,
  DESKTOP_SHELL_BRIDGE_REQUEST_FILE,
  DESKTOP_SHELL_BRIDGE_STATUS_FILE,
  DesktopShellBridgeRequest,
  DesktopShellBridgeStatus,
  type ClientSettings,
  type ClientSettingsPatch,
  type DesktopShellSettingsPatch,
} from "@cobyte/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ControlPlaneError } from "./PluginControlPlane.ts";

const decodeBridgeStatus = Schema.decodeUnknownOption(
  Schema.fromJsonString(DesktopShellBridgeStatus),
);
const decodeClientSettings = Schema.decodeUnknownOption(ClientSettingsSchema);
const encodeBridgeRequest = Schema.encodeSync(Schema.fromJsonString(DesktopShellBridgeRequest));
const FALLBACK_CLIENT_SETTINGS_FILE = "client-settings.json";

const DEFAULT_ACK_WAIT_MS = 1_500;
const ACK_POLL_INTERVAL_MS = 100;

const waitRealMillis = (ms: number) =>
  Effect.callback<void>((resume) => {
    const timer = setTimeout(() => {
      resume(Effect.void);
    }, ms);
    return Effect.sync(() => {
      clearTimeout(timer);
    });
  });

export interface DesktopShellServerStatus {
  readonly desktopRunning: boolean;
  readonly statusPath: string;
  readonly bridge: DesktopShellBridgeStatus | null;
}

export interface DesktopShellControlResult {
  readonly requestId: string;
  readonly action: "configure" | "relaunch";
  readonly state: "applied" | "relaunching" | "rejected" | "error" | "queued";
  readonly message: string;
  readonly bridge: DesktopShellBridgeStatus | null;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as { readonly code?: string } | null)?.code;
    return code === "EPERM";
  }
}

function readBridgeStatusSync(stateDir: string): DesktopShellServerStatus {
  const statusPath = NodePath.join(stateDir, DESKTOP_SHELL_BRIDGE_STATUS_FILE);
  if (!NodeFS.existsSync(statusPath)) {
    return { desktopRunning: false, statusPath, bridge: null };
  }
  try {
    const raw = NodeFS.readFileSync(statusPath, "utf8");
    const parsed = decodeBridgeStatus(raw);
    if (parsed._tag === "None") {
      return { desktopRunning: false, statusPath, bridge: null };
    }
    const bridge = parsed.value;
    return {
      desktopRunning: isPidAlive(bridge.pid),
      statusPath,
      bridge,
    };
  } catch {
    return { desktopRunning: false, statusPath, bridge: null };
  }
}

export const getDesktopShellStatus = Effect.fn("DesktopShellBridge.getStatus")(function* (
  stateDir: string,
) {
  return yield* Effect.sync(() => readBridgeStatusSync(stateDir));
});

export const triggerDesktopShellControl = Effect.fn("DesktopShellBridge.trigger")(function* (
  stateDir: string,
  input: {
    readonly action: "configure" | "relaunch";
    readonly requestedBy: string;
    readonly patch?: DesktopShellSettingsPatch | undefined;
    readonly waitForAckMs?: number | undefined;
  },
) {
  const initial = readBridgeStatusSync(stateDir);
  if (!initial.bridge || !initial.desktopRunning) {
    return yield* new ControlPlaneError({
      code: "service_unavailable",
      message:
        "The CoByte desktop client is not running with desktop shell control bridge support on this host. Start or update the CoByte desktop app first.",
    });
  }

  if (
    input.action === "configure" &&
    (!input.patch ||
      (input.patch.updateChannel === undefined &&
        input.patch.serverExposureMode === undefined &&
        input.patch.tailscaleServeEnabled === undefined &&
        input.patch.tailscaleServePort === undefined &&
        input.patch.wslBackendEnabled === undefined &&
        input.patch.wslDistro === undefined &&
        input.patch.wslOnly === undefined &&
        input.patch.localEnvironmentEnabled === undefined))
  ) {
    return yield* new ControlPlaneError({
      code: "invalid_config",
      message: "desktop_shell_control configure requires at least one setting in patch.",
    });
  }

  const requestId = NodeCrypto.randomUUID();
  const requestPath = NodePath.join(stateDir, DESKTOP_SHELL_BRIDGE_REQUEST_FILE);
  const requestJson = encodeBridgeRequest({
    schemaVersion: 1,
    requestId,
    action: input.action,
    requestedAt: new Date().toISOString(),
    requestedBy: input.requestedBy,
    ...(input.patch !== undefined ? { patch: input.patch } : {}),
  });

  yield* Effect.try({
    try: () => {
      NodeFS.mkdirSync(stateDir, { recursive: true });
      const tmp = `${requestPath}.tmp-${process.pid}-${Date.now()}`;
      NodeFS.writeFileSync(tmp, `${requestJson}\n`, "utf8");
      NodeFS.renameSync(tmp, requestPath);
    },
    catch: (err) =>
      new ControlPlaneError({
        code: "io_error",
        message: `Failed writing desktop shell control request: ${err instanceof Error ? err.message : String(err)}`,
      }),
  });

  const maxWaitMs = Math.max(0, Math.min(input.waitForAckMs ?? DEFAULT_ACK_WAIT_MS, 10_000));
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    const latest = readBridgeStatusSync(stateDir);
    if (latest.bridge?.lastResult?.requestId === requestId) {
      const res = latest.bridge.lastResult;
      return {
        requestId,
        action: input.action,
        state: res.status,
        message: res.message ?? `Desktop shell control ${res.status}.`,
        bridge: latest.bridge,
      } satisfies DesktopShellControlResult;
    }
    yield* waitRealMillis(ACK_POLL_INTERVAL_MS);
  }

  const latest = readBridgeStatusSync(stateDir);
  if (latest.bridge?.lastResult?.requestId === requestId) {
    const res = latest.bridge.lastResult;
    return {
      requestId,
      action: input.action,
      state: res.status,
      message: res.message ?? `Desktop shell control ${res.status}.`,
      bridge: latest.bridge,
    } satisfies DesktopShellControlResult;
  }

  return {
    requestId,
    action: input.action,
    state: "queued",
    message:
      input.action === "relaunch"
        ? "Desktop relaunch request queued for the desktop client."
        : "Desktop shell configuration request queued for the desktop client.",
    bridge: latest.bridge ?? initial.bridge,
  } satisfies DesktopShellControlResult;
});

function readFallbackClientSettingsSync(stateDir: string): ClientSettings {
  const filePath = NodePath.join(stateDir, FALLBACK_CLIENT_SETTINGS_FILE);
  if (!NodeFS.existsSync(filePath)) return DEFAULT_CLIENT_SETTINGS;
  try {
    const raw = JSON.parse(NodeFS.readFileSync(filePath, "utf8")) as unknown;
    const candidate =
      raw && typeof raw === "object" && !Array.isArray(raw) && "settings" in raw
        ? (raw as { readonly settings: unknown }).settings
        : raw;
    const parsed = decodeClientSettings(candidate);
    return parsed._tag === "Some" ? parsed.value : DEFAULT_CLIENT_SETTINGS;
  } catch {
    return DEFAULT_CLIENT_SETTINGS;
  }
}

function writeFallbackClientSettingsSync(stateDir: string, settings: ClientSettings): void {
  const filePath = NodePath.join(stateDir, FALLBACK_CLIENT_SETTINGS_FILE);
  NodeFS.mkdirSync(stateDir, { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  NodeFS.writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
  NodeFS.renameSync(tmp, filePath);
}

export const readClientSettingsSnapshot = Effect.fn("DesktopShellBridge.readClientSettings")(
  function* (stateDir: string) {
    return yield* Effect.sync(() => {
      const status = readBridgeStatusSync(stateDir);
      if (status.desktopRunning && status.bridge?.clientSettings !== undefined) {
        return {
          settings: status.bridge.clientSettings,
          source: "desktop-bridge" as const,
          desktopRunning: true,
        };
      }
      return {
        settings: readFallbackClientSettingsSync(stateDir),
        source: "state-file" as const,
        desktopRunning: status.desktopRunning,
      };
    });
  },
);

export const applyClientSettingsPatch = Effect.fn("DesktopShellBridge.applyClientSettingsPatch")(
  function* (
    stateDir: string,
    input: {
      readonly patch: ClientSettingsPatch;
      readonly requestedBy: string;
      readonly waitForAckMs?: number | undefined;
    },
  ) {
    const initial = readBridgeStatusSync(stateDir);
    const base =
      initial.desktopRunning && initial.bridge?.clientSettings !== undefined
        ? initial.bridge.clientSettings
        : readFallbackClientSettingsSync(stateDir);
    const mergedRaw: Record<string, unknown> = { ...base };
    for (const [key, value] of Object.entries(input.patch)) {
      if (value !== undefined) {
        mergedRaw[key] = value;
      }
    }
    const decoded = decodeClientSettings(mergedRaw);
    if (decoded._tag === "None") {
      return yield* new ControlPlaneError({
        code: "invalid_config",
        message: "Merged ClientSettings failed schema validation.",
      });
    }
    const nextSettings = decoded.value;

    if (initial.desktopRunning && initial.bridge) {
      const requestId = NodeCrypto.randomUUID();
      const requestPath = NodePath.join(stateDir, DESKTOP_SHELL_BRIDGE_REQUEST_FILE);
      const requestJson = encodeBridgeRequest({
        schemaVersion: 1,
        requestId,
        action: "patch_client_settings",
        requestedAt: new Date().toISOString(),
        requestedBy: input.requestedBy,
        clientSettingsPatch: input.patch,
      });
      yield* Effect.try({
        try: () => {
          NodeFS.mkdirSync(stateDir, { recursive: true });
          const tmp = `${requestPath}.tmp-${process.pid}-${Date.now()}`;
          NodeFS.writeFileSync(tmp, `${requestJson}\n`, "utf8");
          NodeFS.renameSync(tmp, requestPath);
        },
        catch: (err) =>
          new ControlPlaneError({
            code: "io_error",
            message: `Failed writing client settings request: ${err instanceof Error ? err.message : String(err)}`,
          }),
      });
      const maxWaitMs = Math.max(0, Math.min(input.waitForAckMs ?? DEFAULT_ACK_WAIT_MS, 5_000));
      const deadline = Date.now() + maxWaitMs;
      while (Date.now() < deadline) {
        const latest = readBridgeStatusSync(stateDir);
        if (latest.bridge?.lastResult?.requestId === requestId) {
          if (latest.bridge.lastResult.status === "applied") {
            return {
              settings: latest.bridge.clientSettings ?? nextSettings,
              source: "desktop-bridge" as const,
            };
          }
          break;
        }
        yield* waitRealMillis(ACK_POLL_INTERVAL_MS);
      }
    }

    yield* Effect.try({
      try: () => {
        writeFallbackClientSettingsSync(stateDir, nextSettings);
      },
      catch: (err) =>
        new ControlPlaneError({
          code: "io_error",
          message: `Failed writing client settings snapshot: ${err instanceof Error ? err.message : String(err)}`,
        }),
    });
    return {
      settings: nextSettings,
      source: initial.desktopRunning ? ("desktop-bridge" as const) : ("state-file" as const),
    };
  },
);
