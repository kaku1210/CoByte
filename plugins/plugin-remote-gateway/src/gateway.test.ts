// @effect-diagnostics cryptoRandomUUID:off -- Verify actual platform cryptography and the signed wall-clock window.
import { beforeEach, afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  beginPair,
  fromBase64url,
  identityKeys,
  openReply,
  publicKey,
  sealRequest,
  verifySignedModule,
  type SignedModule,
} from "@cobyte/surface-bridge/remote";
import { RemoteGateway, type GatewayOptions } from "./index.ts";

const epoch = 1_800_000_000_000;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(epoch);
});
function host(overrides?: Partial<GatewayOptions>) {
  const audit = vi.fn<GatewayOptions["audit"]>(async () => {});
  const dispatch = vi.fn<GatewayOptions["dispatch"]>(async (op) => ({ op }));
  const gateway = new RemoteGateway({ audit, dispatch, ...overrides });
  return { gateway, audit, dispatch };
}
async function pending(gateway: RemoteGateway) {
  gateway.enable();
  const invite = await gateway.invite();
  const pair = await beginPair(invite);
  await gateway.handle(pair.hello);
  return { ...pair, invite };
}
async function paired(gateway: RemoteGateway) {
  const pair = await pending(gateway);
  const { session, sas } = pair;
  await gateway.confirm(session.deviceId, sas);
  const confirm = await sealRequest(session, "pair.confirm", { sas });
  expect(await openReply(session, confirm, await gateway.handle(confirm))).toEqual({ ok: true });
  return pair;
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("consented remote sessions", () => {
  it("requires both SAS confirmations, consumes the secret once and refuses expired invites", async () => {
    const { gateway, dispatch } = host();
    await expect(gateway.invite()).rejects.toMatchObject({ status: 403 });
    const { invite, session, hello, sas } = await pending(gateway);
    expect(JSON.stringify(hello)).not.toContain(invite.code);
    expect(sas).toMatch(/^\d{6}$/u);
    expect(gateway.status().devices[0]?.sas).toBe(sas);
    await expect(gateway.handle(hello)).rejects.toMatchObject({ status: 403 });
    await expect(
      gateway.handle(await sealRequest(session, "pair.confirm", { sas })),
    ).rejects.toMatchObject({ status: 409 });
    await expect(gateway.handle(await sealRequest(session, "hb", {}))).rejects.toMatchObject({
      status: 403,
    });
    await expect(
      gateway.confirm(session.deviceId, sas === "000000" ? "111111" : "000000"),
    ).rejects.toMatchObject({ status: 403 });
    expect(gateway.status().devices).toHaveLength(0);
    expect(dispatch).not.toHaveBeenCalled();
    const late = await gateway.invite();
    const pair = await beginPair(late);
    vi.setSystemTime(late.expiresAt);
    await expect(gateway.handle(pair.hello)).rejects.toMatchObject({ status: 403 });
  });
  it("authenticates the invite before consumption and coalesces concurrent redemption", async () => {
    const { gateway } = host();
    gateway.enable();
    const invite = await gateway.invite();
    const invalid = await beginPair({ ...invite, code: "wrong-secret" });
    await expect(gateway.handle(invalid.hello)).rejects.toMatchObject({ status: 403 });
    const pair = await beginPair(invite);
    const responses = await Promise.allSettled([
      gateway.handle(pair.hello),
      gateway.handle(pair.hello),
    ]);
    expect(responses.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  });
  it("refuses a pending pairing when the final confirmation crosses the invite deadline", async () => {
    const { gateway } = host({
      audit: async (event) => {
        if (event === "remote.device.paired") vi.setSystemTime(epoch + 60_000);
      },
    });
    const { session, sas } = await pending(gateway);
    await gateway.confirm(session.deviceId, sas);
    vi.setSystemTime(epoch + 59_999);
    const confirm = await sealRequest(session, "pair.confirm", { sas });
    await expect(gateway.handle(confirm)).rejects.toMatchObject({ status: 403 });
    expect(gateway.status().devices).toEqual([]);
  });
  it("keeps plaintext off wire and binds replies to the request; rejects stolen tokens, unsigned changes and stale or concurrent replays", async () => {
    const { gateway, audit, dispatch } = host();
    const { session } = await paired(gateway);
    await expect(crypto.subtle.exportKey("pkcs8", session.identity)).rejects.toMatchObject({
      name: "InvalidAccessException",
    });
    const proof = await sealRequest(session, "message.send", {
      commandId: crypto.randomUUID(),
      text: "COBYTE_CANARY_991",
    });
    expect(JSON.stringify(proof)).not.toContain("COBYTE_CANARY_991");
    const other = await identityKeys();
    const stolen = await sealRequest(
      { ...session, identity: other.privateKey },
      "message.send",
      {},
    );
    await expect(gateway.handle(stolen)).rejects.toMatchObject({ status: 401 });
    await expect(
      gateway.handle({ ...proof, body: (proof.body[0] === "A" ? "B" : "A") + proof.body.slice(1) }),
    ).rejects.toMatchObject({ status: 401 });
    for (const delta of [-45_000, 45_000]) {
      vi.setSystemTime(epoch + delta);
      const expired = await sealRequest(session, "message.send", {});
      vi.setSystemTime(epoch);
      await expect(gateway.handle(expired)).rejects.toMatchObject({ status: 401 });
    }
    const responses = await Promise.allSettled([gateway.handle(proof), gateway.handle(proof)]);
    expect(responses.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const response = responses.find((r) => r.status === "fulfilled")!;
    expect(await openReply(session, proof, response.value)).toEqual({ op: "message.send" });
    await expect(openReply(session, stolen, response.value)).rejects.toThrow();
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(audit.mock.calls.filter(([event]) => event === "remote.proof.denied")).toEqual(
      Array.from({ length: 5 }, () => ["remote.proof.denied", undefined]),
    );
  });
  it("rejects high-risk verbs before any host dispatch", async () => {
    const { gateway, audit, dispatch } = host();
    const { session } = await paired(gateway);
    for (const op of [
      "firewall.modify",
      "plugin.enable",
      "provider.secret.set",
      "terminal.write",
    ]) {
      await expect(gateway.handle(await sealRequest(session, op, {}))).rejects.toMatchObject({
        status: 403,
      });
    }
    expect(dispatch).not.toHaveBeenCalled();
    expect(audit.mock.calls.filter(([event]) => event === "remote.operation.denied")).toHaveLength(
      4,
    );
  });
  it.each(["pause", "kick"])(
    "%s aborts a live stream and prevents later heartbeats",
    async (action) => {
      const { gateway } = host({
        stream: async function* (_params, { signal }) {
          yield { seq: 1 };
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          );
        },
      });
      const { session } = await paired(gateway);
      const wire = await sealRequest(session, "stream.thread", {});
      const stream = gateway.events(wire)[Symbol.asyncIterator]();
      expect(await openReply(session, wire, (await stream.next()).value)).toEqual({ seq: 1 });
      const next = stream.next();
      const deadline = AbortSignal.timeout(1000);
      const missed = new Promise<never>((_, reject) =>
        deadline.addEventListener(
          "abort",
          () => reject(new Error("Disconnect deadline exceeded")),
          { once: true },
        ),
      );
      if (action === "pause") await gateway.pause();
      else await gateway.kick(session.deviceId);
      expect((await Promise.race([next, missed])).done).toBe(true);

      await expect(gateway.handle(await sealRequest(session, "hb", {}))).rejects.toThrow();
    },
  );
  it("checks both host signature and asset digest for a signed lazy module", async () => {
    const { gateway } = host();
    const { session } = await paired(gateway);
    const wire = await sealRequest(session, "module.load", { pluginId: "builtin.remote-gateway" });
    const bundle = (await openReply(session, wire, await gateway.handle(wire))) as SignedModule;
    expect((await verifySignedModule(session.signingKey, bundle)).length).toBeGreaterThan(0);
    await expect(
      verifySignedModule(await publicKey((await identityKeys()).publicKey), bundle),
    ).rejects.toThrow("signature");
    await expect(
      verifySignedModule(session.signingKey, { ...bundle, asset: "YQ" }),
    ).rejects.toThrow("digest");
  });
  it("encrypts separately addressed 64 KiB media chunks", async () => {
    const { gateway } = host({
      readMedia: async () => ({
        bytes: new Blob([new Uint8Array(65537).fill(23)]),
        mimeType: "application/octet-stream",
      }),
    });
    const { session } = await paired(gateway);
    for (const [index, size] of [
      [0, 65536],
      [1, 1],
    ] as const) {
      const wire = await sealRequest(session, "media.chunk", { attachmentId: "photo", index });
      const reply = await gateway.handle(wire);
      const result = (await openReply(session, wire, reply)) as { data: string; total: number };
      expect(result.total).toBe(2);
      expect(fromBase64url(result.data)).toHaveLength(size);
    }
  });
  it("returns a bounded 360px WebP thumbnail through the authenticated route", async () => {
    const { default: sharp } = await import("sharp");
    const bytes = await sharp({
      create: { width: 720, height: 480, channels: 3, background: "#426991" },
    })
      .png()
      .toBuffer();
    const { gateway } = host({ readMedia: async () => ({ bytes, mimeType: "image/png" }) });
    const { session } = await paired(gateway);
    const wire = await sealRequest(session, "media.thumb", { attachmentId: "image" });
    const result = (await openReply(session, wire, await gateway.handle(wire))) as {
      data: string;
      mimeType: string;
    };
    const thumb = fromBase64url(result.data);
    expect(result.mimeType).toBe("image/webp");
    expect(thumb.byteLength).toBeLessThanOrEqual(40 * 1024);
    expect(await sharp(thumb).metadata()).toMatchObject({
      format: "webp",
      width: 360,
      height: 240,
    });
  });
  it("enforces the locally assigned read-only grant on encrypted requests", async () => {
    const { gateway, dispatch } = host();
    const { session, sas } = await pending(gateway);
    await gateway.confirm(session.deviceId, sas, "read");
    await gateway.handle(await sealRequest(session, "pair.confirm", { sas }));
    for (const op of ["message.send", "approval.respond", "question.respond"]) {
      await expect(gateway.handle(await sealRequest(session, op, {}))).rejects.toMatchObject({
        status: 403,
      });
    }
    expect(dispatch).not.toHaveBeenCalled();
    expect(gateway.status().devices[0]?.access).toBe("read");
    const hb = await sealRequest(session, "hb", {});
    expect(await openReply(session, hb, await gateway.handle(hb))).toEqual({ op: "hb" });
  });
});
