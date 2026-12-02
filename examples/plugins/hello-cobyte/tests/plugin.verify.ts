import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";

import * as Effect from "effect/Effect";
import type { HookDecision, HookInvocation, RpcRequest } from "@cobyte-dev/plugin-sdk/bridge";
import { decodePluginManifest } from "@cobyte-dev/plugin-sdk/manifest";
import type { PluginServerContext } from "@cobyte-dev/plugin-sdk/server";
import { FROZEN_PRIMITIVE_NAMES } from "@cobyte-dev/plugin-ui-renderer/protocol";

import {
  GREET_RPC_NAMESPACE,
  RENDER_PANEL_RPC_NAMESPACE,
  createInitialHelloState,
  handleHelloRpc,
  manifest,
  plugin,
  type HelloPluginConfig,
} from "../src/index.ts";
import { buildHelloPanel, collectUsedPrimitives } from "../src/ui.ts";

const EXAMPLE_ROOT = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "..",
);

NodeTest.describe("hello-cobyte community plugin template", () => {
  NodeTest.it("validates cobyte-plugin.json against @cobyte-dev/plugin-sdk/manifest", async () => {
    const raw = JSON.parse(
      NodeFS.readFileSync(NodePath.join(EXAMPLE_ROOT, "cobyte-plugin.json"), "utf8"),
    ) as unknown;
    const decoded = await Effect.runPromise(decodePluginManifest(raw));
    NodeAssert.equal(decoded.id, manifest.id);
    NodeAssert.equal(decoded.version, manifest.version);
    NodeAssert.equal(decoded.permissions.storage, "kv");
  });

  NodeTest.it("renders declarative panels strictly with the 12 frozen UI primitives", () => {
    const overviewPanel = buildHelloPanel({
      greetingCount: 2,
      activeTab: "overview",
      includeTurnBanner: true,
      toneMode: "success",
      lastRecipient: "Developer",
    });
    const logsPanel = buildHelloPanel({
      greetingCount: 2,
      activeTab: "logs",
      includeTurnBanner: true,
      toneMode: "info",
      lastRecipient: "Developer",
    });

    const allowed = new Set<string>(FROZEN_PRIMITIVE_NAMES);
    for (const primitive of collectUsedPrimitives(overviewPanel)) {
      NodeAssert.equal(allowed.has(primitive), true, `Unexpected primitive: ${primitive}`);
    }
    for (const primitive of collectUsedPrimitives(logsPanel)) {
      NodeAssert.equal(allowed.has(primitive), true, `Unexpected primitive: ${primitive}`);
    }
    NodeAssert.equal(collectUsedPrimitives(logsPanel).has("StreamLog"), true);
  });

  NodeTest.it("handles scoped RPC requests and updates panel state", () => {
    const state = createInitialHelloState();
    const greetReq: RpcRequest = {
      seq: 1,
      ns: GREET_RPC_NAMESPACE,
      body: { name: "CoByte Community" },
      caller: { kind: "host-client", sessionHash: "session-test" },
      callerScopes: ["orchestration:read"],
      deadlineMs: 1000,
    };
    const greetRes = handleHelloRpc(greetReq, state);
    NodeAssert.equal(greetRes.ok, true);
    NodeAssert.equal(state.greetingCount, 1);
    NodeAssert.equal(state.lastRecipient, "CoByte Community");

    const switchRes = handleHelloRpc(
      {
        ...greetReq,
        seq: 2,
        ns: RENDER_PANEL_RPC_NAMESPACE,
        body: { activeTab: "logs", toneMode: "info" },
      },
      state,
    );
    NodeAssert.equal(switchRes.ok, true);
    NodeAssert.equal(state.activeTab, "logs");

    const unknownRes = handleHelloRpc(
      {
        ...greetReq,
        seq: 3,
        ns: "plugins.community.hello-cobyte.unknown",
      },
      state,
    );
    NodeAssert.equal(unknownRes.ok, false);
    NodeAssert.equal(unknownRes.error?.code, "UNKNOWN_METHOD");
  });

  NodeTest.it("activates and executes the agent.turn.before hook with KV persistence", async () => {
    const kv = new Map<string, string>();
    let registeredHandler: ((inv: HookInvocation) => Effect.Effect<HookDecision>) | undefined;

    const ctx: PluginServerContext<HelloPluginConfig> = {
      pluginId: manifest.id,
      manifest,
      getConfig: () => Effect.succeed({ prefix: "hello-test", includeTurnBanner: true }),
      hooks: {
        register: (_name, handler) =>
          Effect.sync(() => {
            registeredHandler = handler;
          }),
      },
      storage: {
        kv: {
          get: (ns, key) => Effect.sync(() => kv.get(`${ns}:${key}`)),
          set: (ns, key, value) =>
            Effect.sync(() => {
              kv.set(`${ns}:${key}`, value);
            }),
          delete: (ns, key) =>
            Effect.sync(() => {
              kv.delete(`${ns}:${key}`);
            }),
        },
      },
      scheduler: {
        schedule: () => Effect.void,
      },
      broker: {
        authorize: () => Effect.succeed({ allowed: true, auditId: "audit-1" }),
      },
    };

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* plugin.activate(ctx);
          const handler = registeredHandler;
          if (!handler) {
            NodeAssert.fail("Expected agent.turn.before hook to register");
          }
          const decision = yield* handler({
            name: "agent.turn.before",
            input: { threadId: "t-1", projectedMessage: "hi" },
            revision: 1,
            deadlineMs: 150,
          });
          NodeAssert.equal(decision.verdict, "pass");
          NodeAssert.deepEqual(decision.contribution, {
            appendContext: "[hello-test] Active plugin turn #1.",
          });
          NodeAssert.equal(kv.get("hello-state:greetingCount"), "1");
        }),
      ),
    );
  });
});
