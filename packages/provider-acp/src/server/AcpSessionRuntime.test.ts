// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";

import * as AcpSessionRuntime from "./AcpSessionRuntime.ts";

const MOCK_PREWARM_AGENT_SCRIPT = [
  'import * as readline from "node:readline";',
  "",
  "const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });",
  "const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\\n`);",
  "let nextSession = 0;",
  "",
  'rl.on("line", (line) => {',
  "  if (!line.trim()) return;",
  "  const msg = JSON.parse(line);",
  '  if (msg.method === "initialize") {',
  "    send({",
  '      jsonrpc: "2.0",',
  "      id: msg.id,",
  "      result: {",
  "        protocolVersion: 1,",
  '        agentInfo: { name: "mock-prewarm-agent", version: "1.5.12" },',
  "        agentCapabilities: {",
  "          loadSession: true,",
  "          mcpCapabilities: { http: true },",
  "          sessionCapabilities: { resume: {}, additionalDirectories: {} },",
  "        },",
  '        authMethods: [{ id: "oauth-personal", name: "OAuth" }],',
  "      },",
  "    });",
  "    return;",
  "  }",
  '  if (msg.method === "authenticate") {',
  '    send({ jsonrpc: "2.0", id: msg.id, result: {} });',
  "    return;",
  "  }",
  '  if (msg.method === "session/new") {',
  "    const sessionId = `session-${++nextSession}`;",
  "    send({",
  '      jsonrpc: "2.0",',
  "      id: msg.id,",
  "      result: {",
  "        sessionId,",
  "        _meta: { observedParams: msg.params },",
  "      },",
  "    });",
  "    return;",
  "  }",
  '  if (msg.method === "session/resume") {',
  "    send({",
  '      jsonrpc: "2.0",',
  "      id: msg.id,",
  "      result: {",
  "        _meta: { observedParams: msg.params },",
  "      },",
  "    });",
  "    return;",
  "  }",
  '  if (msg.method === "session/prompt") {',
  "    const sessionId = msg.params.sessionId;",
  "    send({",
  '      jsonrpc: "2.0",',
  '      method: "session/update",',
  "      params: {",
  "        sessionId,",
  "        update: {",
  '          sessionUpdate: "agent_message_chunk",',
  '          content: { type: "text", text: "pong" },',
  "        },",
  "      },",
  "    });",
  "    send({",
  '      jsonrpc: "2.0",',
  '      method: "session/request_permission",',
  '      id: "perm-1",',
  "      params: {",
  "        sessionId,",
  '        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],',
  '        toolCall: { toolCallId: "tool-1", title: "Run echo", kind: "execute" },',
  "      },",
  "    });",
  "    return;",
  "  }",
  '  if (msg.id === "perm-1" && "result" in msg) {',
  "    send({",
  '      jsonrpc: "2.0",',
  "      id: pendingPromptId,",
  '      result: { stopReason: "end_turn" },',
  "    });",
  "    return;",
  "  }",
  '  if (msg.method === "exit_now") {',
  "    process.exit(0);",
  "  }",
  "});",
  "let pendingPromptId = null;",
  "const origOnLine = rl.listeners('line')[0];",
  "rl.removeAllListeners('line');",
  "rl.on('line', (line) => {",
  "  try {",
  "    const parsed = JSON.parse(line);",
  "    if (parsed.method === 'session/prompt') pendingPromptId = parsed.id;",
  "  } catch {}",
  "  origOnLine(line);",
  "});",
  "",
].join("\n");

const layerTest = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

