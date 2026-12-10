import {
  DesktopUpdateActionResultSchema,
  DesktopUpdateChannelSchema,
  DesktopUpdateCheckResultSchema,
  DesktopUpdateStateSchema,
  InternalDeviceEnrollmentInput,
  InternalDeviceRegistrationState,
} from "@cobyte/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopUpdates from "../../updates/DesktopUpdates.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

export const getUpdateState = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.UPDATE_GET_STATE_CHANNEL,
  payload: Schema.Void,
  result: DesktopUpdateStateSchema,
  handler: Effect.fn("desktop.ipc.updates.getState")(function* () {
    const updates = yield* DesktopUpdates.DesktopUpdates;
    return yield* updates.getState;
  }),
});

export const setUpdateChannel = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.UPDATE_SET_CHANNEL_CHANNEL,
  payload: Schema.Struct({
    channel: DesktopUpdateChannelSchema,
    minimumVersion: Schema.optional(Schema.String),
  }),
  result: DesktopUpdateStateSchema,
  handler: Effect.fn("desktop.ipc.updates.setChannel")(function* ({ channel, minimumVersion }) {
    const updates = yield* DesktopUpdates.DesktopUpdates;
    return yield* updates.setChannel(channel, { minimumVersion });
  }),
});

export const downloadUpdate = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.UPDATE_DOWNLOAD_CHANNEL,
  payload: Schema.Void,
  result: DesktopUpdateActionResultSchema,
  handler: Effect.fn("desktop.ipc.updates.download")(function* () {
    const updates = yield* DesktopUpdates.DesktopUpdates;
    return yield* updates.download;
  }),
});

export const installUpdate = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.UPDATE_INSTALL_CHANNEL,
  /** A version installs only that downloaded build, never one that replaced it. */
  payload: Schema.UndefinedOr(Schema.String),
  result: DesktopUpdateActionResultSchema,
  handler: Effect.fn("desktop.ipc.updates.install")(function* (expectedVersion) {
    const updates = yield* DesktopUpdates.DesktopUpdates;
    if (expectedVersion === undefined) return yield* updates.install;
    const { accepted, completed, state } = yield* updates.installPrepared(expectedVersion);
    return { accepted, completed, state };
  }),
});

export const checkForUpdate = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.UPDATE_CHECK_CHANNEL,
  payload: Schema.Void,
  result: DesktopUpdateCheckResultSchema,
  handler: Effect.fn("desktop.ipc.updates.check")(function* () {
    const updates = yield* DesktopUpdates.DesktopUpdates;
    return yield* updates.check("web-ui");
  }),
});

export const getInternalDeviceRegistration = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.UPDATE_GET_INTERNAL_REGISTRATION_CHANNEL,
  payload: Schema.Void,
  result: InternalDeviceRegistrationState,
  handler: Effect.fn("desktop.ipc.updates.getInternalDeviceRegistration")(function* () {
    const updates = yield* DesktopUpdates.DesktopUpdates;
    return yield* updates.getInternalDeviceRegistration;
  }),
});

export const registerInternalDevice = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.UPDATE_REGISTER_INTERNAL_DEVICE_CHANNEL,
  payload: InternalDeviceEnrollmentInput,
  result: InternalDeviceRegistrationState,
  handler: Effect.fn("desktop.ipc.updates.registerInternalDevice")(function* (input) {
    const updates = yield* DesktopUpdates.DesktopUpdates;
    return yield* updates.registerInternalDevice(input);
  }),
});

export const clearInternalDeviceRegistration = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.UPDATE_CLEAR_INTERNAL_REGISTRATION_CHANNEL,
  payload: Schema.UndefinedOr(
    Schema.Struct({
      revokeRemote: Schema.optional(Schema.Boolean),
    }),
  ),
  result: InternalDeviceRegistrationState,
  handler: Effect.fn("desktop.ipc.updates.clearInternalDeviceRegistration")(function* (options) {
    const updates = yield* DesktopUpdates.DesktopUpdates;
    return yield* updates.clearInternalDeviceRegistration(options);
  }),
});
