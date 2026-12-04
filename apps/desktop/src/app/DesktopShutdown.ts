import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

export class DesktopShutdown extends Context.Service<
  DesktopShutdown,
  {
    readonly request: Effect.Effect<void>;
    readonly awaitRequest: Effect.Effect<void>;
    readonly markComplete: Effect.Effect<void>;
    readonly awaitComplete: Effect.Effect<void>;
    readonly isComplete: Effect.Effect<boolean>;
    /** Resolves once outer runtime layers (including trace flush) finish releasing. */
    readonly awaitFinalized: Effect.Effect<void>;
    /** Optional flag file written after backend & history teardown finish so external updaters know shutdown is safe. */
    readonly setReadyMarkerPath: (markerPath: string | null) => Effect.Effect<void>;
    readonly getReadyMarkerPath: Effect.Effect<string | null>;
  }
>()("@cobyte/desktop/app/DesktopShutdown") {}

const make = Effect.gen(function* () {
  const requested = yield* Deferred.make<void>();
  const completed = yield* Deferred.make<void>();
  const finalized = yield* Deferred.make<void>();
  const completedRef = yield* Ref.make(false);
  const readyMarkerPathRef = yield* Ref.make<string | null>(null);

  yield* Effect.addFinalizer(() => Deferred.succeed(finalized, undefined).pipe(Effect.asVoid));

  return DesktopShutdown.of({
    request: Deferred.succeed(requested, undefined).pipe(Effect.asVoid),
    awaitRequest: Deferred.await(requested),
    markComplete: Ref.set(completedRef, true).pipe(
      Effect.andThen(Deferred.succeed(completed, undefined)),
      Effect.asVoid,
    ),
    awaitComplete: Deferred.await(completed),
    isComplete: Ref.get(completedRef),
    awaitFinalized: Deferred.await(finalized),
    setReadyMarkerPath: Effect.fn("DesktopShutdown.setReadyMarkerPath")(function* (markerPath) {
      yield* Ref.set(readyMarkerPathRef, markerPath);
    }),
    getReadyMarkerPath: Ref.get(readyMarkerPathRef),
  });
});

export const layer = Layer.effect(DesktopShutdown, make);