describe("AcpSessionRuntime prewarm & late session binding", () => {
  it.layer(layerTest)("prewarm & bindSessionOptions", (it) => {
    it.effect(
      "prewarms initialize + eager authenticate once, binds claiming session options, and avoids double-appending notification handlers",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "acp-prewarm-" });
          const agentScript = path.join(tempDir, "mock-agent.mjs");
          yield* fs.writeFileString(agentScript, MOCK_PREWARM_AGENT_SCRIPT);

          const prewarmLogs: Array<string> = [];
          const claimedLogs: Array<string> = [];
          const incomingRequests: Array<string> = [];
          const outgoingResponses: Array<string> = [];
          const firstHandlerCalls: Array<string> = [];
          const secondHandlerCalls: Array<string> = [];
          const terminated = yield* Deferred.make<string>();

          const runtime = yield* AcpSessionRuntime.make({
            spawn: {
              command: process.execPath,
              args: [agentScript],
              cwd: tempDir,
            },
            cwd: tempDir,
            clientInfo: { name: "cobyte", version: "0.0.0" },
            authMethodId: "oauth-personal",
            authenticateEagerly: true,
            requestLogger: (event) =>
              Effect.sync(() => {
                if (event.status === "started") prewarmLogs.push(event.method);
              }),
          });

          const initialized = yield* runtime.prewarm!();
          expect(initialized.agentInfo?.name).toBe("mock-prewarm-agent");
          expect(prewarmLogs).toEqual(["initialize", "authenticate"]);
          expect(yield* runtime.isConnected!).toBe(true);

          // Registering handleSessionUpdate twice must replace rather than double-append.
          yield* runtime.handleSessionUpdate((notification) =>
            Effect.sync(() => {
              firstHandlerCalls.push(notification.update.sessionUpdate);
            }),
          );
          yield* runtime.handleSessionUpdate((notification) =>
            Effect.sync(() => {
              secondHandlerCalls.push(notification.update.sessionUpdate);
            }),
          );
          yield* runtime.handleRequestPermission(() =>
            Effect.succeed({ outcome: { outcome: "selected", optionId: "allow" } }),
          );

          const claimedCwd = path.join(tempDir, "claimed-workspace");
          const extraRoot = path.join(tempDir, "extra-root");
          yield* runtime.bindSessionOptions!({
            cwd: claimedCwd,
            extraRoots: [extraRoot],
            httpMcpServers: [
              {
                type: "http",
                name: "cobyte",
                url: "http://127.0.0.1:43999/mcp",
                headers: [{ name: "Authorization", value: "Bearer claimed-token" }],
              },
            ],
            sessionMeta: () => ({ customTag: "claimed" }),
            requestLogger: (event) =>
              Effect.sync(() => {
                if (event.status === "started") claimedLogs.push(event.method);
              }),
            onIncomingRequest: (requestId, method) =>
              Effect.sync(() => {
                incomingRequests.push(`${method}:${requestId}`);
              }),
            onOutgoingResponse: (requestId) =>
              Effect.sync(() => {
                outgoingResponses.push(requestId);
              }),
            onTermination: (error) => Deferred.succeed(terminated, error._tag).pipe(Effect.asVoid),
          });

          const started = yield* runtime.start();
          expect(started.sessionId).toBe("session-1");
          // Neither initialize nor authenticate ran again on start().
          expect(prewarmLogs).toEqual(["initialize", "authenticate"]);
          expect(claimedLogs).toEqual(["session/new"]);
          expect(started.sessionSetupResult._meta).toEqual({
            observedParams: {
              cwd: claimedCwd,
              additionalDirectories: [extraRoot],
              mcpServers: [
                {
                  type: "http",
                  name: "cobyte",
                  url: "http://127.0.0.1:43999/mcp",
                  headers: [{ name: "Authorization", value: "Bearer claimed-token" }],
                },
              ],
              _meta: { customTag: "claimed" },
            },
          });

          // Rebinding after start() must be rejected.
          const rebindAfterStart = yield* runtime.bindSessionOptions!({ cwd: tempDir }).pipe(
            Effect.flip,
          );
          expect(rebindAfterStart._tag).toBe("AcpTransportError");

          const response = yield* runtime.prompt({
            prompt: [{ type: "text", text: "ping" }],
          });
          expect(response.stopReason).toBe("end_turn");
          expect(firstHandlerCalls).toEqual([]);
          expect(secondHandlerCalls).toEqual(["agent_message_chunk"]);
          expect(incomingRequests).toEqual(["session/request_permission:perm-1"]);
          expect(outgoingResponses).toEqual(["perm-1"]);

          // Process termination routes to the newly bound onTermination handler.
          yield* runtime.notify("exit_now", {});
          expect(yield* Deferred.await(terminated)).toBe("AcpProcessExitedError");
          expect(yield* runtime.isConnected!).toBe(false);
        }),
    );

    it.effect("supports start(overrides) with resumeSessionId after prewarm", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "acp-prewarm-resume-" });
        const agentScript = path.join(tempDir, "mock-agent.mjs");
        yield* fs.writeFileString(agentScript, MOCK_PREWARM_AGENT_SCRIPT);

        const methods = yield* Ref.make<ReadonlyArray<string>>([]);
        const runtime = yield* AcpSessionRuntime.make({
          spawn: {
            command: process.execPath,
            args: [agentScript],
            cwd: tempDir,
          },
          cwd: tempDir,
          clientInfo: { name: "cobyte", version: "0.0.0" },
          authMethodId: "oauth-personal",
          authenticateEagerly: true,
          resumeMethod: "resume",
          requestLogger: (event) =>
            event.status === "started"
              ? Ref.update(methods, (current) => [...current, event.method])
              : Effect.void,
        });

        yield* runtime.prewarm!();
        const resumeCwd = path.join(tempDir, "resume-cwd");
        const started = yield* runtime.start({
          cwd: resumeCwd,
          resumeSessionId: "existing-session-42",
          httpMcpServers: [
            {
              type: "http",
              name: "cobyte",
              url: "http://127.0.0.1:44000/mcp",
              headers: [{ name: "Authorization", value: "Bearer resume-token" }],
            },
          ],
        });

        expect(started.sessionId).toBe("existing-session-42");
        expect(yield* Ref.get(methods)).toEqual(["initialize", "authenticate", "session/resume"]);
        expect(started.sessionSetupResult._meta).toEqual({
          observedParams: {
            sessionId: "existing-session-42",
            cwd: resumeCwd,
            mcpServers: [
              {
                type: "http",
                name: "cobyte",
                url: "http://127.0.0.1:44000/mcp",
                headers: [{ name: "Authorization", value: "Bearer resume-token" }],
              },
            ],
          },
        });
      }),
    );

    it.effect("rejects bindSessionOptions when a prewarmed process exits before claim", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "acp-prewarm-dead-" });
        const agentScript = path.join(tempDir, "mock-agent.mjs");
        yield* fs.writeFileString(agentScript, MOCK_PREWARM_AGENT_SCRIPT);
        const terminated = yield* Deferred.make<void>();

        const runtimeScope = yield* Scope.make();
        const runtime = yield* AcpSessionRuntime.make({
          spawn: {
            command: process.execPath,
            args: [agentScript],
            cwd: tempDir,
          },
          cwd: tempDir,
          clientInfo: { name: "cobyte", version: "0.0.0" },
          authMethodId: "oauth-personal",
          authenticateEagerly: true,
          onTermination: () => Deferred.succeed(terminated, undefined).pipe(Effect.asVoid),
        }).pipe(Effect.provideService(Scope.Scope, runtimeScope));

        yield* runtime.prewarm!();
        yield* runtime.notify("exit_now", {});
        yield* Deferred.await(terminated);

        expect(yield* runtime.isConnected!).toBe(false);
        const error = yield* runtime.bindSessionOptions!({ cwd: tempDir }).pipe(Effect.flip);
        expect(error._tag).toBe("AcpProcessExitedError");
        yield* Scope.close(runtimeScope, Exit.void);
      }),
    );
  });
});
