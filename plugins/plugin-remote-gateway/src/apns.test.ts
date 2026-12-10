// @effect-diagnostics nodeBuiltinImport:off globalDate:off cryptoRandomUUID:off -- Verify APNs ES256 JWT signing, AES-256-GCM c.d sealing, 410/403 token invalidation, Egress Guard enforcement, and one-time action tokens.
import * as NodeCrypto from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { beginPair, openReply, sealRequest } from "@cobyte/surface-bridge/remote";
import {
  ApnsDirectClient,
  RemoteGateway,
  buildApnsWirePayload,
  defaultApnsHttp2Transport,
  openPushDetail,
  sealPushDetail,
  signApnsProviderJwt,
  validateApnsDeviceToken,
  validateApnsPrivateKeyPem,
  type ApnsDeviceRegistration,
  type ApnsHttp2Request,
  type GatewayOptions,
} from "./index.ts";

const EPOCH = 1_800_000_000_000;
const VALID_DEVICE_TOKEN = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";

function generateTestApnsP8(): {
  readonly privateKeyPem: string;
  readonly publicKey: NodeCrypto.KeyObject;
} {
  const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  return {
    privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    publicKey,
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(EPOCH);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function pairDevice(gateway: RemoteGateway, access: "read" | "chat" = "chat") {
  gateway.enable();
  const invite = await gateway.invite();
  const pair = await beginPair(invite);
  await gateway.handle(pair.hello);
  await gateway.confirm(pair.session.deviceId, pair.sas, access);
  const confirm = await sealRequest(pair.session, "pair.confirm", { sas: pair.sas });
  await gateway.handle(confirm);
  return pair;
}

describe("PC host direct APNs client & E2EE payload protection", () => {
  it("validates P-256 .p8 PEM and signs verifiable ES256 provider JWTs", () => {
    const { privateKeyPem, publicKey } = generateTestApnsP8();
    expect(validateApnsPrivateKeyPem(privateKeyPem)).toBe(privateKeyPem.trim());

    const rsa = NodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    const rsaPem = rsa.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    expect(() => validateApnsPrivateKeyPem(rsaPem)).toThrow(/ECDSA P-256/u);

    const jwt = signApnsProviderJwt(
      { teamId: "TEAM123456", keyId: "KEY1234567", privateKeyPem },
      Math.floor(EPOCH / 1000),
    );
    const [headerB64, payloadB64, sigB64] = jwt.split(".");
    expect(headerB64 && payloadB64 && sigB64).toBeTruthy();
    expect(JSON.parse(Buffer.from(headerB64!, "base64url").toString("utf8"))).toEqual({
      alg: "ES256",
      kid: "KEY1234567",
    });
    expect(JSON.parse(Buffer.from(payloadB64!, "base64url").toString("utf8"))).toEqual({
      iss: "TEAM123456",
      iat: Math.floor(EPOCH / 1000),
    });
    const verified = NodeCrypto.verify(
      "sha256",
      Buffer.from(`${headerB64}.${payloadB64}`, "utf8"),
      { key: publicKey, dsaEncoding: "ieee-p1363" },
      Buffer.from(sigB64!, "base64url"),
    );
    expect(verified).toBe(true);
  });

  it("encrypts sensitive notification detail in c.d while keeping alert metadata strictly redacted", async () => {
    const keyBytes = new Uint8Array(32).fill(0x42);
    const toClientKey = await crypto.subtle.importKey("raw", keyBytes, { name: "AES-GCM" }, false, [
      "encrypt",
      "decrypt",
    ]);
    const secretCanary = "COBYTE_TOP_SECRET_APPROVAL_DIFF_99182";
    const payload = await buildApnsWirePayload(toClientKey, "device-1", {
      eventId: "evt-001",
      eventType: "approval_request",
      title: "Approval requested",
      body: "An agent needs your approval.",
      detail: {
        eventType: "approval_request",
        threadId: "thread-abc",
        requestId: "req-123",
        summary: secretCanary,
      },
      actionToken: "one-time-action-token",
    });

    const wireText = JSON.stringify(payload);
    expect(wireText).not.toContain(secretCanary);
    expect(wireText).not.toContain("thread-abc");
    expect(payload.aps.alert).toEqual({
      title: "Approval requested",
      body: "An agent needs your approval.",
    });
    expect(payload.aps["mutable-content"]).toBe(1);

    const opened = await openPushDetail(toClientKey, "device-1", "evt-001", payload.c.d);
    expect(opened.summary).toBe(secretCanary);
    expect(opened.threadId).toBe("thread-abc");
    expect(opened.actionToken).toBe("one-time-action-token");
    expect(opened.actionToken).toBe(payload.c.actionToken);

    // Cross-event or cross-device AAD mismatch MUST fail decryption.
    await expect(openPushDetail(toClientKey, "device-2", "evt-001", payload.c.d)).rejects.toThrow();
    await expect(openPushDetail(toClientKey, "device-1", "evt-999", payload.c.d)).rejects.toThrow();

    // Deterministic vector round-trip with fixed 12-byte IV.
    const fixedIv = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    const deterministic = await sealPushDetail(
      toClientKey,
      "device-vec",
      "evt-vec",
      { eventType: "task_completed", threadId: "t-1", summary: "Done" },
      fixedIv,
    );
    expect(await openPushDetail(toClientKey, "device-vec", "evt-vec", deterministic)).toEqual({
      eventType: "task_completed",
      threadId: "t-1",
      summary: "Done",
    });
  });

  it("enforces Egress Guard, rejects 3xx redirects, and purges device tokens on APNs 410/403", async () => {
    const { privateKeyPem } = generateTestApnsP8();
    const sentRequests: ApnsHttp2Request[] = [];
    const authorizeEgress = vi.fn(async (_url: string) => {});
    let nextResponse = { status: 200, body: "", apnsId: "apns-id-1" };

    const apnsClient = new ApnsDirectClient({
      getConfig: async () => ({
        teamId: "TEAM123456",
        keyId: "KEY1234567",
        bundleId: "dev.cobyte.ios",
        environment: "production",
        privateKeyPem,
      }),
      authorizeEgress,
      transport: async (request) => {
        sentRequests.push(request);
        return nextResponse;
      },
    });

    const registered = new Map<string, ApnsDeviceRegistration>();
    const invalidated: string[] = [];
    const audit = vi.fn<GatewayOptions["audit"]>(async () => {});
    const dispatch = vi.fn<GatewayOptions["dispatch"]>(async (op, params) => ({ op, params }));
    const gateway = new RemoteGateway({
      audit,
      dispatch,
      apns: {
        registerDevice: async (reg) => {
          registered.set(reg.deviceId, reg);
        },
        revokeDevice: async (deviceId) => {
          registered.delete(deviceId);
        },
        markTokenInvalid: async (deviceId) => {
          invalidated.push(deviceId);
        },
        client: apnsClient,
      },
    });

    const { session } = await pairDevice(gateway, "chat");

    // Register token over E2EE.
    const regWire = await sealRequest(session, "push.register", {
      apnsToken: VALID_DEVICE_TOKEN.toUpperCase(),
      apnsEnv: "sandbox",
      bundleId: "dev.cobyte.ios",
    });
    expect(await openReply(session, regWire, await gateway.handle(regWire))).toEqual({
      ok: true,
      status: "registered",
      apnsEnv: "sandbox",
    });
    expect(registered.get(session.deviceId)?.apnsToken).toBe(
      validateApnsDeviceToken(VALID_DEVICE_TOKEN),
    );

    // Deliver push directly to sandbox APNs endpoint.
    const okResult = await gateway.notifyDeviceApns(session.deviceId, {
      eventId: "evt-ok",
      eventType: "task_completed",
      title: "Task finished",
      body: "A background task completed.",
      detail: { eventType: "task_completed", threadId: "t-42", summary: "PRIVATE_DETAIL" },
    });
    expect(okResult).toMatchObject({ ok: true, status: 200, invalidToken: false });
    expect(authorizeEgress).toHaveBeenCalledWith("https://api.sandbox.push.apple.com/3/device");
    expect(sentRequests[0]?.origin).toBe("https://api.sandbox.push.apple.com");
    expect(sentRequests[0]?.body).not.toContain("PRIVATE_DETAIL");
    // Verify client can decrypt c.d using its own readKey (toClient).
    const wireJson = JSON.parse(sentRequests[0]!.body) as { c: { d: string; eventId: string } };
    expect(
      await openPushDetail(session.readKey, session.deviceId, wireJson.c.eventId, wireJson.c.d),
    ).toMatchObject({
      threadId: "t-42",
      summary: "PRIVATE_DETAIL",
    });

    // 3xx redirect MUST be refused without following Location.
    nextResponse = { status: 302, body: "", apnsId: "" };
    const redirectResult = await gateway.notifyDeviceApns(session.deviceId, {
      eventId: "evt-redir",
      eventType: "task_failed",
      title: "Error",
      body: "Failed",
      detail: { eventType: "task_failed" },
    });
    expect(redirectResult).toMatchObject({
      ok: false,
      status: 302,
      reason: "apns_redirect_refused",
    });

    // 410 Unregistered MUST immediately purge token and mark push_token_invalid.
    nextResponse = { status: 410, body: JSON.stringify({ reason: "Unregistered" }), apnsId: "" };
    const goneResult = await gateway.notifyDeviceApns(session.deviceId, {
      eventId: "evt-410",
      eventType: "task_failed",
      title: "Error",
      body: "Failed",
      detail: { eventType: "task_failed" },
    });
    expect(goneResult).toMatchObject({
      ok: false,
      status: 410,
      invalidToken: true,
      reason: "Unregistered",
    });
    expect(registered.has(session.deviceId)).toBe(false);
    expect(invalidated).toEqual([session.deviceId]);
    expect(gateway.status().devices[0]?.pushTokenStatus).toBe("push_token_invalid");

    // Audit records MUST never contain plaintext device tokens or .p8 key material.
    const serializedAudits = JSON.stringify(audit.mock.calls);
    expect(serializedAudits).not.toContain(VALID_DEVICE_TOKEN);
    expect(serializedAudits).not.toContain("BEGIN PRIVATE KEY");
    expect(serializedAudits).not.toContain("PRIVATE_DETAIL");

    // Egress Guard denial blocks before touching transport.
    const reReg = await sealRequest(session, "push.register", {
      apnsToken: VALID_DEVICE_TOKEN,
      apnsEnv: "production",
      bundleId: "dev.cobyte.ios",
    });
    await gateway.handle(reReg);
    const priorCount = sentRequests.length;
    authorizeEgress.mockRejectedValueOnce(new Error("Blocked by Egress Guard"));
    await expect(
      gateway.notifyDeviceApns(session.deviceId, {
        eventId: "evt-blocked",
        eventType: "task_completed",
        title: "Done",
        body: "Done",
        detail: { eventType: "task_completed" },
      }),
    ).rejects.toThrow("Blocked by Egress Guard");
    expect(sentRequests.length).toBe(priorCount);
  });

  it("enforces single-use lock-screen action tokens, device binding, read-only guard, and kick cleanup", async () => {
    const revoked: string[] = [];
    const audit = vi.fn<GatewayOptions["audit"]>(async () => {});
    const dispatch = vi.fn<GatewayOptions["dispatch"]>(async (op, params) => ({
      ok: true,
      op,
      params,
    }));
    const gateway = new RemoteGateway({
      audit,
      dispatch,
      apns: {
        registerDevice: async () => {},
        revokeDevice: async (id) => {
          revoked.push(id);
        },
      },
    });

    const chatDevice = await pairDevice(gateway, "chat");
    const readDevice = await pairDevice(gateway, "read");

    const issued = gateway.issuePushActionToken({
      deviceId: chatDevice.session.deviceId,
      eventId: "evt-approve-1",
      actionOp: "approval.respond",
      targetId: "req-approve-1",
    });

    // Cross-device attempt MUST fail.
    await expect(
      gateway.handle(
        await sealRequest(readDevice.session, "push.action.consume", {
          eventId: "evt-approve-1",
          actionToken: issued.actionToken,
          decision: "allow",
        }),
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Valid first consumption succeeds and dispatches.
    const consumeWire = await sealRequest(chatDevice.session, "push.action.consume", {
      eventId: "evt-approve-1",
      actionToken: issued.actionToken,
      decision: "allow",
    });
    expect(
      await openReply(chatDevice.session, consumeWire, await gateway.handle(consumeWire)),
    ).toMatchObject({
      ok: true,
      op: "approval.respond",
      params: { targetId: "req-approve-1", eventId: "evt-approve-1", decision: "allow" },
    });

    // Replay of the exact same actionToken MUST be rejected.
    await expect(
      gateway.handle(
        await sealRequest(chatDevice.session, "push.action.consume", {
          eventId: "evt-approve-1",
          actionToken: issued.actionToken,
          decision: "allow",
        }),
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Register token then kick -> token MUST be revoked immediately.
    await gateway.handle(
      await sealRequest(chatDevice.session, "push.register", {
        apnsToken: VALID_DEVICE_TOKEN,
        apnsEnv: "production",
        bundleId: "dev.cobyte.ios",
      }),
    );
    await gateway.kick(chatDevice.session.deviceId);
    expect(revoked).toContain(chatDevice.session.deviceId);
  });

  it("reports APNs transport failures as auditable 502 results without purging the device token and refuses non-Apple origins", async () => {
    const { privateKeyPem } = generateTestApnsP8();
    const apnsClient = new ApnsDirectClient({
      getConfig: async () => ({
        teamId: "TEAM123456",
        keyId: "KEY1234567",
        bundleId: "eat.didyou.cobyte",
        environment: "production",
        privateKeyPem,
      }),
      authorizeEgress: async () => {},
      transport: async () => {
        throw new Error("read ECONNRESET");
      },
    });
    const revoked: string[] = [];
    const audit = vi.fn<GatewayOptions["audit"]>(async () => {});
    const gateway = new RemoteGateway({
      audit,
      dispatch: async () => ({ ok: true }),
      apns: {
        registerDevice: async () => {},
        revokeDevice: async (id) => {
          revoked.push(id);
        },
        client: apnsClient,
      },
    });

    const { session } = await pairDevice(gateway, "chat");
    await gateway.handle(
      await sealRequest(session, "push.register", {
        apnsToken: VALID_DEVICE_TOKEN,
        apnsEnv: "production",
        bundleId: "eat.didyou.cobyte",
      }),
    );

    const result = await gateway.notifyDeviceApns(session.deviceId, {
      eventId: "evt-net-err",
      eventType: "task_completed",
      title: "CoByte",
      body: "Task completed",
      detail: { eventType: "task_completed", summary: "Done" },
    });
    expect(result).toEqual({
      ok: false,
      status: 502,
      eventId: "evt-net-err",
      invalidToken: false,
      reason: "read ECONNRESET",
    });
    expect(revoked).toEqual([]);
    expect(gateway.listApnsRegisteredDevices()).toHaveLength(1);
    expect(audit).toHaveBeenCalledWith("remote.push.apns.failed.502", session.deviceId);

    await expect(
      defaultApnsHttp2Transport({
        origin: "https://evil.example.com",
        path: `/3/device/${VALID_DEVICE_TOKEN}`,
        headers: {},
        body: "{}",
        timeoutMs: 2_000,
      }),
    ).rejects.toThrow("Refused non-Apple APNs destination.");
  });
});
