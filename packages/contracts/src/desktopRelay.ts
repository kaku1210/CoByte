import * as Schema from "effect/Schema";

export const DesktopRelayConnectionPhaseSchema = Schema.Literals([
  "idle",
  "pairing",
  "awaiting-confirmation",
  "connecting",
  "connected",
  "reconnecting",
  "disconnected",
  "revoked",
  "error",
]);
export type DesktopRelayConnectionPhase = typeof DesktopRelayConnectionPhaseSchema.Type;

export const DesktopRelayAccessSchema = Schema.Literals(["read", "chat"]);
export type DesktopRelayAccess = typeof DesktopRelayAccessSchema.Type;

export const DesktopRelayConnectionSummarySchema = Schema.Struct({
  connectionId: Schema.String,
  deviceId: Schema.String,
  endpointOrigin: Schema.String,
  hasRouteToken: Schema.Boolean,
  label: Schema.String,
  environmentId: Schema.NullOr(Schema.String),
  serverVersion: Schema.NullOr(Schema.String),
  access: Schema.NullOr(DesktopRelayAccessSchema),
  phase: DesktopRelayConnectionPhaseSchema,
  sas: Schema.NullOr(Schema.String),
  lastSeen: Schema.NullOr(Schema.Number),
  lastError: Schema.NullOr(Schema.String),
  reconnectAttempt: Schema.Number,
  outboxCount: Schema.Number,
  streamingThreadId: Schema.NullOr(Schema.String),
  shellSeq: Schema.Number,
  projectCount: Schema.Number,
  threadCount: Schema.Number,
  runningThreadCount: Schema.Number,
  pendingHostApprovalCount: Schema.optionalKey(Schema.Number),
  persisted: Schema.Boolean,
});
export type DesktopRelayConnectionSummary = typeof DesktopRelayConnectionSummarySchema.Type;

export const DesktopRelayModelSummarySchema = Schema.Struct({
  providerInstanceId: Schema.String,
  providerLabel: Schema.String,
  model: Schema.String,
  reasoningEffort: Schema.optionalKey(Schema.String),
});
export type DesktopRelayModelSummary = typeof DesktopRelayModelSummarySchema.Type;

export const DesktopRelayCoordinatorTierSummarySchema = Schema.Struct({
  tier: Schema.Literals(["L0", "L1", "L2"]),
  providerLabel: Schema.String,
  model: Schema.String,
  source: Schema.String,
});
export type DesktopRelayCoordinatorTierSummary =
  typeof DesktopRelayCoordinatorTierSummarySchema.Type;

export const DesktopRelayCoordinatorSummarySchema = Schema.Struct({
  enabled: Schema.Boolean,
  strategy: Schema.String,
  templateId: Schema.optionalKey(Schema.String),
  templateName: Schema.optionalKey(Schema.String),
  planReview: Schema.optionalKey(Schema.String),
  deliveryReview: Schema.optionalKey(Schema.String),
  tiers: Schema.optionalKey(Schema.Array(DesktopRelayCoordinatorTierSummarySchema)),
});
export type DesktopRelayCoordinatorSummary = typeof DesktopRelayCoordinatorSummarySchema.Type;

export const DesktopRelayHostDefaultsSchema = Schema.Struct({
  defaultModel: Schema.optionalKey(DesktopRelayModelSummarySchema),
  defaultCoordinatorTemplateName: Schema.optionalKey(Schema.String),
  defaultRuntimeMode: Schema.optionalKey(Schema.String),
});
export type DesktopRelayHostDefaults = typeof DesktopRelayHostDefaultsSchema.Type;

export const DesktopRelayHostApprovalSchema = Schema.Struct({
  requestId: Schema.String,
  kind: Schema.String,
  pluginId: Schema.String,
  riskLevel: Schema.String,
  reasons: Schema.Array(Schema.String),
  summary: Schema.String,
  diffPreview: Schema.Struct({
    before: Schema.Unknown,
    after: Schema.Unknown,
  }),
  status: Schema.Literals(["pending", "approved", "rejected", "expired"]),
  createdAt: Schema.String,
  expiresAt: Schema.String,
});
export type DesktopRelayHostApproval = typeof DesktopRelayHostApprovalSchema.Type;

export const DesktopRelayProjectRowSchema = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
});
export type DesktopRelayProjectRow = typeof DesktopRelayProjectRowSchema.Type;

export const DesktopRelayThreadRowSchema = Schema.Struct({
  id: Schema.String,
  projectId: Schema.String,
  title: Schema.String,
  running: Schema.Boolean,
  model: Schema.optionalKey(DesktopRelayModelSummarySchema),
  coordinator: Schema.optionalKey(DesktopRelayCoordinatorSummarySchema),
  runtimeMode: Schema.optionalKey(Schema.String),
  interactionMode: Schema.optionalKey(Schema.String),
});
export type DesktopRelayThreadRow = typeof DesktopRelayThreadRowSchema.Type;

