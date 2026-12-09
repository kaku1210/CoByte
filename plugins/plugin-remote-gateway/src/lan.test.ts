// @effect-diagnostics globalDate:off -- Verify 60s LAN candidate exchange, private-IP filtering, and full E2EE+PoP probe validation.
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { beginPair, openReply, sealRequest } from "@cobyte/surface-bridge/remote";
import {
  LAN_CANDIDATE_WINDOW_MS,
  RemoteGateway,
  buildLanCandidateOffer,
  isPrivateLanAddress,
  type GatewayOptions,
  type LanCandidateExchangePayload,
} from "./index.ts";

const EPOCH = 1_800_000_000_000;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(EPOCH);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function pairChatDevice(gateway: RemoteGateway) {
  gateway.enable();
  const invite = await gateway.invite();
  const pair = await beginPair(invite);
  await gateway.handle(pair.hello);
  await gateway.confirm(pair.session.deviceId, pair.sas, "chat");
  const confirm = await sealRequest(pair.session, "pair.confirm", { sas: pair.sas });
  await gateway.handle(confirm);
  return pair;
}

describe("LAN direct candidate exchange & E2EE probe guard", () => {
  it("filters out public and cloud-metadata IPs and caps candidate exchange window at 60s", () => {
    expect(isPrivateLanAddress("192.168.1.42")).toBe(true);
    expect(isPrivateLanAddress("10.0.0.8")).toBe(true);
    expect(isPrivateLanAddress("100.64.10.20")).toBe(true);
    expect(isPrivateLanAddress("100.127.255.254")).toBe(true);
    expect(isPrivateLanAddress("172.16.4.9")).toBe(true);
    expect(isPrivateLanAddress("127.0.0.1")).toBe(true);
    expect(isPrivateLanAddress("fd12:3456:789a::1")).toBe(true);
    expect(isPrivateLanAddress("8.8.8.8")).toBe(false);
    expect(isPrivateLanAddress("100.63.255.255")).toBe(false);
    expect(isPrivateLanAddress("100.128.0.1")).toBe(false);
    expect(isPrivateLanAddress("169.254.169.254")).toBe(false);
    expect(isPrivateLanAddress("172.32.0.1")).toBe(false);

    const offer = buildLanCandidateOffer({
      enabled: true,
      hostId: "env-home",
      fingerprint: "sha256:abc123",
      ttlMs: 999_999,
      now: EPOCH,
      endpoints: [
        { address: "192.168.1.42", port: 3773 },
        { address: "8.8.8.8", port: 3773 },
        { address: "169.254.169.254", port: 80 },
      ],
    });
    expect(offer.windowSeconds).toBe(60);
    expect(offer.expiresAt).toBe(EPOCH + LAN_CANDIDATE_WINDOW_MS);
    expect(offer.candidates).toHaveLength(1);
    expect(offer.candidates[0]).toEqual({
      hostId: "env-home",
      family: "ipv4",
      address: "192.168.1.42",
      port: 3773,
      scheme: "http",
      fingerprint: "sha256:abc123",
      nonce: offer.nonce,
      expiresAt: EPOCH + LAN_CANDIDATE_WINDOW_MS,
    });
  });

  it("verifies lan.probe under E2EE+PoP, rejects expired/mismatched probes, and clears state when disabled", async () => {
    let lanEnabled = true;
    const audit = vi.fn<GatewayOptions["audit"]>(async () => {});
    const gateway = new RemoteGateway({
      audit,
      dispatch: async (op) => ({ op }),
      hostInfo: async () => ({ environmentId: "env-studio", label: "Studio PC" }),
      lanDirect: {
        isEnabled: () => lanEnabled,
        listEndpoints: async () => [{ address: "192.168.1.55", port: 3773, scheme: "http" }],
      },
    });

    const { session } = await pairChatDevice(gateway);
    const offerWire = await sealRequest(session, "lan.candidates", {});
    const offer = (await openReply(
      session,
      offerWire,
      await gateway.handle(offerWire),
    )) as LanCandidateExchangePayload;
    expect(offer.enabled).toBe(true);
    expect(offer.hostId).toBe("env-studio");
    expect(offer.candidates).toHaveLength(1);
    expect(offer.fingerprint).toBe(await gateway.hostKeyFingerprint());

    // Valid E2EE+PoP probe succeeds.
    const probeWire = await sealRequest(session, "lan.probe", {
      nonce: offer.nonce,
      fingerprint: offer.fingerprint,
    });
    expect(await openReply(session, probeWire, await gateway.handle(probeWire))).toMatchObject({
      ok: true,
      hostId: "env-studio",
      fingerprint: offer.fingerprint,
      nonce: offer.nonce,
    });

    // Fingerprint mismatch MUST fail with 403.
    await expect(
      gateway.handle(
        await sealRequest(session, "lan.probe", {
          nonce: offer.nonce,
          fingerprint: "sha256:wrong",
        }),
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Expired 60s window MUST reject probe.
    vi.setSystemTime(offer.expiresAt + 1);
    await expect(
      gateway.handle(
        await sealRequest(session, "lan.probe", {
          nonce: offer.nonce,
          fingerprint: offer.fingerprint,
        }),
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Disabling LAN direct MUST immediately clear offers and refuse probes.
    vi.setSystemTime(EPOCH + 5_000);
    lanEnabled = false;
    gateway.clearLanOffer();
    await expect(
      gateway.handle(
        await sealRequest(session, "lan.probe", {
          nonce: offer.nonce,
          fingerprint: offer.fingerprint,
        }),
      ),
    ).rejects.toMatchObject({ status: 403 });
  });
});
