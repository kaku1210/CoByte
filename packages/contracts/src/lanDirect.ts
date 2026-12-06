import * as Schema from "effect/Schema";

import { NonNegativeInt, PortSchema, TrimmedNonEmptyString } from "./baseSchemas.ts";

/** LAN direct candidate offers and exchanges are bounded to a 60-second window before relay fallback. */
export const LanDirectExchangeWindowSeconds = Schema.Literal(60);
export type LanDirectExchangeWindowSeconds = typeof LanDirectExchangeWindowSeconds.Type;

export const LanDirectExchangeWindowMs = Schema.Literal(60_000);
export type LanDirectExchangeWindowMs = typeof LanDirectExchangeWindowMs.Type;

export const LanDirectCandidateAddress = Schema.Struct({
  host: TrimmedNonEmptyString,
  port: PortSchema,
});
export type LanDirectCandidateAddress = typeof LanDirectCandidateAddress.Type;

/** Direct LAN offer valid within the 60-second candidate exchange window (`expiresAt <= issuedAt + 60_000`). */
export const LanDirectOffer = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
  deviceId: TrimmedNonEmptyString,
  hostAddress: TrimmedNonEmptyString,
  port: PortSchema,
  expiresAt: NonNegativeInt,
  relayFallback: Schema.Boolean,
});
export type LanDirectOffer = typeof LanDirectOffer.Type;

/** Candidate address exchange message valid for 60 seconds (`LanDirectExchangeWindowMs`). */
export const LanDirectExchange = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
  nonce: Schema.Uint8Array,
  timestamp: NonNegativeInt,
  candidateAddresses: Schema.Array(LanDirectCandidateAddress),
});
export type LanDirectExchange = typeof LanDirectExchange.Type;
