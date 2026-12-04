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
  DesktopRelayRespondHostApprovalInput,
  DesktopRelayRespondQuestionInput,
  DesktopRelaySendMessageInput,
  DesktopRelaySetCoordinatorInput,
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
  type RelayShellSnapshot,
  type RelayThreadSnapshot,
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
import * as Semaphore from "effect/Semaphore";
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

const RemoteJsonWebKeySchema = Schema.Struct({
  alg: Schema.optionalKey(Schema.String),
  crv: Schema.optionalKey(Schema.String),
  d: Schema.optionalKey(Schema.String),
  dp: Schema.optionalKey(Schema.String),
  dq: Schema.optionalKey(Schema.String),
  e: Schema.optionalKey(Schema.String),
  ext: Schema.optionalKey(Schema.Boolean),
  k: Schema.optionalKey(Schema.String),
  key_ops: Schema.optionalKey(Schema.Array(Schema.String)),
  kty: Schema.optionalKey(Schema.String),
  n: Schema.optionalKey(Schema.String),
  p: Schema.optionalKey(Schema.String),
  q: Schema.optionalKey(Schema.String),
  qi: Schema.optionalKey(Schema.String),
  use: Schema.optionalKey(Schema.String),
  x: Schema.optionalKey(Schema.String),
  y: Schema.optionalKey(Schema.String),
});

const SerializedRemoteSessionSchema = Schema.Struct({
  deviceId: Schema.String,
  signingKey: Schema.String,
  writeKeyJwk: RemoteJsonWebKeySchema,
  readKeyJwk: RemoteJsonWebKeySchema,
  identityJwk: RemoteJsonWebKeySchema,
});
const SerializedRemoteSessionJson = Schema.fromJsonString(SerializedRemoteSessionSchema);
const encodeSerializedSession = Schema.encodeEffect(SerializedRemoteSessionJson);
const decodeSerializedSession = Schema.decodeEffect(SerializedRemoteSessionJson);

const PersistedRelayAccessSchema = Schema.NullOr(Schema.Literals(["read", "chat"]));

const PersistedRelayConnectionRecordV2Schema = Schema.Struct({
  connectionId: Schema.String,
  endpointOrigin: Schema.String,
  routeToken: Schema.String,
  label: Schema.String,
  environmentId: Schema.NullOr(Schema.String),
  serverVersion: Schema.NullOr(Schema.String),
  access: PersistedRelayAccessSchema,
  encryptedSession: Schema.String,
});
type PersistedRelayConnectionRecordV2 = typeof PersistedRelayConnectionRecordV2Schema.Type;

const PersistedRelayConnectionRecordV1Schema = Schema.Struct({
  connectionId: Schema.String,
  endpointOrigin: Schema.String,
  routeToken: Schema.String,
  label: Schema.String,
  environmentId: Schema.NullOr(Schema.String),
  serverVersion: Schema.NullOr(Schema.String),
  access: PersistedRelayAccessSchema,
  session: SerializedRemoteSessionSchema,
});

const PersistedRelayVaultV2Schema = Schema.Struct({
  version: Schema.Literal(2),
  connections: Schema.Array(PersistedRelayConnectionRecordV2Schema),
});
type PersistedRelayVaultV2 = typeof PersistedRelayVaultV2Schema.Type;

const PersistedRelayVaultAnySchema = Schema.Union([
  PersistedRelayVaultV2Schema,
  Schema.Struct({
    version: Schema.Literal(1),
    connections: Schema.Array(PersistedRelayConnectionRecordV1Schema),
  }),
]);
const encodePersistedVaultV2 = Schema.encodeEffect(
  Schema.fromJsonString(PersistedRelayVaultV2Schema),
);
const decodePersistedVaultAny = Schema.decodeEffect(fromLenientJson(PersistedRelayVaultAnySchema));

