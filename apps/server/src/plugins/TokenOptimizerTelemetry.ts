// @effect-diagnostics nodeBuiltinImport:off -- A signed observer is installed outside the server bundle.
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import type { ContextXrayObserver, PluginKernelService } from "@cobyte/plugin-kernel";

export const CONTEXT_XRAY_PLUGIN_ID = "official.context-xray";

class ObserverLoadError extends Schema.TaggedError<
  ObserverLoadError,
  { readonly brand: unique symbol }
>()("ObserverLoadError", {
  message: Schema.String,
  cause: Schema.Unknown,
}) {}

export function makeTokenOptimizerTelemetry(kernel: PluginKernelService, parent: Scope.Scope) {
  let active:
    | {
        readonly digest: string;
        readonly observer: ContextXrayObserver;
        readonly scope: Scope.Closeable;
      }
    | undefined;
  const sync = Effect.fn("ContextXray.sync")(function* (
    source: { readonly root: string; readonly digest: string } | undefined,
    revision: number,
  ) {
    if (active?.digest === source?.digest) return;
    if (active) {
      yield* Scope.close(active.scope, Exit.void);
      active = undefined;
    }
    if (!source) return;
    const observer = yield* Effect.try({
      try: () => {
        const entry = NodePath.join(source.root, "dist", "observer.cjs");
        const load = NodeModule.createRequire(entry);
        delete load.cache[entry];
        return (
          load(entry) as { createContextXrayObserver(): ContextXrayObserver }
        ).createContextXrayObserver();
      },
      catch: (cause) =>
        new ObserverLoadError({ message: "Failed to load the Context X-Ray observer.", cause }),
    });
    const scope = yield* Scope.fork(parent);
    for (const [name, record] of [
      ["agent.open.before", observer.recordOpenHook],
      ["agent.turn.before", observer.recordTurnHook],
      ["agent.compact.before", observer.recordCompactHook],
    ] as const) {
      yield* kernel.hooks
        .register({
          name,
          pluginId: CONTEXT_XRAY_PLUGIN_ID,
          revision,
          priority: 10,
          onError: "pass",
          timeoutMs: name === "agent.open.before" ? 200 : 150,
          handler: (invocation) =>
            DateTime.now.pipe(
              Effect.map((now) => {
                record(invocation.input, invocation.revision, DateTime.formatIso(now));
                return { verdict: "pass" } as const;
              }),
            ),
        })
        .pipe(Scope.provide(scope));
    }
    active = { digest: source.digest, observer, scope };
  });
  return {
    sync,
    get current() {
      return active?.observer;
    },
  };
}
export type TokenOptimizerTelemetryService = ReturnType<typeof makeTokenOptimizerTelemetry>;
