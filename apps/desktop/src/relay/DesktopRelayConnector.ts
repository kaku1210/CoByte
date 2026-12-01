import type {
  DesktopRelayCommandResult,
  DesktopRelayConnectionSummary,
  DesktopRelayConnectorEvent,
  DesktopRelayCreateThreadInput,
  DesktopRelayCreateThreadResult,
  DesktopRelayPairBeginInput,
  DesktopRelayPairBeginResult,
  DesktopRelayPairConfirmInput,
  DesktopRelayRespondApprovalInput,
  DesktopRelayRespondQuestionInput,
  DesktopRelaySendMessageInput,
  DesktopRelayShellSnapshot,
  DesktopRelayStreamThreadInput,
  DesktopRelaySyncShellInput,
  DesktopRelaySyncThreadInput,
  DesktopRelayThreadSnapshot,
} from "@cobyte/contracts";
import { RelayClientConnector, type RelayClientEvent } from "@cobyte/surface-bridge/client";
import {
  exportRemoteSession,
  importRemoteSession,
  parseRemoteInvitation,
  type RemoteAccessLevel,
  type SerializedRemoteSession,
} from "@cobyte/surface-bridge/remote";
import { fromLenientJson } from "@cobyte/shared/schemaJson";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as IpcChannels from "../ipc/channels.ts";

const EncryptedRelayVaultDocument = Schema.Struct({
  version: Schema.Literal(1),
  encryptedVault: Schema.String,
});
type EncryptedRelayVaultDocument = typeof EncryptedRelayVaultDocument.Type;

const EncryptedRelayVaultDocumentJson = fromLenientJson(EncryptedRelayVaultDocument);
const decodeEncryptedVault = Schema.decodeEffect(EncryptedRelayVaultDocumentJson);
const encodeEncryptedVault = Schema.encodeEffect(EncryptedRelayVaultDocumentJson);

interface PersistedRelayConnectionRecord {
  readonly connectionId: string;
  readonly endpointOrigin: string;
  readonly routeToken: string;
  readonly label: string;
  readonly environmentId: string | null;
  readonly serverVersion: string | null;
  readonly access: RemoteAccessLevel | null;
  readonly session: SerializedRemoteSession;
}

interface PersistedRelayVault {
  readonly version: 1;
  readonly connections: ReadonlyArray<PersistedRelayConnectionRecord>;
}

interface ManagedRelayConnection {
  readonly connector: RelayClientConnector;
  persisted: boolean;
  serializedSession?: SerializedRemoteSession;
  pendingPairing: boolean;
}

