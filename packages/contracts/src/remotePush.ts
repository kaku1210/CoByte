import * as Schema from "effect/Schema";

import { NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const PushPlatform = Schema.Literals(["ios", "android"]);
export type PushPlatform = typeof PushPlatform.Type;

export const PushToken = Schema.Struct({
  token: TrimmedNonEmptyString,
  deviceId: TrimmedNonEmptyString,
  platform: PushPlatform,
  createdAt: NonNegativeInt,
  lastUsedAt: Schema.optionalKey(NonNegativeInt),
});
export type PushToken = typeof PushToken.Type;

export const PushEnvelope = Schema.Struct({
  eventId: TrimmedNonEmptyString,
  sessionId: TrimmedNonEmptyString,
  payload: Schema.Unknown,
  timestamp: NonNegativeInt,
  ttlSeconds: NonNegativeInt,
});
export type PushEnvelope = typeof PushEnvelope.Type;

export const PushRegisterRequest = Schema.Struct({
  token: TrimmedNonEmptyString,
  platform: Schema.Literal("ios"),
  deviceId: TrimmedNonEmptyString,
});
export type PushRegisterRequest = typeof PushRegisterRequest.Type;

export const PushRevokeRequest = Schema.Struct({
  token: TrimmedNonEmptyString,
});
export type PushRevokeRequest = typeof PushRevokeRequest.Type;

export const PushEvent = Schema.Struct({
  eventId: TrimmedNonEmptyString,
  type: TrimmedNonEmptyString,
  sessionId: TrimmedNonEmptyString,
  payload: Schema.Unknown,
});
export type PushEvent = typeof PushEvent.Type;
