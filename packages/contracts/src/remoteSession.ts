import * as Schema from "effect/Schema";

import { NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const RemoteSessionStatus = Schema.Literals(["active", "revoked"]);
export type RemoteSessionStatus = typeof RemoteSessionStatus.Type;

export const RemoteSession = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
  deviceId: TrimmedNonEmptyString,
  hostKey: TrimmedNonEmptyString,
  clientKey: TrimmedNonEmptyString,
  signingKey: TrimmedNonEmptyString,
  createdAt: NonNegativeInt,
  expiresAt: NonNegativeInt,
  status: RemoteSessionStatus,
});
export type RemoteSession = typeof RemoteSession.Type;

export const RemoteSessionEventType = Schema.Literals(["created", "revoked", "expired"]);
export type RemoteSessionEventType = typeof RemoteSessionEventType.Type;

export const RemoteSessionEvent = Schema.Struct({
  type: RemoteSessionEventType,
  sessionId: TrimmedNonEmptyString,
  timestamp: NonNegativeInt,
  deviceId: Schema.optionalKey(TrimmedNonEmptyString),
});
export type RemoteSessionEvent = typeof RemoteSessionEvent.Type;