export class DesktopRelayConnectorError extends Schema.TaggedError<DesktopRelayConnectorError>()(
  "DesktopRelayConnectorError",
  {
    operation: Schema.String,
    detail: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export class DesktopRelayConnector extends Context.Service<
  DesktopRelayConnector,
  {
    readonly start: Effect.Effect<void>;
    readonly shutdown: Effect.Effect<void>;
    readonly listConnections: Effect.Effect<readonly DesktopRelayConnectionSummary[]>;
    readonly beginPairing: (
      input: DesktopRelayPairBeginInput,
    ) => Effect.Effect<DesktopRelayPairBeginResult, DesktopRelayConnectorError>;
    readonly confirmPairing: (
      input: DesktopRelayPairConfirmInput,
    ) => Effect.Effect<DesktopRelayConnectionSummary, DesktopRelayConnectorError>;
    readonly cancelPairing: (connectionId: string) => Effect.Effect<void>;
    readonly reconnect: (
      connectionId: string,
    ) => Effect.Effect<DesktopRelayConnectionSummary, DesktopRelayConnectorError>;
    readonly disconnect: (
      connectionId: string,
    ) => Effect.Effect<DesktopRelayConnectionSummary, DesktopRelayConnectorError>;
    readonly removeConnection: (
      connectionId: string,
    ) => Effect.Effect<void, DesktopRelayConnectorError>;
    readonly syncShell: (
      input: DesktopRelaySyncShellInput,
    ) => Effect.Effect<DesktopRelayShellSnapshot, DesktopRelayConnectorError>;
    readonly syncThread: (
      input: DesktopRelaySyncThreadInput,
    ) => Effect.Effect<DesktopRelayThreadSnapshot, DesktopRelayConnectorError>;
    readonly startThreadStream: (
      input: DesktopRelayStreamThreadInput,
    ) => Effect.Effect<void, DesktopRelayConnectorError>;
    readonly stopThreadStream: (
      connectionId: string,
    ) => Effect.Effect<void, DesktopRelayConnectorError>;
    readonly sendMessage: (
      input: DesktopRelaySendMessageInput,
    ) => Effect.Effect<DesktopRelayCommandResult, DesktopRelayConnectorError>;
    readonly createThread: (
      input: DesktopRelayCreateThreadInput,
    ) => Effect.Effect<DesktopRelayCreateThreadResult, DesktopRelayConnectorError>;
    readonly respondApproval: (
      input: DesktopRelayRespondApprovalInput,
    ) => Effect.Effect<DesktopRelayCommandResult, DesktopRelayConnectorError>;
    readonly respondQuestion: (
      input: DesktopRelayRespondQuestionInput,
    ) => Effect.Effect<DesktopRelayCommandResult, DesktopRelayConnectorError>;
  }
>()("@cobyte/desktop/relay/DesktopRelayConnector") {}

function toErrorDetail(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim().length > 0 ? error.message : fallback;
}

function toSummary(entry: ManagedRelayConnection): DesktopRelayConnectionSummary {
  const snapshot = entry.connector.getSnapshot();
  return {
    ...snapshot,
    persisted: entry.persisted,
  };
}

function normalizeShellSnapshot(shell: {
  readonly seq: number;
  readonly projects: readonly { readonly id: string; readonly title: string }[];
  readonly threads: readonly {
    readonly id: string;
    readonly projectId: string;
    readonly title: string;
    readonly running: boolean;
  }[];
}): DesktopRelayShellSnapshot {
  return {
    seq: shell.seq,
    projects: shell.projects.map((project) => ({ id: project.id, title: project.title })),
    threads: shell.threads.map((thread) => ({
      id: thread.id,
      projectId: thread.projectId,
      title: thread.title,
      running: thread.running,
    })),
  };
}

function normalizeThreadSnapshot(thread: {
  readonly seq: number;
  readonly running?: boolean;
  readonly historyCursor?: string | null;
  readonly messages: readonly {
    readonly id: string;
    readonly role: string;
    readonly text: string;
    readonly attachments?: readonly {
      readonly id: string;
      readonly name?: string;
      readonly mimeType: string;
    }[];
  }[];
  readonly cards?: readonly {
    readonly id: string;
    readonly kind: "approval" | "question";
    readonly text: string;
    readonly questions?: readonly {
      readonly id: string;
      readonly text: string;
      readonly options: readonly string[];
    }[];
  }[];
}): DesktopRelayThreadSnapshot {
  return {
    seq: thread.seq,
    running: thread.running === true,
    historyCursor: thread.historyCursor ?? null,
    messages: thread.messages.map((message) => ({
      id: message.id,
      role: message.role,
      text: message.text,
      ...(message.attachments
        ? {
            attachments: message.attachments.map((attachment) => ({
              id: attachment.id,
              ...(attachment.name !== undefined ? { name: attachment.name } : {}),
              mimeType: attachment.mimeType,
            })),
          }
        : {}),
    })),
    cards: (thread.cards ?? []).map((card) => ({
      id: card.id,
      kind: card.kind,
      text: card.text,
      ...(card.questions
        ? {
            questions: card.questions.map((question) => ({
              id: question.id,
              text: question.text,
              options: [...question.options],
            })),
          }
        : {}),
    })),
  };
}

function isPersistedVault(value: unknown): value is PersistedRelayVault {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return record.version === 1 && Array.isArray(record.connections);
}

/** @public */
export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const random = yield* SecureRandom.SecureRandom;
  const runtimeContext = yield* Effect.context<never>();
  const runPromise = Effect.runPromiseWith(runtimeContext);

  const vaultPath = path.join(environment.stateDir, "relay-connections.json");
  const entries = new Map<string, ManagedRelayConnection>();
  let loaded = false;
  let loadInFlight: Promise<void> | undefined;

  const publishEvent = (event: DesktopRelayConnectorEvent) => {
    if (typeof electronWindow.sendAll !== "function") return;
    void runPromise(
      electronWindow.sendAll(IpcChannels.RELAY_CONNECTOR_EVENT_CHANNEL, event).pipe(Effect.ignore),
    );
  };

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const entry of entries.values()) {
        entry.connector.destroy();
      }
      entries.clear();
    }),
  );

  const handleConnectorEvent = (entry: ManagedRelayConnection, event: RelayClientEvent) => {
    switch (event.type) {
      case "state":
        publishEvent({ type: "connection-updated", connection: toSummary(entry) });
        break;
      case "shell":
        publishEvent({
          type: "shell-updated",
          connectionId: event.connectionId,
          shell: normalizeShellSnapshot(event.shell),
        });
        break;
      case "thread":
        publishEvent({
          type: "thread-updated",
          connectionId: event.connectionId,
          threadId: event.threadId,
          thread: normalizeThreadSnapshot(event.thread),
        });
        break;
      case "stream-event":
        break;
    }
  };

  const canUseSafeStorage = Effect.suspend(() => {
    if (typeof safeStorage.isEncryptionAvailable !== "object") {
      return Effect.succeed(false);
    }
    return safeStorage.isEncryptionAvailable.pipe(Effect.orElseSucceed(() => false));
  });

  const persistVault = Effect.fn("desktop.relayConnector.persistVault")(function* () {
    const encryptionReady = yield* canUseSafeStorage;
    if (!encryptionReady) {
      return false;
    }
    const persistedRecords: Array<PersistedRelayConnectionRecord> = [];
    for (const entry of entries.values()) {
      if (entry.pendingPairing || !entry.serializedSession) continue;
      const snapshot = entry.connector.getSnapshot();
      if (!snapshot.endpointOrigin) continue;
      persistedRecords.push({
        connectionId: snapshot.connectionId,
        endpointOrigin: snapshot.endpointOrigin,
        routeToken: entry.connector.getRouteToken(),
        label: snapshot.label,
        environmentId: snapshot.environmentId,
        serverVersion: snapshot.serverVersion,
        access: snapshot.access,
        session: entry.serializedSession,
      });
    }
    const payload: PersistedRelayVault = { version: 1, connections: persistedRecords };
    const encryptedBytes = yield* safeStorage.encryptString(JSON.stringify(payload)).pipe(
      Effect.mapError(
        (cause) =>
          new DesktopRelayConnectorError({
            operation: "persist-vault",
            detail: "Failed to encrypt saved relay connections using OS secure storage.",
            cause,
          }),
      ),
    );
    const document: EncryptedRelayVaultDocument = {
      version: 1,
      encryptedVault: Base64.encode(encryptedBytes),
    };
    const encoded = yield* encodeEncryptedVault(document).pipe(
      Effect.mapError(
        (cause) =>
          new DesktopRelayConnectorError({
            operation: "persist-vault",
            detail: "Failed to encode encrypted relay vault.",
            cause,
          }),
      ),
    );
    const suffix = yield* random.uuidV4();
    const directory = path.dirname(vaultPath);
    const tempPath = `${vaultPath}.${process.pid}.${suffix}.tmp`;
    yield* fileSystem.makeDirectory(directory, { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new DesktopRelayConnectorError({
            operation: "persist-vault",
            detail: "Failed to create desktop state directory for relay connections.",
            cause,
          }),
      ),
    );
    yield* Effect.gen(function* () {
      yield* fileSystem.writeFileString(tempPath, `${encoded}\n`).pipe(
        Effect.mapError(
          (cause) =>
            new DesktopRelayConnectorError({
              operation: "persist-vault",
              detail: "Failed to write encrypted relay connections file.",
              cause,
            }),
        ),
      );
      yield* fileSystem.rename(tempPath, vaultPath).pipe(
        Effect.mapError(
          (cause) =>
            new DesktopRelayConnectorError({
              operation: "persist-vault",
              detail: "Failed to finalize encrypted relay connections file.",
              cause,
            }),
        ),
      );
    }).pipe(Effect.ensuring(fileSystem.remove(tempPath, { force: true }).pipe(Effect.ignore)));
    for (const entry of entries.values()) {
      if (!entry.pendingPairing && entry.serializedSession) {
        entry.persisted = true;
      }
    }
    return true;
  });

  const loadVaultOnce = async () => {
    if (loaded) return;
    if (loadInFlight) {
      await loadInFlight;
      return;
    }
    loadInFlight = (async () => {
      try {
        const ready = await runPromise(canUseSafeStorage);
        if (!ready) {
          loaded = true;
          return;
        }
        const raw = await runPromise(
          fileSystem
            .readFileString(vaultPath)
            .pipe(Effect.catch(() => Effect.succeed<string | null>(null))),
        );
        if (!raw) {
          loaded = true;
          return;
        }
        const decodedDoc = await runPromise(decodeEncryptedVault(raw).pipe(Effect.option));
        if (Option.isNone(decodedDoc)) {
          loaded = true;
          return;
        }
        const bytesOpt = await runPromise(
          Effect.fromResult(Base64.decode(decodedDoc.value.encryptedVault)).pipe(Effect.option),
        );
        if (Option.isNone(bytesOpt)) {
          loaded = true;
          return;
        }
        const plaintext = await runPromise(
          safeStorage.decryptString(bytesOpt.value).pipe(Effect.option),
        );
        if (Option.isNone(plaintext)) {
          loaded = true;
          return;
        }
        const parsed: unknown = JSON.parse(plaintext.value);
        if (!isPersistedVault(parsed)) {
          loaded = true;
          return;
        }
        for (const record of parsed.connections) {
          if (entries.has(record.connectionId)) continue;
          try {
            // Re-import saved keys as non-extractable runtime CryptoKeys.
            const runtimeSession = await importRemoteSession(record.session, {
              extractable: false,
            });
            let managed: ManagedRelayConnection;
            const connector = new RelayClientConnector({
              connectionId: record.connectionId,
              label: record.label,
              onEvent: (event) => handleConnectorEvent(managed, event),
            });
            managed = {
              connector,
              persisted: true,
              serializedSession: record.session,
              pendingPairing: false,
            };
            entries.set(record.connectionId, managed);
            void connector
              .restoreSession({
                connectionId: record.connectionId,
                endpointOrigin: record.endpointOrigin,
                routeToken: record.routeToken,
                session: runtimeSession,
                label: record.label,
                environmentId: record.environmentId,
                serverVersion: record.serverVersion,
                access: record.access,
                autoConnect: true,
              })
              .catch(() => undefined);
          } catch {
            // Skip corrupted individual records without blocking other saved hosts.
          }
        }
        loaded = true;
      } finally {
        loadInFlight = undefined;
      }
    })();
    await loadInFlight;
  };

  const ensureLoaded = Effect.promise(() => loadVaultOnce());

  const requireEntry = Effect.fn("desktop.relayConnector.requireEntry")(function* (
    connectionId: string,
    operation: string,
  ) {
    yield* ensureLoaded;
    const entry = entries.get(connectionId);
    if (!entry) {
      return yield* new DesktopRelayConnectorError({
        operation,
        detail: "Relay connection not found.",
      });
    }
    return entry;
  });

  return DesktopRelayConnector.of({
    start: ensureLoaded.pipe(Effect.ignore),
    shutdown: Effect.sync(() => {
      for (const entry of entries.values()) {
        entry.connector.destroy();
      }
      entries.clear();
    }),
    listConnections: Effect.gen(function* () {
      yield* ensureLoaded;
      return [...entries.values()].map(toSummary);
    }),
    beginPairing: Effect.fn("desktop.relayConnector.beginPairing")(function* (input) {
      yield* ensureLoaded;
      const invitation = yield* Effect.try({
        try: () => parseRemoteInvitation(input.invitationUrl),
        catch: (cause) =>
          new DesktopRelayConnectorError({
            operation: "begin-pairing",
            detail: toErrorDetail(cause, "Invalid pairing link."),
            cause,
          }),
      });
      const encryptionReady = yield* canUseSafeStorage;
      let managed: ManagedRelayConnection;
      const connector = new RelayClientConnector({
        ...(input.label?.trim() ? { label: input.label.trim() } : {}),
        onEvent: (event) => handleConnectorEvent(managed, event),
      });
      managed = {
        connector,
        persisted: false,
        pendingPairing: true,
      };
      const result = yield* Effect.tryPromise({
        try: () =>
          connector.beginPairing(invitation, {
            // Only make keys extractable during initial pairing if OS safeStorage will encrypt them.
            extractable: encryptionReady,
            ...(input.label?.trim() ? { label: input.label.trim() } : {}),
          }),
        catch: (cause) =>
          new DesktopRelayConnectorError({
            operation: "begin-pairing",
            detail: toErrorDetail(cause, "Failed to start pairing handshake."),
            cause,
          }),
      });
      if (encryptionReady) {
        const exported = yield* Effect.tryPromise({
          try: () => exportRemoteSession(result.session),
          catch: (cause) =>
            new DesktopRelayConnectorError({
              operation: "begin-pairing",
              detail: toErrorDetail(cause, "Failed to prepare encrypted session storage."),
              cause,
            }),
        });
        managed.serializedSession = exported;
      }
      entries.set(result.connectionId, managed);
      const summary = toSummary(managed);
      publishEvent({ type: "connection-updated", connection: summary });
      return {
        connection: summary,
        sas: result.sas,
        expiresAt: result.expiresAt,
      };
    }),
    confirmPairing: Effect.fn("desktop.relayConnector.confirmPairing")(function* (input) {
      const entry = yield* requireEntry(input.connectionId, "confirm-pairing");
      yield* Effect.tryPromise({
        try: () => entry.connector.confirmPairing(input.sas),
        catch: (cause) =>
          new DesktopRelayConnectorError({
            operation: "confirm-pairing",
            detail: toErrorDetail(cause, "Failed to confirm pairing with remote host."),
            cause,
          }),
      });
      entry.pendingPairing = false;
      // Persist encrypted credentials via OS safeStorage and re-lock in-memory keys to non-extractable.
      if (entry.serializedSession) {
        const persisted = yield* persistVault().pipe(Effect.orElseSucceed(() => false));
        entry.persisted = persisted;
        const lockedSession = yield* Effect.tryPromise({
          try: () => importRemoteSession(entry.serializedSession!, { extractable: false }),
          catch: () => undefined,
        }).pipe(Effect.option);
        if (Option.isSome(lockedSession)) {
          entry.connector.replaceSession(lockedSession.value);
        }
      }
      const summary = toSummary(entry);
      publishEvent({ type: "connection-updated", connection: summary });
      return summary;
    }),
    cancelPairing: Effect.fn("desktop.relayConnector.cancelPairing")(function* (connectionId) {
      yield* ensureLoaded;
      const entry = entries.get(connectionId);
      if (!entry || !entry.pendingPairing) return;
      entry.connector.destroy();
      entries.delete(connectionId);
      publishEvent({ type: "connection-removed", connectionId });
    }),
    reconnect: Effect.fn("desktop.relayConnector.reconnect")(function* (connectionId) {
      const entry = yield* requireEntry(connectionId, "reconnect");
      yield* Effect.tryPromise({
        try: () => entry.connector.reconnect(),
        catch: (cause) =>
          new DesktopRelayConnectorError({
            operation: "reconnect",
            detail: toErrorDetail(cause, "Failed to reconnect to remote host."),
            cause,
          }),
      });
      const summary = toSummary(entry);
      publishEvent({ type: "connection-updated", connection: summary });
      return summary;
    }),
    disconnect: Effect.fn("desktop.relayConnector.disconnect")(function* (connectionId) {
      const entry = yield* requireEntry(connectionId, "disconnect");
      entry.connector.disconnect();
      const summary = toSummary(entry);
      publishEvent({ type: "connection-updated", connection: summary });
      return summary;
    }),
    removeConnection: Effect.fn("desktop.relayConnector.removeConnection")(
      function* (connectionId) {
        yield* ensureLoaded;
        const entry = entries.get(connectionId);
        if (!entry) return;
        entry.connector.destroy();
        entries.delete(connectionId);
        yield* persistVault().pipe(Effect.ignore);
        publishEvent({ type: "connection-removed", connectionId });
      },
    ),
    syncShell: Effect.fn("desktop.relayConnector.syncShell")(function* (input) {
      const entry = yield* requireEntry(input.connectionId, "sync-shell");
      const shell = yield* Effect.tryPromise({
        try: () =>
          entry.connector.syncShell(input.force !== undefined ? { force: input.force } : undefined),
        catch: (cause) =>
          new DesktopRelayConnectorError({
            operation: "sync-shell",
            detail: toErrorDetail(cause, "Failed to sync projects and threads from remote host."),
            cause,
          }),
      });
      return normalizeShellSnapshot(shell);
    }),
    syncThread: Effect.fn("desktop.relayConnector.syncThread")(function* (input) {
      const entry = yield* requireEntry(input.connectionId, "sync-thread");
      const thread = yield* Effect.tryPromise({
        try: () =>
          entry.connector.syncThread(input.threadId, {
            ...(input.historyCursor !== undefined ? { historyCursor: input.historyCursor } : {}),
            ...(input.force !== undefined ? { force: input.force } : {}),
          }),
        catch: (cause) =>
          new DesktopRelayConnectorError({
            operation: "sync-thread",
            detail: toErrorDetail(cause, "Failed to sync thread messages from remote host."),
            cause,
          }),
      });
      return normalizeThreadSnapshot(thread);
    }),
    startThreadStream: Effect.fn("desktop.relayConnector.startThreadStream")(function* (input) {
      const entry = yield* requireEntry(input.connectionId, "start-thread-stream");
      yield* Effect.tryPromise({
        try: () => entry.connector.openThreadStream(input.threadId),
        catch: (cause) =>
          new DesktopRelayConnectorError({
            operation: "start-thread-stream",
            detail: toErrorDetail(cause, "Failed to open live stream for remote thread."),
            cause,
          }),
      });
    }),
    stopThreadStream: Effect.fn("desktop.relayConnector.stopThreadStream")(
      function* (connectionId) {
        const entry = yield* requireEntry(connectionId, "stop-thread-stream");
        entry.connector.stopThreadStream();
      },
    ),
    sendMessage: Effect.fn("desktop.relayConnector.sendMessage")(function* (input) {
      const entry = yield* requireEntry(input.connectionId, "send-message");
      return yield* Effect.tryPromise({
        try: () => entry.connector.sendMessage(input.threadId, input.text, input.commandId),
        catch: (cause) =>
          new DesktopRelayConnectorError({
            operation: "send-message",
            detail: toErrorDetail(cause, "Failed to send message to remote host."),
            cause,
          }),
      });
    }),
    createThread: Effect.fn("desktop.relayConnector.createThread")(function* (input) {
      const entry = yield* requireEntry(input.connectionId, "create-thread");
      return yield* Effect.tryPromise({
        try: () =>
          entry.connector.createThread(input.projectId, {
            ...(input.title !== undefined ? { title: input.title } : {}),
            ...(input.initialText !== undefined ? { initialText: input.initialText } : {}),
          }),
        catch: (cause) =>
          new DesktopRelayConnectorError({
            operation: "create-thread",
            detail: toErrorDetail(cause, "Failed to create thread on remote host."),
            cause,
          }),
      });
    }),
    respondApproval: Effect.fn("desktop.relayConnector.respondApproval")(function* (input) {
      const entry = yield* requireEntry(input.connectionId, "respond-approval");
      return yield* Effect.tryPromise({
        try: () => entry.connector.respondApproval(input.threadId, input.requestId, input.decision),
        catch: (cause) =>
          new DesktopRelayConnectorError({
            operation: "respond-approval",
            detail: toErrorDetail(cause, "Failed to respond to approval on remote host."),
            cause,
          }),
      });
    }),
    respondQuestion: Effect.fn("desktop.relayConnector.respondQuestion")(function* (input) {
      const entry = yield* requireEntry(input.connectionId, "respond-question");
      return yield* Effect.tryPromise({
        try: () => entry.connector.respondQuestion(input.threadId, input.requestId, input.answers),
        catch: (cause) =>
          new DesktopRelayConnectorError({
            operation: "respond-question",
            detail: toErrorDetail(cause, "Failed to submit answer to remote host."),
            cause,
          }),
      });
    }),
  });
});

export const layer = Layer.scoped(DesktopRelayConnector, make);
