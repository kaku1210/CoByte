import { describe, expect, it } from "vite-plus/test";
import { computeSha256HexWeb } from "@cobyte/plugin-ui-renderer/moduleProtocol";
import { buildRemoteDeepLink, parseRemoteDeepLink, validatePushSubscription } from "./index.ts";
import {
  base64url,
  fromBase64url,
  identityKeys,
  moduleSigningKeys,
  openReply,
  openRequest,
  publicKey,
  receivePair,
  sealReply,
  signModule,
  verifySignedModule,
  type PairHello,
  type RemoteInvite,
  type RemoteJsonWebKey,
  type RemoteRequest,
  type RemoteSession,
} from "./remote.ts";
import {
  decodeRemoteBody,
  decodeRemoteReply,
  encodeRemoteReply,
  encodeRemoteRequest,
} from "./transport.ts";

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

// Cross-language golden vectors derived from the wire spec in remote.ts and transport.ts.
// P-256 private scalars are repeated bytes (host ECDH 0x11*32, client ECDH 0x22*32, identity 0x33*32).
const GOLDEN_HOST_ECDH_JWK: RemoteJsonWebKey = {
  kty: "EC",
  crv: "P-256",
  d: "ERERERERERERERERERERERERERERERERERERERERERE",
  x: "AhfmF_C2RDkoJ4-WmZ5pojpPLBUr321s32bluAKC1O0",
  y: "GUp968uXcS0t2jyoWqh2Wlb0X8dYWZZS8ol8ZTBuV5Q",
};
const GOLDEN_CLIENT_ECDH_JWK: RemoteJsonWebKey = {
  kty: "EC",
  crv: "P-256",
  d: "IiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiI",
  x: "1lqTl3yqPRsIGFL_V6eeRl8WYFdzBLrq1QXdOkhYnPM",
  y: "UBheiVNy32Ih6joTdVfkc_3bZ1XwW9UHw8Uz_OnJEoU",
};
const GOLDEN_CLIENT_IDENTITY_JWK: RemoteJsonWebKey = {
  kty: "EC",
  crv: "P-256",
  d: "MzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzM",
  x: "UadYCDOJjqGxg8vXNQpAmQeMbvHB4Y6XDNdoMDXyXn0",
  y: "ARBSJxKwtafP8IFoVIaYSpTmgx7axG5zYPqdg0p6gaE",
};

const GOLDEN_VECTOR = {
  hostKey:
    "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEAhfmF_C2RDkoJ4-WmZ5pojpPLBUr321s32bluAKC1O0ZSn3ry5dxLS3aPKhaqHZaVvRfx1hZllLyiXxlMG5XlA",
  clientKey:
    "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1lqTl3yqPRsIGFL_V6eeRl8WYFdzBLrq1QXdOkhYnPNQGF6JU3LfYiHqOhN1V-Rz_dtnVfBb1QfDxTP86ckShQ",
  deviceKey:
    "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEUadYCDOJjqGxg8vXNQpAmQeMbvHB4Y6XDNdoMDXyXn0BEFInErC1p8_wgWhUhphKlOaDHtrEbnNg-p2DSnqBoQ",
  signingKey: "MCowBQYDK2VwAyEAu5S8y2b6A7k4D1r8T3v0X5z9N2q6W4e1R7y3U8i0O2M",
  inviteCode: "cobyte-pair-golden-code-v1",
  deviceId: "11111111-2222-4333-8444-555555555555",
  expiresAt: 1_760_000_060_000,
  sharedSecretHex: "ccfc261f58193c98ca4ad4a53bbac6f0ee29bc4d48438090446908622ca79af6",
  transcriptDigestHex: "a89bf588eaa4b6e266b3ef525b0a3d6011a1f03fd8b9fb5bd99755bbebcba251",
  saltHex: "c5d5e8a18d044623a36cea173578bfd0d33231a608135790f43542a402722fc9",
  toHostHex: "bcf8b397ed1210eeee052cb30c4dd629419f0d02904d412e163ac9ce107a4fb2",
  toClientHex: "4feca76f4f6ebb484ab8af8b92b4d60a85d18a42f77632f4a7bc5e6def4fc93d",
  sasBitsHex: "ebf5f5d8",
  sas: "765016",
  pairProofIv: Uint8Array.from([
    0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b,
  ]),
  pairProof: "AAECAwQFBgcICQoL0T40FMqmgqhxNai3IOPprw",
  reqTime: 1_760_000_000_000,
  reqTimeBeHex: "00000199c82cc000",
  reqIv: Uint8Array.from([0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x1b]),
  reqNonce: "EBESExQVFhcYGRob",
  reqAadJson:
    '["cobyte.req.v1","11111111-2222-4333-8444-555555555555","EBESExQVFhcYGRob",1760000000000]',
  reqAadHex:
    "5b22636f627974652e7265712e7631222c2231313131313131312d323232322d343333332d383434342d353535353535353535353535222c2245424553457851564668635947526f62222c313736303030303030303030305d",
  reqBody: "QHwLNM7BgVreiDSRlKjzSX6Aheyuowbh4IMc6G25lbw4G4b1rQpUVzbCCu82CZNC",
  reqProof:
    "OEb9-aot2UrPYjfZqKOGCWuJPMxYz3aZUQcsIfE1-7JDLc4NI5PG3M74AZOUeixih28OW1oWYGaHX4iFZ6ngXg",
  replyIv: Uint8Array.from([
    0x20, 0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x29, 0x2a, 0x2b,
  ]),
  replyIvB64u: "ICEiIyQlJicoKSor",
  replyAadJson:
    '["cobyte.reply.v1","cobyte.req.v1","11111111-2222-4333-8444-555555555555","EBESExQVFhcYGRob",1760000000000]',
  replyAadHex:
    "5b22636f627974652e7265706c792e7631222c22636f627974652e7265712e7631222c2231313131313131312d323232322d343333332d383434342d353535353535353535353535222c2245424553457851564668635947526f62222c313736303030303030303030305d",
  replyBody: "y_fpOHz39l6v8J0u9n_3qWG2wjeUfDo18fxhY-Ns2f1iUfo",
  frameC1Hex:
    "c131313131313131312d323232322d343333332d383434342d35353535353535353535353500000199c82cc000101112131415161718191a1b3846fdf9aa2dd94acf6237d9a8a386096b893ccc58cf769951072c21f135fbb2432dce0d2393c6dccef80193947a2c62876f0e5b5a166066875f888567a9e05e407c0b34cec1815ade88349194a8f3497e8085ecaea306e1e0831ce86db995bc381b86f5ad0a545736c20aef36099342",
  frameC2Hex:
    "c2202122232425262728292a2bcbf7e9387cf7f65eaff09d2ef67ff7a961b6c237947c3a35f1fc6163e36cd9fd6251fa",
} as const;