export const DesktopRelayShellSnapshotSchema = Schema.Struct({
  seq: Schema.Number,
  projects: Schema.Array(DesktopRelayProjectRowSchema),
  threads: Schema.Array(DesktopRelayThreadRowSchema),
  hostDefaults: Schema.optionalKey(DesktopRelayHostDefaultsSchema),
  hostApprovals: Schema.optionalKey(Schema.Array(DesktopRelayHostApprovalSchema)),
  approvalVersion: Schema.optionalKey(Schema.Number),
});
export type DesktopRelayShellSnapshot = typeof DesktopRelayShellSnapshotSchema.Type;

export const DesktopRelayAttachmentSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.optionalKey(Schema.String),
  mimeType: Schema.String,
});
export type DesktopRelayAttachment = typeof DesktopRelayAttachmentSchema.Type;

export const DesktopRelayMessageSchema = Schema.Struct({
  id: Schema.String,
  role: Schema.String,
  text: Schema.String,
  attachments: Schema.optionalKey(Schema.Array(DesktopRelayAttachmentSchema)),
});
export type DesktopRelayMessage = typeof DesktopRelayMessageSchema.Type;

export const DesktopRelayCardQuestionSchema = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  options: Schema.Array(Schema.String),
});

export const DesktopRelayCardSchema = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(["approval", "question"]),
  text: Schema.String,
  questions: Schema.optionalKey(Schema.Array(DesktopRelayCardQuestionSchema)),
});
export type DesktopRelayCard = typeof DesktopRelayCardSchema.Type;

export const DesktopRelayThreadSnapshotSchema = Schema.Struct({
  seq: Schema.Number,
  running: Schema.Boolean,
  historyCursor: Schema.NullOr(Schema.String),
  messages: Schema.Array(DesktopRelayMessageSchema),
  cards: Schema.Array(DesktopRelayCardSchema),
  model: Schema.optionalKey(DesktopRelayModelSummarySchema),
  coordinator: Schema.optionalKey(DesktopRelayCoordinatorSummarySchema),
  runtimeMode: Schema.optionalKey(Schema.String),
  interactionMode: Schema.optionalKey(Schema.String),
});
export type DesktopRelayThreadSnapshot = typeof DesktopRelayThreadSnapshotSchema.Type;

export const DesktopRelayPairBeginInputSchema = Schema.Struct({
  invitationUrl: Schema.String.check(
    Schema.isTrimmed(),
    Schema.isNonEmpty(),
    Schema.isMaxLength(2048),
  ),
  label: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(120))),
});
export type DesktopRelayPairBeginInput = typeof DesktopRelayPairBeginInputSchema.Type;

export const DesktopRelayPairBeginResultSchema = Schema.Struct({
  connection: DesktopRelayConnectionSummarySchema,
  sas: Schema.String,
  expiresAt: Schema.Number,
});
export type DesktopRelayPairBeginResult = typeof DesktopRelayPairBeginResultSchema.Type;

export const DesktopRelayPairConfirmInputSchema = Schema.Struct({
  connectionId: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(128)),
  sas: Schema.String.check(Schema.isPattern(/^\d{6}$/u)),
});
export type DesktopRelayPairConfirmInput = typeof DesktopRelayPairConfirmInputSchema.Type;

export const DesktopRelayConnectionIdInputSchema = Schema.Struct({
  connectionId: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(128)),
});
export type DesktopRelayConnectionIdInput = typeof DesktopRelayConnectionIdInputSchema.Type;

export const DesktopRelaySyncShellInputSchema = Schema.Struct({
  connectionId: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(128)),
  force: Schema.optionalKey(Schema.Boolean),
});
export type DesktopRelaySyncShellInput = typeof DesktopRelaySyncShellInputSchema.Type;

export const DesktopRelaySyncThreadInputSchema = Schema.Struct({
  connectionId: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(128)),
  threadId: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(256)),
  historyCursor: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2048))),
  force: Schema.optionalKey(Schema.Boolean),
});
export type DesktopRelaySyncThreadInput = typeof DesktopRelaySyncThreadInputSchema.Type;

export const DesktopRelayStreamThreadInputSchema = Schema.Struct({
  connectionId: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(128)),
  threadId: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(256)),
});
export type DesktopRelayStreamThreadInput = typeof DesktopRelayStreamThreadInputSchema.Type;

export const DesktopRelaySendMessageInputSchema = Schema.Struct({
  connectionId: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(128)),
  threadId: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(256)),
  text: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(32_768)),
  commandId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128))),
});
export type DesktopRelaySendMessageInput = typeof DesktopRelaySendMessageInputSchema.Type;

export const DesktopRelayCreateThreadInputSchema = Schema.Struct({
  connectionId: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(128)),
  projectId: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(256)),
  title: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
  initialText: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(32_768))),
  commandId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128))),
});
export type DesktopRelayCreateThreadInput = typeof DesktopRelayCreateThreadInputSchema.Type;

