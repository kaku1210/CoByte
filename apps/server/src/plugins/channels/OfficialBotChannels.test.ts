// @effect-diagnostics nodeBuiltinImport:off -- Official bot channel integration tests use temp directories and node:crypto test fixtures.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";

import * as PluginKernel from "@cobyte/plugin-kernel";
import type { ServerSecretStore } from "../../auth/ServerSecretStore.ts";
import type { BotChannelWebSocketLike } from "../BotChannelRouter.ts";
import * as BuiltinPluginRuntime from "../BuiltinPluginRuntime.ts";
import { makePluginControlPlane, PluginControlPlane } from "../PluginControlPlane.ts";
import { makePluginWebhookRoutes } from "../PluginWebhookHttp.ts";
import { DINGTALK_PLUGIN_ID } from "./DingTalkChannelService.ts";
import { decodePbbp2Frame, encodePbbp2Frame, FEISHU_PLUGIN_ID } from "./FeishuChannelService.ts";
import { makeQqOfficialChannelService, QQ_OFFICIAL_PLUGIN_ID } from "./QqOfficialChannelService.ts";
import { TELEGRAM_PLUGIN_ID } from "./TelegramChannelService.ts";
import { WECOM_PLUGIN_ID } from "./WeComChannelService.ts";

import { makeBotTransportTestRegistry } from "./botTransportTestRegistry.ts";

const botRegistry = makeBotTransportTestRegistry();
const tempDirs: Array<string> = [];
const HOST_ACTOR = { kind: "host-client" as const, actorId: "test-host" };
const MAIN_MCP_ACTOR = {
  kind: "mcp-main-thread" as const,
  threadId: "thread-main-1",
  providerInstanceId: "codex",
};
const NON_MAIN_ACTOR = {
  kind: "mcp-non-main" as const,
  actorId: "subagent-1",
  reason: "subagent session",
};

function makeTempEnv() {
  const rootDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-official-ch-"));
  tempDirs.push(rootDir);
  const stateDir = NodePath.join(rootDir, "userdata");
  const logsDir = NodePath.join(stateDir, "logs");
  const pluginsDir = NodePath.join(rootDir, "plugins");
  NodeFS.mkdirSync(logsDir, { recursive: true });
  NodeFS.mkdirSync(pluginsDir, { recursive: true });
  return {
    ...botRegistry.options(),
    rootDir,
    stateDir,
    logsDir,
    pluginConfigPath: NodePath.join(stateDir, "plugins.yml"),
    pluginsDir,
  };
}

function makeInMemorySecretStore(): {
  readonly store: ServerSecretStore["Service"];
  readonly map: Map<string, Uint8Array>;
} {
  const map = new Map<string, Uint8Array>();
  const store: ServerSecretStore["Service"] = {
    get: (name) => Effect.sync(() => Option.fromNullishOr(map.get(name))),
    set: (name, value) =>
      Effect.sync(() => {
        map.set(name, new Uint8Array(value));
      }),
    create: (name, value) =>
      Effect.sync(() => {
        map.set(name, new Uint8Array(value));
      }),
    getOrCreateRandom: (name, bytes) =>
      Effect.sync(() => {
        const existing = map.get(name);
        if (existing) return existing;
        const fresh = new Uint8Array(bytes);
        map.set(name, fresh);
        return fresh;
      }),
    remove: (name) =>
      Effect.sync(() => {
        map.delete(name);
      }),
  };
  return { store, map };
}

class MockWebSocket implements BotChannelWebSocketLike {
  readyState = 0;
  binaryType = "arraybuffer";
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { readonly data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: { readonly code?: number; readonly reason?: string }) => void) | null = null;
  readonly url: string;
  readonly sent: Array<string | Uint8Array> = [];
  private readonly sentWaiters: Array<{
    readonly predicate: (frame: string | Uint8Array) => boolean;
    readonly resolve: (frame: string | Uint8Array) => void;
  }> = [];

  constructor(url: string) {
    this.url = url;
  }

  send(data: string | ArrayBuffer | Uint8Array): void {
    const normalized = data instanceof ArrayBuffer ? new Uint8Array(data) : data;
    this.sent.push(normalized);
    for (let i = this.sentWaiters.length - 1; i >= 0; i -= 1) {
      const waiter = this.sentWaiters[i]!;
      if (waiter.predicate(normalized)) {
        this.sentWaiters.splice(i, 1);
        waiter.resolve(normalized);
      }
    }
  }

  waitForSent(predicate: (frame: string | Uint8Array) => boolean): Promise<string | Uint8Array> {
    const existing = this.sent.find(predicate);
    if (existing !== undefined) return Promise.resolve(existing);
    return new Promise((resolve) => {
      this.sentWaiters.push({ predicate, resolve });
    });
  }

  close(code = 1000, reason = "closed"): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }

  emitOpen(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  emitMessage(data: string | Uint8Array): void {
    this.onmessage?.({ data });
  }
}

function makeMockSocketHub() {
  const sockets: Array<MockWebSocket> = [];
  const waiters: Array<{
    readonly index: number;
    readonly resolve: (ws: MockWebSocket) => void;
  }> = [];
  const webSocketFactory = (url: string) => {
    const ws = new MockWebSocket(url);
    sockets.push(ws);
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      const waiter = waiters[i]!;
      if (sockets[waiter.index]) {
        waiters.splice(i, 1);
        waiter.resolve(sockets[waiter.index]!);
      }
    }
    return ws;
  };
  const waitForSocket = (index: number): Promise<MockWebSocket> => {
    const existing = sockets[index];
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve) => {
      waiters.push({ index, resolve });
    });
  };
  return { sockets, webSocketFactory, waitForSocket };
}

interface RecordedFetch {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly bodyText: string;
}

function makeMockFetch(handler: (req: RecordedFetch) => Response | Promise<Response>): {
  readonly fetchImpl: typeof globalThis.fetch;
  readonly calls: Array<RecordedFetch>;
  readonly waitForCall: (predicate: (req: RecordedFetch) => boolean) => Promise<RecordedFetch>;
} {
  const calls: Array<RecordedFetch> = [];
  const waiters: Array<{
    readonly predicate: (req: RecordedFetch) => boolean;
    readonly resolve: (req: RecordedFetch) => void;
  }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = {};
    if (init?.headers) {
      const h = new Headers(init.headers);
      h.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
    }
    const bodyText = typeof init?.body === "string" ? init.body : "";
    const rec: RecordedFetch = { url, method, headers, bodyText };
    calls.push(rec);
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      const waiter = waiters[i]!;
      if (waiter.predicate(rec)) {
        waiters.splice(i, 1);
        waiter.resolve(rec);
      }
    }
    return await handler(rec);
  }) as typeof globalThis.fetch;
  const waitForCall = (predicate: (req: RecordedFetch) => boolean): Promise<RecordedFetch> => {
    const existing = calls.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve) => {
      waiters.push({ predicate, resolve });
    });
  };
  return { fetchImpl, calls, waitForCall };
}

function jsonHttpResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function deriveQqEd25519Key(secret: string): {
  readonly privateKey: NodeCrypto.KeyObject;
  readonly publicKey: NodeCrypto.KeyObject;
} {
  const seed = Buffer.alloc(32);
  const src = Buffer.from(secret, "utf8");
  for (let i = 0; i < 32; i += 1) {
    seed[i] = src[i % src.length]!;
  }
  const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]);
  const privateKey = NodeCrypto.createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" });
  const publicKey = NodeCrypto.createPublicKey(privateKey);
  return { privateKey, publicKey };
}

function encryptWeComMessage(args: {
  readonly encodingAesKey: string;
  readonly corpId: string;
  readonly plaintext: string;
  readonly badPadding?: boolean;
}): string {
  const aesKey = Buffer.from(`${args.encodingAesKey}=`, "base64");
  const iv = aesKey.subarray(0, 16);
  const random16 = Buffer.from("0123456789abcdef", "utf8");
  const msgBuf = Buffer.from(args.plaintext, "utf8");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(msgBuf.byteLength, 0);
  const corpBuf = Buffer.from(args.corpId, "utf8");
  const raw = Buffer.concat([random16, lenBuf, msgBuf, corpBuf]);
  const padLen = 32 - (raw.byteLength % 32);
  const padByte = args.badPadding ? 0 : padLen;
  const padded = Buffer.concat([raw, Buffer.alloc(padLen, padByte)]);
  const cipher = NodeCrypto.createCipheriv("aes-256-cbc", aesKey, iv);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(padded), cipher.final()]).toString("base64");
}

