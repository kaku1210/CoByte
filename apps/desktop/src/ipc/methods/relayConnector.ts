import {
  DesktopRelayCommandResultSchema,
  DesktopRelayConnectionIdInputSchema,
  DesktopRelayConnectionSummarySchema,
  DesktopRelayCreateThreadInputSchema,
  DesktopRelayCreateThreadResultSchema,
  DesktopRelayPairBeginInputSchema,
  DesktopRelayPairBeginResultSchema,
  DesktopRelayPairConfirmInputSchema,
  DesktopRelayRespondApprovalInputSchema,
  DesktopRelayRespondHostApprovalInputSchema,
  DesktopRelayRespondQuestionInputSchema,
  DesktopRelaySendMessageInputSchema,
  DesktopRelaySetCoordinatorInputSchema,
  DesktopRelayShellSnapshotSchema,
  DesktopRelayStreamThreadInputSchema,
  DesktopRelaySyncShellInputSchema,
  DesktopRelaySyncThreadInputSchema,
  DesktopRelayThreadSnapshotSchema,
} from "@cobyte/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { DesktopRelayConnector } from "../../relay/DesktopRelayConnector.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

export const listConnections = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.RELAY_CONNECTOR_LIST_CHANNEL,
  payload: Schema.Void,
  result: Schema.Array(DesktopRelayConnectionSummarySchema),
  handler: Effect.fn("desktop.ipc.relayConnector.listConnections")(function* () {
    return yield* (yield* DesktopRelayConnector).listConnections;
  }),
});

export const beginPairing = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.RELAY_CONNECTOR_PAIR_BEGIN_CHANNEL,
  payload: DesktopRelayPairBeginInputSchema,
  result: DesktopRelayPairBeginResultSchema,
  handler: Effect.fn("desktop.ipc.relayConnector.beginPairing")(function* (input) {
    return yield* (yield* DesktopRelayConnector).beginPairing(input);
  }),
});

export const confirmPairing = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.RELAY_CONNECTOR_PAIR_CONFIRM_CHANNEL,
  payload: DesktopRelayPairConfirmInputSchema,
  result: DesktopRelayConnectionSummarySchema,
  handler: Effect.fn("desktop.ipc.relayConnector.confirmPairing")(function* (input) {
    return yield* (yield* DesktopRelayConnector).confirmPairing(input);
  }),
});

export const cancelPairing = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.RELAY_CONNECTOR_PAIR_CANCEL_CHANNEL,
  payload: DesktopRelayConnectionIdInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.relayConnector.cancelPairing")(function* ({ connectionId }) {
    return yield* (yield* DesktopRelayConnector).cancelPairing(connectionId);
  }),
});

export const reconnect = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.RELAY_CONNECTOR_RECONNECT_CHANNEL,
  payload: DesktopRelayConnectionIdInputSchema,
  result: DesktopRelayConnectionSummarySchema,
  handler: Effect.fn("desktop.ipc.relayConnector.reconnect")(function* ({ connectionId }) {
    return yield* (yield* DesktopRelayConnector).reconnect(connectionId);
  }),
});

export const disconnect = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.RELAY_CONNECTOR_DISCONNECT_CHANNEL,
  payload: DesktopRelayConnectionIdInputSchema,
  result: DesktopRelayConnectionSummarySchema,
  handler: Effect.fn("desktop.ipc.relayConnector.disconnect")(function* ({ connectionId }) {
    return yield* (yield* DesktopRelayConnector).disconnect(connectionId);
  }),
});

export const removeConnection = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.RELAY_CONNECTOR_REMOVE_CHANNEL,
  payload: DesktopRelayConnectionIdInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.relayConnector.removeConnection")(function* ({ connectionId }) {
    return yield* (yield* DesktopRelayConnector).removeConnection(connectionId);
  }),
});

export const syncShell = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.RELAY_CONNECTOR_SYNC_SHELL_CHANNEL,
  payload: DesktopRelaySyncShellInputSchema,
  result: DesktopRelayShellSnapshotSchema,
  handler: Effect.fn("desktop.ipc.relayConnector.syncShell")(function* (input) {
    return yield* (yield* DesktopRelayConnector).syncShell(input);
  }),
});

export const syncThread = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.RELAY_CONNECTOR_SYNC_THREAD_CHANNEL,
  payload: DesktopRelaySyncThreadInputSchema,
  result: DesktopRelayThreadSnapshotSchema,
  handler: Effect.fn("desktop.ipc.relayConnector.syncThread")(function* (input) {
    return yield* (yield* DesktopRelayConnector).syncThread(input);
  }),
});

export const startThreadStream = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.RELAY_CONNECTOR_STREAM_START_CHANNEL,
  payload: DesktopRelayStreamThreadInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.relayConnector.startThreadStream")(function* (input) {
    return yield* (yield* DesktopRelayConnector).startThreadStream(input);
  }),
});

export const stopThreadStream = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.RELAY_CONNECTOR_STREAM_STOP_CHANNEL,
  payload: DesktopRelayConnectionIdInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.relayConnector.stopThreadStream")(function* ({ connectionId }) {
    return yield* (yield* DesktopRelayConnector).stopThreadStream(connectionId);
  }),
});

export const sendMessage = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.RELAY_CONNECTOR_SEND_MESSAGE_CHANNEL,
  payload: DesktopRelaySendMessageInputSchema,
  result: DesktopRelayCommandResultSchema,
  handler: Effect.fn("desktop.ipc.relayConnector.sendMessage")(function* (input) {
    return yield* (yield* DesktopRelayConnector).sendMessage(input);
  }),
});

export const createThread = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.RELAY_CONNECTOR_CREATE_THREAD_CHANNEL,
  payload: DesktopRelayCreateThreadInputSchema,
  result: DesktopRelayCreateThreadResultSchema,
  handler: Effect.fn("desktop.ipc.relayConnector.createThread")(function* (input) {
    return yield* (yield* DesktopRelayConnector).createThread(input);
  }),
});

export const respondApproval = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.RELAY_CONNECTOR_RESPOND_APPROVAL_CHANNEL,
  payload: DesktopRelayRespondApprovalInputSchema,
  result: DesktopRelayCommandResultSchema,
  handler: Effect.fn("desktop.ipc.relayConnector.respondApproval")(function* (input) {
    return yield* (yield* DesktopRelayConnector).respondApproval(input);
  }),
});

export const respondQuestion = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.RELAY_CONNECTOR_RESPOND_QUESTION_CHANNEL,
  payload: DesktopRelayRespondQuestionInputSchema,
  result: DesktopRelayCommandResultSchema,
  handler: Effect.fn("desktop.ipc.relayConnector.respondQuestion")(function* (input) {
    return yield* (yield* DesktopRelayConnector).respondQuestion(input);
  }),
});

export const setCoordinator = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.RELAY_CONNECTOR_SET_COORDINATOR_CHANNEL,
  payload: DesktopRelaySetCoordinatorInputSchema,
  result: DesktopRelayCommandResultSchema,
  handler: Effect.fn("desktop.ipc.relayConnector.setCoordinator")(function* (input) {
    return yield* (yield* DesktopRelayConnector).setCoordinator(input);
  }),
});

export const respondHostApproval = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.RELAY_CONNECTOR_RESPOND_HOST_APPROVAL_CHANNEL,
  payload: DesktopRelayRespondHostApprovalInputSchema,
  result: DesktopRelayCommandResultSchema,
  handler: Effect.fn("desktop.ipc.relayConnector.respondHostApproval")(function* (input) {
    return yield* (yield* DesktopRelayConnector).respondHostApproval(input);
  }),
});
