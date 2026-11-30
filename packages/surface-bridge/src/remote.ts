// @effect-diagnostics globalDate:off cryptoRandomUUID:off -- Browser WebCrypto protocol binds proofs to wall-clock time without an Effect runtime.
import {
  isSafeUiModuleAssetPath,
  verifyUiModuleAssetSha256,
  type UiModuleManifest,
} from "@cobyte/plugin-ui-renderer/moduleProtocol";

export type RemoteCryptoKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const curve = { namedCurve: "P-256" };
const signatureAlgorithm = { name: "ECDSA", hash: "SHA-256" };
const encode = (value: unknown) => encoder.encode(JSON.stringify(value));

export function base64url(bytes: ArrayBuffer | Uint8Array): string {
  const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let text = "";
  for (let offset = 0; offset < input.length; offset += 8192) {
    text += String.fromCharCode(...input.subarray(offset, offset + 8192));
  }
  return btoa(text).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}
export function fromBase64url(text: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/u.test(text)) throw new Error("Invalid binary field");
  return Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (c) =>
    c.charCodeAt(0),
  );
}
export async function publicKey(key: RemoteCryptoKey): Promise<string> {
  return base64url(await crypto.subtle.exportKey("spki", key));
}
export function identityKeys() {
  return crypto.subtle.generateKey({ name: "ECDSA", ...curve }, false, ["sign", "verify"]);
}
export function exchangeKeys() {
  return crypto.subtle.generateKey({ name: "ECDH", ...curve }, false, ["deriveBits"]);
}
export interface RemoteInvite {
  code: string;
  hostKey: string;
  signingKey: string;
  expiresAt: number;
}
export interface RemoteSession {
  deviceId: string;
  signingKey: string;
  writeKey: RemoteCryptoKey;
  readKey: RemoteCryptoKey;
  identity: RemoteCryptoKey;
}
export interface PairHello {
  kind: "hello";
  clientKey: string;
  deviceKey: string;
  deviceId: string;
  proof: string;
}
export interface RemoteRequest {
  kind: "req";
  deviceId: string;
  nonce: string;
  time: number;
  body: string;
  proof: string;
}
interface RemoteReply {
  iv: string;
  body: string;
}
export interface SignedModule {
  manifest: UiModuleManifest;
  signature: string;
  asset: string;
}

async function derivePair(
  invite: RemoteInvite,
  hello: Omit<PairHello, "proof">,
  localKey: RemoteCryptoKey,
  remoteKey: string,
) {
  const pub = await crypto.subtle.importKey(
    "spki",
    fromBase64url(remoteKey),
    { name: "ECDH", ...curve },
    false,
    [],
  );
  const secret = await crypto.subtle.deriveBits({ name: "ECDH", public: pub }, localKey, 256);
  const material = await crypto.subtle.importKey("raw", secret, "HKDF", false, [
    "deriveBits",
    "deriveKey",
  ]);
  new Uint8Array(secret).fill(0);
  const transcript = encode([
    "cobyte.pair.v1",
    invite.hostKey,
    invite.signingKey,
    hello.clientKey,
    hello.deviceKey,
    hello.deviceId,
  ]);
  const salt = await crypto.subtle.digest(
    "SHA-256",
    encode([invite.code, base64url(await crypto.subtle.digest("SHA-256", transcript))]),
  );
  const kdf = (domain: string) => ({
    name: "HKDF",
    hash: "SHA-256",
    salt,
    info: encoder.encode(domain),
  });
  const key = (label: string) =>
    crypto.subtle.deriveKey(kdf(label), material, { name: "AES-GCM", length: 256 }, false, [
      "encrypt",
      "decrypt",
    ]);
  const [toHost, toClient, bits] = await Promise.all([
    key("request"),
    key("reply"),
    crypto.subtle.deriveBits(kdf("sas"), material, 32),
  ]);
  const sas = (new DataView(bits).getUint32(0) % 1_000_000).toString().padStart(6, "0");
  return { toHost, toClient, sas, transcript };
}

