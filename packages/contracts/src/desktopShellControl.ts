import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { DesktopServerExposureModeSchema, DesktopUpdateChannelSchema } from "./ipc.ts";
import { ClientSettingsPatch, ClientSettingsSchema } from "./settings.ts";

export const DESKTOP_SHELL_BRIDGE_STATUS_FILE = "desktop-shell-status.json";
export const DESKTOP_SHELL_BRIDGE_REQUEST_FILE = "desktop-shell-request.json";

export const DesktopShellSettingsSnapshot = Schema.Struct({
  updateChannel: DesktopUpdateChannelSchema,
  serverExposureMode: DesktopServerExposureModeSchema,
  tailscaleServeEnabled: Schema.Boolean,
  tailscaleServePort: Schema.Int,
  wslBackendEnabled: Schema.Boolean,
  wslDistro: Schema.NullOr(Schema.String),
  wslOnly: Schema.Boolean,
  localEnvironmentEnabled: Schema.Boolean,
});
export type DesktopShellSettingsSnapshot = typeof DesktopShellSettingsSnapshot.Type;

export const DesktopShellSettingsPatch = Schema.Struct({
  updateChannel: Schema.optionalKey(DesktopUpdateChannelSchema),
  serverExposureMode: Schema.optionalKey(DesktopServerExposureModeSchema),
  tailscaleServeEnabled: Schema.optionalKey(Schema.Boolean),
  tailscaleServePort: Schema.optionalKey(Schema.Int),
  wslBackendEnabled: Schema.optionalKey(Schema.Boolean),
  wslDistro: Schema.optionalKey(Schema.NullOr(Schema.String)),
  wslOnly: Schema.optionalKey(Schema.Boolean),
  localEnvironmentEnabled: Schema.optionalKey(Schema.Boolean),
});
export type DesktopShellSettingsPatch = typeof DesktopShellSettingsPatch.Type;

export const DesktopShellBridgeLastResult = Schema.Struct({
  requestId: Schema.NullOr(Schema.String),
  status: Schema.Literals(["applied", "relaunching", "rejected", "error"]),
  message: Schema.NullOr(Schema.String),
  updatedAt: Schema.String,
});
export type DesktopShellBridgeLastResult = typeof DesktopShellBridgeLastResult.Type;

export const DesktopShellBridgeStatus = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  pid: Schema.Int,
  platform: Schema.String,
  arch: Schema.String,
  appVersion: Schema.String,
  isPackaged: Schema.Boolean,
  settings: DesktopShellSettingsSnapshot,
  clientSettings: Schema.optionalKey(ClientSettingsSchema),
  lastResult: Schema.NullOr(DesktopShellBridgeLastResult).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  updatedAt: Schema.String,
});
export type DesktopShellBridgeStatus = typeof DesktopShellBridgeStatus.Type;

export const DesktopShellBridgeRequest = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  requestId: Schema.String,
  action: Schema.Literals(["configure", "relaunch", "patch_client_settings"]),
  requestedAt: Schema.String,
  requestedBy: Schema.String,
  patch: Schema.optionalKey(DesktopShellSettingsPatch),
  clientSettingsPatch: Schema.optionalKey(ClientSettingsPatch),
});
export type DesktopShellBridgeRequest = typeof DesktopShellBridgeRequest.Type;