interface ManagedRelayConnection {
  readonly connector: RelayClientConnector;
  persisted: boolean;
  /** OS safeStorage ciphertext of the SerializedRemoteSession JSON; never plaintext JWKs in memory. */
  encryptedSession?: string;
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
    readonly setCoordinator: (
      input: DesktopRelaySetCoordinatorInput,
    ) => Effect.Effect<DesktopRelayCommandResult, DesktopRelayConnectorError>;
    readonly respondHostApproval: (
      input: DesktopRelayRespondHostApprovalInput,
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

function normalizeShellSnapshot(shell: RelayShellSnapshot): DesktopRelayShellSnapshot {
  return {
    seq: shell.seq,
    projects: shell.projects.map((project) => ({ id: project.id, title: project.title })),
    threads: shell.threads.map((thread) => ({
      id: thread.id,
      projectId: thread.projectId,
      title: thread.title,
      running: thread.running,
      ...(thread.model !== undefined ? { model: thread.model } : {}),
      ...(thread.coordinator !== undefined ? { coordinator: thread.coordinator } : {}),
      ...(thread.runtimeMode !== undefined ? { runtimeMode: thread.runtimeMode } : {}),
      ...(thread.interactionMode !== undefined ? { interactionMode: thread.interactionMode } : {}),
    })),
    ...(shell.hostDefaults !== undefined ? { hostDefaults: shell.hostDefaults } : {}),
    ...(shell.hostApprovals !== undefined ? { hostApprovals: shell.hostApprovals } : {}),
    ...(shell.approvalVersion !== undefined ? { approvalVersion: shell.approvalVersion } : {}),
  };
}

function normalizeThreadSnapshot(thread: RelayThreadSnapshot): DesktopRelayThreadSnapshot {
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
    ...(thread.model !== undefined ? { model: thread.model } : {}),
    ...(thread.coordinator !== undefined ? { coordinator: thread.coordinator } : {}),
    ...(thread.runtimeMode !== undefined ? { runtimeMode: thread.runtimeMode } : {}),
    ...(thread.interactionMode !== undefined ? { interactionMode: thread.interactionMode } : {}),
  };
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
  const vaultMutex = yield* Semaphore.make(1);
  const entries = new Map<string, ManagedRelayConnection>();
  let loaded = false;
  let vaultUnreadableDetail: string | null = null;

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
    const connectionId = entry.connector.getSnapshot().connectionId;
    if (entries.get(connectionId) !== entry) return;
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

  const encryptSerializedSession = Effect.fn("desktop.relayConnector.encryptSession")(function* (
    session: SerializedRemoteSession,
  ) {
    const encoded = yield* encodeSerializedSession({
      deviceId: session.deviceId,
      signingKey: session.signingKey,
      writeKeyJwk: session.writeKeyJwk,
      readKeyJwk: session.readKeyJwk,
      identityJwk: session.identityJwk,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new DesktopRelayConnectorError({
            operation: "encrypt-session",
            detail: "Failed to encode exported relay session keys.",
            cause,
          }),
      ),
    );
    const cipherBytes = yield* safeStorage.encryptString(encoded).pipe(
      Effect.mapError(
        (cause) =>
          new DesktopRelayConnectorError({
            operation: "encrypt-session",
            detail: "Failed to encrypt relay session keys using OS secure storage.",
            cause,
          }),
      ),
    );
    return Base64.encode(cipherBytes);
  });

  const decryptSerializedSession = Effect.fn("desktop.relayConnector.decryptSession")(function* (
    encryptedSession: string,
  ) {
    const bytes = yield* Effect.fromResult(Base64.decode(encryptedSession)).pipe(
      Effect.mapError(
        (cause) =>
          new DesktopRelayConnectorError({
            operation: "decrypt-session",
            detail: "Saved relay session ciphertext is corrupted.",
            cause,
          }),
      ),
    );
    const plaintext = yield* safeStorage.decryptString(bytes).pipe(
      Effect.mapError(
        (cause) =>
          new DesktopRelayConnectorError({
            operation: "decrypt-session",
            detail: "Failed to decrypt saved relay session keys.",
            cause,
          }),
      ),
    );
    const decoded = yield* decodeSerializedSession(plaintext).pipe(
      Effect.mapError(
        (cause) =>
          new DesktopRelayConnectorError({
            operation: "decrypt-session",
            detail: "Saved relay session payload is invalid.",
            cause,
          }),
      ),
    );
    return decoded as SerializedRemoteSession;
  });

  const persistVaultLocked = Effect.fn("desktop.relayConnector.persistVault")(function* () {
    if (vaultUnreadableDetail !== null) {
      return yield* new DesktopRelayConnectorError({
        operation: "persist-vault",
        detail: `Refusing to overwrite unreadable relay vault: ${vaultUnreadableDetail}`,
      });
    }
    const encryptionReady = yield* canUseSafeStorage;
    if (!encryptionReady) {
      return false;
    }
    const persistedRecords: Array<PersistedRelayConnectionRecordV2> = [];
    for (const entry of entries.values()) {
      if (entry.pendingPairing || !entry.encryptedSession) continue;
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
        encryptedSession: entry.encryptedSession,
      });
    }
    const payload: PersistedRelayVaultV2 = { version: 2, connections: persistedRecords };
    const serializedPayload = yield* encodePersistedVaultV2(payload).pipe(
      Effect.mapError(
        (cause) =>
          new DesktopRelayConnectorError({
            operation: "persist-vault",
            detail: "Failed to serialize saved relay connections.",
            cause,
          }),
      ),
    );
    const encryptedBytes = yield* safeStorage.encryptString(serializedPayload).pipe(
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
      if (!entry.pendingPairing && entry.encryptedSession) {
        entry.persisted = true;
      }
    }
    return true;
  });

  const loadVaultLocked = Effect.fn("desktop.relayConnector.loadVault")(function* () {
    if (loaded) return;
    const rawResult = yield* fileSystem.readFileString(vaultPath).pipe(
      Effect.map((content) => ({ found: true as const, content })),
      Effect.catchIf(
        (cause) => cause.reason._tag === "NotFound",
        () => Effect.succeed({ found: false as const, content: "" }),
      ),
      Effect.result,
    );
    if (rawResult._tag === "Failure") {
      vaultUnreadableDetail = toErrorDetail(
        rawResult.failure,
        "Could not read existing relay connections vault.",
      );
      return;
    }
    if (!rawResult.success.found || rawResult.success.content.trim().length === 0) {
      vaultUnreadableDetail = null;
      loaded = true;
      return;
    }

    const ready = yield* canUseSafeStorage;
    if (!ready) {
      vaultUnreadableDetail =
        "OS secure storage is currently unavailable; existing saved relay connections cannot be decrypted.";
      return;
    }

    const decodedDoc = yield* decodeEncryptedVault(rawResult.success.content).pipe(Effect.option);
    if (Option.isNone(decodedDoc)) {
      vaultUnreadableDetail = "Existing relay connections vault is corrupted.";
      return;
    }
    const bytesOpt = yield* Effect.fromResult(Base64.decode(decodedDoc.value.encryptedVault)).pipe(
      Effect.option,
    );
    if (Option.isNone(bytesOpt)) {
      vaultUnreadableDetail = "Existing relay connections vault has invalid base64 payload.";
      return;
    }
    const plaintextOpt = yield* safeStorage.decryptString(bytesOpt.value).pipe(Effect.option);
    if (Option.isNone(plaintextOpt)) {
      vaultUnreadableDetail = "Failed to decrypt saved relay connections vault via OS safeStorage.";
      return;
    }
    const parsedVault = yield* decodePersistedVaultAny(plaintextOpt.value).pipe(Effect.option);
    if (Option.isNone(parsedVault)) {
      vaultUnreadableDetail = "Saved relay connections vault schema could not be decoded.";
      return;
    }

    vaultUnreadableDetail = null;
    for (const record of parsedVault.value.connections) {
      if (entries.has(record.connectionId)) continue;
      let encryptedSession: string;
      let runtimeSession: Awaited<ReturnType<typeof importRemoteSession>>;
      if ("encryptedSession" in record) {
        const decryptedOpt = yield* decryptSerializedSession(record.encryptedSession).pipe(
          Effect.option,
        );
        if (Option.isNone(decryptedOpt)) continue;
        encryptedSession = record.encryptedSession;
        const imported = yield* Effect.tryPromise({
          try: () => importRemoteSession(decryptedOpt.value, { extractable: false }),
          catch: () => undefined,
        }).pipe(Effect.option);
        if (Option.isNone(imported)) continue;
        runtimeSession = imported.value;
      } else {
        const reEncryptedOpt = yield* encryptSerializedSession(
          record.session as SerializedRemoteSession,
        ).pipe(Effect.option);
        if (Option.isNone(reEncryptedOpt)) continue;
        encryptedSession = reEncryptedOpt.value;
        const imported = yield* Effect.tryPromise({
          try: () =>
            importRemoteSession(record.session as SerializedRemoteSession, { extractable: false }),
          catch: () => undefined,
        }).pipe(Effect.option);
        if (Option.isNone(imported)) continue;
        runtimeSession = imported.value;
      }

      let managed: ManagedRelayConnection;
      const connector = new RelayClientConnector({
        connectionId: record.connectionId,
        label: record.label,
        onEvent: (event) => handleConnectorEvent(managed, event),
      });
      managed = {
        connector,
        persisted: true,
        encryptedSession,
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
    }
    loaded = true;
  });

  const ensureLoaded = vaultMutex.withPermits(1)(loadVaultLocked());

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
        // Encrypt exported JWK material immediately and re-lock runtime CryptoKeys to non-extractable.
        managed.encryptedSession = yield* encryptSerializedSession(exported);
        const lockedSession = yield* Effect.tryPromise({
          try: () => importRemoteSession(exported, { extractable: false }),
          catch: (cause) =>
            new DesktopRelayConnectorError({
              operation: "begin-pairing",
              detail: toErrorDetail(cause, "Failed to lock runtime E2EE keys as non-extractable."),
              cause,
            }),
        });
        connector.replaceSession(lockedSession);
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
      if (entry.encryptedSession) {
        const persisted = yield* vaultMutex
          .withPermits(1)(persistVaultLocked())
          .pipe(Effect.orElseSucceed(() => false));
        entry.persisted = persisted;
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
        yield* vaultMutex.withPermits(1)(
          Effect.gen(function* () {
            yield* loadVaultLocked();
            const entry = entries.get(connectionId);
            if (!entry) return;
            entries.delete(connectionId);
            if (entry.persisted) {
              const persisted = yield* persistVaultLocked().pipe(
                Effect.tapError(() =>
                  Effect.sync(() => {
                    entries.set(connectionId, entry);
                  }),
                ),
              );
              if (!persisted) {
                entries.set(connectionId, entry);
                return yield* new DesktopRelayConnectorError({
                  operation: "remove-connection",
                  detail:
                    "OS secure storage is unavailable; cannot durably remove the saved relay connection.",
                });
              }
            }
            entry.connector.destroy();
            publishEvent({ type: "connection-removed", connectionId });
          }),
        );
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
            ...(input.commandId !== undefined ? { commandId: input.commandId } : {}),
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
        try: () =>
          entry.connector.respondApproval(
            input.threadId,
            input.requestId,
            input.decision,
            input.commandId,
          ),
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
        try: () =>
          entry.connector.respondQuestion(
            input.threadId,
            input.requestId,
            input.answers,
            input.commandId,
          ),
        catch: (cause) =>
          new DesktopRelayConnectorError({
            operation: "respond-question",
            detail: toErrorDetail(cause, "Failed to submit answer to remote host."),
            cause,
          }),
      });
    }),
    setCoordinator: Effect.fn("desktop.relayConnector.setCoordinator")(function* (input) {
      const entry = yield* requireEntry(input.connectionId, "set-coordinator");
      return yield* Effect.tryPromise({
        try: () => entry.connector.setCoordinator(input.threadId, input.enabled, input.commandId),
        catch: (cause) =>
          new DesktopRelayConnectorError({
            operation: "set-coordinator",
            detail: toErrorDetail(cause, "Failed to update collaboration mode on remote host."),
            cause,
          }),
      });
    }),
    respondHostApproval: Effect.fn("desktop.relayConnector.respondHostApproval")(function* (input) {
      const entry = yield* requireEntry(input.connectionId, "respond-host-approval");
      return yield* Effect.tryPromise({
        try: () =>
          entry.connector.respondHostApproval(input.requestId, input.decision, {
            ...(input.note !== undefined ? { note: input.note } : {}),
            ...(input.commandId !== undefined ? { commandId: input.commandId } : {}),
          }),
        catch: (cause) =>
          new DesktopRelayConnectorError({
            operation: "respond-host-approval",
            detail: toErrorDetail(cause, "Failed to resolve host approval on remote host."),
            cause,
          }),
      });
    }),
  });
});

export const layer = Layer.effect(DesktopRelayConnector, make);
