import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as PluginControlPlane from "./PluginControlPlane.ts";

const BUNDLED_SCM_PLUGIN_IDS: ReadonlyArray<SourceControlProviderRegistry.BundledScmPluginId> = [
  "official.scm-github",
  "official.scm-gitlab",
];

/**
 * Syncs `official.scm-github` and `official.scm-gitlab` enabled states into `SourceControlProviderRegistry`.
 * Disabling a forge plugin degrades PR/issue calls to `unsupportedProvider` while keeping local Git active.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const controlPlane = yield* PluginControlPlane.PluginControlPlane;
    const scmRegistry = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;

    const syncOne = (
      pluginId: SourceControlProviderRegistry.BundledScmPluginId,
      enabled: boolean,
    ) => scmRegistry.setPluginEnabled(pluginId, enabled);

    for (const pluginId of BUNDLED_SCM_PLUGIN_IDS) {
      const enabled = yield* controlPlane.isPluginEnabled(pluginId);
      yield* syncOne(pluginId, enabled);
    }

    const runtime = yield* Effect.context<never>();
    const runSync = Effect.runForkWith(runtime);

    yield* Effect.acquireRelease(
      Effect.sync(() =>
        controlPlane.onPluginsSynced(({ enabledByPlugin }) => {
          for (const pluginId of BUNDLED_SCM_PLUGIN_IDS) {
            const enabled = enabledByPlugin[pluginId];
            if (typeof enabled === "boolean") {
              runSync(syncOne(pluginId, enabled).pipe(Effect.ignoreCause({ log: true })));
            }
          }
        }),
      ),
      (unsubscribe) =>
        Effect.sync(() => {
          unsubscribe();
        }),
    );
  }),
);
