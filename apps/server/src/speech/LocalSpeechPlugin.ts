import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

export interface NativeSpeechRuntime {
  readonly moduleUrl: string;
  readonly signal: AbortSignal;
}

/** The host revokes this runtime when the authenticated installation changes or is disabled. */
export class LocalSpeechPlugin extends Context.Service<
  LocalSpeechPlugin,
  { readonly current: Effect.Effect<NativeSpeechRuntime | undefined> }
>()("cobyte/speech/LocalSpeechPlugin") {}
