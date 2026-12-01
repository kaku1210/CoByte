// @effect-diagnostics nodeBuiltinImport:off - The child process imports the verified package by file URL.
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { LocalSpeechPlugin } from "../speech/LocalSpeechPlugin.ts";
import { PluginControlPlane } from "./PluginControlPlane.ts";

const pluginId = "official.speech-native";

export const layer = Layer.effect(
  LocalSpeechPlugin,
  Effect.gen(function* () {
    const control = yield* PluginControlPlane;
    let current: { moduleUrl: string; controller: AbortController } | undefined;
    let generation = 0;
    const revoke = () => {
      current?.controller.abort();
      current = undefined;
    };
    const refresh = Effect.gen(function* () {
      const before = generation;
      const root = yield* control.resolveOfficialPluginRoot(pluginId);
      if (before === generation) {
        const moduleUrl =
          root &&
          NodeURL.pathToFileURL(NodePath.join(root, "node_modules/transcribe-cpp/dist/index.js"))
            .href;
        if (moduleUrl !== current?.moduleUrl) {
          revoke();
          // @effect-diagnostics-next-line abortControllerInEffect:off - An installed native runtime owns killable OS workers.
          if (moduleUrl) current = { moduleUrl, controller: new AbortController() };
        }
      }
      return current && { moduleUrl: current.moduleUrl, signal: current.controller.signal };
    });
    const run = Effect.runForkWith(yield* Effect.context<never>());
    const unsubscribe = control.onPluginsSynced(({ enabledByPlugin }) => {
      generation++;
      if (enabledByPlugin[pluginId] !== true) revoke();
      else run(refresh);
    });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        unsubscribe();
        generation++;
        revoke();
      }),
    );
    return LocalSpeechPlugin.of({ current: refresh });
  }),
);
