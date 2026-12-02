import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderInstanceId } from "@cobyte/contracts";
import { writeFakeCli } from "@cobyte/provider-testing/fakeCli";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { expect } from "vite-plus/test";

import { AcpRegistrySettings } from "../settings.ts";
import * as AcpRegistrySupport from "./AcpRegistrySupport.ts";
import { makeAcpRegistryTextGeneration } from "./textGeneration.ts";

const decodeSettings = Schema.decodeSync(AcpRegistrySettings);

const layerAcpTextTest = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

it.layer(layerAcpTextTest)(
  "AcpRegistryTextGeneration exact model for continuation summary",
  (it) => {
    it.effect(
      "fails before sending session/prompt when the requested model slug is unavailable on the ACP agent",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "cobyte-acp-text-strict-" });
          const promptLogPath = path.join(tempDir, "prompts.log");
          const fakeAgent = writeFakeCli({
            directory: path.join(tempDir, "bin"),
            name: "fake-acp-agent",
            source: [
              'import * as NodeFS from "node:fs";',
              'import * as Readline from "node:readline";',
              `const promptLog = ${JSON.stringify(promptLogPath)};`,
              "const rl = Readline.createInterface({ input: process.stdin, crlfDelay: Infinity });",
              "const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');",
              "rl.on('line', (line) => {",
              "  if (!line.trim()) return;",
              "  const req = JSON.parse(line);",
              "  if (req.method === 'initialize') {",
              "    send({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });",
              "    return;",
              "  }",
              "  if (req.method === 'session/new') {",
              "    send({",
              "      jsonrpc: '2.0',",
              "      id: req.id,",
              "      result: {",
              "        sessionId: 'sess-1',",
              "        models: {",
              "          currentModelId: 'expensive-default',",
              "          availableModels: [{ modelId: 'expensive-default', name: 'Expensive Default' }],",
              "        },",
              "      },",
              "    });",
              "    return;",
              "  }",
              "  if (req.method === 'session/prompt') {",
              "    NodeFS.appendFileSync(promptLog, JSON.stringify(req.params) + '\\n');",
              "    send({ jsonrpc: '2.0', id: req.id, result: { stopReason: 'end_turn' } });",
              "    return;",
              "  }",
              "  if (req.id !== undefined) {",
              "    send({ jsonrpc: '2.0', id: req.id, result: {} });",
              "  }",
              "});",
            ].join("\n"),
          });

          const catalogLayer = Layer.succeed(AcpRegistrySupport.AcpRegistryCatalog, {
            search: () => Effect.die("unused"),
            prepare: () => Effect.die("unused"),
            refreshIndex: () => Effect.succeed(false),
            invalidateIndex: () => Effect.void,
            inspect: () => Effect.die("unused"),
            uninstallManagedBinary: () => Effect.succeed({ agentId: "fake-agent", removed: false }),
            resolve: (_settings, cwd, env) =>
              Effect.succeed({
                distribution: "local" as const,
                spawn: {
                  command: fakeAgent,
                  args: [],
                  cwd,
                  env: env ?? process.env,
                },
              }),
          });

          const textGeneration = yield* makeAcpRegistryTextGeneration({
            instanceId: ProviderInstanceId.make("acpRegistry_fake"),
            settings: decodeSettings({ agentId: "fake-agent" }),
            environment: process.env,
          }).pipe(Effect.provide(catalogLayer));

          const failure = yield* Effect.flip(
            textGeneration.generateContinuationSummary({
              cwd: tempDir,
              threadId: "thread:acp-strict",
              threadTitle: "ACP strict",
              reason: "external_compaction",
              coveredRunOrdinals: { from: 1, to: 2 },
              conversationTranscript: "User: do not prompt expensive-default",
              modelSelection: {
                instanceId: ProviderInstanceId.make("acpRegistry_fake"),
                model: "removed-cheap-model",
              },
            }),
          );

          expect(failure.detail).toContain("is not available on the ACP agent");
          expect(yield* fs.exists(promptLogPath)).toBe(false);
        }).pipe(Effect.scoped),
    );
  },
);
