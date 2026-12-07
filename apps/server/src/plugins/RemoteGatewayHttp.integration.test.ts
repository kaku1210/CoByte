// @effect-diagnostics globalFetch:off globalFetchInEffect:off nodeBuiltinImport:off -- Exercise the browser Fetch contract against a real loopback listener.
import * as NodeCrypto from "node:crypto";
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
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Auth from "../auth/EnvironmentAuth.ts";
import * as SecretStore from "../auth/ServerSecretStore.ts";
import { SessionStore } from "../auth/SessionStore.ts";
import { ServerConfig } from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { subscribeOrchestrationV2Thread } from "../ws.ts";
import { createThread, layer as runtime } from "./testkit/remoteSync.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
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
  Layer.provideMerge(SecretStore.layer),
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
  const pairDevice = async (access: "read" | "chat" | "full") => {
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
  "serves read-only multi-transport diagnostics over control action and GET endpoint with zero plaintext secrets",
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
      const secretStore = Context.get(ctx, SecretStore.ServerSecretStore);
      const controlPlane = Context.get(ctx, PluginControlPlane);
      const legacyToken = "legacy-plaintext-relay-token-0123456789abcdef";
      yield* secretStore.set(
        "remote-gateway-relay-host-token",
        new TextEncoder().encode(legacyToken),
      );
      const { admin, pairDevice } = httpClient(origin, owner.token);

      yield* Effect.promise(async () => {
        // Unauthorized or guest callers must be rejected on GET /api/remote/diagnostics.
        expect((await fetch(origin + "/api/remote/diagnostics")).status).toBe(403);
        expect(
          (
            await fetch(origin + "/api/remote/diagnostics", {
              headers: { Authorization: "Bearer " + guest.token },
            })
          ).status,
        ).toBe(403);

        // Read-scoped GET diagnostics must succeed without leaking or mutating legacy credentials.
        const readOnlyRes = await fetch(origin + "/api/remote/diagnostics", {
          headers: { Authorization: "Bearer " + reader.token },
        });
        expect(readOnlyRes.status).toBe(200);
        const readOnlyText = await readOnlyRes.text();
        expect(readOnlyText).not.toContain(legacyToken);
      });

      const preservedLegacy = yield* secretStore.get("remote-gateway-relay-host-token");
      expect(Option.isSome(preservedLegacy)).toBe(true);
      if (Option.isSome(preservedLegacy)) {
        expect(new TextDecoder().decode(preservedLegacy.value)).toBe(legacyToken);
      }

      yield* Effect.promise(async () => {
        // Configure a relay URL + host token secret (never dialed while gateway is paused).
        const secretHostToken = "super-secret-relay-operator-token-0123456789abcdef";
        expect(
          (
            await admin(
              {
                action: "configure-relay",
                relayUrl: "ws://127.0.0.1:1",
                hostToken: secretHostToken,
              },
              owner.token,
            )
          ).status,
        ).toBe(200);

        // Verify audit-only policy is honestly reported as egressGuardEnforced: false.
        controlPlane.kernel.egress.updatePolicy({
          ...controlPlane.kernel.egress.getPolicy(),
          mode: "audit-only",
        });

        const pausedDiagRes = await fetch(origin + "/api/remote/diagnostics", {
          headers: { Authorization: "Bearer " + owner.token },
        });
        expect(pausedDiagRes.status).toBe(200);
        const pausedText = await pausedDiagRes.text();
        expect(pausedText).not.toContain(secretHostToken);
        const pausedDiag = JSON.parse(pausedText) as {
          gatewayEnabled: boolean;
          security: {
            e2eeReady: boolean;
            popReady: boolean;
            killSwitchReady: boolean;
            egressGuardEnforced: boolean;
            zeroPlaintextSecrets: boolean;
          };
          transports: Array<{ kind: string; status: string; reachable: boolean }>;
        };
        expect(pausedDiag.gatewayEnabled).toBe(false);
        expect(pausedDiag.security).toMatchObject({
          e2eeReady: true,
          popReady: true,
          killSwitchReady: true,
          egressGuardEnforced: false,
          zeroPlaintextSecrets: true,
        });
        expect(pausedDiag.transports.find((t) => t.kind === "lan-direct")).toMatchObject({
          reachable: true,
          status: "degraded",
        });

        // Clear unreachable relay, enable gateway, pair a device, and verify strict mode + action: "diagnostics".
        expect(
          (
            await admin(
              { action: "configure-relay", relayUrl: null, clearHostToken: true },
              owner.token,
            )
          ).status,
        ).toBe(200);
        expect((await admin({ action: "enable" }, owner.token)).status).toBe(200);
        const paired = await pairDevice("chat");

        controlPlane.kernel.egress.updatePolicy({
          ...controlPlane.kernel.egress.getPolicy(),
          mode: "strict",
        });

        const activeDiagRes = await admin({ action: "diagnostics" }, owner.token);
        expect(activeDiagRes.status).toBe(200);
        const activeText = await activeDiagRes.text();
        expect(activeText).not.toContain(secretHostToken);
        expect(activeText).not.toContain(paired.sas);
        const activeDiag = JSON.parse(activeText) as {
          gatewayEnabled: boolean;
          pairedDeviceCount: number;
          pendingDeviceCount: number;
          activeTunnelCount: number;
          security: {
            egressGuardEnforced: boolean;
          };
          transports: Array<{
            kind: string;
            status: string;
            reachable: boolean;
            rttMs: number | null;
            originPolicyCompliant: boolean;
          }>;
        };
        expect(activeDiag).toMatchObject({
          gatewayEnabled: true,
          pairedDeviceCount: 1,
          pendingDeviceCount: 0,
          activeTunnelCount: 0,
          security: {
            egressGuardEnforced: true,
          },
        });
        const lan = activeDiag.transports.find((t) => t.kind === "lan-direct");
        expect(lan).toMatchObject({
          reachable: true,
          status: "ready",
          originPolicyCompliant: true,
        });
        expect(typeof lan?.rttMs).toBe("number");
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

it.effect(
  "configures LAN direct and APNs credentials over local control without leaking plaintext secrets",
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
      const { admin, pairDevice } = httpClient(origin, owner.token);
      const { privateKey } = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
      const privateKeyPem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
      const deviceToken = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

      yield* Effect.promise(async () => {
        expect((await admin({ action: "enable" }, owner.token)).status).toBe(200);

        const lanOn = await (
          await admin({ action: "configure-lan-direct", enabled: true }, owner.token)
        ).json();
        expect(lanOn).toMatchObject({
          lanDirect: {
            enabled: true,
            candidateWindowSeconds: 60,
            endpointCount: 1,
            fingerprint: expect.stringMatching(/^sha256:/u),
          },
        });

        const apnsSavedRes = await admin(
          {
            action: "configure-apns",
            enabled: true,
            teamId: "TEAM123456",
            keyId: "KEY1234567",
            bundleId: "dev.cobyte.ios",
            environment: "sandbox",
            privateKeyPem,
          },
          owner.token,
        );
        expect(apnsSavedRes.status).toBe(200);
        const apnsSaved = await apnsSavedRes.json();
        expect(JSON.stringify(apnsSaved)).not.toContain("BEGIN PRIVATE KEY");
        expect(apnsSaved).toMatchObject({
          apns: {
            enabled: true,
            configured: true,
            hasPrivateKey: true,
            environment: "sandbox",
            teamId: "TEAM123456",
            keyId: "KEY1234567",
            bundleId: "dev.cobyte.ios",
            registeredDeviceCount: 0,
          },
        });

        const pair = await pairDevice("chat");
        const offer = (await pair.send("lan.candidates", {})) as {
          enabled: boolean;
          nonce: string;
          fingerprint: string;
          candidates: Array<{ address: string; port: number }>;
        };
        expect(offer.enabled).toBe(true);
        expect(offer.candidates).toHaveLength(1);
        expect(
          await pair.send("lan.probe", { nonce: offer.nonce, fingerprint: offer.fingerprint }),
        ).toMatchObject({ ok: true, fingerprint: offer.fingerprint, nonce: offer.nonce });

        expect(
          await pair.send("push.register", {
            apnsToken: deviceToken,
            apnsEnv: "sandbox",
            bundleId: "dev.cobyte.ios",
          }),
        ).toEqual({ ok: true, status: "registered", apnsEnv: "sandbox" });

        const afterReg = await (await admin({ action: "status" }, owner.token)).json();
        expect(JSON.stringify(afterReg)).not.toContain(deviceToken);
        expect(JSON.stringify(afterReg)).not.toContain("BEGIN PRIVATE KEY");
        expect(afterReg).toMatchObject({
          apns: { registeredDeviceCount: 1 },
          devices: [expect.objectContaining({ pushTokenStatus: "registered" })],
        });

        // Disable LAN direct -> immediately clears offer and rejects lan.probe.
        expect(
          (await admin({ action: "configure-lan-direct", enabled: false }, owner.token)).status,
        ).toBe(200);
        const probeWire = await sealRequest(pair.session, "lan.probe", {
          nonce: offer.nonce,
          fingerprint: offer.fingerprint,
        });
        expect(
          (
            await fetch(origin + "/v1/remote/exchange", {
              method: "POST",
              body: JSON.stringify(probeWire),
              headers: { "Content-Type": "application/json" },
            })
          ).status,
        ).toBe(403);
      });
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer))),
);

