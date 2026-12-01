// @effect-diagnostics globalFetch:off globalFetchInEffect:off -- Exercise the browser Fetch contract against a real loopback listener.
import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { AuthAccessWriteScope, CommandId, MessageId } from "@cobyte/contracts";
import { makePluginKernel } from "@cobyte/plugin-kernel";
import {
  beginPair,
  sealRequest,
  openReply,
  type RemoteInvite,
} from "@cobyte/surface-bridge/remote";
import { decodeRemoteReply, encodeRemoteRequest } from "@cobyte/surface-bridge/transport";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Auth from "../auth/EnvironmentAuth.ts";
import * as SecretStore from "../auth/ServerSecretStore.ts";
import { SessionStore } from "../auth/SessionStore.ts";
import { ServerConfig } from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import { subscribeOrchestrationV2Thread } from "../ws.ts";
import { createThread, layer as runtime } from "./testkit/remoteSync.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { PluginControlPlane, makePluginControlPlane } from "./PluginControlPlane.ts";
import * as GatewayHttp from "./RemoteGatewayHttp.ts";

const config = Layer.effect(
  ServerConfig,
  Effect.gen(function* () {
    const env = yield* ProviderReplayHarness.makeReplayServerConfig("direct-gateway-http");
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const staticDir = path.join(env.baseDir, "client");
    const remote = path.join(staticDir, "remote");
    yield* fs.makeDirectory(remote, { recursive: true });
    yield* fs.writeFileString(
      path.join(remote, "index.html"),
      "<title>CoByte remote HTTP integration</title>",
    );
    yield* fs.writeFileString(
      path.join(remote, "module.html"),
      "<title>Signed module frame</title>",
    );
    return { ...env, staticDir };
  }),
);
const plane = Layer.effect(
  PluginControlPlane,
  Effect.gen(function* () {
    const env = yield* ServerConfig;
    return yield* makePluginControlPlane({
      kernel: yield* makePluginKernel(),
      stateDir: env.stateDir,
      logsDir: env.logsDir,
      pluginConfigPath: env.pluginConfigPath,
      pluginsDir: env.pluginsDir,
      autoStartChannels: false,
      watchFiles: false,
    });
  }),
);
const auth = Auth.layer.pipe(
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provide(SecretStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
);
const services = Layer.mergeAll(plane, auth, runtime).pipe(
  Layer.provideMerge(config),
  Layer.provideMerge(Sqlite.layerMemory),
);
const server = HttpRouter.serve(GatewayHttp.routeLayer, {
  disableListenLog: true,
  disableLogger: true,
}).pipe(Layer.provideMerge(services), Layer.provideMerge(NodeHttpServer.layerTest));

function httpClient(origin: string, ownerToken: string) {
  const post = (route: string, body: unknown, token?: string, headers?: Record<string, string>) =>
    fetch(origin + route, {
      method: "POST",
      body: JSON.stringify(body),
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: "Bearer " + token } : {}),
        ...headers,
      },
    });
  const admin = (body: unknown, token?: string, headers?: Record<string, string>) =>
    post("/api/remote/control", body, token, headers);
  const exchange = (body: unknown) => post("/v1/remote/exchange", body);
  const pairDevice = async (access: "read" | "chat") => {
    const invitation = (await (await admin({ action: "invite" }, ownerToken)).json()) as {
      fragment: string;
      clientOrigin: string;
    };
    expect(invitation.clientOrigin).toBe(origin + "/remote/");
    const parts = new URLSearchParams(invitation.fragment);
    const invite: RemoteInvite = {
      code: parts.get("code")!,
      hostKey: parts.get("hostKey")!,
      signingKey: parts.get("signingKey")!,
      expiresAt: Number(parts.get("expiresAt")),
    };
    expect(invitation.clientOrigin).not.toContain(invite.code);
    const pair = await beginPair(invite);
    expect(await (await exchange(pair.hello)).json()).toEqual({ ok: true });
    const local = await (await admin({ action: "status" }, ownerToken)).json();
    expect(local).toMatchObject({
      devices: expect.arrayContaining([
        expect.objectContaining({
          deviceId: pair.session.deviceId,
          state: "pending",
          sas: pair.sas,
        }),
      ]),
    });
    expect(
      (
        await admin(
          { action: "confirm", deviceId: pair.session.deviceId, sas: pair.sas, access },
          ownerToken,
        )
      ).status,
    ).toBe(200);
    const wire = await sealRequest(pair.session, "pair.confirm", { sas: pair.sas });
    expect(await openReply(pair.session, wire, await (await exchange(wire)).json())).toEqual({
      ok: true,
    });
    const send = async (op: string, params: Record<string, unknown>) => {
      const wire = await sealRequest(pair.session, op, params);
      const response = await exchange(wire);
      expect(response.status).toBe(200);
      return openReply(pair.session, wire, await response.json());
    };
    return { ...pair, send };
  };
  return { post, admin, exchange, pairDevice };
}

