// @effect-diagnostics nodeBuiltinImport:off -- The installed module is outside both the CLI bundle and Node SEA.
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import type { LegacyImporterRuntime } from "@cobyte/plugin-sdk/legacyImporter";
import * as Effect from "effect/Effect";
import { ControlPlaneError, type PluginControlPlaneService } from "./PluginControlPlane.ts";

/** Recheck provenance at execution, including when a queued import is later approved. */
export const loadLegacyImporter = Effect.fn("LegacyImporter.load")(function* (
  control: PluginControlPlaneService | undefined,
) {
  const pluginId = "builtin.legacy-importer";
  const root = control && (yield* control.resolveOfficialPluginRoot(pluginId));
  if (!root)
    return yield* new ControlPlaneError({
      code: "action_failed",
      pluginId,
      message: "Install and enable Legacy Importer in Control Center to migrate a workspace.",
    });
  return yield* Effect.try({
    try: () =>
      NodeModule.createRequire(NodePath.join(root, "cobyte-plugin.json"))(
        "./dist/importer.cjs",
      ) as LegacyImporterRuntime,
    catch: (cause) =>
      new ControlPlaneError({ code: "action_failed", pluginId, message: String(cause) }),
  });
});
