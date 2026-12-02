import { describe, expect, it } from "vite-plus/test";
import { computeSha256HexWeb } from "@cobyte/plugin-ui-renderer/moduleProtocol";
import { buildRemoteDeepLink, parseRemoteDeepLink, validatePushSubscription } from "./index.ts";
import {
  identityKeys,
  moduleSigningKeys,
  publicKey,
  signModule,
  verifySignedModule,
} from "./remote.ts";

describe("surface-bridge remote signing, push validation, and deep links", () => {
  it("dual-verifies Ed25519 signature and SHA-256 digest and rejects ECDSA keys or tampered payloads", async () => {
    const hostKeys = await moduleSigningKeys();
    const otherHost = await moduleSigningKeys();
    const ecdsa = await identityKeys();
    const source = new TextEncoder().encode("export function mount() {}");
    const sha256 = await computeSha256HexWeb(source);
    const manifest = {
      pluginId: "ui.diff-viewer",
      version: "0.1.0",
      entryPath: "diff-viewer.mjs",
      trust: "builtin" as const,
      surfaces: ["desktop-web" as const, "mobile-pwa" as const],
      assets: [{ path: "diff-viewer.mjs", kind: "esm" as const, sha256 }],
    };

    await expect(signModule(ecdsa.privateKey, manifest, source)).rejects.toThrow("Ed25519");

    const signed = await signModule(hostKeys.privateKey, manifest, source);
    expect(signed.algorithm).toBe("Ed25519");

    const hostPub = await publicKey(hostKeys.publicKey);
    const verified = await verifySignedModule(hostPub, signed);
    expect(new TextDecoder().decode(verified)).toBe("export function mount() {}");

    await expect(verifySignedModule(await publicKey(otherHost.publicKey), signed)).rejects.toThrow(
      "signature",
    );
    await expect(verifySignedModule(await publicKey(ecdsa.publicKey), signed)).rejects.toThrow(
      "signature",
    );
    await expect(verifySignedModule(hostPub, { ...signed, asset: "YWJj" })).rejects.toThrow(
      "digest",
    );
  });

  it("parses and builds validated deep-link targets for threads and approvals", () => {
    const built = buildRemoteDeepLink({
      hostId: "host-a",
      threadId: "thread-42",
      view: "approval",
      requestId: "req-9",
    });
    expect(built).toBe("./?host=host-a&thread=thread-42&request=req-9&view=approval");
    expect(parseRemoteDeepLink(built)).toEqual({
      hostId: "host-a",
      threadId: "thread-42",
      requestId: "req-9",
      view: "approval",
    });
    expect(parseRemoteDeepLink("https://remote.example/?thread=t1")).toEqual({
      threadId: "t1",
      view: "thread",
    });
    expect(parseRemoteDeepLink("?thread=../../etc/passwd&view=evil")).toBeNull();
  });

  it("enforces HTTPS push endpoints and valid key material", () => {
    const valid = validatePushSubscription({
      endpoint: "https://fcm.googleapis.com/fcm/send/token-123",
      keys: { p256dh: "BOr7f5m6Q2L9xY0w1N2p3Q4r5S6t7U8v", auth: "aBcDeFgHiJkLmNoP123456" },
    });
    expect(valid.privacyMode).toBe("redacted");
    expect(valid.expirationTime).toBeNull();

    expect(() =>
      validatePushSubscription({
        endpoint: "http://example.com/push",
        keys: { p256dh: "BOr7f5m6Q2L9xY0w1N2p3Q4r5S6t7U8v", auth: "aBcDeFgHiJkLmNoP123456" },
      }),
    ).toThrow("HTTPS");
    expect(() =>
      validatePushSubscription({
        endpoint: "https://user:pass@example.com/push",
        keys: { p256dh: "BOr7f5m6Q2L9xY0w1N2p3Q4r5S6t7U8v", auth: "aBcDeFgHiJkLmNoP123456" },
      }),
    ).toThrow("credentials");
    expect(() =>
      validatePushSubscription({
        endpoint: "https://push.example.com/1",
        keys: { p256dh: "short", auth: "bad" },
      }),
    ).toThrow("malformed");
  });
});