function computeWeComSig(
  token: string,
  timestamp: string,
  nonce: string,
  encrypted: string,
): string {
  return NodeCrypto.createHash("sha1")
    .update([token, timestamp, nonce, encrypted].sort().join(""), "utf8")
    .digest("hex");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && NodeFS.existsSync(dir)) {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("CoByte Official Zero-Ban Bot Channels", () => {
  it.live(
    "defaults all 6 bot channels to disabled, allows offline host-client setup while disabled, and blocks MCP escalation",
    () =>
      Effect.gen(function* () {
        const env = makeTempEnv();
        const { store: secretStore } = makeInMemorySecretStore();
        const kernel = yield* PluginKernel.makePluginKernel();
        const cp = yield* makePluginControlPlane({
          kernel,
          ...env,
          secretStore,
          autoStartChannels: false,
          watchFiles: false,
        });

        expect(yield* cp.isPluginEnabled("builtin.bots-core")).toBe(true);
        for (const id of PluginKernel.BOT_CHANNEL_PLUGIN_IDS) {
          expect(yield* cp.isPluginEnabled(id)).toBe(false);
        }

        const catalog = yield* cp.listChannelCatalog();
        expect(catalog).toHaveLength(6);
        expect(catalog.filter((c) => c.official)).toHaveLength(5);
        const napcatEntry = catalog.find((c) => c.pluginId === "community.napcat-qq");
        expect(napcatEntry?.official).toBe(false);
        expect(napcatEntry?.enabled).toBe(false);
        expect(napcatEntry?.riskNotice).toContain("Unofficial OneBot v11");

        // Offline host-client setup works BEFORE enabling the channel.
        const offlineStatus = yield* BuiltinPluginRuntime.invokeBuiltinPluginMethod({
          kernel,
          controlPlane: cp,
          targetStateDir: env.stateDir,
          pluginId: QQ_OFFICIAL_PLUGIN_ID,
          method: "status",
          payload: {},
          callerKind: "host-client",
        });
        expect((offlineStatus as { readonly enabled: boolean }).enabled).toBe(false);

        const offlineSecret = yield* BuiltinPluginRuntime.invokeBuiltinPluginMethod({
          kernel,
          controlPlane: cp,
          targetStateDir: env.stateDir,
          pluginId: QQ_OFFICIAL_PLUGIN_ID,
          method: "setSecrets",
          payload: { clientSecret: "qq-secret-offline-1234567890" },
          callerKind: "host-client",
        });
        expect((offlineSecret as { readonly configured: boolean }).configured).toBe(true);

        // Each host setup reads the same credential refs the installed transport will use.
        const callOffline = (
          pluginId: string,
          method: string,
          payload: Record<string, unknown> = {},
        ) =>
          BuiltinPluginRuntime.invokeBuiltinPluginMethod({
            kernel,
            controlPlane: cp,
            targetStateDir: env.stateDir,
            pluginId,
            method,
            payload,
            callerKind: "host-client",
          });
        for (const [id, credentials] of [
          ["builtin.channel-dingtalk", { clientSecret: "ding-offline" }],
          ["builtin.channel-telegram", { botToken: "123456:abcdefghijklmnopqrstuv" }],
          [
            "builtin.channel-wecom",
            {
              corpSecret: "corp-offline",
              callbackToken: "callback-offline",
              encodingAesKey: "A".repeat(43),
            },
          ],
        ] as const) {
          expect(yield* callOffline(id, "setSecrets", credentials)).toMatchObject({
            configured: true,
          });
          const status = yield* callOffline(id, "status");
          expect(status).toMatchObject({
            enabled: false,
            secretConfigured: true,
            activePairing: null,
          });
          expect(JSON.stringify(status)).not.toContain(Object.values(credentials)[0]);
          if (id === "builtin.channel-wecom") expect(status).toMatchObject({ callbackReady: true });
          yield* callOffline(id, "clearSecrets");
          expect(yield* callOffline(id, "status")).toMatchObject({ secretConfigured: false });
        }
        expect(
          Exit.isFailure(
            yield* Effect.exit(
              callOffline("builtin.channel-telegram", "setSecrets", { botToken: "invalid" }),
            ),
          ),
        ).toBe(true);
        expect(
          Exit.isFailure(
            yield* Effect.exit(
              callOffline("builtin.channel-wecom", "setSecrets", { encodingAesKey: "invalid" }),
            ),
          ),
        ).toBe(true);

        // Runtime methods remain blocked while disabled even for host-client.
        const connectDisabled = yield* Effect.exit(
          BuiltinPluginRuntime.invokeBuiltinPluginMethod({
            kernel,
            controlPlane: cp,
            targetStateDir: env.stateDir,
            pluginId: QQ_OFFICIAL_PLUGIN_ID,
            method: "connect",
            payload: {},
            callerKind: "host-client",
          }),
        );
        expect(Exit.isFailure(connectDisabled)).toBe(true);

        // Direct BuiltinPluginRuntime call to builtin.control-plane from MCP is denied (defense-in-depth).
        const cpFromMcp = yield* Effect.exit(
          BuiltinPluginRuntime.invokeBuiltinPluginMethod({
            kernel,
            controlPlane: cp,
            targetStateDir: env.stateDir,
            pluginId: "builtin.control-plane",
            method: "getState",
            payload: {},
            callerKind: "mcp",
          }),
        );
        expect(Exit.isFailure(cpFromMcp)).toBe(true);

        const missingTransport = yield* Effect.result(
          cp.setPluginEnabled({
            pluginId: QQ_OFFICIAL_PLUGIN_ID,
            enabled: true,
            actor: HOST_ACTOR,
          }),
        );
        expect(missingTransport._tag).toBe("Failure");
        // MCP strict allowlist: status allowed when enabled; all mutating/secret/local-import methods denied!
        yield* botRegistry.install(cp, QQ_OFFICIAL_PLUGIN_ID);
        yield* cp.setPluginEnabled({
          pluginId: QQ_OFFICIAL_PLUGIN_ID,
          enabled: true,
          actor: HOST_ACTOR,
        });
        const mcpStatus = yield* BuiltinPluginRuntime.invokeBuiltinPluginMethod({
          kernel,
          controlPlane: cp,
          targetStateDir: env.stateDir,
          pluginId: QQ_OFFICIAL_PLUGIN_ID,
          method: "status",
          payload: {},
          callerKind: "mcp",
        });
        expect((mcpStatus as { readonly secretConfigured: boolean }).secretConfigured).toBe(true);

        for (const blockedMethod of [
          "setSecrets",
          "clearSecrets",
          "detectLocalConfig",
          "importLocalConfig",
          "connect",
          "startPairing",
          "simulateInbound",
          "sendReply",
        ]) {
          const denied = yield* Effect.exit(
            BuiltinPluginRuntime.invokeBuiltinPluginMethod({
              kernel,
              controlPlane: cp,
              targetStateDir: env.stateDir,
              pluginId: QQ_OFFICIAL_PLUGIN_ID,
              method: blockedMethod,
              payload: {},
              callerKind: "mcp",
            }),
          );
          expect(Exit.isFailure(denied)).toBe(true);
        }

        // Subagent (mcp-non-main) cannot toggle or patch any bot channel; main MCP thread requires approval.
        for (const chId of [FEISHU_PLUGIN_ID, TELEGRAM_PLUGIN_ID]) {
          const nonMainToggle = yield* Effect.exit(
            cp.setPluginEnabled({ pluginId: chId, enabled: true, actor: NON_MAIN_ACTOR }),
          );
          expect(Exit.isFailure(nonMainToggle)).toBe(true);

          const nonMainPatch = yield* Effect.exit(
            cp.patchPluginConfig({ pluginId: chId, patch: {}, actor: NON_MAIN_ACTOR }),
          );
          expect(Exit.isFailure(nonMainPatch)).toBe(true);

          yield* botRegistry.install(cp, chId);
          const mainEnable = yield* cp.setPluginEnabled({
            pluginId: chId,
            enabled: true,
            actor: MAIN_MCP_ACTOR,
          });
          expect(mainEnable.status).toBe("approval_required");

          const mainPatch = yield* cp.patchPluginConfig({
            pluginId: chId,
            patch: { autoConnect: false },
            actor: MAIN_MCP_ACTOR,
          });
          expect(mainPatch.status).toBe("approval_required");
        }
      }),
  );

  it.live(
    "QQ Official: safely imports local DeskCourier config, connects via mock Gateway WS, handles hardened pairing & passive replies, and hardens Ed25519 Webhook against signing oracle",
    () =>
      Effect.gen(function* () {
        const env = makeTempEnv();
        const { store: secretStore } = makeInMemorySecretStore();
        const socketHub = makeMockSocketHub();
        const qqSecret = "qqSecret32CharsTestKey0123456789";

        const { fetchImpl, waitForCall } = makeMockFetch((req) => {
          if (req.url === "https://bots.qq.com/app/getAppAccessToken") {
            return jsonHttpResponse({ access_token: "qq-access-tok-xyz", expires_in: 7200 });
          }
          if (req.url === "https://api.sgroup.qq.com/gateway") {
            return jsonHttpResponse({ url: "wss://api.sgroup.qq.com/websocket" });
          }
          if (req.url.includes("/v2/users/") || req.url.includes("/v2/groups/")) {
            return jsonHttpResponse({ id: "msg-out-1" });
          }
          return jsonHttpResponse({ error: "unexpected" }, 404);
        });

        const kernel = yield* PluginKernel.makePluginKernel();
        const cp = yield* makePluginControlPlane({
          kernel,
          ...env,
          secretStore,
          fetchImpl,
          webSocketFactory: socketHub.webSocketFactory,
          autoStartChannels: false,
          watchFiles: false,
        });

        // 1. Safe local config detect & read-only import (source files untouched, zero secret echoed)
        const fakeLocalDir = NodePath.join(env.rootDir, "desk-local");
        NodeFS.mkdirSync(NodePath.join(fakeLocalDir, "qq-official"), { recursive: true });
        const credPath = NodePath.join(fakeLocalDir, "qq-official.credentials.json");
        const credContent = JSON.stringify({ appId: "1906342119", clientSecret: qqSecret });
        NodeFS.writeFileSync(credPath, credContent, "utf8");
        NodeFS.writeFileSync(
          NodePath.join(fakeLocalDir, "qq-official", "access.json"),
          JSON.stringify({
            appId: "1906342119",
            privateAdmin: "USER_OPENID_001",
            groups: {
              GROUP_OPENID_001: ["USER_OPENID_001"],
            },
          }),
          "utf8",
        );

        const detected = yield* cp.officialChannels.qqOfficial.detectLocalConfig({
          customDir: fakeLocalDir,
        });
        expect(detected.found).toBe(true);
        expect(detected.appId).toBe("1906342119");
        expect(detected.hasClientSecret).toBe(true);
        expect(detected.boundUserCount).toBe(1);
        expect(detected.boundGroupCount).toBe(1);
        expect(detected.conflictAdvice).toContain("DeskCourier --qq-official");
        expect(detected.conflictWarning).toBeUndefined();
        expect(JSON.stringify(detected)).not.toContain(qqSecret);

        const imported = yield* cp.officialChannels.qqOfficial.importLocalConfig({
          customDir: fakeLocalDir,
        });
        expect(imported.imported).toBe(true);
        expect(imported.conflictAdvice).toContain("DeskCourier --qq-official");
        expect(imported.conflictWarning).toBeUndefined();
        expect(JSON.stringify(imported)).not.toContain(qqSecret);
        expect(NodeFS.readFileSync(credPath, "utf8")).toBe(credContent);
        const pluginsYamlText = NodeFS.readFileSync(env.pluginConfigPath, "utf8");
        expect(pluginsYamlText).toContain("1906342119");
        expect(pluginsYamlText).not.toContain(qqSecret);

        // Oversized (>64KiB) local config is rejected safely.
        const bigDir = NodePath.join(env.rootDir, "big-local");
        NodeFS.mkdirSync(bigDir, { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(bigDir, "qq-official.credentials.json"),
          "x".repeat(70 * 1024),
          "utf8",
        );
        const bigDetect = yield* Effect.exit(
          cp.officialChannels.qqOfficial.detectLocalConfig({ customDir: bigDir }),
        );
        expect(Exit.isFailure(bigDetect)).toBe(true);

        // 2. Enable QQ Official + connect mock Gateway WS + hardened pairing + passive C2C reply
        yield* botRegistry.install(cp, QQ_OFFICIAL_PLUGIN_ID);
        yield* cp.setPluginEnabled({
          pluginId: QQ_OFFICIAL_PLUGIN_ID,
          enabled: true,
          actor: HOST_ACTOR,
        });
        yield* cp.officialChannels.qqOfficial.connect();
        const ws = yield* Effect.promise(() => socketHub.waitForSocket(0));
        ws.emitOpen();
        const identifyPromise = ws.waitForSent(
          (frame) => typeof frame === "string" && frame.includes('"op":2'),
        );
        ws.emitMessage(JSON.stringify({ op: 10, d: { heartbeat_interval: 45_000 } }));
        expect(yield* Effect.promise(() => identifyPromise)).toBeDefined();
        const readyEventFiber = yield* cp.subscribeEvents().pipe(
          Stream.filter((ev) => {
            const p = ev.payload as { readonly kind?: unknown; readonly activityKind?: unknown };
            return p.kind === "channel-event" && p.activityKind === "gateway-ready";
          }),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        ws.emitMessage(JSON.stringify({ op: 0, s: 1, t: "READY", d: { session_id: "sess-1" } }));
        yield* Fiber.join(readyEventFiber);
        expect((yield* cp.officialChannels.qqOfficial.getStatus()).connectionState).toBe(
          "connected",
        );

        // Pairing code: 5 failed attempts auto-invalidate and trigger per-sender rate-limit, never dispatching to thread!
        const badPairing = yield* cp.officialChannels.qqOfficial.startPairing("private");
        for (let i = 0; i < 5; i += 1) {
          const wrongRes = yield* cp.officialChannels.qqOfficial.simulateInbound({
            chatType: "private",
            userId: "ATTACKER_USER_888",
            text: "绑定 deadbeefcafe",
          });
          expect(wrongRes.accepted).toBe(false);
        }
        // Now even the previously issued code is invalidated after 5 failures (even for a clean sender).
        const afterInvalidate = yield* cp.officialChannels.qqOfficial.simulateInbound({
          chatType: "private",
          userId: "CLEAN_CHECK_USER",
          text: badPairing.command,
        });
        expect(afterInvalidate.accepted).toBe(false);

        // Fresh pairing code binds NEW_USER_999 without disconnecting active WS; status MUST NOT leak pairing command!
        const goodPairing = yield* cp.officialChannels.qqOfficial.startPairing("private");
        const statusDuringPairing = yield* cp.officialChannels.qqOfficial.getStatus();
        expect(statusDuringPairing.activePairing?.active).toBe(true);
        expect(JSON.stringify(statusDuringPairing)).not.toContain(goodPairing.command);
        const bindRes = yield* cp.officialChannels.qqOfficial.simulateInbound({
          chatType: "private",
          userId: "NEW_USER_999",
          text: goodPairing.command,
        });
        expect(bindRes.accepted).toBe(true);
        expect((yield* cp.officialChannels.qqOfficial.getStatus()).allowedUserIds).toContain(
          "NEW_USER_999",
        );
        expect((yield* cp.officialChannels.qqOfficial.getStatus()).connectionState).toBe(
          "connected",
        );

        // Live C2C event over WS sends passive reply with msg_id anchor.
        const c2cReplyPromise = waitForCall((c) =>
          c.url.includes("/v2/users/NEW_USER_999/messages"),
        );
        ws.emitMessage(
          JSON.stringify({
            op: 0,
            s: 2,
            t: "C2C_MESSAGE_CREATE",
            d: {
              id: "qq-msg-anchor-1",
              content: "/status",
              author: { user_openid: "NEW_USER_999" },
            },
          }),
        );
        const c2cReplyCall = yield* Effect.promise(() => c2cReplyPromise);
        expect(c2cReplyCall.bodyText).toContain("qq-msg-anchor-1");

        // 3. Ed25519 Webhook: 503 in websocket mode; anti-oracle op=13 check in webhook mode.
        const routerHandler = HttpRouter.toWebHandler(
          makePluginWebhookRoutes({ testRemoteAddress: "203.0.113.10" }).pipe(
            Layer.provide(Layer.succeed(PluginControlPlane, cp)),
          ),
        );
        try {
          const wsModeWebhook = yield* Effect.promise(() =>
            routerHandler.handler(
              new Request("https://bot.example/api/plugins/builtin.channel-qq-official/webhook", {
                method: "POST",
                body: JSON.stringify({
                  op: 13,
                  d: { plain_token: "abc12345", event_ts: "1700000000" },
                }),
              }),
            ),
          );
          expect(wsModeWebhook.status).toBe(503);

          yield* cp.patchPluginConfig({
            pluginId: QQ_OFFICIAL_PLUGIN_ID,
            patch: { transportMode: "webhook" },
            actor: HOST_ACTOR,
          });
          const nowSec = String(Math.floor((yield* Clock.currentTimeMillis) / 1000));

          // Anti-signing-oracle: rejects JSON/arbitrary plain_token!
          const oracleAttempt = yield* Effect.promise(() =>
            routerHandler.handler(
              new Request("https://bot.example/api/plugins/builtin.channel-qq-official/webhook", {
                method: "POST",
                body: JSON.stringify({
                  op: 13,
                  d: { plain_token: '{"forged":"event"}', event_ts: nowSec },
                }),
              }),
            ),
          );
          expect(oracleAttempt.status).toBe(400);

          // Valid op=13 challenge returns valid Ed25519 signature.
          const challengeToken = "ValidChallengeToken123";
          const validChallenge = yield* Effect.promise(() =>
            routerHandler.handler(
              new Request("https://bot.example/api/plugins/builtin.channel-qq-official/webhook", {
                method: "POST",
                body: JSON.stringify({
                  op: 13,
                  d: { plain_token: challengeToken, event_ts: nowSec },
                }),
              }),
            ),
          );
          expect(validChallenge.status).toBe(200);
          expect(validChallenge.headers.get("x-content-type-options")).toBe("nosniff");
          const challengeJson = (yield* Effect.promise(() => validChallenge.json())) as {
            readonly plain_token: string;
            readonly signature: string;
          };
          expect(challengeJson.plain_token).toBe(challengeToken);
          const { publicKey } = deriveQqEd25519Key(qqSecret);
          const sigOk = NodeCrypto.verify(
            null,
            Buffer.from(`${nowSec}${challengeToken}`, "utf8"),
            publicKey,
            Buffer.from(challengeJson.signature, "hex"),
          );
          expect(sigOk).toBe(true);

          // Forged event signature -> 403.
          const forgedEvent = yield* Effect.promise(() =>
            routerHandler.handler(
              new Request("https://bot.example/api/plugins/builtin.channel-qq-official/webhook", {
                method: "POST",
                headers: {
                  "X-Signature-Timestamp": nowSec,
                  "X-Signature-Ed25519": "0".repeat(128),
                },
                body: JSON.stringify({ op: 0, t: "C2C_MESSAGE_CREATE", d: {} }),
              }),
            ),
          );
          expect(forgedEvent.status).toBe(403);
        } finally {
          yield* Effect.promise(() => routerHandler.dispose());
        }
      }),
  );

  it.live(
    "Feishu, DingTalk, Telegram, and WeCom enforce official protocol verification, SSRF/host pinning, and Decision Gate security",
    () =>
      Effect.gen(function* () {
        const env = makeTempEnv();
        const { store: secretStore } = makeInMemorySecretStore();
        const socketHub = makeMockSocketHub();
        const tgToken = "123456789:AAFakeTelegramBotTokenSecretValueXYZ";
        const wecomAesKey = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG";
        const wecomToken = "WeComCallbackToken99";

        let tgPolls = 0;
        let tgGateAllowedId = "";
        let tgGateUnauthId = "";
        const { fetchImpl, calls, waitForCall } = makeMockFetch((req) => {
          // Feishu mocks
          if (req.url === "https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal") {
            return jsonHttpResponse({ code: 0, tenant_access_token: "fs-tok-1", expire: 7200 });
          }
          if (req.url === "https://open.feishu.cn/open-apis/bot/v3/info") {
            return jsonHttpResponse({ code: 0, bot: { open_id: "ou_bot_1" } });
          }
          if (req.url === "https://open.feishu.cn/callback/ws/endpoint") {
            return jsonHttpResponse({
              code: 0,
              data: { URL: "wss://msg-frontier.feishu.cn/ws/v2?service_id=1" },
            });
          }
          if (req.url.startsWith("https://open.feishu.cn/open-apis/im/v1/messages")) {
            return jsonHttpResponse({ code: 0, data: { message_id: "om_out_1" } });
          }

          // DingTalk mocks
          if (req.url === "https://api.dingtalk.com/v1.0/oauth2/accessToken") {
            return jsonHttpResponse({ accessToken: "dt-tok-1", expireIn: 7200 });
          }
          if (req.url === "https://api.dingtalk.com/v1.0/gateway/connections/open") {
            return jsonHttpResponse({
              endpoint: "wss://wss-open-connection.dingtalk.com/connect",
              ticket: "SUPER_SECRET_DT_TICKET_12345",
            });
          }
          if (req.url.startsWith("https://oapi.dingtalk.com/robot/sendBySession")) {
            return jsonHttpResponse({ errcode: 0, errmsg: "ok" });
          }

          // Telegram mocks
          if (req.url.includes(`/bot${tgToken}/getMe`)) {
            return jsonHttpResponse({
              ok: true,
              result: { id: 123456789, username: "cobyte_bot" },
            });
          }
          if (req.url.includes(`/bot${tgToken}/getUpdates`)) {
            tgPolls += 1;
            if (tgPolls === 1) {
              return jsonHttpResponse({
                ok: true,
                result: [
                  {
                    update_id: 1001,
                    message: {
                      message_id: 10,
                      from: { id: 777001 },
                      chat: { id: 777001, type: "private" },
                      text: "/status",
                    },
                  },
                  {
                    update_id: 1002,
                    callback_query: {
                      id: "cbq-allowed",
                      from: { id: 777001 },
                      data: `bdgate:approve:${tgGateAllowedId}`,
                      message: {
                        message_id: 12,
                        chat: { id: 777001, type: "private" },
                      },
                    },
                  },
                  {
                    update_id: 1003,
                    callback_query: {
                      id: "cbq-unauth",
                      from: { id: 999999 },
                      data: `bdgate:approve:${tgGateUnauthId}`,
                      message: {
                        message_id: 13,
                        chat: { id: -100123456, type: "supergroup" },
                      },
                    },
                  },
                  {
                    update_id: 1004,
                    callback_query: {
                      id: "cbq-no-chat",
                      from: { id: 777001 },
                      data: `bdgate:approve:${tgGateUnauthId}`,
                    },
                  },
                ],
              });
            }
            return jsonHttpResponse({ ok: true, result: [] });
          }
          if (
            req.url.includes(`/bot${tgToken}/sendMessage`) ||
            req.url.includes(`/bot${tgToken}/answerCallbackQuery`)
          ) {
            return jsonHttpResponse({ ok: true, result: { message_id: 11 } });
          }

          // WeCom mocks
          if (req.url.startsWith("https://qyapi.weixin.qq.com/cgi-bin/gettoken")) {
            return jsonHttpResponse({ errcode: 0, access_token: "wc-tok-1", expires_in: 7200 });
          }
          if (req.url.startsWith("https://qyapi.weixin.qq.com/cgi-bin/message/send")) {
            return jsonHttpResponse({ errcode: 0, errmsg: "ok" });
          }

          return jsonHttpResponse({ error: `unexpected ${req.url}` }, 404);
        });

        const kernel = yield* PluginKernel.makePluginKernel();
        const cp = yield* makePluginControlPlane({
          kernel,
          ...env,
          secretStore,
          fetchImpl,
          webSocketFactory: socketHub.webSocketFactory,
          autoStartChannels: false,
          watchFiles: false,
        });

        yield* cp.patchPluginConfig({
          pluginId: FEISHU_PLUGIN_ID,
          patch: { appId: "cli_test_app", allowedUserIds: ["ou_user_1"] },
          actor: HOST_ACTOR,
        });
        yield* cp.officialChannels.feishu.setSecrets({ appSecret: "feishu-secret-abc" });
        yield* botRegistry.install(cp, FEISHU_PLUGIN_ID);
        yield* cp.setPluginEnabled({
          pluginId: FEISHU_PLUGIN_ID,
          enabled: true,
          actor: HOST_ACTOR,
        });
        const feishuSockIdx = socketHub.sockets.length;
        yield* cp.officialChannels.feishu.connect();
        const feishuWs = yield* Effect.promise(() => socketHub.waitForSocket(feishuSockIdx));
        feishuWs.emitOpen();
        const pingFrame = encodePbbp2Frame({
          seqId: 1n,
          logId: 1n,
          service: 1,
          method: 0,
          headers: [{ key: "type", value: "ping" }],
        });
        const feishuAckPromise = feishuWs.waitForSent((frame) => {
          if (!(frame instanceof Uint8Array)) return false;
          const decoded = decodePbbp2Frame(frame);
          return Boolean(
            decoded?.payload && new TextDecoder().decode(decoded.payload).includes('"code":200'),
          );
        });
        const feishuReplyPromise = waitForCall((c) =>
          c.url.includes("open.feishu.cn/open-apis/im/v1/messages"),
        );
        feishuWs.emitMessage(pingFrame);
        const eventFrame = encodePbbp2Frame({
          seqId: 2n,
          logId: 2n,
          service: 1,
          method: 1,
          headers: [{ key: "type", value: "event" }],
          payload: new TextEncoder().encode(
            JSON.stringify({
              header: { event_id: "evt-fs-1", event_type: "im.message.receive_v1" },
              event: {
                sender: { sender_id: { open_id: "ou_user_1" } },
                message: {
                  message_id: "om_in_1",
                  chat_id: "oc_priv_1",
                  chat_type: "p2p",
                  message_type: "text",
                  content: JSON.stringify({ text: "/status" }),
                },
              },
            }),
          ),
        });
        feishuWs.emitMessage(eventFrame);
        const ackFrame = yield* Effect.promise(() => feishuAckPromise);
        expect(ackFrame).toBeDefined();
        expect(yield* Effect.promise(() => feishuReplyPromise)).toBeDefined();
        const transport = "official.transport-feishu";
        yield* cp.setPluginEnabled({ pluginId: transport, enabled: false, actor: HOST_ACTOR });
        expect(feishuWs.readyState).toBe(3);
        expect(yield* cp.isPluginEnabled(FEISHU_PLUGIN_ID)).toBe(false);
        expect((yield* cp.officialChannels.feishu.getStatus()).secretConfigured).toBe(true);
        yield* cp.setPluginEnabled({ pluginId: transport, enabled: true, actor: HOST_ACTOR });
        expect(yield* cp.isPluginEnabled(FEISHU_PLUGIN_ID)).toBe(true);

        // Feishu Webhook MUST fail closed (503) without verificationToken, 403 on wrong token, 200 on valid challenge.
        yield* cp.patchPluginConfig({
          pluginId: FEISHU_PLUGIN_ID,
          patch: { transportMode: "webhook" },
          actor: HOST_ACTOR,
        });
        const routerHandler = HttpRouter.toWebHandler(
          makePluginWebhookRoutes({ testRemoteAddress: "203.0.113.11" }).pipe(
            Layer.provide(Layer.succeed(PluginControlPlane, cp)),
          ),
        );
        try {
          const fsNoVerify = yield* Effect.promise(() =>
            routerHandler.handler(
              new Request("https://bot.example/api/plugins/builtin.channel-feishu/webhook", {
                method: "POST",
                body: JSON.stringify({ type: "url_verification", challenge: "chal-1", token: "x" }),
              }),
            ),
          );
          expect(fsNoVerify.status).toBe(503);

          yield* cp.officialChannels.feishu.setSecrets({ verificationToken: "fs-verify-tok" });
          const fsWrongTok = yield* Effect.promise(() =>
            routerHandler.handler(
              new Request("https://bot.example/api/plugins/builtin.channel-feishu/webhook", {
                method: "POST",
                body: JSON.stringify({
                  type: "url_verification",
                  challenge: "chal-1",
                  token: "bad",
                }),
              }),
            ),
          );
          expect(fsWrongTok.status).toBe(403);

          const fsChallengeOk = yield* Effect.promise(() =>
            routerHandler.handler(
              new Request("https://bot.example/api/plugins/builtin.channel-feishu/webhook", {
                method: "POST",
                body: JSON.stringify({
                  type: "url_verification",
                  challenge: "chal-1",
                  token: "fs-verify-tok",
                }),
              }),
            ),
          );
          expect(fsChallengeOk.status).toBe(200);
          expect(yield* Effect.promise(() => fsChallengeOk.json())).toEqual({
            challenge: "chal-1",
          });

          // Once encryptKey is configured, Feishu MUST reject plaintext downgrade (403) and expired timestamp (409).
          yield* cp.officialChannels.feishu.setSecrets({ encryptKey: "feishu-enc-key-test" });
          const fsDowngrade = yield* Effect.promise(() =>
            routerHandler.handler(
              new Request("https://bot.example/api/plugins/builtin.channel-feishu/webhook", {
                method: "POST",
                body: JSON.stringify({
                  type: "url_verification",
                  challenge: "chal-downgrade",
                  token: "fs-verify-tok",
                }),
              }),
            ),
          );
          expect(fsDowngrade.status).toBe(403);

          const fsStaleTs = yield* Effect.promise(() =>
            routerHandler.handler(
              new Request("https://bot.example/api/plugins/builtin.channel-feishu/webhook", {
                method: "POST",
                headers: {
                  "X-Lark-Request-Timestamp": "1000000000",
                  "X-Lark-Request-Nonce": "n-old",
                  "X-Lark-Signature": "0".repeat(64),
                },
                body: JSON.stringify({ encrypt: "dummy-cipher" }),
              }),
            ),
          );
          expect(fsStaleTs.status).toBe(409);

          // Spoofing X-Forwarded-For MUST NOT bypass rateLimitPerMin!
          yield* cp.patchPluginConfig({
            pluginId: FEISHU_PLUGIN_ID,
            patch: { rateLimitPerMin: 2 },
            actor: HOST_ACTOR,
          });
          const fsRateLimited = yield* Effect.promise(() =>
            routerHandler.handler(
              new Request("https://bot.example/api/plugins/builtin.channel-feishu/webhook", {
                method: "POST",
                headers: { "X-Forwarded-For": "198.51.100.99" },
                body: JSON.stringify({ encrypt: "dummy" }),
              }),
            ),
          );
          expect(fsRateLimited.status).toBe(429);

          yield* cp.patchPluginConfig({
            pluginId: DINGTALK_PLUGIN_ID,
            patch: { clientId: "ding_app_1", allowedUserIds: ["dt_user_1"] },
            actor: HOST_ACTOR,
          });
          yield* cp.officialChannels.dingtalk.setSecrets({ clientSecret: "dt-secret-1" });
          yield* botRegistry.install(cp, DINGTALK_PLUGIN_ID);
          yield* cp.setPluginEnabled({
            pluginId: DINGTALK_PLUGIN_ID,
            enabled: true,
            actor: HOST_ACTOR,
          });
          const dtSockIdx = socketHub.sockets.length;
          yield* cp.officialChannels.dingtalk.connect();
          const dtWs = yield* Effect.promise(() => socketHub.waitForSocket(dtSockIdx));
          dtWs.emitOpen();
          dtWs.emitMessage(
            JSON.stringify({
              type: "SYSTEM",
              headers: { messageId: "sys-1", topic: "ping" },
              data: JSON.stringify({ opaque: "opaque-1" }),
            }),
          );
          const dtSessionPromise = waitForCall((c) =>
            c.url.startsWith("https://oapi.dingtalk.com/robot/sendBySession"),
          );
          // Valid official sessionWebhook -> receives reply WITHOUT x-acs-dingtalk-access-token!
          dtWs.emitMessage(
            JSON.stringify({
              type: "CALLBACK",
              headers: { messageId: "cb-1", topic: "/v1.0/im/bot/messages/get" },
              data: JSON.stringify({
                msgId: "dt-msg-1",
                conversationType: "1",
                senderStaffId: "dt_user_1",
                text: { content: "/status" },
                sessionWebhook: "https://oapi.dingtalk.com/robot/sendBySession?session=abc",
              }),
            }),
          );
          const dtSsrfAckPromise = dtWs.waitForSent(
            (frame) => typeof frame === "string" && frame.includes("cb-ssrf"),
          );
          // SSRF attempt via non-DingTalk sessionWebhook -> MUST NOT fetch evil.example!
          dtWs.emitMessage(
            JSON.stringify({
              type: "CALLBACK",
              headers: { messageId: "cb-ssrf", topic: "/v1.0/im/bot/messages/get" },
              data: JSON.stringify({
                msgId: "dt-msg-ssrf",
                conversationType: "1",
                senderStaffId: "dt_user_1",
                text: { content: "/status" },
                sessionWebhook: "https://evil.example/robot/sendBySession?session=pwn",
              }),
            }),
          );
          const dtSessionCall = yield* Effect.promise(() => dtSessionPromise);
          yield* Effect.promise(() => dtSsrfAckPromise);
          expect(dtSessionCall.headers["x-acs-dingtalk-access-token"]).toBeUndefined();
          expect(calls.some((c) => c.url.includes("evil.example"))).toBe(false);
          // Stream ticket query string MUST NOT leak into Egress audit logs!
          expect(JSON.stringify(kernel.egress.getEvents())).not.toContain(
            "SUPER_SECRET_DT_TICKET_12345",
          );
          yield* cp.officialChannels.dingtalk.disconnect();

          const tgGateAllowed = yield* cp.botsCore.openGate({
            botId: "default",
            title: "Approve via Telegram",
            summary: "Confirm Telegram inline callback",
            createdBy: "test",
          });
          const tgGateUnauth = yield* cp.botsCore.openGate({
            botId: "default",
            title: "Blocked unauthorized callback",
            summary: "Must reject non-allowlisted user",
            createdBy: "test",
          });
          tgGateAllowedId = tgGateAllowed.gateId;
          tgGateUnauthId = tgGateUnauth.gateId;

          yield* cp.patchPluginConfig({
            pluginId: TELEGRAM_PLUGIN_ID,
            patch: {
              allowedUserIds: ["777001"],
              allowedGroupIds: ["-100123456"],
              pollingIntervalSec: 1,
            },
            actor: HOST_ACTOR,
          });
          yield* cp.officialChannels.telegram.setSecrets({ botToken: tgToken });
          yield* botRegistry.install(cp, TELEGRAM_PLUGIN_ID);
          yield* cp.setPluginEnabled({
            pluginId: TELEGRAM_PLUGIN_ID,
            enabled: true,
            actor: HOST_ACTOR,
          });
          const tgTest = yield* cp.officialChannels.telegram.testConnection();
          expect(tgTest.ok).toBe(true);
          expect(tgTest.botUsername).toBe("cobyte_bot");

          const tgSendPromise = waitForCall((c) => c.url.includes("/sendMessage"));
          const tgCbNoChatPromise = waitForCall(
            (c) => c.url.includes("/answerCallbackQuery") && c.bodyText.includes("cbq-no-chat"),
          );
          yield* cp.officialChannels.telegram.connect();
          yield* Effect.promise(() => tgSendPromise);
          yield* Effect.promise(() => tgCbNoChatPromise);
          expect(
            cp.botsCore.listGates().find((g) => g.gateId === tgGateAllowed.gateId)?.status,
          ).toBe("approved");
          expect(
            cp.botsCore.listGates().find((g) => g.gateId === tgGateUnauth.gateId)?.status,
          ).toBe("pending");
          expect(JSON.stringify(kernel.egress.getEvents())).not.toContain(tgToken);
          const tgStatus = yield* cp.officialChannels.telegram.getStatus();
          expect(JSON.stringify(tgStatus)).not.toContain(tgToken);
          yield* cp.officialChannels.telegram.disconnect();

          yield* cp.patchPluginConfig({
            pluginId: WECOM_PLUGIN_ID,
            patch: { corpId: "ww_corp_1", agentId: "1000002", allowedUserIds: ["alice"] },
            actor: HOST_ACTOR,
          });
          yield* cp.officialChannels.wecom.setSecrets({
            corpSecret: "wecom-corp-secret-xyz",
            callbackToken: wecomToken,
            encodingAesKey: wecomAesKey,
          });
          yield* botRegistry.install(cp, WECOM_PLUGIN_ID);
          yield* cp.setPluginEnabled({
            pluginId: WECOM_PLUGIN_ID,
            enabled: true,
            actor: HOST_ACTOR,
          });
          const nowSec = String(Math.floor((yield* Clock.currentTimeMillis) / 1000));
          const nonce = "nonce123";
          const echoEnc = encryptWeComMessage({
            encodingAesKey: wecomAesKey,
            corpId: "ww_corp_1",
            plaintext: "hello-wecom-echo",
          });
          const echoSig = computeWeComSig(wecomToken, nowSec, nonce, echoEnc);
          const wecomGet = yield* Effect.promise(() =>
            routerHandler.handler(
              new Request(
                `https://bot.example/api/plugins/builtin.channel-wecom/webhook?msg_signature=${encodeURIComponent(echoSig)}&timestamp=${nowSec}&nonce=${nonce}&echostr=${encodeURIComponent(echoEnc)}`,
                { method: "GET" },
              ),
            ),
          );
          expect(wecomGet.status).toBe(200);
          expect(wecomGet.headers.get("content-type")).toContain("text/plain");
          expect(wecomGet.headers.get("x-content-type-options")).toBe("nosniff");
          expect(yield* Effect.promise(() => wecomGet.text())).toBe("hello-wecom-echo");

          // Valid encrypted POST XML -> decrypts, routes /status, sends WeCom reply; bad sig / wrong corpId / bad padding -> uniform 403.
          const xmlPlain =
            "<xml><ToUserName><![CDATA[ww_corp_1]]></ToUserName><FromUserName><![CDATA[alice]]></FromUserName><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[/status]]></Content><MsgId>9001</MsgId></xml>";
          const xmlEnc = encryptWeComMessage({
            encodingAesKey: wecomAesKey,
            corpId: "ww_corp_1",
            plaintext: xmlPlain,
          });
          const xmlSig = computeWeComSig(wecomToken, nowSec, nonce, xmlEnc);
          const wecomSendPromise = waitForCall((c) =>
            c.url.includes("qyapi.weixin.qq.com/cgi-bin/message/send"),
          );
          const wecomPostOk = yield* Effect.promise(() =>
            routerHandler.handler(
              new Request(
                `https://bot.example/api/plugins/builtin.channel-wecom/webhook?msg_signature=${encodeURIComponent(xmlSig)}&timestamp=${nowSec}&nonce=${nonce}`,
                {
                  method: "POST",
                  body: `<xml><Encrypt><![CDATA[${xmlEnc}]]></Encrypt></xml>`,
                },
              ),
            ),
          );
          expect(wecomPostOk.status).toBe(200);
          expect(yield* Effect.promise(() => wecomSendPromise)).toBeDefined();
          expect(JSON.stringify(kernel.egress.getEvents())).not.toContain("wecom-corp-secret-xyz");

          // Wrong CorpID inside encrypted payload -> 403!
          const wrongCorpEnc = encryptWeComMessage({
            encodingAesKey: wecomAesKey,
            corpId: "ww_other_corp",
            plaintext: xmlPlain,
          });
          const wrongCorpSig = computeWeComSig(wecomToken, nowSec, "n2", wrongCorpEnc);
          const wecomWrongCorp = yield* Effect.promise(() =>
            routerHandler.handler(
              new Request(
                `https://bot.example/api/plugins/builtin.channel-wecom/webhook?msg_signature=${encodeURIComponent(wrongCorpSig)}&timestamp=${nowSec}&nonce=n2`,
                {
                  method: "POST",
                  body: `<xml><Encrypt><![CDATA[${wrongCorpEnc}]]></Encrypt></xml>`,
                },
              ),
            ),
          );
          expect(wecomWrongCorp.status).toBe(403);

          // Invalid padding -> uniform 403!
          const badPadEnc = encryptWeComMessage({
            encodingAesKey: wecomAesKey,
            corpId: "ww_corp_1",
            plaintext: xmlPlain,
            badPadding: true,
          });
          const badPadSig = computeWeComSig(wecomToken, nowSec, "n3", badPadEnc);
          const wecomBadPad = yield* Effect.promise(() =>
            routerHandler.handler(
              new Request(
                `https://bot.example/api/plugins/builtin.channel-wecom/webhook?msg_signature=${encodeURIComponent(badPadSig)}&timestamp=${nowSec}&nonce=n3`,
                {
                  method: "POST",
                  body: `<xml><Encrypt><![CDATA[${badPadEnc}]]></Encrypt></xml>`,
                },
              ),
            ),
          );
          expect(wecomBadPad.status).toBe(403);
          yield* cp.uninstallPlugin({ pluginId: "official.transport-wecom", actor: HOST_ACTOR });
          expect(yield* cp.isPluginEnabled(WECOM_PLUGIN_ID)).toBe(false);
          const removedWebhook = yield* Effect.promise(() =>
            routerHandler.handler(
              new Request("https://bot.example/api/plugins/builtin.channel-wecom/webhook", {
                method: "POST",
                body: "<xml/>",
              }),
            ),
          );
          expect(removedWebhook.status).toBe(503);
          yield* botRegistry.install(cp, WECOM_PLUGIN_ID);
          expect(yield* cp.isPluginEnabled(WECOM_PLUGIN_ID)).toBe(true);
        } finally {
          yield* Effect.promise(() => routerHandler.dispose());
        }
      }),
  );

  it.live(
    "QQ Official local config detection distinguishes conflictAdvice vs conflictWarning, resolves file/parent customDir inputs, and auto-detects via workspaceRoots",
    () =>
      Effect.gen(function* () {
        const env = makeTempEnv();
        const { store: secretStore } = makeInMemorySecretStore();
        const kernel = yield* PluginKernel.makePluginKernel();
        const cp = yield* makePluginControlPlane({
          kernel,
          ...env,
          secretStore,
          autoStartChannels: false,
          watchFiles: false,
        });

        // Build sibling workspace layout: <root>/projects/my-app and <root>/projects/DeskCourier/.local
        const projectsParent = NodePath.join(env.rootDir, "projects");
        const wsRoot = NodePath.join(projectsParent, "my-app");
        const deskCourierDir = NodePath.join(projectsParent, "DeskCourier");
        const deskLocalDir = NodePath.join(deskCourierDir, ".local");
        NodeFS.mkdirSync(wsRoot, { recursive: true });
        NodeFS.mkdirSync(NodePath.join(deskLocalDir, "qq-official"), { recursive: true });
        const credFile = NodePath.join(deskLocalDir, "qq-official.credentials.json");
        const accessFile = NodePath.join(deskLocalDir, "qq-official", "access.json");
        NodeFS.writeFileSync(
          credFile,
          JSON.stringify({ appId: "1906342222", clientSecret: "qq-secret-ws-auto-999999" }),
          "utf8",
        );
        NodeFS.writeFileSync(
          accessFile,
          JSON.stringify({
            appId: "1906342222",
            privateAdmin: "ADMIN_OPENID_1",
            groups: { GRP_OPENID_1: ["ADMIN_OPENID_1"] },
          }),
          "utf8",
        );

        const qqService = yield* makeQqOfficialChannelService({
          kernel,
          botsCore: cp.botsCore,
          secretStore,
          getThreadBridge: () => undefined,
          hasControlPlaneApproval: () => Effect.succeed(false),
          emitEvent: () => Effect.void,
          autoStartChannels: false,
          getWorkspaceRoots: () => Effect.succeed([wsRoot]),
        });

        // 1. Not found omits both conflictAdvice and conflictWarning.
        const emptyDir = NodePath.join(env.rootDir, "empty-dir");
        NodeFS.mkdirSync(emptyDir, { recursive: true });
        const notFound = yield* qqService.detectLocalConfig({ customDir: emptyDir });
        expect(notFound.found).toBe(false);
        expect(notFound.conflictAdvice).toBeUndefined();
        expect(notFound.conflictWarning).toBeUndefined();

        // 2. customDir pointing to qq-official.credentials.json (including surrounding quotes).
        const fromCredFile = yield* qqService.detectLocalConfig({
          customDir: `  "${credFile}"  `,
        });
        expect(fromCredFile.found).toBe(true);
        expect(fromCredFile.appId).toBe("1906342222");
        expect(fromCredFile.sourcePath).toBe(NodeFS.realpathSync(deskLocalDir));
        expect(fromCredFile.conflictAdvice).toContain("DeskCourier --qq-official");
        expect(fromCredFile.conflictWarning).toBeUndefined();

        // 3. customDir pointing to qq-official/access.json resolves to .local.
        const fromAccessFile = yield* qqService.detectLocalConfig({ customDir: accessFile });
        expect(fromAccessFile.found).toBe(true);
        expect(fromAccessFile.appId).toBe("1906342222");
        expect(fromAccessFile.sourcePath).toBe(NodeFS.realpathSync(deskLocalDir));

        // 4. customDir pointing to parent DeskCourier folder resolves nested .local.
        const fromParentDir = yield* qqService.detectLocalConfig({ customDir: deskCourierDir });
        expect(fromParentDir.found).toBe(true);
        expect(fromParentDir.appId).toBe("1906342222");
        expect(fromParentDir.boundUserCount).toBe(1);
        expect(fromParentDir.boundGroupCount).toBe(1);
        expect(fromParentDir.sourcePath).toBe(NodeFS.realpathSync(deskLocalDir));
        expect(fromParentDir.conflictAdvice).toContain("DeskCourier --qq-official");
        expect(fromParentDir.conflictWarning).toBeUndefined();

        // 5. Unrelated regular file is rejected with a clear error.
        const unrelatedFile = NodePath.join(deskCourierDir, "notes.txt");
        NodeFS.writeFileSync(unrelatedFile, "not-credentials", "utf8");
        const unrelatedExit = yield* Effect.exit(
          qqService.detectLocalConfig({ customDir: unrelatedFile }),
        );
        expect(Exit.isFailure(unrelatedExit)).toBe(true);

        // 6. workspaceRoots auto-detection locates <wsRoot>/../DeskCourier/.local when customDir is omitted.
        vi.stubEnv("COBYTE_QQ_LOCAL_CONFIG_DIR", "");
        vi.stubEnv("BYTEDOCK_QQ_LOCAL_CONFIG_DIR", "");
        const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(emptyDir);
        try {
          const autoDetected = yield* qqService.detectLocalConfig();
          expect(autoDetected.found).toBe(true);
          expect(autoDetected.appId).toBe("1906342222");
          expect(autoDetected.sourcePath).toBe(NodeFS.realpathSync(deskLocalDir));
          expect(autoDetected.conflictAdvice).toContain("DeskCourier --qq-official");
          expect(autoDetected.conflictWarning).toBeUndefined();
        } finally {
          cwdSpy.mockRestore();
          vi.unstubAllEnvs();
        }
      }),
  );
});