/** Bind both public identities, exchange keys and the undisclosed fragment secret into the SAS. */
export async function beginPair(invite: RemoteInvite) {
  const [exchange, identity] = await Promise.all([exchangeKeys(), identityKeys()]);
  const hello = {
    kind: "hello" as const,
    deviceId: crypto.randomUUID(),
    clientKey: await publicKey(exchange.publicKey),
    deviceKey: await publicKey(identity.publicKey),
  };
  const { toHost, toClient, sas, transcript } = await derivePair(
    invite,
    hello,
    exchange.privateKey,
    invite.hostKey,
  );
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const tag = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: transcript },
      toHost,
      new Uint8Array(),
    ),
  );
  const session: RemoteSession = {
    deviceId: hello.deviceId,
    signingKey: invite.signingKey,
    writeKey: toHost,
    readKey: toClient,
    identity: identity.privateKey,
  };
  return { session, hello: { ...hello, proof: base64url(new Uint8Array([...iv, ...tag])) }, sas };
}
export async function receivePair(
  invite: RemoteInvite,
  hello: PairHello,
  privateKey: RemoteCryptoKey,
) {
  const { toHost, toClient, sas, transcript } = await derivePair(
    invite,
    hello,
    privateKey,
    hello.clientKey,
  );
  const proof = fromBase64url(hello.proof);
  if (proof.length !== 28) throw new Error("Invalid pairing proof");
  await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: proof.subarray(0, 12), additionalData: transcript },
    toHost,
    proof.subarray(12),
  );
  const identity = await crypto.subtle.importKey(
    "spki",
    fromBase64url(hello.deviceKey),
    { name: "ECDSA", ...curve },
    false,
    ["verify"],
  );
  return {
    sas,
    session: {
      deviceId: hello.deviceId,
      signingKey: invite.signingKey,
      readKey: toHost,
      writeKey: toClient,
      identity,
    } satisfies RemoteSession,
  };
}
const header = (wire: Pick<RemoteRequest, "deviceId" | "nonce" | "time">) => [
  "cobyte.req.v1",
  wire.deviceId,
  wire.nonce,
  wire.time,
];
export async function sealRequest(
  session: RemoteSession,
  op: string,
  params: unknown,
): Promise<RemoteRequest> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const wire = {
    kind: "req" as const,
    deviceId: session.deviceId,
    nonce: base64url(iv),
    time: Date.now(),
  };
  const body = base64url(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: encode(header(wire)) },
      session.writeKey,
      encode({ op, params }),
    ),
  );
  const proof = base64url(
    await crypto.subtle.sign(signatureAlgorithm, session.identity, encode([...header(wire), body])),
  );
  return { ...wire, body, proof };
}
export async function openRequest(
  session: RemoteSession,
  wire: RemoteRequest,
): Promise<{ op: string; params: unknown }> {
  const valid = await crypto.subtle.verify(
    signatureAlgorithm,
    session.identity,
    fromBase64url(wire.proof),
    encode([...header(wire), wire.body]),
  );
  if (!valid) throw new Error("Invalid device signature");
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromBase64url(wire.nonce), additionalData: encode(header(wire)) },
    session.readKey,
    fromBase64url(wire.body),
  );
  const value: unknown = JSON.parse(decoder.decode(plain));
  if (
    !value ||
    typeof value !== "object" ||
    !("op" in value) ||
    typeof value.op !== "string" ||
    !("params" in value)
  )
    throw new Error("Invalid operation");
  return { op: value.op, params: value.params };
}
export async function sealReply(
  session: RemoteSession,
  wire: RemoteRequest,
  value: unknown,
): Promise<RemoteReply> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const body = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encode(["cobyte.reply.v1", ...header(wire)]) },
    session.writeKey,
    encode(value),
  );
  return { iv: base64url(iv), body: base64url(body) };
}
export async function openReply(
  session: RemoteSession,
  wire: RemoteRequest,
  reply: unknown,
): Promise<unknown> {
  if (
    !reply ||
    typeof reply !== "object" ||
    !("iv" in reply) ||
    typeof reply.iv !== "string" ||
    !("body" in reply) ||
    typeof reply.body !== "string"
  )
    throw new Error("Invalid encrypted response");
  return JSON.parse(
    decoder.decode(
      await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: fromBase64url(reply.iv),
          additionalData: encode(["cobyte.reply.v1", ...header(wire)]),
        },
        session.readKey,
        fromBase64url(reply.body),
      ),
    ),
  );
}

export async function signModule(
  identity: RemoteCryptoKey,
  manifest: UiModuleManifest,
  bytes: Uint8Array,
): Promise<SignedModule> {
  const signature = await crypto.subtle.sign(
    signatureAlgorithm,
    identity,
    encode(["cobyte.module.v1", manifest]),
  );
  return { manifest, signature: base64url(signature), asset: base64url(bytes) };
}
export async function verifySignedModule(
  signingKey: string,
  bundle: SignedModule,
): Promise<Uint8Array<ArrayBuffer>> {
  const { manifest, signature, asset } = bundle;
  const descriptor = manifest.assets[0];
  if (
    manifest.assets.length !== 1 ||
    !descriptor ||
    descriptor.kind !== "esm" ||
    descriptor.path !== manifest.entryPath ||
    !isSafeUiModuleAssetPath(descriptor.path) ||
    !manifest.surfaces.includes("mobile-pwa")
  )
    throw new Error("Unsupported module manifest");
  const key = await crypto.subtle.importKey(
    "spki",
    fromBase64url(signingKey),
    { name: "ECDSA", ...curve },
    false,
    ["verify"],
  );
  if (
    !(await crypto.subtle.verify(
      signatureAlgorithm,
      key,
      fromBase64url(signature),
      encode(["cobyte.module.v1", manifest]),
    ))
  )
    throw new Error("Invalid module signature");
  const bytes = fromBase64url(asset);
  if (!(await verifyUiModuleAssetSha256(bytes, descriptor.sha256)).ok)
    throw new Error("Module digest mismatch");
  return bytes;
}
