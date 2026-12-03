import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { ModelSelection } from "./modelSelection.ts";

export const DEFAULT_EXTERNAL_COMPACTION_TRIGGER_TOKENS = 85_000;
export const MIN_EXTERNAL_COMPACTION_TRIGGER_TOKENS = 10_000;
export const MAX_EXTERNAL_COMPACTION_TRIGGER_TOKENS = 1_000_000;

export const DEFAULT_EXTERNAL_COMPACTION_RAW_TOOL_RECENT_TURNS = 3;
export const MIN_EXTERNAL_COMPACTION_RAW_TOOL_RECENT_TURNS = 0;
export const MAX_EXTERNAL_COMPACTION_RAW_TOOL_RECENT_TURNS = 20;

export const DEFAULT_EXTERNAL_COMPACTION_SUMMARY_MAX_TOKENS = 36_000;
export const MIN_EXTERNAL_COMPACTION_SUMMARY_MAX_TOKENS = 2_000;
export const MAX_EXTERNAL_COMPACTION_SUMMARY_MAX_TOKENS = 120_000;

export const DEFAULT_EXTERNAL_COMPACTION_MID_TURN_BREAK_TOKENS = 95_000;
export const MIN_EXTERNAL_COMPACTION_MID_TURN_BREAK_TOKENS = 10_000;
export const MAX_EXTERNAL_COMPACTION_MID_TURN_BREAK_TOKENS = 1_000_000;

export const DEFAULT_EXTERNAL_COMPACTION_MID_TURN_MAX_TOOL_CALLS = 30;
export const MIN_EXTERNAL_COMPACTION_MID_TURN_MAX_TOOL_CALLS = 1;
export const MAX_EXTERNAL_COMPACTION_MID_TURN_MAX_TOOL_CALLS = 500;

export const DEFAULT_EXTERNAL_COMPACTION_MID_TURN_MAX_AUTO_CONTINUATIONS = 2;
export const MIN_EXTERNAL_COMPACTION_MID_TURN_MAX_AUTO_CONTINUATIONS = 0;
export const MAX_EXTERNAL_COMPACTION_MID_TURN_MAX_AUTO_CONTINUATIONS = 5;

export const ExternalCompactionTriggerTokens = Schema.Int.check(
  Schema.isBetween({
    minimum: MIN_EXTERNAL_COMPACTION_TRIGGER_TOKENS,
    maximum: MAX_EXTERNAL_COMPACTION_TRIGGER_TOKENS,
  }),
);
export type ExternalCompactionTriggerTokens = typeof ExternalCompactionTriggerTokens.Type;

export const ExternalCompactionRawToolRecentTurns = Schema.Int.check(
  Schema.isBetween({
    minimum: MIN_EXTERNAL_COMPACTION_RAW_TOOL_RECENT_TURNS,
    maximum: MAX_EXTERNAL_COMPACTION_RAW_TOOL_RECENT_TURNS,
  }),
);
export type ExternalCompactionRawToolRecentTurns = typeof ExternalCompactionRawToolRecentTurns.Type;

export const ExternalCompactionSummaryMaxTokens = Schema.Int.check(
  Schema.isBetween({
    minimum: MIN_EXTERNAL_COMPACTION_SUMMARY_MAX_TOKENS,
    maximum: MAX_EXTERNAL_COMPACTION_SUMMARY_MAX_TOKENS,
  }),
);
export type ExternalCompactionSummaryMaxTokens = typeof ExternalCompactionSummaryMaxTokens.Type;

export const ExternalCompactionMidTurnBreakTokens = Schema.Int.check(
  Schema.isBetween({
    minimum: MIN_EXTERNAL_COMPACTION_MID_TURN_BREAK_TOKENS,
    maximum: MAX_EXTERNAL_COMPACTION_MID_TURN_BREAK_TOKENS,
  }),
);
export type ExternalCompactionMidTurnBreakTokens = typeof ExternalCompactionMidTurnBreakTokens.Type;

export const ExternalCompactionMidTurnMaxToolCalls = Schema.Int.check(
  Schema.isBetween({
    minimum: MIN_EXTERNAL_COMPACTION_MID_TURN_MAX_TOOL_CALLS,
    maximum: MAX_EXTERNAL_COMPACTION_MID_TURN_MAX_TOOL_CALLS,
  }),
);
export type ExternalCompactionMidTurnMaxToolCalls =
  typeof ExternalCompactionMidTurnMaxToolCalls.Type;

export const ExternalCompactionMidTurnMaxAutoContinuations = Schema.Int.check(
  Schema.isBetween({
    minimum: MIN_EXTERNAL_COMPACTION_MID_TURN_MAX_AUTO_CONTINUATIONS,
    maximum: MAX_EXTERNAL_COMPACTION_MID_TURN_MAX_AUTO_CONTINUATIONS,
  }),
);
export type ExternalCompactionMidTurnMaxAutoContinuations =
  typeof ExternalCompactionMidTurnMaxAutoContinuations.Type;

/**
 * Per-provider-instance settings for external automatic compaction and structured continuation
 * on no-cache / pay-per-token channels. Opt-in by default (`enabled: false`).
 */
export const ProviderExternalCompactionSettings = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** Turn-boundary context token threshold that triggers external compaction. */
  triggerContextTokens: ExternalCompactionTriggerTokens.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_EXTERNAL_COMPACTION_TRIGGER_TOKENS)),
  ),
  /** Number of most recent turns whose raw tool outputs stay unfolded before compaction. */
  rawToolOutputRecentTurns: ExternalCompactionRawToolRecentTurns.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_EXTERNAL_COMPACTION_RAW_TOOL_RECENT_TURNS)),
  ),
  /** Low-cost external model/provider used to generate the 4-section continuation summary. */
  modelSelection: Schema.NullOr(ModelSelection).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /** Maximum token budget for the rendered 4-section continuation summary. */
  summaryMaxTokens: ExternalCompactionSummaryMaxTokens.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_EXTERNAL_COMPACTION_SUMMARY_MAX_TOKENS)),
  ),
  /** Mid-turn context token ceiling that pauses a long single turn for external compaction (`null` disables). */
  midTurnBreakContextTokens: Schema.optional(Schema.NullOr(ExternalCompactionMidTurnBreakTokens)),
  /** Maximum distinct completed tool calls in one turn before pausing for external compaction (`null` disables). */
  midTurnMaxToolCalls: Schema.optional(Schema.NullOr(ExternalCompactionMidTurnMaxToolCalls)),
  /** Maximum consecutive mid-turn compaction auto-continuations per chain (0–5; default 2). */
  midTurnMaxAutoContinuations: Schema.optional(ExternalCompactionMidTurnMaxAutoContinuations),
});
export type ProviderExternalCompactionSettings = typeof ProviderExternalCompactionSettings.Type;

export const DEFAULT_PROVIDER_EXTERNAL_COMPACTION_SETTINGS: ProviderExternalCompactionSettings = {
  enabled: false,
  triggerContextTokens: DEFAULT_EXTERNAL_COMPACTION_TRIGGER_TOKENS,
  rawToolOutputRecentTurns: DEFAULT_EXTERNAL_COMPACTION_RAW_TOOL_RECENT_TURNS,
  modelSelection: null,
  summaryMaxTokens: DEFAULT_EXTERNAL_COMPACTION_SUMMARY_MAX_TOKENS,
};
