import { base64url, fromBase64url, type RemoteRequest } from "./remote.ts";

const text = new TextEncoder();
const utf8 = new TextDecoder("utf-8", { fatal: true });
// A signed request carries its canonical UUID, uint64 Unix milliseconds, GCM IV,
// raw P-256 signature, and ciphertext with the full 16-byte authentication tag.
const requestTag = 0xc1;
const replyTag = 0xc2;
const timeOffset = 1 + 36;
const nonceOffset = timeOffset + 8;
const proofOffset = nonceOffset + 12;
const bodyOffset = proofOffset + 64;
const replyBodyOffset = 1 + 12;

/** Serialize the existing signed envelope without changing any authenticated fields. */
export function encodeRemoteRequest(wire: RemoteRequest): Uint8Array<ArrayBuffer> {
  const id = text.encode(wire.deviceId);
  const nonce = fromBase64url(wire.nonce);
  const proof = fromBase64url(wire.proof);
  const body = fromBase64url(wire.body);
  if (id.length !== 36 || nonce.length !== 12 || proof.length !== 64 || body.length < 16)
    throw new Error("Invalid encrypted request");
  const bytes = new Uint8Array(bodyOffset + body.length);
  bytes[0] = requestTag;
  bytes.set(id, 1);
  new DataView(bytes.buffer).setBigUint64(timeOffset, BigInt(wire.time));
  bytes.set(nonce, nonceOffset);
  bytes.set(proof, proofOffset);
  bytes.set(body, bodyOffset);
  return bytes;
}

/** The version byte cannot begin a UTF-8 JSON document. Older clients can send JSON on the same route. */
export function decodeRemoteBody(bytes: Uint8Array): { compact: boolean; wire: unknown } {
  if (bytes[0] !== requestTag) return { compact: false, wire: JSON.parse(utf8.decode(bytes)) };
  if (bytes.length < bodyOffset + 16) throw new Error("Truncated encrypted request");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const wire: RemoteRequest = {
    kind: "req",
    deviceId: utf8.decode(bytes.subarray(1, timeOffset)),
    time: Number(view.getBigUint64(timeOffset)),
    nonce: base64url(bytes.subarray(nonceOffset, proofOffset)),
    proof: base64url(bytes.subarray(proofOffset, bodyOffset)),
    body: base64url(bytes.subarray(bodyOffset)),
  };
  return { compact: true, wire };
}

export function encodeRemoteReply(reply: unknown): Uint8Array<ArrayBuffer> {
  if (
    !reply ||
    typeof reply !== "object" ||
    !("iv" in reply) ||
    typeof reply.iv !== "string" ||
    !("body" in reply) ||
    typeof reply.body !== "string"
  )
    throw new Error("Invalid encrypted reply");
  const iv = fromBase64url(reply.iv);
  const body = fromBase64url(reply.body);
  if (iv.length !== 12 || body.length < 16) throw new Error("Invalid encrypted reply");
  const bytes = new Uint8Array(replyBodyOffset + body.length);
  bytes[0] = replyTag;
  bytes.set(iv, 1);
  bytes.set(body, replyBodyOffset);
  return bytes;
}

export function decodeRemoteReply(bytes: Uint8Array) {
  if (bytes[0] !== replyTag || bytes.length < replyBodyOffset + 16)
    throw new Error("Invalid encrypted reply");
  return {
    iv: base64url(bytes.subarray(1, replyBodyOffset)),
    body: base64url(bytes.subarray(replyBodyOffset)),
  };
}