const utf8Encoder = new TextEncoder();

function toHex(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return Array.from(view, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function fromHex(hex: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function publicJwk(jwk: RemoteJsonWebKey): RemoteJsonWebKey {
  const { d: _privateScalar, ...publicOnly } = jwk;
  return publicOnly;
}

async function createGoldenSessions() {
  const [hostPriv, clientPriv, identityPriv] = await Promise.all([
    crypto.subtle.importKey(
      "jwk",
      GOLDEN_HOST_ECDH_JWK,
      { name: "ECDH", namedCurve: "P-256" },
      true,
      ["deriveBits"],
    ),
    crypto.subtle.importKey(
      "jwk",
      GOLDEN_CLIENT_ECDH_JWK,
      { name: "ECDH", namedCurve: "P-256" },
      true,
      ["deriveBits"],
    ),
    crypto.subtle.importKey(
      "jwk",
      GOLDEN_CLIENT_IDENTITY_JWK,
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign"],
    ),
  ]);
  const invite: RemoteInvite = {
    code: GOLDEN_VECTOR.inviteCode,
    hostKey: GOLDEN_VECTOR.hostKey,
    signingKey: GOLDEN_VECTOR.signingKey,
    expiresAt: GOLDEN_VECTOR.expiresAt,
  };
  const hello: PairHello = {
    kind: "hello",
    clientKey: GOLDEN_VECTOR.clientKey,
    deviceKey: GOLDEN_VECTOR.deviceKey,
    deviceId: GOLDEN_VECTOR.deviceId,
    proof: GOLDEN_VECTOR.pairProof,
  };
  const { sas, session: hostSession } = await receivePair(invite, hello, hostPriv);
  const [toHostKey, toClientKey] = await Promise.all([
    crypto.subtle.importKey(
      "raw",
      fromHex(GOLDEN_VECTOR.toHostHex),
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    ),
    crypto.subtle.importKey(
      "raw",
      fromHex(GOLDEN_VECTOR.toClientHex),
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    ),
  ]);
  const clientSession: RemoteSession = {
    deviceId: GOLDEN_VECTOR.deviceId,
    signingKey: GOLDEN_VECTOR.signingKey,
    writeKey: toHostKey,
    readKey: toClientKey,
    identity: identityPriv,
  };
  return { hostPriv, clientPriv, sas, hostSession, clientSession, toHostKey, toClientKey };
}

describe("surface-bridge Track 0 cross-language golden vectors", () => {
  it("derives cobyte.pair.v1 directional keys and exact 6-char SAS from deterministic inputs", async () => {
    const [hostPub, clientPub, devicePub] = await Promise.all([
      crypto.subtle.importKey(
        "jwk",
        publicJwk(GOLDEN_HOST_ECDH_JWK),
        { name: "ECDH", namedCurve: "P-256" },
        true,
        [],
      ),
      crypto.subtle.importKey(
        "jwk",
        publicJwk(GOLDEN_CLIENT_ECDH_JWK),
        { name: "ECDH", namedCurve: "P-256" },
        true,
        [],
      ),
      crypto.subtle.importKey(
        "jwk",
        publicJwk(GOLDEN_CLIENT_IDENTITY_JWK),
        { name: "ECDSA", namedCurve: "P-256" },
        true,
        ["verify"],
      ),
    ]);
    expect(await publicKey(hostPub)).toBe(GOLDEN_VECTOR.hostKey);
    expect(await publicKey(clientPub)).toBe(GOLDEN_VECTOR.clientKey);
    expect(await publicKey(devicePub)).toBe(GOLDEN_VECTOR.deviceKey);

    const { clientPriv, sas, hostSession } = await createGoldenSessions();
    const sharedSecret = await crypto.subtle.deriveBits(
      { name: "ECDH", public: hostPub },
      clientPriv,
      256,
    );
    expect(toHex(sharedSecret)).toBe(GOLDEN_VECTOR.sharedSecretHex);

    const transcript = utf8Encoder.encode(
      JSON.stringify([
        "cobyte.pair.v1",
        GOLDEN_VECTOR.hostKey,
        GOLDEN_VECTOR.signingKey,
        GOLDEN_VECTOR.clientKey,
        GOLDEN_VECTOR.deviceKey,
        GOLDEN_VECTOR.deviceId,
      ]),
    );
    const transcriptDigest = await crypto.subtle.digest("SHA-256", transcript);
    expect(toHex(transcriptDigest)).toBe(GOLDEN_VECTOR.transcriptDigestHex);

    const salt = await crypto.subtle.digest(
      "SHA-256",
      utf8Encoder.encode(JSON.stringify([GOLDEN_VECTOR.inviteCode, base64url(transcriptDigest)])),
    );
    expect(toHex(salt)).toBe(GOLDEN_VECTOR.saltHex);

    const hkdfKey = await crypto.subtle.importKey("raw", sharedSecret, "HKDF", false, [
      "deriveBits",
    ]);
    const kdf = (info: string) => ({
      name: "HKDF",
      hash: "SHA-256",
      salt,
      info: utf8Encoder.encode(info),
    });
    const [toHostRaw, toClientRaw, sasBits] = await Promise.all([
      crypto.subtle.deriveBits(kdf("request"), hkdfKey, 256),
      crypto.subtle.deriveBits(kdf("reply"), hkdfKey, 256),
      crypto.subtle.deriveBits(kdf("sas"), hkdfKey, 32),
    ]);
    expect(toHex(toHostRaw)).toBe(GOLDEN_VECTOR.toHostHex);
    expect(toHex(toClientRaw)).toBe(GOLDEN_VECTOR.toClientHex);
    expect(toHex(sasBits)).toBe(GOLDEN_VECTOR.sasBitsHex);

    const derivedSas = (new DataView(sasBits).getUint32(0) % 1_000_000).toString().padStart(6, "0");
    expect(derivedSas).toBe(GOLDEN_VECTOR.sas);
    expect(sas).toBe(GOLDEN_VECTOR.sas);
    expect(hostSession.deviceId).toBe(GOLDEN_VECTOR.deviceId);
  });

  it("builds cobyte.req.v1 AAD JSON with exact bytes matching remote.ts openRequest", async () => {
    const aadJson = JSON.stringify([
      "cobyte.req.v1",
      GOLDEN_VECTOR.deviceId,
      GOLDEN_VECTOR.reqNonce,
      GOLDEN_VECTOR.reqTime,
    ]);
    expect(aadJson).toBe(GOLDEN_VECTOR.reqAadJson);
    const aadBytes = utf8Encoder.encode(aadJson);
    expect(toHex(aadBytes)).toBe(GOLDEN_VECTOR.reqAadHex);

    const { hostSession, toHostKey } = await createGoldenSessions();
    const ciphertext = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: GOLDEN_VECTOR.reqIv, additionalData: aadBytes },
      toHostKey,
      utf8Encoder.encode(JSON.stringify({ op: "ping", params: { seq: 1 } })),
    );
    expect(base64url(ciphertext)).toBe(GOLDEN_VECTOR.reqBody);

    const wire: RemoteRequest = {
      kind: "req",
      deviceId: GOLDEN_VECTOR.deviceId,
      nonce: GOLDEN_VECTOR.reqNonce,
      time: GOLDEN_VECTOR.reqTime,
      body: GOLDEN_VECTOR.reqBody,
      proof: GOLDEN_VECTOR.reqProof,
    };
    expect(fromBase64url(wire.proof)).toHaveLength(64);
    await expect(openRequest(hostSession, wire)).resolves.toEqual({
      op: "ping",
      params: { seq: 1 },
    });
  });

  it("builds cobyte.reply.v1 AAD JSON with exact bytes matching remote.ts openReply", async () => {
    const aadJson = JSON.stringify([
      "cobyte.reply.v1",
      "cobyte.req.v1",
      GOLDEN_VECTOR.deviceId,
      GOLDEN_VECTOR.reqNonce,
      GOLDEN_VECTOR.reqTime,
    ]);
    expect(aadJson).toBe(GOLDEN_VECTOR.replyAadJson);
    const aadBytes = utf8Encoder.encode(aadJson);
    expect(toHex(aadBytes)).toBe(GOLDEN_VECTOR.replyAadHex);

    const { hostSession, clientSession, toClientKey } = await createGoldenSessions();
    const ciphertext = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: GOLDEN_VECTOR.replyIv, additionalData: aadBytes },
      toClientKey,
      utf8Encoder.encode(JSON.stringify({ ok: true, seq: 1 })),
    );
    expect(base64url(ciphertext)).toBe(GOLDEN_VECTOR.replyBody);

    const wire: RemoteRequest = {
      kind: "req",
      deviceId: GOLDEN_VECTOR.deviceId,
      nonce: GOLDEN_VECTOR.reqNonce,
      time: GOLDEN_VECTOR.reqTime,
      body: GOLDEN_VECTOR.reqBody,
      proof: GOLDEN_VECTOR.reqProof,
    };
    const goldenReply = { iv: GOLDEN_VECTOR.replyIvB64u, body: GOLDEN_VECTOR.replyBody };
    await expect(openReply(clientSession, wire, goldenReply)).resolves.toEqual({
      ok: true,
      seq: 1,
    });

    const liveSealed = await sealReply(hostSession, wire, { ok: true, seq: 1 });
    await expect(openReply(clientSession, wire, liveSealed)).resolves.toEqual({
      ok: true,
      seq: 1,
    });
  });

  it("roundtrips 0xc1 request frame with deterministic binary layout", async () => {
    const wire: RemoteRequest = {
      kind: "req",
      deviceId: GOLDEN_VECTOR.deviceId,
      nonce: GOLDEN_VECTOR.reqNonce,
      time: GOLDEN_VECTOR.reqTime,
      body: GOLDEN_VECTOR.reqBody,
      proof: GOLDEN_VECTOR.reqProof,
    };
    const frame = encodeRemoteRequest(wire);
    expect(frame[0]).toBe(0xc1);
    expect(frame).toHaveLength(169);
    expect(toHex(frame.subarray(37, 45))).toBe(GOLDEN_VECTOR.reqTimeBeHex);
    expect(toHex(frame)).toBe(GOLDEN_VECTOR.frameC1Hex);

    const decoded = decodeRemoteBody(frame);
    expect(decoded).toEqual({ compact: true, wire });

    const { hostSession } = await createGoldenSessions();
    await expect(openRequest(hostSession, decoded.wire as RemoteRequest)).resolves.toEqual({
      op: "ping",
      params: { seq: 1 },
    });
  });

  it("roundtrips 0xc2 reply frame with deterministic binary layout", async () => {
    const reply = { iv: GOLDEN_VECTOR.replyIvB64u, body: GOLDEN_VECTOR.replyBody };
    const frame = encodeRemoteReply(reply);
    expect(frame[0]).toBe(0xc2);
    expect(frame).toHaveLength(48);
    expect(toHex(frame)).toBe(GOLDEN_VECTOR.frameC2Hex);

    const decoded = decodeRemoteReply(frame);
    expect(decoded).toEqual(reply);

    const { clientSession } = await createGoldenSessions();
    const wire: RemoteRequest = {
      kind: "req",
      deviceId: GOLDEN_VECTOR.deviceId,
      nonce: GOLDEN_VECTOR.reqNonce,
      time: GOLDEN_VECTOR.reqTime,
      body: GOLDEN_VECTOR.reqBody,
      proof: GOLDEN_VECTOR.reqProof,
    };
    await expect(openReply(clientSession, wire, decoded)).resolves.toEqual({
      ok: true,
      seq: 1,
    });
  });
});
