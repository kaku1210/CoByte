// @effect-diagnostics cryptoRandomUUID:off -- Exercise real WebCrypto pairing and idempotent outbox behavior.
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { RelayClientConnector, type RelayClientEvent } from "./client.ts";
import {
  base64url,
  exchangeKeys,
  identityKeys,
  openRequest,
  publicKey,
  receivePair,
  sealReply,
  type PairHello,
  type RemoteInvite,
  type RemoteRequest,
} from "./remote.ts";
import { decodeRemoteBody, encodeRemoteReply } from "./transport.ts";

const EPOCH = 1_800_000_000_000;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(EPOCH);
});

afterEach(() => {
  vi.useRealTimers();
});

async function createMockHost() {
  const [hostExchange, hostIdentity] = await Promise.all([exchangeKeys(), identityKeys()]);
  const invite: RemoteInvite = {
    code: "0123456789abcdef0123456789abcdef",
    hostKey: await publicKey(hostExchange.publicKey),
    signingKey: await publicKey(hostIdentity.publicKey),
    expiresAt: EPOCH + 60_000,
  };
  let paired: Awaited<ReturnType<typeof receivePair>> | null = null;
  let forceExchangeStatus: number | null = null;
  let exchangeDelayGate: Promise<void> | null = null;
  const receivedOps: Array<{ op: string; params: Record<string, unknown> }> = [];
  let failOpStatus: Record<string, number> = {};

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (exchangeDelayGate) {
      await exchangeDelayGate;
    }
    if (forceExchangeStatus !== null) {
      return new Response(null, { status: forceExchangeStatus });
    }
    const rawBody =
      typeof init?.body === "string"
        ? new TextEncoder().encode(init.body)
        : init?.body instanceof Uint8Array
          ? init.body
          : new Uint8Array();
    const { wire, compact } = decodeRemoteBody(rawBody);
    if (url.endsWith("/v1/remote/exchange")) {
      const candidate = wire as Partial<PairHello>;
      if (candidate.kind === "hello") {
        paired = await receivePair(invite, wire as PairHello, hostExchange.privateKey);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (!paired) return new Response(null, { status: 401 });
      const reqWire = wire as RemoteRequest;
      const req = await openRequest(paired.session, reqWire);
      const params = (req.params ?? {}) as Record<string, unknown>;
      receivedOps.push({ op: req.op, params });
      const forcedOp = failOpStatus[req.op];
      if (forcedOp !== undefined) {
        return new Response(null, { status: forcedOp });
      }
      let result: unknown = { ok: true };
      if (req.op === "hb") result = { seq: 1 };
      else if (req.op === "host.info")
        result = { environmentId: "env-1", label: "Test Host", access: "chat" };
      else if (req.op === "sync.shell")
        result = { seq: 1, projects: [{ id: "p1", title: "Proj" }], threads: [] };
      else if (req.op === "sync.thread")
        result = { seq: 1, running: false, historyCursor: null, messages: [], cards: [] };
      else if (req.op === "message.send") result = { seq: 2 };
      else if (req.op === "thread.create")
        result = { threadId: `remote-${String(params.commandId)}`, seq: 2 };
      const sealed = await sealReply(paired.session, reqWire, result);
      return compact
        ? new Response(encodeRemoteReply(sealed), { status: 200 })
        : new Response(JSON.stringify(sealed), { status: 200 });
    }
    return new Response(null, { status: 404 });
  };

  return {
    invite,
    fetchImpl,
    receivedOps,
    setForceExchangeStatus: (status: number | null) => {
      forceExchangeStatus = status;
    },
    setExchangeDelayGate: (gate: Promise<void> | null) => {
      exchangeDelayGate = gate;
    },
    setFailOpStatus: (map: Record<string, number>) => {
      failOpStatus = map;
    },
  };
}

