// @effect-diagnostics nodeBuiltinImport:off -- The signed worker path must be passed to a child process.
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";

import * as HostProcess from "@cobyte/shared/HostProcess";
import * as ServerConfig from "../config.ts";
import { PluginControlPlane } from "../plugins/PluginControlPlane.ts"; // cobyte-seam-import:kernel-mount
import { ProviderProcesses } from "../process/providerProcesses.ts";
import {
  OFFICIAL_PLUGIN_DRIVER_IDS,
  makeProviderDriverRegistry,
  ProviderDriverRegistry,
} from "./ProviderDriverRegistry.ts";
import { loadOfficialProviderDriver } from "./officialProviderDriver.ts";
import * as Schema from "effect/Schema";

class ProviderPluginLoadError extends Schema.TaggedError<ProviderPluginLoadError>()(
  "ProviderPluginLoadError",
  { pluginId: Schema.String, cause: Schema.Defect() },
) {}

export const make = Effect.fn("ProviderPluginDrivers.make")(function* (
  control: Pick<PluginControlPlane["Service"], "resolveOfficialPluginRoot" | "onPluginsSynced">,
) {
  const registry = yield* makeProviderDriverRegistry();
  const config = yield* ServerConfig.ServerConfig;
  const command = yield* HostProcess.ExecutablePath;
  const executable = yield* HostProcess.IsExecutable;
  const processes = yield* ProviderProcesses;
  const parentScope = yield* Scope.Scope;
  const installed = new Map<string, { root: string; release: Effect.Effect<void> }>();
  const changes = yield* Queue.sliding<void>(1);
  const unsubscribe = control.onPluginsSynced(() => {
    Queue.offerUnsafe(changes, undefined);
  });
  yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
  const sync = Effect.forEach(OFFICIAL_PLUGIN_DRIVER_IDS, (kind) =>
    Effect.gen(function* () {
      const pluginId = `official.provider-${kind}`;
      const root = yield* control.resolveOfficialPluginRoot(pluginId);
      const previous = installed.get(kind);
      if (previous?.root === root) return;
      if (previous) {
        yield* previous.release;
        installed.delete(kind);
      }
      if (!root) return;
      const scope = yield* Scope.fork(parentScope);
      const driver = yield* Effect.try({
        try: () =>
          loadOfficialProviderDriver(root, kind, {
            stateDir: config.stateDir,
            worker: NodePath.join(root, "dist", "worker.mjs"),
            command,
            executable,
            registerProcess: processes.register,
            scope,
            memo: Layer.makeMemoMapUnsafe(),
          }),
        catch: (cause) => new ProviderPluginLoadError({ pluginId, cause }),
      }).pipe(Effect.onError(() => Scope.close(scope, Exit.void)));
      const unregister = yield* registry.register(driver, {
        pluginId,
        includeInUsage: !!driver.usage,
      });
      installed.set(kind, {
        root,
        release: unregister().pipe(Effect.andThen(Scope.close(scope, Exit.void))),
      });
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logError("Official provider plugin failed to load", { kind, cause }),
      ),
    ),
  );
  yield* sync;
  yield* Queue.take(changes).pipe(Effect.andThen(sync), Effect.forever, Effect.forkScoped);
  return registry;
});
export const layer = Layer.effect(ProviderDriverRegistry, Effect.flatMap(PluginControlPlane, make));
