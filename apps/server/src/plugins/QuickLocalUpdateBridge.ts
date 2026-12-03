// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalDateInEffect:off globalJsonInEffect:off globalTimers:off globalTimersInEffect:off -- Quick local update bridge reads/writes atomic desktop status/request files inside ~/.cobyte/userdata and polls wall-clock filesystem acks.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  QUICK_LOCAL_UPDATE_BRIDGE_REQUEST_FILE,
  QUICK_LOCAL_UPDATE_BRIDGE_STATUS_FILE,
  QuickLocalUpdateBridgeRequest,
  QuickLocalUpdateBridgeStatus,
  type QuickLocalUpdateBridgePreferencesPatch,
} from "@cobyte/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ControlPlaneError } from "./PluginControlPlane.ts";

const decodeBridgeStatus = Schema.decodeUnknownOption(
  Schema.fromJsonString(QuickLocalUpdateBridgeStatus),
);
const encodeBridgeRequest = Schema.encodeSync(Schema.fromJsonString(QuickLocalUpdateBridgeRequest));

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

export interface QuickLocalUpdateServerStatus {
  readonly desktopRunning: boolean;
  readonly statusPath: string;
  readonly bridge: QuickLocalUpdateBridgeStatus | null;
}

export interface QuickLocalUpdateTriggerResult {
  readonly requestId: string;
  readonly action: "check" | "install" | "configure";
  readonly state: "launching" | "checked" | "configured" | "rejected" | "error" | "queued";
  readonly targetVersion: string | null;
  readonly installedVersion: string;
  readonly message: string;
  readonly bridge: QuickLocalUpdateBridgeStatus | null;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as { readonly code?: string } | null)?.code;
    // EPERM means the process exists even though this handle cannot signal it.
    return code === "EPERM";
  }
}

function readBridgeStatusSync(stateDir: string): QuickLocalUpdateServerStatus {
  const statusPath = NodePath.join(stateDir, QUICK_LOCAL_UPDATE_BRIDGE_STATUS_FILE);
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

export const getQuickLocalUpdateStatus = Effect.fn("QuickLocalUpdateBridge.getStatus")(function* (
  stateDir: string,
) {
  return yield* Effect.sync(() => readBridgeStatusSync(stateDir));
});

export const triggerQuickLocalUpdate = Effect.fn("QuickLocalUpdateBridge.trigger")(function* (
  stateDir: string,
  input: {
    readonly action: "check" | "install" | "configure";
    readonly triggerOrigin?: "local-ai" | "remote" | undefined;
    readonly requestedBy: string;
    readonly targetVersion?: string | undefined;
    readonly preferences?: QuickLocalUpdateBridgePreferencesPatch | undefined;
    readonly waitForAckMs?: number | undefined;
  },
) {
  const triggerOrigin = input.triggerOrigin ?? "remote";
  const initial = readBridgeStatusSync(stateDir);
  if (!initial.bridge || !initial.desktopRunning) {
    return yield* new ControlPlaneError({
      code: "service_unavailable",
      message:
        "The CoByte desktop client is not running with Quick Local Update bridge support on this host. Start or update the packaged Windows desktop app once first.",
    });
  }

  const bridge = initial.bridge;
  if (!bridge.supported || !bridge.localAllowed) {
    return yield* new ControlPlaneError({
      code: "invalid_config",
      message: "Quick Local Update is available only on packaged Windows desktop builds.",
    });
  }

  if (input.action === "configure") {
    if (triggerOrigin !== "local-ai") {
      return yield* new ControlPlaneError({
        code: "invalid_config",
        message: "Configuring Quick Local Update switches requires an approved local host session.",
      });
    }
    const patch = input.preferences;
    if (
      !patch ||
      (patch.checkingEnabled === undefined &&
        patch.quickUpdateEnabled === undefined &&
        patch.autoInstallQuickUpdate === undefined &&
        patch.allowRemoteQuickUpdate === undefined &&
        patch.sourcePath === undefined)
    ) {
      return yield* new ControlPlaneError({
        code: "invalid_config",
        message: "quick_local_update configure requires at least one setting in preferences.",
      });
    }
  } else if (!bridge.checkingEnabled) {
    return yield* new ControlPlaneError({
      code: "invalid_config",
      message: "Update checks are disabled in Desktop Settings on this machine.",
    });
  }

  if (input.action === "install") {
    if (!bridge.quickUpdateEnabled) {
      return yield* new ControlPlaneError({
        code: "invalid_config",
        message: "Quick Local Update is disabled in Desktop Settings on this machine.",
      });
    }
    if (triggerOrigin === "remote" && !bridge.allowRemoteQuickUpdate) {
      return yield* new ControlPlaneError({
        code: "invalid_config",
        message:
          'Remote Quick Local Update is disabled on this machine. Enable "Allow remote Quick Local Update" in Settings -> About on that desktop client first.',
      });
    }
    if (bridge.installing) {
      return yield* new ControlPlaneError({
        code: "action_failed",
        message: "A Quick Local Update installation is already in progress on this machine.",
      });
    }
    if (bridge.local.status !== "available") {
      return yield* new ControlPlaneError({
        code: "invalid_config",
        message:
          bridge.local.message ??
          `No installable local update is currently ready (status: ${bridge.local.status}). Build the package first or run a check.`,
      });
    }
    if (input.targetVersion && bridge.local.latest && bridge.local.latest !== input.targetVersion) {
      return yield* new ControlPlaneError({
        code: "invalid_config",
        message: `Available local package version is ${bridge.local.latest}, not requested ${input.targetVersion}.`,
      });
    }
  }

  const requestId = NodeCrypto.randomUUID();
  const requestPath = NodePath.join(stateDir, QUICK_LOCAL_UPDATE_BRIDGE_REQUEST_FILE);
  const requestJson = encodeBridgeRequest({
    schemaVersion: 1,
    requestId,
    action: input.action,
    triggerOrigin,
    requestedAt: new Date().toISOString(),
    requestedBy: input.requestedBy,
    ...(input.targetVersion !== undefined ? { targetVersion: input.targetVersion } : {}),
    ...(input.preferences !== undefined ? { preferences: input.preferences } : {}),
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
        message: `Failed writing Quick Local Update bridge request: ${err instanceof Error ? err.message : String(err)}`,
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
        targetVersion: res.targetVersion,
        installedVersion: latest.bridge.installedVersion,
        message: res.message ?? `Quick Local Update ${res.status}.`,
        bridge: latest.bridge,
      } satisfies QuickLocalUpdateTriggerResult;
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
      targetVersion: res.targetVersion,
      installedVersion: latest.bridge.installedVersion,
      message: res.message ?? `Quick Local Update ${res.status}.`,
      bridge: latest.bridge,
    } satisfies QuickLocalUpdateTriggerResult;
  }

  return {
    requestId,
    action: input.action,
    state: "queued",
    targetVersion: input.targetVersion ?? latest.bridge?.local.latest ?? bridge.local.latest,
    installedVersion: latest.bridge?.installedVersion ?? bridge.installedVersion,
    message:
      input.action === "install"
        ? "Quick Local Update request queued for the desktop client; it will quit, install silently, and relaunch automatically."
        : input.action === "configure"
          ? "Quick Local Update preference update queued for the desktop client."
          : "Quick Local Update check requested from the desktop client.",
    bridge: latest.bridge ?? bridge,
  } satisfies QuickLocalUpdateTriggerResult;
});