describe("RelayClientConnector invariants", () => {
  it("keeps one stable connectionId across pairing and treats 401 relay outages as reconnecting instead of revoked", async () => {
    const host = await createMockHost();
    const seenIds = new Set<string>();
    const events: Array<RelayClientEvent> = [];
    const connector = new RelayClientConnector({
      fetchImpl: host.fetchImpl,
      onEvent: (event) => {
        events.push(event);
        if (event.type === "state") seenIds.add(event.snapshot.connectionId);
      },
    });

    const begin = await connector.beginPairing({
      endpointOrigin: "https://relay.example.com",
      invite: host.invite,
      routeToken: "route-token-0123456789abcdefghijklmnopqrstuvwxyz",
      hostLabel: "Test Host",
    });
    const confirmed = await connector.confirmPairing(begin.sas);
    expect(confirmed.connectionId).toBe(begin.connectionId);
    expect([...seenIds]).toEqual([begin.connectionId]);

    // Simulate CF relay returning 401 while host socket is offline/draining.
    host.setForceExchangeStatus(401);
    const reconnecting = await connector.reconnect();
    expect(reconnecting.phase).toBe("reconnecting");
    expect(reconnecting.phase).not.toBe("revoked");

    // Host returns -> explicit reconnect succeeds with credentials preserved.
    host.setForceExchangeStatus(null);
    const recovered = await connector.reconnect();
    expect(recovered.phase).toBe("connected");
    connector.destroy();
  });

  it("discards late heartbeat completions after disconnect()", async () => {
    const host = await createMockHost();
    const connector = new RelayClientConnector({ fetchImpl: host.fetchImpl });
    const begin = await connector.beginPairing({
      endpointOrigin: "https://relay.example.com",
      invite: host.invite,
      routeToken: "route-token-0123456789abcdefghijklmnopqrstuvwxyz",
    });
    await connector.confirmPairing(begin.sas);

    let releaseGate!: () => void;
    host.setExchangeDelayGate(
      new Promise<void>((resolve) => {
        releaseGate = resolve;
      }),
    );

    const pendingHb = connector.heartbeat().catch(() => "aborted");
    connector.disconnect();
    releaseGate();
    expect(await pendingHb).toBe("aborted");
    expect(connector.getSnapshot().phase).toBe("disconnected");
    connector.destroy();
  });

  it("returns queued status on transient write errors and isolates permanent 403 items during outbox replay", async () => {
    const host = await createMockHost();
    const connector = new RelayClientConnector({ fetchImpl: host.fetchImpl });
    const begin = await connector.beginPairing({
      endpointOrigin: "https://relay.example.com",
      invite: host.invite,
      routeToken: "route-token-0123456789abcdefghijklmnopqrstuvwxyz",
    });
    await connector.confirmPairing(begin.sas);

    // Transient 503 queues both createThread and sendMessage with explicit queued flag and preserved commandId.
    host.setForceExchangeStatus(503);
    const createCommandId = crypto.randomUUID();
    const queuedCreate = await connector.createThread("p1", {
      title: "Offline Thread",
      commandId: createCommandId,
    });
    expect(queuedCreate.queued).toBe(true);
    expect(queuedCreate.commandId).toBe(createCommandId);
    expect(queuedCreate.threadId).toBe(`remote-${createCommandId}`);

    const msgCommandId = crypto.randomUUID();
    const queuedMsg = await connector.sendMessage(queuedCreate.threadId, "Hello!", msgCommandId);
    expect(queuedMsg.queued).toBe(true);
    expect(queuedMsg.commandId).toBe(msgCommandId);
    expect(connector.getSnapshot().outboxCount).toBe(2);

    // On reconnect, first queued op permanently fails with 403, yet the second op MUST still flush!
    host.setForceExchangeStatus(null);
    host.setFailOpStatus({ "thread.create": 403 });
    const recovered = await connector.reconnect();
    expect(recovered.phase).toBe("connected");
    expect(recovered.outboxCount).toBe(0);
    expect(
      host.receivedOps.some(
        (entry) => entry.op === "message.send" && entry.params.commandId === msgCommandId,
      ),
    ).toBe(true);
    connector.destroy();
  });

  it("switches to LAN direct after E2EE+PoP probe, falls back to Relay on outage preserving outbox, and clears state on disable", async () => {
    const [hostExchange, hostIdentity] = await Promise.all([exchangeKeys(), identityKeys()]);
    const signingKeySpki = await publicKey(hostIdentity.publicKey);
    const expectedFp = `sha256:${base64url(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(signingKeySpki)),
    )}`;
    const invite: RemoteInvite = {
      code: "fedcba9876543210fedcba9876543210",
      hostKey: await publicKey(hostExchange.publicKey),
      signingKey: signingKeySpki,
      expiresAt: EPOCH + 60_000,
    };
    let paired: Awaited<ReturnType<typeof receivePair>> | null = null;
    let lanBroken = false;
    const calledOrigins: Array<{ origin: string; op: string; authHeader: string | null }> = [];
    const lanNonce = "lan-nonce-123456";

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      if (url.origin === "http://192.168.1.90:3773" && lanBroken) {
        throw new Error("LAN unreachable");
      }
      const rawBody =
        typeof init?.body === "string"
          ? new TextEncoder().encode(init.body)
          : init?.body instanceof Uint8Array
            ? init.body
            : new Uint8Array();
      const { wire, compact } = decodeRemoteBody(rawBody);
      const candidate = wire as Partial<PairHello>;
      if (candidate.kind === "hello") {
        paired = await receivePair(invite, wire as PairHello, hostExchange.privateKey);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (!paired) return new Response(null, { status: 401 });
      const reqWire = wire as RemoteRequest;
      const req = await openRequest(paired.session, reqWire);
      const headers = new Headers(init?.headers);
      calledOrigins.push({
        origin: url.origin,
        op: req.op,
        authHeader: headers.get("Authorization"),
      });

      let result: unknown = { ok: true };
      if (req.op === "hb") result = { seq: 1 };
      else if (req.op === "host.info")
        result = { environmentId: "env-lan", label: "LAN Host", access: "chat" };
      else if (req.op === "sync.shell") result = { seq: 1, projects: [], threads: [] };
      else if (req.op === "sync.thread")
        result = { seq: 1, running: false, historyCursor: null, messages: [], cards: [] };
      else if (req.op === "message.send") result = { seq: 2 };
      else if (req.op === "lan.candidates") {
        result = {
          enabled: true,
          hostId: "env-lan",
          windowSeconds: 60,
          issuedAt: EPOCH,
          expiresAt: EPOCH + 60_000,
          nonce: lanNonce,
          fingerprint: expectedFp,
          candidates: [
            {
              hostId: "env-lan",
              family: "ipv4",
              address: "192.168.1.90",
              port: 3773,
              scheme: "http",
              fingerprint: expectedFp,
              nonce: lanNonce,
              expiresAt: EPOCH + 60_000,
            },
          ],
        };
      } else if (req.op === "lan.probe") {
        result = {
          ok: true,
          hostId: "env-lan",
          fingerprint: expectedFp,
          nonce: lanNonce,
          echoedAt: EPOCH,
        };
      }
      const sealed = await sealReply(paired.session, reqWire, result);
      return compact
        ? new Response(encodeRemoteReply(sealed), { status: 200 })
        : new Response(JSON.stringify(sealed), { status: 200 });
    };

    const connector = new RelayClientConnector({ fetchImpl, lanProbeTimeoutMs: 500 });
    const begin = await connector.beginPairing({
      endpointOrigin: "https://relay.example.com",
      invite,
      routeToken: "route-token-0123456789abcdefghijklmnopqrstuvwxyz",
    });
    await connector.confirmPairing(begin.sas);
    expect(connector.getSnapshot().transportMode).toBe("relay");

    const directSnap = await connector.configureLanDirect(true);
    expect(directSnap.transportMode).toBe("lan-direct");
    expect(directSnap.activeOrigin).toBe("http://192.168.1.90:3773");

    // Verify LAN calls do not leak Relay routeToken header.
    const lanProbeCall = calledOrigins.find((c) => c.op === "lan.probe");
    expect(lanProbeCall?.origin).toBe("http://192.168.1.90:3773");
    expect(lanProbeCall?.authHeader).toBeNull();

    // Break LAN -> sendMessage MUST seamlessly fall back to Relay with zero lost message.
    lanBroken = true;
    const msgId = crypto.randomUUID();
    const sent = await connector.sendMessage("thread-1", "Failover message", msgId);
    expect(sent.queued).toBe(false);
    expect(connector.getSnapshot().transportMode).toBe("relay");
    expect(connector.getSnapshot().lanDirectFallbackReason).toContain("Direct LAN unavailable");
    expect(
      calledOrigins.some(
        (c) => c.origin === "https://relay.example.com" && c.op === "message.send",
      ),
    ).toBe(true);

    // Re-enable LAN when available, then explicitly disable -> must clear direct state immediately.
    lanBroken = false;
    expect((await connector.configureLanDirect(true)).transportMode).toBe("lan-direct");
    const disabledSnap = await connector.configureLanDirect(false);
    expect(disabledSnap.transportMode).toBe("relay");
    expect(disabledSnap.lanDirectEnabled).toBe(false);
    expect(disabledSnap.activeOrigin).toBe("https://relay.example.com");
    connector.destroy();
  });
});