it.effect(
  "requires local desktop authority, serves the isolated PWA and pairs a real device over direct HTTP",
  () =>
    Effect.gen(function* () {
      const ctx = yield* Layer.build(server);
      const address = Context.get(ctx, HttpServer.HttpServer).address;
      if (!("port" in address)) throw new Error("Expected loopback TCP listener");
      const origin = "http://127.0.0.1:" + address.port;
      const sessions = Context.get(ctx, SessionStore);
      const owner = yield* sessions.issue({
        subject: "desktop-bootstrap",
        method: "bearer-access-token",
        scopes: [AuthAccessWriteScope],
      });
      const guest = yield* sessions.issue({
        subject: "paired-guest",
        method: "bearer-access-token",
        scopes: [AuthAccessWriteScope],
      });
      const reader = yield* sessions.issue({
        subject: "desktop-bootstrap",
        method: "bearer-access-token",
        scopes: ["orchestration:read"],
      });
      const { post, admin, exchange, pairDevice } = httpClient(origin, owner.token);
      yield* Effect.promise(async () => {
        for (const token of [undefined, guest.token, reader.token])
          expect((await admin({ action: "enable" }, token)).status).toBe(403);
        expect(
          (await admin({ action: "enable" }, owner.token, { "X-Forwarded-For": "127.0.0.1" }))
            .status,
        ).toBe(403);
        expect(
          (await admin({ action: "enable" }, owner.token, { Origin: "https://untrusted.invalid" }))
            .status,
        ).toBe(403);
        expect(await (await admin({ action: "status" }, owner.token)).json()).toMatchObject({
          enabled: false,
          devices: [],
        });
        expect((await fetch(origin + "/remote/")).status).toBe(404);
        expect((await post("/v1/remote/exchange", {})).status).toBe(403);
        expect(await (await admin({ action: "enable" }, owner.token)).json()).toMatchObject({
          enabled: true,
        });
        const page = await fetch(origin + "/remote/");
        expect(page.status).toBe(200);
        expect(await page.text()).toContain("CoByte remote HTTP integration");
        const csp = page.headers.get("content-security-policy");
        for (const directive of [
          "default-src 'self'",
          "script-src 'self'",
          "frame-ancestors 'none'",
        ])
          expect(csp).toContain(directive);
        expect(
          (await fetch(origin + "/remote/module.html")).headers.get("content-security-policy"),
        ).toContain("sandbox allow-scripts");
        const pair = await pairDevice("read");
        const hb = await sealRequest(pair.session, "hb", {});
        expect(await openReply(pair.session, hb, await (await exchange(hb)).json())).toEqual({
          seq: expect.any(Number),
        });
        const compact = await sealRequest(pair.session, "hb", {});
        const bytes = encodeRemoteRequest(compact);
        const binaryPost = (body: Uint8Array<ArrayBuffer>) =>
          fetch(origin + "/v1/remote/exchange", {
            method: "POST",
            body,
            headers: { "Content-Type": "application/octet-stream" },
          });
        const reply = await binaryPost(bytes);
        expect(reply.status).toBe(200);
        const responseBytes = new Uint8Array(await reply.arrayBuffer());
        expect(bytes.length + responseBytes.length).toBeLessThanOrEqual(250);
        expect(await openReply(pair.session, compact, decodeRemoteReply(responseBytes))).toEqual({
          seq: expect.any(Number),
        });
        expect((await binaryPost(bytes)).status).toBe(401);
        expect((await binaryPost(bytes.subarray(0, 10))).status).toBe(400);
        const invalidStream = await post("/v1/remote/events", {});
        expect(invalidStream.status).toBe(401);
        expect(await (await admin({ action: "pause" }, owner.token)).json()).toMatchObject({
          enabled: false,
          devices: [],
        });
        expect((await exchange(await sealRequest(pair.session, "hb", {}))).status).toBe(403);
        expect((await fetch(origin + "/remote/")).status).toBe(404);
      });
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer))),
);