export const DesktopRelayCreateThreadResultSchema = Schema.Struct({
  threadId: Schema.String,
  seq: Schema.Number,
  queued: Schema.optionalKey(Schema.Boolean),
  commandId: Schema.optionalKey(Schema.String),
});
export type DesktopRelayCreateThreadResult = typeof DesktopRelayCreateThreadResultSchema.Type;

export const DesktopRelayRespondApprovalInputSchema = Schema.Struct({
  connectionId: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(128)),
  threadId: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(256)),
  requestId: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(256)),
  decision: Schema.Literals(["allow", "deny"]),
  commandId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128))),
});
export type DesktopRelayRespondApprovalInput = typeof DesktopRelayRespondApprovalInputSchema.Type;

export const DesktopRelayRespondQuestionInputSchema = Schema.Struct({
  connectionId: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(128)),
  threadId: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(256)),
  requestId: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(256)),
  answers: Schema.Record(Schema.String, Schema.String),
  commandId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128))),
});
export type DesktopRelayRespondQuestionInput = typeof DesktopRelayRespondQuestionInputSchema.Type;

export const DesktopRelaySetCoordinatorInputSchema = Schema.Struct({
  connectionId: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(128)),
  threadId: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(256)),
  enabled: Schema.Boolean,
  commandId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128))),
});
export type DesktopRelaySetCoordinatorInput = typeof DesktopRelaySetCoordinatorInputSchema.Type;

export const DesktopRelayRespondHostApprovalInputSchema = Schema.Struct({
  connectionId: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(128)),
  requestId: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(256)),
  decision: Schema.Literals(["approve", "reject"]),
  note: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
  commandId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128))),
});
export type DesktopRelayRespondHostApprovalInput =
  typeof DesktopRelayRespondHostApprovalInputSchema.Type;

export const DesktopRelayCommandResultSchema = Schema.Struct({
  seq: Schema.Number,
  queued: Schema.optionalKey(Schema.Boolean),
  commandId: Schema.optionalKey(Schema.String),
});
export type DesktopRelayCommandResult = typeof DesktopRelayCommandResultSchema.Type;

export const DesktopRelayConnectorEventSchema = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("connection-updated"),
    connection: DesktopRelayConnectionSummarySchema,
  }),
  Schema.Struct({
    type: Schema.Literal("connection-removed"),
    connectionId: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("shell-updated"),
    connectionId: Schema.String,
    shell: DesktopRelayShellSnapshotSchema,
  }),
  Schema.Struct({
    type: Schema.Literal("thread-updated"),
    connectionId: Schema.String,
    threadId: Schema.String,
    thread: DesktopRelayThreadSnapshotSchema,
  }),
]);
export type DesktopRelayConnectorEvent = typeof DesktopRelayConnectorEventSchema.Type;

export interface DesktopRelayBridge {
  listConnections: () => Promise<readonly DesktopRelayConnectionSummary[]>;
  beginPairing: (input: DesktopRelayPairBeginInput) => Promise<DesktopRelayPairBeginResult>;
  confirmPairing: (input: DesktopRelayPairConfirmInput) => Promise<DesktopRelayConnectionSummary>;
  cancelPairing: (input: DesktopRelayConnectionIdInput) => Promise<void>;
  reconnect: (input: DesktopRelayConnectionIdInput) => Promise<DesktopRelayConnectionSummary>;
  disconnect: (input: DesktopRelayConnectionIdInput) => Promise<DesktopRelayConnectionSummary>;
  removeConnection: (input: DesktopRelayConnectionIdInput) => Promise<void>;
  syncShell: (input: DesktopRelaySyncShellInput) => Promise<DesktopRelayShellSnapshot>;
  syncThread: (input: DesktopRelaySyncThreadInput) => Promise<DesktopRelayThreadSnapshot>;
  startThreadStream: (input: DesktopRelayStreamThreadInput) => Promise<void>;
  stopThreadStream: (input: DesktopRelayConnectionIdInput) => Promise<void>;
  sendMessage: (input: DesktopRelaySendMessageInput) => Promise<DesktopRelayCommandResult>;
  createThread: (input: DesktopRelayCreateThreadInput) => Promise<DesktopRelayCreateThreadResult>;
  respondApproval: (input: DesktopRelayRespondApprovalInput) => Promise<DesktopRelayCommandResult>;
  respondQuestion: (input: DesktopRelayRespondQuestionInput) => Promise<DesktopRelayCommandResult>;
  setCoordinator: (input: DesktopRelaySetCoordinatorInput) => Promise<DesktopRelayCommandResult>;
  respondHostApproval: (
    input: DesktopRelayRespondHostApprovalInput,
  ) => Promise<DesktopRelayCommandResult>;
  onEvent: (listener: (event: DesktopRelayConnectorEvent) => void) => () => void;
}