it.effect(
  "auto-resumes remote access and preserves paired full-access sessions, APNs registration, and host fingerprint across server restarts until explicitly paused",
  () =>
    Effect.gen(function* () {
      const sharedServices = Layer.mergeAll(auth, runtime).pipe(
        Layer.provideMerge(config),
        Layer.provideMerge(Sqlite.layerMemory),
      );
      const sharedCtx = yield* Layer.build(sharedServices);
      const secretStore = Context.get(sharedCtx, SecretStore.ServerSecretStore);
      const sessions = Context.get(sharedCtx, SessionStore);
      const owner = yield* sessions.issue({
        subject: "desktop-bootstrap",
        method: "bearer-access-token",
        scopes: [AuthAccessWriteScope],
      });
      const sharedLayer = Layer.succeedContext(sharedCtx);
      const bootInstance = () =>
        Effect.gen(function* () {
          const scope = yield* Scope.make();
          const instanceLayer = HttpRouter.serve(GatewayHttp.routeLayer, {
            disableListenLog: true,
            disableLogger: true,
          }).pipe(
            Layer.provideMerge(plane),
            Layer.provideMerge(sharedLayer),
            Layer.provideMerge(NodeHttpServer.layerTest),
          );
          const ctx = yield* Layer.buildWithScope(instanceLayer, scope);
          const address = Context.get(ctx, HttpServer.HttpServer).address;
          if (!("port" in address)) throw new Error("Expected loopback TCP listener");
          return {
            scope,
            origin: "http://127.0.0.1:" + address.port,
          };
        });

      const deviceToken = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";
      const { privateKey } = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
      const privateKeyPem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();

      // 1. First server process: enable remote access, pair a full-access device, register APNs, then gracefully shut down.
      const first = yield* bootInstance();
      const firstClient = httpClient(first.origin, owner.token);
      const { pair, firstFingerprint } = yield* Effect.promise(async () => {
        expect((await firstClient.admin({ action: "enable" }, owner.token)).status).toBe(200);
        expect(
          (await firstClient.admin({ action: "configure-lan-direct", enabled: true }, owner.token))
            .status,
        ).toBe(200);
        expect(
          (
            await firstClient.admin(
              {
                action: "configure-apns",
                enabled: true,
                teamId: "TEAM123456",
                keyId: "KEY1234567",
                bundleId: "eat.didyou.cobyte",
                environment: "production",
                privateKeyPem,
              },
              owner.token,
            )
          ).status,
        ).toBe(200);
        const paired = await firstClient.pairDevice("full");
        expect(
          await paired.send("push.register", {
            apnsToken: deviceToken,
            apnsEnv: "production",
            bundleId: "eat.didyou.cobyte",
          }),
        ).toEqual({ ok: true, status: "registered", apnsEnv: "production" });
        const status1 = (await (
          await firstClient.admin({ action: "status" }, owner.token)
        ).json()) as {
          lanDirect: { fingerprint: string | null };
        };
        expect(status1.lanDirect.fingerprint).toMatch(/^sha256:/u);
        return { pair: paired, firstFingerprint: status1.lanDirect.fingerprint };
      });
      yield* Scope.close(first.scope, Exit.void);

      // Verify metadata persisted on disk contains zero key material or tokens.
      const devicesMetaBytes = yield* secretStore.get("remote-gateway-devices-meta");
      expect(Option.isSome(devicesMetaBytes)).toBe(true);
      if (Option.isSome(devicesMetaBytes)) {
        const metaText = new TextDecoder().decode(devicesMetaBytes.value);
        expect(metaText).toContain(pair.session.deviceId);
        expect(metaText).not.toContain("writeKeyJwk");
        expect(metaText).not.toContain("readKeyJwk");
        expect(metaText).not.toContain('"kty"');
        expect(metaText).not.toContain(deviceToken);
      }

      // 2. Second server process (simulated upgrade/restart): auto-resumes with zero re-pairing and accepts existing E2EE session.
      const second = yield* bootInstance();
      const secondClient = httpClient(second.origin, owner.token);
      yield* Effect.promise(async () => {
        const infoWire = await sealRequest(pair.session, "host.info", {});
        const infoRes = await secondClient.exchange(infoWire);
        expect(infoRes.status).toBe(200);
        expect(await openReply(pair.session, infoWire, await infoRes.json())).toMatchObject({
          access: "full",
        });

        const status2 = (await (
          await secondClient.admin({ action: "status" }, owner.token)
        ).json()) as {
          enabled: boolean;
          lanDirect: { fingerprint: string | null };
          apns: { registeredDeviceCount: number };
          devices: Array<{
            deviceId: string;
            state: string;
            access: string;
            pushTokenStatus: string;
          }>;
        };
        expect(status2.enabled).toBe(true);
        expect(status2.lanDirect.fingerprint).toBe(firstFingerprint);
        expect(status2.apns.registeredDeviceCount).toBe(1);
        expect(status2.devices).toEqual([
          expect.objectContaining({
            deviceId: pair.session.deviceId,
            state: "paired",
            access: "full",
            pushTokenStatus: "registered",
          }),
        ]);

        // Explicit pause acts as the kill switch and clears persisted state.
        expect(
          await (await secondClient.admin({ action: "pause" }, owner.token)).json(),
        ).toMatchObject({
          enabled: false,
          devices: [],
        });
      });
      yield* Scope.close(second.scope, Exit.void);

      // 3. Third server process after explicit pause: remains disabled and rejects the old session.
      const third = yield* bootInstance();
      const thirdClient = httpClient(third.origin, owner.token);
      yield* Effect.promise(async () => {
        expect(
          await (await thirdClient.admin({ action: "status" }, owner.token)).json(),
        ).toMatchObject({
          enabled: false,
          devices: [],
        });
        expect((await thirdClient.exchange(await sealRequest(pair.session, "hb", {}))).status).toBe(
          403,
        );
      });
      yield* Scope.close(third.scope, Exit.void);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer))),
);