it.effect(
  "syncs a desktop post to two HTTP clients and sends a retried mobile post once to the desktop subscription",
  () =>
    Effect.gen(function* () {
      const { address } = yield* HttpServer.HttpServer;
      if (!("port" in address)) throw new Error("Expected loopback TCP listener");
      const sessions = yield* SessionStore;
      const owner = yield* sessions.issue({
        subject: "desktop-bootstrap",
        method: "bearer-access-token",
        scopes: [AuthAccessWriteScope],
      });
      const { admin, pairDevice } = httpClient("http://127.0.0.1:" + address.port, owner.token);
      yield* Effect.promise(async () => {
        expect((await admin({ action: "enable" }, owner.token)).status).toBe(200);
      });
      const mobile = yield* Effect.promise(() => pairDevice("chat"));
      const browser = yield* Effect.promise(() => pairDevice("read"));
      const { threadId, orchestrator } = yield* createThread("thread:remote-http-sync");
      const postFromDesktop = (id: string, text: string) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("command:" + id),
          threadId,
          messageId: MessageId.make(id),
          text,
          createdBy: "user",
          creationSource: "web",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
      yield* postFromDesktop("pc-addressed-both", "Desktop over HTTP");
      for (const client of [mobile, browser]) {
        const view = yield* Effect.promise(() => client.send("sync.thread", { threadId }));
        expect(view).toMatchObject({
          messages: [
            expect.objectContaining({ id: "pc-addressed-both", text: "Desktop over HTTP" }),
          ],
        });
      }
      const cursor = yield* orchestrator.getThreadEventSequence(threadId);
      const commandId = "55555555-5555-4555-8555-555555555555";
      const message = { threadId, commandId, text: "Sent from mobile" };
      const desktop = yield* subscribeOrchestrationV2Thread({ threadId, afterSequence: cursor });
      const seen = yield* desktop.pipe(
        Stream.map((frame) =>
          frame.kind === "event" && frame.event.type === "message.updated"
            ? frame.event.payload.id
            : null,
        ),
        Stream.takeUntil((id) => id === "pc-after-retry"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      const [sent, retried] = yield* Effect.promise(() =>
        Promise.all([mobile.send("message.send", message), mobile.send("message.send", message)]),
      );
      expect(sent).toMatchObject({ seq: expect.any(Number) });
      expect(retried).toEqual(sent);
      const delta = yield* Effect.promise(() =>
        browser.send("sync.thread", { threadId, afterSequence: cursor }),
      );
      expect(delta).toMatchObject({
        delta: true,
        messages: [expect.objectContaining({ id: commandId, text: message.text })],
      });
      // A later native message fences both HTTP commands without timing assumptions.
      yield* postFromDesktop("pc-after-retry", "Retry observed");
      expect((yield* Fiber.join(seen)).filter((id) => id === commandId)).toHaveLength(1);
    }).pipe(
      Effect.provide(
        Layer.provide(server, Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer)),
      ),
    ),
);
