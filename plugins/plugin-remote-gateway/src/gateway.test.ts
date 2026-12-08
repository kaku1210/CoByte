// @effect-diagnostics cryptoRandomUUID:off -- Verify actual platform cryptography and the signed wall-clock window.
import { beforeEach, afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  beginPair,
  exchangeKeys,
  exportModuleSigningKeys,
  fromBase64url,
  identityKeys,
  importModuleSigningKeys,
  moduleSigningKeys,
  openReply,
  publicKey,
  sealRequest,
  verifySignedModule,
  type SignedModule,
} from "@cobyte/surface-bridge/remote";
import { REMOTE_UI_MODULE_IDS, type RemoteUiModuleDescriptor } from "@cobyte/surface-bridge";
import {
  RemoteGateway,
  type GatewayOptions,
  type GatewaySessionPersistenceAdapter,
  type PersistedRemoteDeviceRecord,
} from "./index.ts";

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
  it("rejects non-finite or non-positive inviteTtlMs values and retains the 60s upper bound", async () => {
    for (const badTtl of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -50]) {
      const { gateway } = host({ inviteTtlMs: badTtl });
      gateway.enable();
      await expect(gateway.invite()).rejects.toThrow(/finite positive number/u);
    }
    const { gateway } = host({ inviteTtlMs: 999_999 });
    gateway.enable();
    const clamped = await gateway.invite();
    expect(clamped.expiresAt).toBe(epoch + 60_000);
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
      name: expect.stringMatching(/^InvalidAccess(?:Error|Exception)$/),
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
  it("checks host Ed25519 signature and SHA-256 asset digest for all first-batch on-demand UI modules", async () => {
    const { gateway } = host();
    const { session } = await paired(gateway);

    const listWire = await sealRequest(session, "module.list", {});
    const listReply = (await openReply(session, listWire, await gateway.handle(listWire))) as {
      modules: RemoteUiModuleDescriptor[];
    };
    expect(listReply.modules.map((m) => m.id)).toEqual([...REMOTE_UI_MODULE_IDS]);

    const otherEd25519Key = await publicKey((await moduleSigningKeys()).publicKey);
    const wrongEcdsaKey = await publicKey((await identityKeys()).publicKey);

    for (const moduleId of [...REMOTE_UI_MODULE_IDS, "builtin.remote-gateway"]) {
      const wire = await sealRequest(session, "module.load", { moduleId });
      const bundle = (await openReply(session, wire, await gateway.handle(wire))) as SignedModule;
      expect(bundle.algorithm).toBe("Ed25519");
      const bytes = await verifySignedModule(session.signingKey, bundle);
      expect(bytes.length).toBeGreaterThan(0);
      expect(new TextDecoder().decode(bytes)).toContain("export function mount(");
      await expect(verifySignedModule(otherEd25519Key, bundle)).rejects.toThrow("signature");
      await expect(verifySignedModule(wrongEcdsaKey, bundle)).rejects.toThrow("signature");
      await expect(
        verifySignedModule(session.signingKey, { ...bundle, asset: "YQ" }),
      ).rejects.toThrow("digest");
    }

    await expect(
      gateway.handle(await sealRequest(session, "module.load", { moduleId: "ui.unknown" })),
    ).rejects.toMatchObject({ status: 404 });
  });
  it("validates Web Push subscriptions over E2EE and cleans them up on unsubscribe or device revocation", async () => {
    const subscribe = vi.fn(async () => {});
    const unsubscribe = vi.fn(async () => {});
    const { gateway, audit } = host({
      push: {
        vapidPublicKey: "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFg",
        subscribe,
        unsubscribe,
      },
    });
    const { session } = await paired(gateway);

    const cfgWire = await sealRequest(session, "push.config", {});
    expect(await openReply(session, cfgWire, await gateway.handle(cfgWire))).toMatchObject({
      supported: true,
      subscribed: false,
      privacyMode: "redacted",
    });

    await expect(
      gateway.handle(
        await sealRequest(session, "push.subscribe", {
          endpoint: "http://insecure.example/push",
          keys: { p256dh: "aaaaaaaaaaaaaaaa", auth: "bbbbbbbbbbbbbbbb" },
        }),
      ),
    ).rejects.toMatchObject({ status: 400 });

    const subPayload = {
      endpoint: "https://push.example.com/v1/device/abc",
      expirationTime: null,
      keys: { p256dh: "BOr7f5m6Q2L9xY0w1N2p3Q4r5S6t7U8v", auth: "aBcDeFgHiJkLmNoP123456" },
      privacyMode: "redacted" as const,
    };
    const subWire = await sealRequest(session, "push.subscribe", subPayload);
    expect(await openReply(session, subWire, await gateway.handle(subWire))).toMatchObject({
      ok: true,
      subscribed: true,
    });
    expect(subscribe).toHaveBeenCalledWith(session.deviceId, subPayload);
    expect(gateway.status().devices[0]?.pushSubscribed).toBe(true);
    expect(audit).toHaveBeenCalledWith("remote.push.subscribed", session.deviceId);

    await gateway.kick(session.deviceId);
    expect(unsubscribe).toHaveBeenCalledWith(session.deviceId, subPayload.endpoint);

    // Gateway without a configured push delivery adapter must advertise supported:false and reject subscribe with 503.
    const { gateway: noPushGateway } = host();
    const { session: noPushSession } = await paired(noPushGateway);
    const noPushCfgWire = await sealRequest(noPushSession, "push.config", {});
    expect(
      await openReply(noPushSession, noPushCfgWire, await noPushGateway.handle(noPushCfgWire)),
    ).toEqual({
      supported: false,
      vapidPublicKey: null,
      subscribed: false,
      privacyMode: "redacted",
    });
    await expect(
      noPushGateway.handle(await sealRequest(noPushSession, "push.subscribe", subPayload)),
    ).rejects.toMatchObject({ status: 503 });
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
  it("persists paired sessions and signing keys across graceful shutdown while explicit pause clears them", async () => {
    const persisted = new Map<string, PersistedRemoteDeviceRecord>();
    const sessions: GatewaySessionPersistenceAdapter = {
      saveDevice: async (record) => {
        persisted.set(record.session.deviceId, record);
      },
      updateDeviceMetadata: async ({ deviceId, access, lastSeen }) => {
        const existing = persisted.get(deviceId);
        if (existing) persisted.set(deviceId, { ...existing, access, lastSeen });
      },
      deleteDevice: async (deviceId) => {
        persisted.delete(deviceId);
      },
      clearAllDevices: async () => {
        persisted.clear();
      },
      loadDevices: async () => [...persisted.values()],
    };
    const serializedSigning = await exportModuleSigningKeys(await moduleSigningKeys(true));
    const revokeDevice = vi.fn(async () => {});

    const { gateway: first, audit: firstAudit } = host({
      signingKeys: importModuleSigningKeys(serializedSigning, { extractable: false }),
      sessions,
      apns: { registerDevice: async () => {}, revokeDevice },
    });
    const { session } = await paired(first);
    await first.setAccess(session.deviceId, "full");
    expect(persisted.size).toBe(1);
    expect(persisted.get(session.deviceId)?.access).toBe("full");

    // Graceful shutdown closes live gateway without wiping persisted sessions or revoking APNs tokens.
    await first.shutdown();
    expect(persisted.size).toBe(1);
    expect(revokeDevice).not.toHaveBeenCalled();
    expect(firstAudit).toHaveBeenCalledWith("remote.shutdown");

    // Restored gateway accepts existing E2EE session, preserves "full" access, and signs with the same Ed25519 key.
    const { gateway: restored, audit: restoredAudit } = host({
      signingKeys: importModuleSigningKeys(serializedSigning, { extractable: false }),
      sessions,
      apns: { registerDevice: async () => {}, revokeDevice },
    });
    // Legacy records retain session access but cannot verify another SAS confirmation.
    const legacy = { ...persisted.get(session.deviceId)!, sas: undefined };
    persisted.set(session.deviceId, legacy);
    restored.enable();
    const load = vi
      .spyOn(sessions, "loadDevices")
      .mockRejectedValueOnce(new Error("storage offline"));
    const firstRestore = restored.ensurePersistedDevicesRestored();
    expect(restored.ensurePersistedDevicesRestored()).toBe(firstRestore);
    await expect(firstRestore).rejects.toThrow("storage offline");
    expect(await restored.ensurePersistedDevicesRestored()).toBe(1);
    expect(await restored.ensurePersistedDevicesRestored()).toBe(0);
    expect(load).toHaveBeenCalledTimes(2);
    await expect(
      restored.handle(await sealRequest(session, "pair.confirm", { sas: "" })),
    ).rejects.toMatchObject({ status: 403 });
    const retry = await sealRequest(session, "pair.confirm", { sas: "123456" });
    await expect(restored.handle(retry)).rejects.toMatchObject({ status: 403 });
    expect(restoredAudit).toHaveBeenCalledWith("remote.pair.denied", session.deviceId);
    expect(restoredAudit).not.toHaveBeenCalledWith("remote.device.paired", session.deviceId);
    const heartbeat = await sealRequest(session, "hb", {});
    expect(await openReply(session, heartbeat, await restored.handle(heartbeat))).toEqual({
      op: "hb",
    });
    expect(persisted.get(session.deviceId)).toBe(legacy);
    const infoWire = await sealRequest(session, "host.info", {});
    expect(await openReply(session, infoWire, await restored.handle(infoWire))).toMatchObject({
      access: "full",
    });
    const modWire = await sealRequest(session, "module.load", {
      moduleId: REMOTE_UI_MODULE_IDS[0],
    });
    const modBundle = (await openReply(
      session,
      modWire,
      await restored.handle(modWire),
    )) as SignedModule;
    expect((await verifySignedModule(session.signingKey, modBundle)).length).toBeGreaterThan(0);

    // Explicit pause acts as the kill switch and wipes persisted device records.
    await restored.pause();
    expect(persisted.size).toBe(0);
    const { gateway: afterPause } = host({
      signingKeys: importModuleSigningKeys(serializedSigning, { extractable: false }),
      sessions,
    });
    afterPause.enable();
    expect(await afterPause.restorePersistedDevices()).toBe(0);
    await expect(afterPause.handle(await sealRequest(session, "hb", {}))).rejects.toMatchObject({
      status: 401,
    });
  });

  it("enforces two-phase stage-audit-commit persistence and propagates rollback failures", async () => {
    const persisted = new Map<string, PersistedRemoteDeviceRecord>();
    let failSave = false;
    let failAudit = false;
    let failDelete = false;
    let failCommit = false;
    let onAuditHook: ((deviceId: string | undefined) => void) | undefined;
    const deleteSpy = vi.fn(async (deviceId: string) => {
      if (failDelete) throw new Error("delete cleanup failed");
      persisted.delete(deviceId);
    });
    const sessions: GatewaySessionPersistenceAdapter = {
      saveDevice: async (record) => {
        if (failSave) throw new Error("vault write failed");
        persisted.set(record.session.deviceId, record);
      },
      commitDevice: async (deviceId) => {
        if (failCommit) throw new Error("commit write failed");
        const existing = persisted.get(deviceId);
        if (!existing) throw new Error("missing staged device");
        persisted.set(deviceId, { ...existing, commitState: "committed" });
      },
      deleteDevice: deleteSpy,
      clearAllDevices: async () => {
        persisted.clear();
      },
      loadDevices: async () => [...persisted.values()],
    };
    const { gateway } = host({
      sessions,
      audit: async (event, deviceId) => {
        if (event === "remote.device.paired") {
          onAuditHook?.(deviceId);
          if (failAudit) {
            throw new Error("audit log write failed");
          }
        }
      },
    });
    gateway.enable();

    const pairKeys = async () => {
      const [ex, id] = await Promise.all([exchangeKeys(), identityKeys()]);
      return {
        clientPublicKey: await publicKey(ex.publicKey),
        clientSigningKey: await publicKey(id.publicKey),
      };
    };

    // 1. saveDevice failure triggers rollback cleanup and leaves 0 devices in memory and storage.
    failSave = true;
    await expect(
      gateway.bootstrapAuthenticatedPair({
        ...(await pairKeys()),
        access: "full",
      }),
    ).rejects.toThrow("vault write failed");
    expect(gateway.status().devices).toHaveLength(0);
    expect(persisted.size).toBe(0);
    expect(deleteSpy).toHaveBeenCalledTimes(1);
    deleteSpy.mockClear();
    failSave = false;

    // 2. Establish one committed device first so we verify it remains recoverable across later failures.
    const committedReply = await gateway.bootstrapAuthenticatedPair({
      ...(await pairKeys()),
      access: "chat",
    });
    expect(committedReply.access).toBe("chat");
    expect(persisted.get(committedReply.deviceId)?.commitState).toBe("committed");

    // 3. Simulate crash/interruption after Step 1 (Stage) before Step 2 (Audit) commits:
    // record on disk is "staged" and restart MUST NOT recover it.
    let stagedSnapshot: Map<string, PersistedRemoteDeviceRecord> | undefined;
    let stagedDeviceId: string | undefined;
    onAuditHook = (deviceId) => {
      stagedDeviceId = deviceId;
      stagedSnapshot = new Map(persisted);
    };
    failAudit = true;
    await expect(
      gateway.bootstrapAuthenticatedPair({
        ...(await pairKeys()),
        access: "full",
      }),
    ).rejects.toThrow("audit log write failed");
    onAuditHook = undefined;
    expect(stagedDeviceId).toBeTruthy();
    expect(stagedSnapshot?.get(stagedDeviceId!)?.commitState).toBe("staged");
    expect(deleteSpy).toHaveBeenCalledTimes(1);
    expect(persisted.has(stagedDeviceId!)).toBe(false);

    // Boot a fresh gateway against the pre-audit crash snapshot containing the staged record.
    const crashSessions: GatewaySessionPersistenceAdapter = {
      ...sessions,
      loadDevices: async () => [...(stagedSnapshot?.values() ?? [])],
    };
    const { gateway: afterCrash } = host({ sessions: crashSessions });
    afterCrash.enable();
    expect(await afterCrash.restorePersistedDevices()).toBe(1);
    expect(afterCrash.status().devices.map((d) => d.deviceId)).toEqual([committedReply.deviceId]);
    await afterCrash.shutdown();

    // 4. Audit throws AND deleteDevice also throws -> rejects with AggregateError (not swallowed),
    // device is NOT in memory, and restart STILL does NOT recover the uncommitted device.
    failAudit = true;
    failDelete = true;
    let caughtError: unknown;
    try {
      await gateway.bootstrapAuthenticatedPair({
        ...(await pairKeys()),
        access: "full",
      });
    } catch (error) {
      caughtError = error;
    }
    expect(caughtError).toBeInstanceOf(AggregateError);
    const agg = caughtError as AggregateError;
    expect(agg.errors).toHaveLength(2);
    expect((agg.errors[0] as Error).message).toContain("audit log write failed");
    expect((agg.errors[1] as Error).message).toContain("delete cleanup failed");
    expect(gateway.status().devices.map((d) => d.deviceId)).toEqual([committedReply.deviceId]);
    // Uncleaned staged record remains in map, marked "staged".
    expect(persisted.size).toBe(2);

    // 5. Commit failure also triggers rollback and leaves device unexposed.
    failAudit = false;
    failDelete = false;
    failCommit = true;
    await expect(
      gateway.bootstrapAuthenticatedPair({
        ...(await pairKeys()),
        access: "full",
      }),
    ).rejects.toThrow("commit write failed");
    failCommit = false;

    // Restarting gateway recovers ONLY the committed device and skips the stranded staged record.
    await gateway.shutdown();
    const { gateway: restarted } = host({ sessions });
    restarted.enable();
    expect(await restarted.restorePersistedDevices()).toBe(1);
    expect(restarted.status().devices).toEqual([
      expect.objectContaining({
        deviceId: committedReply.deviceId,
        state: "paired",
        access: "chat",
      }),
    ]);
  });

  it("enforces pre-commit abort cutoff, pre-commit capacity reservation, and single-flight pair.confirm with transaction-owned rollback", async () => {
    const persisted = new Map<string, PersistedRemoteDeviceRecord>();
    let saveCalls = 0;
    let commitCalls = 0;
    let rollbackCalls = 0;
    const sessions: GatewaySessionPersistenceAdapter = {
      saveDevice: async (record) => {
        saveCalls += 1;
        persisted.set(record.session.deviceId, record);
      },
      commitDevice: async (deviceId, transactionId) => {
        commitCalls += 1;
        const existing = persisted.get(deviceId);
        if (!existing) throw new Error(`Missing staged device ${deviceId}`);
        if (transactionId && existing.transactionId && existing.transactionId !== transactionId) {
          throw new Error("Transaction mismatch");
        }
        persisted.set(deviceId, { ...existing, commitState: "committed" });
      },
      rollbackStagedDevice: async (deviceId, transactionId) => {
        rollbackCalls += 1;
        const existing = persisted.get(deviceId);
        if (!existing) return "rolled_back";
        if (existing.commitState === "committed" && existing.transactionId === transactionId) {
          return "already_committed";
        }
        if (existing.commitState !== "staged" || existing.transactionId !== transactionId) {
          return "rolled_back";
        }
        persisted.delete(deviceId);
        return "rolled_back";
      },
      deleteDevice: async (deviceId) => {
        persisted.delete(deviceId);
      },
      clearAllDevices: async () => {
        persisted.clear();
      },
      loadDevices: async () => [...persisted.values()],
    };

    const pairKeys = async () => {
      const ex = await exchangeKeys();
      const id = await identityKeys();
      return {
        clientPublicKey: await publicKey(ex.publicKey),
        clientSigningKey: await publicKey(id.publicKey),
      };
    };

    // 1. Pre-commit abort triggered during audit before commitDevice -> rejects, never commits, rolls back cleanly.
    const abortController = new AbortController();
    const { gateway: abortGw } = host({
      sessions,
      audit: async (event) => {
        if (event === "remote.device.paired") {
          abortController.abort();
        }
      },
    });
    abortGw.enable();
    await expect(
      abortGw.bootstrapAuthenticatedPair({
        ...(await pairKeys()),
        access: "full",
        signal: abortController.signal,
      }),
    ).rejects.toThrow();
    expect(commitCalls).toBe(0);
    expect(rollbackCalls).toBe(1);
    expect(persisted.size).toBe(0);
    await abortGw.shutdown();

    const { gateway: afterAbortRestart } = host({ sessions });
    afterAbortRestart.enable();
    expect(await afterAbortRestart.restorePersistedDevices()).toBe(0);
    await afterAbortRestart.shutdown();

    // 2. Concurrent pairings racing against maxPairedDevices reserve capacity BEFORE staging/committing.
    saveCalls = 0;
    commitCalls = 0;
    rollbackCalls = 0;
    let releaseAudit!: () => void;
    let auditEntered!: () => void;
    const auditGate = new Promise<void>((resolve) => {
      releaseAudit = resolve;
    });
    const waitAuditEntered = new Promise<void>((resolve) => {
      auditEntered = resolve;
    });
    const { gateway: capGw } = host({
      sessions,
      maxPairedDevices: 1,
      audit: async (event) => {
        if (event === "remote.device.paired") {
          auditEntered();
          await auditGate;
        }
      },
    });
    capGw.enable();
    const firstKeys = await pairKeys();
    const secondKeys = await pairKeys();
    const firstPairPromise = capGw.bootstrapAuthenticatedPair({
      ...firstKeys,
      access: "chat",
    });
    await waitAuditEntered;
    // Second concurrent pair must be rejected BEFORE saveDevice/commitDevice due to reserved capacity.
    await expect(
      capGw.bootstrapAuthenticatedPair({
        ...secondKeys,
        access: "full",
      }),
    ).rejects.toMatchObject({ status: 403 });
    expect(saveCalls).toBe(1);
    expect(commitCalls).toBe(0);
    releaseAudit();
    const firstPair = await firstPairPromise;
    expect(commitCalls).toBe(1);
    expect(capGw.status().devices.map((d) => d.deviceId)).toEqual([firstPair.deviceId]);
    await capGw.shutdown();
    await sessions.clearAllDevices();

    // 3. Single-flight pair.confirm per deviceId: transient audit failure followed by two concurrent valid confirms.
    saveCalls = 0;
    commitCalls = 0;
    rollbackCalls = 0;
    let failNextConfirmAudit = true;
    let confirmAuditEntered!: () => void;
    let releaseConfirmAudit!: () => void;
    const waitConfirmAuditEntered = new Promise<void>((resolve) => {
      confirmAuditEntered = resolve;
    });
    const confirmAuditGate = new Promise<void>((resolve) => {
      releaseConfirmAudit = resolve;
    });
    const { gateway: confirmGw } = host({
      sessions,
      audit: async (event) => {
        if (event === "remote.device.paired") {
          if (failNextConfirmAudit) {
            failNextConfirmAudit = false;
            throw new Error("transient confirm audit failure");
          }
          confirmAuditEntered();
          await confirmAuditGate;
        }
      },
    });
    const pendingPair = await pending(confirmGw);
    await confirmGw.confirm(pendingPair.session.deviceId, pendingPair.sas, "full");

    // Attempt 1 fails during audit and rolls back staged entry cleanly.
    const reqFail = await sealRequest(pendingPair.session, "pair.confirm", {
      sas: pendingPair.sas,
    });
    await expect(confirmGw.handle(reqFail)).rejects.toThrow("transient confirm audit failure");
    expect(rollbackCalls).toBe(1);
    expect(persisted.size).toBe(0);

    // Fire two concurrent valid pair.confirm calls for the same pending deviceId.
    saveCalls = 0;
    commitCalls = 0;
    const req1 = await sealRequest(pendingPair.session, "pair.confirm", { sas: pendingPair.sas });
    const req2 = await sealRequest(pendingPair.session, "pair.confirm", { sas: pendingPair.sas });
    const p1 = confirmGw.handle(req1);
    await waitConfirmAuditEntered;
    const p2 = confirmGw.handle(req2);
    releaseConfirmAudit();

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(await openReply(pendingPair.session, req1, r1)).toEqual({ ok: true });
    expect(await openReply(pendingPair.session, req2, r2)).toEqual({ ok: true });
    expect(saveCalls).toBe(1);
    expect(commitCalls).toBe(1);

    // Stale rollbackStagedDevice cannot delete an already-committed device.
    expect(await sessions.rollbackStagedDevice!(pendingPair.session.deviceId, "stale-tx-id")).toBe(
      "rolled_back",
    );
    expect(persisted.get(pendingPair.session.deviceId)?.commitState).toBe("committed");

    // Device works immediately and survives restart.
    const hbWire = await sealRequest(pendingPair.session, "hb", {});
    expect(await openReply(pendingPair.session, hbWire, await confirmGw.handle(hbWire))).toEqual({
      op: "hb",
    });
    await confirmGw.shutdown();

    const { gateway: confirmRestarted } = host({ sessions });
    confirmRestarted.enable();
    expect(await confirmRestarted.restorePersistedDevices()).toBe(1);
    const hbAfterRestart = await sealRequest(pendingPair.session, "hb", {});
    expect(
      await openReply(
        pendingPair.session,
        hbAfterRestart,
        await confirmRestarted.handle(hbAfterRestart),
      ),
    ).toEqual({ op: "hb" });
    await confirmRestarted.shutdown();
  });

  it("reconciles already_committed rollback outcomes and rolls back partial staged saveDevice errors on both bootstrap pair and pair.confirm", async () => {
    const persisted = new Map<string, PersistedRemoteDeviceRecord>();
    let failStagedSaveAfterWrite = false;
    let commitMode: "normal" | "pre_rename_fail" | "post_rename_throw" = "normal";
    let rollbackCalls = 0;

    const sessions: GatewaySessionPersistenceAdapter = {
      saveDevice: async (record) => {
        persisted.set(record.session.deviceId, record);
        if (failStagedSaveAfterWrite && record.commitState === "staged") {
          failStagedSaveAfterWrite = false;
          throw new Error("EPERM: simulated post-rename staged saveDevice failure");
        }
      },
      commitDevice: async (deviceId, transactionId) => {
        const existing = persisted.get(deviceId);
        if (!existing) throw new Error(`Missing staged device ${deviceId}`);
        if (commitMode === "pre_rename_fail") {
          commitMode = "normal";
          throw new Error("ENOSPC: simulated pre-rename commit failure");
        }
        persisted.set(deviceId, { ...existing, commitState: "committed" });
        if (commitMode === "post_rename_throw") {
          commitMode = "normal";
          throw new Error("EPERM: simulated post-rename commit error after rename");
        }
        if (transactionId && existing.transactionId && existing.transactionId !== transactionId) {
          throw new Error("Transaction mismatch");
        }
      },
      rollbackStagedDevice: async (deviceId, transactionId) => {
        rollbackCalls += 1;
        const existing = persisted.get(deviceId);
        if (!existing) return "rolled_back";
        if (existing.commitState === "committed" && existing.transactionId === transactionId) {
          return "already_committed";
        }
        if (existing.commitState !== "staged" || existing.transactionId !== transactionId) {
          return "rolled_back";
        }
        persisted.delete(deviceId);
        return "rolled_back";
      },
      deleteDevice: async (deviceId) => {
        persisted.delete(deviceId);
      },
      clearAllDevices: async () => {
        persisted.clear();
      },
      loadDevices: async () => [...persisted.values()],
    };

    const pairKeys = async () => {
      const [ex, id] = await Promise.all([exchangeKeys(), identityKeys()]);
      return {
        clientPublicKey: await publicKey(ex.publicKey),
        clientSigningKey: await publicKey(id.publicKey),
      };
    };

    const { gateway } = host({ sessions });
    gateway.enable();

    // Seed one pre-existing committed device and one unrelated staged record from another transaction.
    const baseline = await gateway.bootstrapAuthenticatedPair({
      ...(await pairKeys()),
      access: "chat",
    });
    const otherStagedRecord: PersistedRemoteDeviceRecord = {
      ...persisted.get(baseline.deviceId)!,
      session: {
        ...persisted.get(baseline.deviceId)!.session,
        deviceId: "other-staged-device",
      },
      commitState: "staged",
      transactionId: "other-tx-id",
    };
    persisted.set("other-staged-device", otherStagedRecord);

    // 1. Finding 2 (bootstrapAuthenticatedPair): post-rename staged saveDevice throws -> rollback cleans it up, preserves baseline & other-staged-device.
    rollbackCalls = 0;
    failStagedSaveAfterWrite = true;
    await expect(
      gateway.bootstrapAuthenticatedPair({
        ...(await pairKeys()),
        access: "full",
      }),
    ).rejects.toThrow("post-rename staged saveDevice failure");
    expect(rollbackCalls).toBe(1);
    expect([...persisted.keys()].sort()).toEqual([baseline.deviceId, "other-staged-device"].sort());
    expect(gateway.status().devices.map((d) => d.deviceId)).toEqual([baseline.deviceId]);

    // 2. Finding 2 (pair.confirm): post-rename staged saveDevice throws -> rollback cleans it up, preserves baseline & other-staged-device.
    const pendingStagedFail = await pending(gateway);
    await gateway.confirm(pendingStagedFail.session.deviceId, pendingStagedFail.sas, "full");
    rollbackCalls = 0;
    failStagedSaveAfterWrite = true;
    await expect(
      gateway.handle(
        await sealRequest(pendingStagedFail.session, "pair.confirm", {
          sas: pendingStagedFail.sas,
        }),
      ),
    ).rejects.toThrow("post-rename staged saveDevice failure");
    expect(rollbackCalls).toBe(1);
    expect(persisted.has(pendingStagedFail.session.deviceId)).toBe(false);
    expect([...persisted.keys()].sort()).toEqual([baseline.deviceId, "other-staged-device"].sort());
    expect(
      gateway.status().devices.find((d) => d.deviceId === pendingStagedFail.session.deviceId)
        ?.state,
    ).toBe("pending");

    // 3. Finding 1 Case 1 (pre-rename commit failure): pairing fails, live devices and restart both omit device.
    rollbackCalls = 0;
    commitMode = "pre_rename_fail";
    await expect(
      gateway.bootstrapAuthenticatedPair({
        ...(await pairKeys()),
        access: "full",
      }),
    ).rejects.toThrow("pre-rename commit failure");
    expect(rollbackCalls).toBe(1);
    expect([...persisted.keys()].sort()).toEqual([baseline.deviceId, "other-staged-device"].sort());
    expect(
      gateway
        .status()
        .devices.filter((d) => d.state === "paired")
        .map((d) => d.deviceId),
    ).toEqual([baseline.deviceId]);

    // 4. Finding 1 Case 3 (bootstrapAuthenticatedPair): commitDevice throws after rename, rollbackStagedDevice returns "already_committed" -> succeeds & publishes!
    rollbackCalls = 0;
    commitMode = "post_rename_throw";
    const recoveredBootstrap = await gateway.bootstrapAuthenticatedPair({
      ...(await pairKeys()),
      access: "full",
    });
    expect(rollbackCalls).toBe(1);
    expect(
      gateway
        .status()
        .devices.filter((d) => d.state === "paired")
        .map((d) => d.deviceId)
        .sort(),
    ).toEqual([baseline.deviceId, recoveredBootstrap.deviceId].sort());

    // 5. Finding 1 Case 3 (pair.confirm): commitDevice throws after rename, rollbackStagedDevice returns "already_committed" -> succeeds & transitions to paired!
    rollbackCalls = 0;
    commitMode = "post_rename_throw";
    const confirmWire = await sealRequest(pendingStagedFail.session, "pair.confirm", {
      sas: pendingStagedFail.sas,
    });
    expect(
      await openReply(pendingStagedFail.session, confirmWire, await gateway.handle(confirmWire)),
    ).toEqual({ ok: true });
    expect(rollbackCalls).toBe(1);
    expect(
      gateway
        .status()
        .devices.filter((d) => d.state === "paired")
        .map((d) => d.deviceId)
        .sort(),
    ).toEqual(
      [baseline.deviceId, recoveredBootstrap.deviceId, pendingStagedFail.session.deviceId].sort(),
    );

    // Restart agrees 100% with live status().devices (exact 3 committed devices, 0 uncommitted).
    await gateway.shutdown();
    const { gateway: restarted } = host({ sessions });
    restarted.enable();
    expect(await restarted.restorePersistedDevices()).toBe(3);
    expect(
      restarted
        .status()
        .devices.map((d) => d.deviceId)
        .sort(),
    ).toEqual(
      [baseline.deviceId, recoveredBootstrap.deviceId, pendingStagedFail.session.deviceId].sort(),
    );
    await restarted.shutdown();
  });

  it.each([false, true])(
    "reconciles the original device on another pairing (expired: %s)",
    async (expired) => {
      const records = new Map<string, PersistedRemoteDeviceRecord>();
      const sessions: GatewaySessionPersistenceAdapter = {
        saveDevice: async (record) => {
          records.set(record.session.deviceId, record);
        },
        commitDevice: async (id, transactionId) => {
          const staged = records.get(id)!;
          expect(staged.transactionId).toBe(transactionId);
          records.set(id, { ...staged, commitState: "committed" });
          if (records.size === 1) throw new Error("Commit acknowledgement lost");
        },
        rollbackStagedDevice: vi
          .fn<NonNullable<GatewaySessionPersistenceAdapter["rollbackStagedDevice"]>>(
            async (id, transactionId) => {
              expect(records.get(id)).toMatchObject({ transactionId, commitState: "committed" });
              return "already_committed";
            },
          )
          .mockRejectedValueOnce(new Error("Storage temporarily unavailable")),
        loadDevices: async () => [...records.values()],
        deleteDevice: async (id) => {
          records.delete(id);
        },
        clearAllDevices: async () => {
          records.clear();
        },
      };
      const { gateway, audit } = host({ sessions });
      const original = await pending(gateway);
      const id = original.hello.deviceId;
      await gateway.confirm(id, original.sas);
      const confirm = () => sealRequest(original.session, "pair.confirm", { sas: original.sas });
      await expect(gateway.handle(await confirm())).rejects.toThrow(AggregateError);
      const committed = records.get(id);
      expect(committed?.transactionId).toBeTruthy();
      if (expired) vi.setSystemTime(original.invite.expiresAt);

      const invite = await gateway.invite();
      vi.spyOn(crypto, "randomUUID").mockReturnValueOnce(id);
      const replacement = await beginPair(invite);
      expect(replacement.hello.deviceId).toBe(id);
      await expect(gateway.handle(replacement.hello)).rejects.toMatchObject({ status: 403 });

      await paired(gateway);
      expect(gateway.status().devices).toContainEqual(
        expect.objectContaining({ deviceId: id, state: "paired" }),
      );
      const retry = await confirm();
      expect(await openReply(original.session, retry, await gateway.handle(retry))).toEqual({
        ok: true,
      });
      expect(records.get(id)).toBe(committed);
      expect(
        audit.mock.calls.filter(
          ([event, deviceId]) => event === "remote.device.paired" && deviceId === id,
        ),
      ).toHaveLength(1);
      await expect(
        gateway.handle(await sealRequest(replacement.session, "hb", {})),
      ).rejects.toMatchObject({ status: 401 });
      await gateway.shutdown();
      const { gateway: restarted } = host({ sessions });
      restarted.enable();
      expect(await restarted.restorePersistedDevices()).toBe(2);
      const badConfirm = await sealRequest(original.session, "pair.confirm", { sas: "invalid" });
      await expect(restarted.handle(badConfirm)).rejects.toMatchObject({ status: 403 });
      const confirmed = await confirm();
      expect(
        await openReply(original.session, confirmed, await restarted.handle(confirmed)),
      ).toEqual({ ok: true });
      expect(records.get(id)).toBe(committed);
      await expect(
        restarted.handle(
          await sealRequest(replacement.session, "pair.confirm", { sas: original.sas }),
        ),
      ).rejects.toMatchObject({ status: 401 });
      const wire = await sealRequest(original.session, "hb", {});
      expect(await openReply(original.session, wire, await restarted.handle(wire))).toEqual({
        op: "hb",
      });
    },
  );

  it("retains and drains unfinished rollback transactions after exhausted rollback failures for both bootstrap pair and pair.confirm", async () => {
    const persisted = new Map<string, PersistedRemoteDeviceRecord>();
    const vaultKeys = new Map<string, { transactionId?: string | undefined; deviceId: string }>();
    let failNextAudit = false;
    let failNextRollbacksRemaining = 0;
    let failNextCommitAfterWrite = false;
    const rollbackLog: Array<{ deviceId: string; transactionId: string }> = [];

    const sessions: GatewaySessionPersistenceAdapter = {
      saveDevice: async (record) => {
        const existing = persisted.get(record.session.deviceId);
        if (
          record.commitState === "staged" &&
          existing &&
          (existing.commitState !== "staged" ||
            (existing.transactionId !== undefined &&
              existing.transactionId !== record.transactionId))
        ) {
          throw new Error(
            `Cannot stage over already-committed or active remote device ${record.session.deviceId}.`,
          );
        }
        vaultKeys.set(record.session.deviceId, {
          deviceId: record.session.deviceId,
          transactionId: record.transactionId,
        });
        persisted.set(record.session.deviceId, record);
      },
      commitDevice: async (deviceId, transactionId) => {
        const existing = persisted.get(deviceId);
        if (!existing) throw new Error(`Missing staged device ${deviceId}`);
        if (transactionId && existing.transactionId && existing.transactionId !== transactionId) {
          throw new Error("Transaction mismatch");
        }
        persisted.set(deviceId, { ...existing, commitState: "committed" });
        if (failNextCommitAfterWrite) {
          failNextCommitAfterWrite = false;
          throw new Error("EPERM: simulated post-rename commit error");
        }
      },
      rollbackStagedDevice: async (deviceId, transactionId) => {
        rollbackLog.push({ deviceId, transactionId });
        if (failNextRollbacksRemaining > 0) {
          failNextRollbacksRemaining -= 1;
          throw new Error("EIO: simulated exhausted rollback read failure");
        }
        const existing = persisted.get(deviceId);
        if (!existing) {
          const vault = vaultKeys.get(deviceId);
          if (vault && vault.transactionId === transactionId) {
            vaultKeys.delete(deviceId);
          }
          return "rolled_back";
        }
        if (existing.commitState === "committed" && existing.transactionId === transactionId) {
          return "already_committed";
        }
        if (existing.commitState !== "staged" || existing.transactionId !== transactionId) {
          return "rolled_back";
        }
        vaultKeys.delete(deviceId);
        persisted.delete(deviceId);
        return "rolled_back";
      },
      deleteDevice: async (deviceId) => {
        persisted.delete(deviceId);
        vaultKeys.delete(deviceId);
      },
      clearAllDevices: async () => {
        persisted.clear();
        vaultKeys.clear();
      },
      loadDevices: async () => [...persisted.values()],
    };

    const pairKeys = async () => {
      const [ex, id] = await Promise.all([exchangeKeys(), identityKeys()]);
      return {
        clientPublicKey: await publicKey(ex.publicKey),
        clientSigningKey: await publicKey(id.publicKey),
      };
    };

    const { gateway } = host({
      sessions,
      audit: async (event) => {
        if (event === "remote.device.paired" && failNextAudit) {
          failNextAudit = false;
          throw new Error("simulated audit failure");
        }
      },
    });
    gateway.enable();

    // Seed pre-existing committed Device A and an unrelated active staged transaction.
    const deviceA = await gateway.bootstrapAuthenticatedPair({
      ...(await pairKeys()),
      access: "chat",
    });
    const unrelatedStagedId = "unrelated-staged-device";
    persisted.set(unrelatedStagedId, {
      ...persisted.get(deviceA.deviceId)!,
      session: {
        ...persisted.get(deviceA.deviceId)!.session,
        deviceId: unrelatedStagedId,
      },
      commitState: "staged",
      transactionId: "unrelated-tx-id",
    });
    vaultKeys.set(unrelatedStagedId, {
      deviceId: unrelatedStagedId,
      transactionId: "unrelated-tx-id",
    });

    // 1. pair.confirm: audit fails AND rollback throws (exhausted retries) -> AggregateError, staged entry remains.
    const retryPair = await pending(gateway);
    await gateway.confirm(retryPair.session.deviceId, retryPair.sas, "full");
    failNextAudit = true;
    failNextRollbacksRemaining = 1;
    await expect(
      gateway.handle(await sealRequest(retryPair.session, "pair.confirm", { sas: retryPair.sas })),
    ).rejects.toThrow(AggregateError);
    const failedConfirmTxId = persisted.get(retryPair.session.deviceId)?.transactionId;
    expect(failedConfirmTxId).toBeTruthy();
    expect(persisted.get(retryPair.session.deviceId)?.commitState).toBe("staged");
    expect(vaultKeys.has(retryPair.session.deviceId)).toBe(true);

    // If storage is STILL broken on retry, drain fails and retains the pending rollback entry.
    failNextRollbacksRemaining = 1;
    await expect(
      gateway.handle(await sealRequest(retryPair.session, "pair.confirm", { sas: retryPair.sas })),
    ).rejects.toThrow("simulated exhausted rollback read failure");
    expect(persisted.get(retryPair.session.deviceId)?.transactionId).toBe(failedConfirmTxId);

    // Storage recovers: retrying pair.confirm on the SAME deviceId drains the old transactionId and succeeds!
    rollbackLog.length = 0;
    const retryConfirmWire = await sealRequest(retryPair.session, "pair.confirm", {
      sas: retryPair.sas,
    });
    expect(
      await openReply(retryPair.session, retryConfirmWire, await gateway.handle(retryConfirmWire)),
    ).toEqual({ ok: true });
    expect(rollbackLog).toEqual([
      { deviceId: retryPair.session.deviceId, transactionId: failedConfirmTxId! },
    ]);
    expect(persisted.get(retryPair.session.deviceId)?.commitState).toBe("committed");
    expect(persisted.get(retryPair.session.deviceId)?.transactionId).not.toBe(failedConfirmTxId);
    expect(persisted.get(deviceA.deviceId)?.commitState).toBe("committed");
    expect(persisted.get(unrelatedStagedId)).toMatchObject({
      commitState: "staged",
      transactionId: "unrelated-tx-id",
    });
    expect(vaultKeys.has(unrelatedStagedId)).toBe(true);

    // 2. pair.confirm: commitDevice threw post-rename AND rollback threw -> retry drains "already_committed" without re-staging.
    const alreadyCommittedPair = await pending(gateway);
    await gateway.confirm(alreadyCommittedPair.session.deviceId, alreadyCommittedPair.sas, "full");
    failNextCommitAfterWrite = true;
    failNextRollbacksRemaining = 1;
    await expect(
      gateway.handle(
        await sealRequest(alreadyCommittedPair.session, "pair.confirm", {
          sas: alreadyCommittedPair.sas,
        }),
      ),
    ).rejects.toThrow(AggregateError);
    const alreadyCommittedTxId = persisted.get(
      alreadyCommittedPair.session.deviceId,
    )?.transactionId;
    expect(persisted.get(alreadyCommittedPair.session.deviceId)?.commitState).toBe("committed");

    const reconcileWire = await sealRequest(alreadyCommittedPair.session, "pair.confirm", {
      sas: alreadyCommittedPair.sas,
    });
    expect(
      await openReply(
        alreadyCommittedPair.session,
        reconcileWire,
        await gateway.handle(reconcileWire),
      ),
    ).toEqual({ ok: true });
    expect(persisted.get(alreadyCommittedPair.session.deviceId)?.transactionId).toBe(
      alreadyCommittedTxId,
    );

    // 3. bootstrapAuthenticatedPair: audit fails AND rollback throws -> AggregateError leaves orphaned staged entry;
    // subsequent bootstrapAuthenticatedPair drains the orphaned staged entry & vault key once storage recovers.
    failNextAudit = true;
    failNextRollbacksRemaining = 1;
    await expect(
      gateway.bootstrapAuthenticatedPair({
        ...(await pairKeys()),
        access: "full",
      }),
    ).rejects.toThrow(AggregateError);
    const orphanedBootstrapId = [...persisted.keys()].find(
      (id) =>
        id !== deviceA.deviceId &&
        id !== retryPair.session.deviceId &&
        id !== alreadyCommittedPair.session.deviceId &&
        id !== unrelatedStagedId,
    );
    expect(orphanedBootstrapId).toBeTruthy();
    expect(persisted.get(orphanedBootstrapId!)?.commitState).toBe("staged");
    expect(vaultKeys.has(orphanedBootstrapId!)).toBe(true);

    const healthyBootstrap = await gateway.bootstrapAuthenticatedPair({
      ...(await pairKeys()),
      access: "full",
    });
    expect(persisted.has(orphanedBootstrapId!)).toBe(false);
    expect(vaultKeys.has(orphanedBootstrapId!)).toBe(false);
    expect([...persisted.keys()].sort()).toEqual(
      [
        deviceA.deviceId,
        retryPair.session.deviceId,
        alreadyCommittedPair.session.deviceId,
        healthyBootstrap.deviceId,
        unrelatedStagedId,
      ].sort(),
    );
    expect([...vaultKeys.keys()].sort()).toEqual(
      [
        deviceA.deviceId,
        retryPair.session.deviceId,
        alreadyCommittedPair.session.deviceId,
        healthyBootstrap.deviceId,
        unrelatedStagedId,
      ].sort(),
    );

    // Restart recovers ONLY the 4 committed devices and all work cleanly.
    await gateway.shutdown();
    const { gateway: restarted } = host({ sessions });
    restarted.enable();
    expect(await restarted.restorePersistedDevices()).toBe(4);
    expect(
      restarted
        .status()
        .devices.map((d) => d.deviceId)
        .sort(),
    ).toEqual(
      [
        deviceA.deviceId,
        retryPair.session.deviceId,
        alreadyCommittedPair.session.deviceId,
        healthyBootstrap.deviceId,
      ].sort(),
    );
    for (const sess of [retryPair.session, alreadyCommittedPair.session]) {
      const hbWire = await sealRequest(sess, "hb", {});
      expect(await openReply(sess, hbWire, await restarted.handle(hbWire))).toEqual({ op: "hb" });
    }
    await restarted.shutdown();
  });
});
