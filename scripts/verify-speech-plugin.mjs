// Validate the signed native archive and its real worker in a temporary offline profile.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeModule from "node:module";
import * as NodeURL from "node:url";

const [catalog, modelFile, pcmFile, expectedTranscript] = process.argv.slice(2);
if (Boolean(modelFile) !== Boolean(pcmFile) || (expectedTranscript && !modelFile)) {
  throw new Error(
    "Usage: node scripts/verify-speech-plugin.mjs <signed-catalog-dir> [<model> <16kHz-float32-mono-pcm> [<expected English transcript>]]",
  );
}
const registry = NodePath.resolve(catalog ?? "release/plugins");
const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-speech-"));
const home = NodePath.join(temp, "home");
NodeFS.mkdirSync(home);
Object.assign(process.env, {
  COBYTE_HOME: home,
  USERPROFILE: home,
  HOME: home,
  HTTP_PROXY: "http://127.0.0.1:1",
  HTTPS_PROXY: "http://127.0.0.1:1",
});
try {
  const resolve = NodeModule.createRequire(
    new URL("../apps/server/package.json", import.meta.url),
  ).resolve;
  const [Effect, Layer] = await Promise.all(
    ["effect/Effect", "effect/Layer"].map((id) => import(NodeURL.pathToFileURL(resolve(id)))),
  );
  const Kernel = await import("../packages/plugin-kernel/src/index.ts");
  const { PluginControlPlane, makePluginControlPlane } =
    await import("../apps/server/src/plugins/PluginControlPlane.ts");
  const { layer } = await import("../apps/server/src/plugins/LocalSpeechPluginBridge.ts");
  const { LocalSpeechPlugin } = await import("../apps/server/src/speech/LocalSpeechPlugin.ts");
  const { listNativeSpeechGpuDevices, loadNativeSpeechModel } =
    await import("../apps/server/src/speech/native.ts");
  const actor = { kind: "host-client", actorId: "offline-smoke" };
  const pluginId = "official.speech-native";
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const cp = yield* makePluginControlPlane({
          kernel: yield* Kernel.makePluginKernel(),
          stateDir: home,
          logsDir: NodePath.join(home, "logs"),
          pluginConfigPath: NodePath.join(home, "plugins.yml"),
          pluginsDir: NodePath.join(home, "plugins"),
          registryDir: registry,
          archiveMirrorDir: registry,
          watchFiles: false,
          autoStartChannels: false,
        });
        yield* Effect.gen(function* () {
          const speech = yield* LocalSpeechPlugin;
          NodeAssert.equal(yield* speech.current, undefined);
          yield* cp.installCatalogPlugin({ pluginId, actor });
          const installed = yield* speech.current;
          NodeAssert.ok(installed);
          const devices = yield* Effect.promise(() =>
            listNativeSpeechGpuDevices(installed.moduleUrl, installed.signal),
          );
          NodeAssert.ok(Array.isArray(devices));
          let transcript;
          if (modelFile && pcmFile) {
            const audio = NodeFS.readFileSync(pcmFile);
            const pcm = new Float32Array(
              audio.buffer.slice(audio.byteOffset, audio.byteOffset + audio.byteLength),
            );
            transcript = yield* Effect.promise(async () => {
              const model = await loadNativeSpeechModel(
                NodePath.resolve(modelFile),
                installed.signal,
                installed.moduleUrl,
                "cpu",
              );
              try {
                const result = await model.transcribe(
                  pcm,
                  { timestamps: "none", language: "en" },
                  false,
                );
                NodeAssert.ok(result.text.trim().length > 0);
                if (expectedTranscript) NodeAssert.equal(result.text.trim(), expectedTranscript);
                return result.text;
              } finally {
                await model.dispose();
              }
            });
          }
          yield* cp.setPluginEnabled({ pluginId, enabled: false, actor });
          NodeAssert.equal(installed.signal.aborted, true);
          NodeAssert.equal(yield* speech.current, undefined);
          yield* cp.setPluginEnabled({ pluginId, enabled: true, actor });
          const reloaded = yield* speech.current;
          NodeAssert.ok(reloaded);
          NodeAssert.notEqual(reloaded.signal, installed.signal);
          yield* cp.uninstallPlugin({ pluginId, actor });
          NodeAssert.equal(reloaded.signal.aborted, true);
          NodeAssert.equal(yield* speech.current, undefined);
          console.log(
            JSON.stringify({
              installed: true,
              devices,
              ...(transcript ? { transcript, transcriptionDevice: "cpu" } : {}),
              disableRevoked: true,
              reEnabled: true,
              uninstalled: true,
            }),
          );
        }).pipe(Effect.provide(layer.pipe(Layer.provide(Layer.succeed(PluginControlPlane, cp)))));
      }),
    ),
  );
} finally {
  NodeFS.rmSync(temp, { recursive: true, force: true });
}