function withSimulatedKeyringFailure(): () => void {
  const previous = process.env.COBYTE_TEST_FAIL_KEYRING;
  process.env.COBYTE_TEST_FAIL_KEYRING = "1";
  return () => {
    if (previous === undefined) {
      delete process.env.COBYTE_TEST_FAIL_KEYRING;
    } else {
      process.env.COBYTE_TEST_FAIL_KEYRING = previous;
    }
  };
}

it.effect(
  "persists sessions, APNs tokens, signing keys, and operator credentials in the AES-256-GCM local vault when the OS keyring fails",
  () =>
    Effect.gen(function* () {
      const restoreKeyring = withSimulatedKeyringFailure();
      yield* Effect.addFinalizer(() => Effect.sync(restoreKeyring));

      const sharedServices = Layer.mergeAll(auth, runtime).pipe(
        Layer.provideMerge(config),
        Layer.provideMerge(Sqlite.layerMemory),
      );
      const sharedCtx = yield* Layer.build(sharedServices);
      const secretStore = Context.get(sharedCtx, SecretStore.ServerSecretStore);
      const sessions = Context.get(sharedCtx, SessionStore);
      const owner = yield* sessions.issue({
        subject: "desktop-bootstrap",
        method: "bearer-access-token",
        scopes: [AuthAccessWriteScope],
      });
      const sharedLayer = Layer.succeedContext(sharedCtx);
      const bootInstance = () =>
        Effect.gen(function* () {
          const scope = yield* Scope.make();
          const instanceLayer = HttpRouter.serve(GatewayHttp.routeLayer, {
            disableListenLog: true,
            disableLogger: true,
          }).pipe(
            Layer.provideMerge(plane),
            Layer.provideMerge(sharedLayer),
            Layer.provideMerge(NodeHttpServer.layerTest),
          );
          const ctx = yield* Layer.buildWithScope(instanceLayer, scope);
          const address = Context.get(ctx, HttpServer.HttpServer).address;
          if (!("port" in address)) throw new Error("Expected loopback TCP listener");
          return {
            scope,
            origin: "http://127.0.0.1:" + address.port,
          };
        });

      const deviceToken = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";
      const relayHostToken = "fallback-vault-relay-host-token-0123456789abcdef";
      const { privateKey } = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
      const privateKeyPem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();

      // 1. Even with OS keyring writes throwing, pairing, APNs, and operator config succeed via encrypted vault.
      const first = yield* bootInstance();
      const firstClient = httpClient(first.origin, owner.token);
      const { pair, firstFingerprint } = yield* Effect.promise(async () => {
        expect(
          (
            await firstClient.admin(
              {
                action: "configure-relay",
                relayUrl: "ws://127.0.0.1:1",
                hostToken: relayHostToken,
              },
              owner.token,
            )
          ).status,
        ).toBe(200);
        // Clear unreachable loopback relay URL before enable while verifying relay token write succeeded,
        // then configure APNs + enable + pair + register APNs token under keyring failure.
        expect(
          (
            await firstClient.admin(
              {
                action: "configure-apns",
                enabled: true,
                teamId: "TEAM999999",
                keyId: "KEY9999999",
                bundleId: "eat.didyou.cobyte",
                environment: "production",
                privateKeyPem,
              },
              owner.token,
            )
          ).status,
        ).toBe(200);
        expect(
          (await firstClient.admin({ action: "configure-relay", relayUrl: null }, owner.token))
            .status,
        ).toBe(200);
        expect((await firstClient.admin({ action: "enable" }, owner.token)).status).toBe(200);
        expect(
          (await firstClient.admin({ action: "configure-lan-direct", enabled: true }, owner.token))
            .status,
        ).toBe(200);
        const paired = await firstClient.pairDevice("full");
        expect(
          await paired.send("push.register", {
            apnsToken: deviceToken,
            apnsEnv: "production",
            bundleId: "eat.didyou.cobyte",
          }),
        ).toEqual({ ok: true, status: "registered", apnsEnv: "production" });
        const status1 = (await (
          await firstClient.admin({ action: "status" }, owner.token)
        ).json()) as {
          lanDirect: { fingerprint: string | null };
          apns: { hasPrivateKey: boolean; registeredDeviceCount: number };
        };
        expect(status1.apns.hasPrivateKey).toBe(true);
        expect(status1.apns.registeredDeviceCount).toBe(1);
        expect(status1.lanDirect.fingerprint).toMatch(/^sha256:/u);
        return { pair: paired, firstFingerprint: status1.lanDirect.fingerprint };
      });
      yield* Scope.close(first.scope, Exit.void);

      // Verify encrypted vault ciphertext on disk starts with CBRV1 and contains zero plaintext secret substrings.
      const vaultBytes = yield* secretStore.get("remote-gateway-vault");
      expect(Option.isSome(vaultBytes)).toBe(true);
      if (Option.isSome(vaultBytes)) {
        const header = new TextDecoder().decode(vaultBytes.value.subarray(0, 5));
        expect(header).toBe("CBRV1");
        const rawLatin1 = Buffer.from(vaultBytes.value).toString("latin1");
        expect(rawLatin1).not.toContain(deviceToken);
        expect(rawLatin1).not.toContain(relayHostToken);
        expect(rawLatin1).not.toContain("BEGIN PRIVATE KEY");
        expect(rawLatin1).not.toContain("writeKeyJwk");
        expect(rawLatin1).not.toContain("readKeyJwk");
        expect(rawLatin1).not.toContain("privateKeyJwk");
        expect(rawLatin1).not.toContain('"kty"');
      }

      // 2. Restart with keyring still throwing: paired session, fingerprint, and APNs survive seamlessly.
      const second = yield* bootInstance();
      const secondClient = httpClient(second.origin, owner.token);
      yield* Effect.promise(async () => {
        const infoWire = await sealRequest(pair.session, "host.info", {});
        const infoRes = await secondClient.exchange(infoWire);
        expect(infoRes.status).toBe(200);
        expect(await openReply(pair.session, infoWire, await infoRes.json())).toMatchObject({
          access: "full",
        });

        const status2 = (await (
          await secondClient.admin({ action: "status" }, owner.token)
        ).json()) as {
          enabled: boolean;
          lanDirect: { fingerprint: string | null };
          apns: { hasPrivateKey: boolean; registeredDeviceCount: number };
          devices: Array<{ deviceId: string; access: string; pushTokenStatus: string }>;
        };
        expect(status2.enabled).toBe(true);
        expect(status2.lanDirect.fingerprint).toBe(firstFingerprint);
        expect(status2.apns).toMatchObject({
          hasPrivateKey: true,
          registeredDeviceCount: 1,
        });
        expect(status2.devices).toEqual([
          expect.objectContaining({
            deviceId: pair.session.deviceId,
            access: "full",
            pushTokenStatus: "registered",
          }),
        ]);

        // Re-save relay credentials while paused after explicit pause to verify pause preserves operator credentials.
        expect(
          await (await secondClient.admin({ action: "pause" }, owner.token)).json(),
        ).toMatchObject({
          enabled: false,
          devices: [],
          apns: { hasPrivateKey: true, registeredDeviceCount: 0 },
        });
      });
      yield* Scope.close(second.scope, Exit.void);

      // 3. Re-enable after explicit pause: old session is revoked (401), fingerprint rotated, operator APNs .p8 preserved.
      const third = yield* bootInstance();
      const thirdClient = httpClient(third.origin, owner.token);
      yield* Effect.promise(async () => {
        const enabledAfterPause = (await (
          await thirdClient.admin({ action: "enable" }, owner.token)
        ).json()) as {
          enabled: boolean;
          lanDirect: { fingerprint: string | null };
          apns: { hasPrivateKey: boolean; registeredDeviceCount: number };
        };
        expect(enabledAfterPause.enabled).toBe(true);
        expect(enabledAfterPause.apns).toMatchObject({
          hasPrivateKey: true,
          registeredDeviceCount: 0,
        });
        expect(enabledAfterPause.lanDirect.fingerprint).not.toBe(firstFingerprint);
        expect((await thirdClient.exchange(await sealRequest(pair.session, "hb", {}))).status).toBe(
          401,
        );
      });
      yield* Scope.close(third.scope, Exit.void);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer))),
);
