import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import { buildPagesHeaders, framePolicy } from "../../../apps/remote/headers.mjs";
import {
  buildCohostedWranglerConfig,
  resolveWranglerExecutable,
  stageAndVerify,
  validateWranglerToml,
  verifyStagedAssets,
  verifyWorkerSources,
} from "../scripts/stage-deploy.mjs";
import worker, { RelayHub } from "../src/index.ts";
import { APP_CSP, FRAME_CSP, extractEdgePeerIp, sha256Base64Url } from "../src/security.ts";
import { YamuxClientSession } from "../src/yamux.ts";

const { describe, it } = NodeTest;
const assert = NodeAssert.default;

const HEADER_SIZE = 12;
const TYPE_DATA = 0x0;
const TYPE_WINDOW_UPDATE = 0x1;
const TYPE_GO_AWAY = 0x3;
const FLAG_SYN = 0x1;
const FLAG_FIN = 0x4;
const FLAG_RST = 0x8;

function encodeFrame(
  type: number,
  flags: number,
  streamId: number,
  length: number,
  payload?: Uint8Array,
): ArrayBuffer {
  const bytes = new Uint8Array(HEADER_SIZE + (payload?.byteLength ?? 0));
  const view = new DataView(bytes.buffer);
  view.setUint8(0, 0);
  view.setUint8(1, type);
  view.setUint16(2, flags, false);
  view.setUint32(4, streamId >>> 0, false);
  view.setUint32(8, length >>> 0, false);
  if (payload) {
    bytes.set(payload, HEADER_SIZE);
  }
  return bytes.buffer;
}

function parseHeaders(packet: Uint8Array): Array<{
  type: number;
  flags: number;
  streamId: number;
  length: number;
}> {
  const headers: Array<{ type: number; flags: number; streamId: number; length: number }> = [];
  let offset = 0;
  while (offset + HEADER_SIZE <= packet.byteLength) {
    const view = new DataView(packet.buffer, packet.byteOffset + offset, HEADER_SIZE);
    const type = view.getUint8(1);
    const flags = view.getUint16(2, false);
    const streamId = view.getUint32(4, false);
    const length = view.getUint32(8, false);
    headers.push({ type, flags, streamId, length });
    offset += HEADER_SIZE + (type === TYPE_DATA ? length : 0);
  }
  return headers;
}

class MockSocket {
  readonly sent: Array<Uint8Array> = [];
  readonly closedWith: Array<{ code?: number; reason?: string }> = [];
  private attachment: unknown = null;
  onSend?: (bytes: Uint8Array) => void;

  send(data: ArrayBuffer | ArrayBufferView | string): void {
    const bytes =
      typeof data === "string"
        ? new TextEncoder().encode(data)
        : data instanceof ArrayBuffer
          ? new Uint8Array(data.slice(0))
          : new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
    this.sent.push(bytes);
    this.onSend?.(bytes);
  }

  close(code?: number, reason?: string): void {
    this.closedWith.push({
      ...(code !== undefined ? { code } : {}),
      ...(reason !== undefined ? { reason } : {}),
    });
  }

  serializeAttachment(value: unknown): void {
    this.attachment = structuredClone(value);
  }

  deserializeAttachment(): unknown {
    return this.attachment;
  }
}

class MockStorage {
  readonly map = new Map<string, unknown>();
  alarmAt: number | null = null;

  async list<T>(options?: { prefix?: string; limit?: number }): Promise<Map<string, T>> {
    const out = new Map<string, T>();
    const prefix = options?.prefix ?? "";
    const limit = options?.limit ?? Infinity;
    for (const [k, v] of this.map) {
      if (k.startsWith(prefix)) {
        out.set(k, v as T);
        if (out.size >= limit) break;
      }
    }
    return out;
  }

  async put(key: string, value: unknown): Promise<void> {
    this.map.set(key, structuredClone(value));
  }

  async delete(keys: string | Array<string>): Promise<void> {
    if (Array.isArray(keys)) {
      for (const k of keys) this.map.delete(k);
    } else {
      this.map.delete(keys);
    }
  }

  async getAlarm(): Promise<number | null> {
    return this.alarmAt;
  }

  async setAlarm(time: number): Promise<void> {
    this.alarmAt = time;
  }

  async deleteAlarm(): Promise<void> {
    this.alarmAt = null;
  }
}

function createMockDurableObjectState(storage: MockStorage, sockets: Array<MockSocket> = []) {
  return {
    storage,
    getWebSockets: () => sockets,
    acceptWebSocket: (ws: MockSocket) => {
      sockets.push(ws);
    },
  };
}

describe("cobyte-relay-cf security and static CSP routing", () => {
  it("ignores caller-supplied X-Forwarded-For and falls back to unknown-peer", () => {
    const spoofed = new Request("https://relay.example.com/v1/remote/exchange", {
      headers: { "X-Forwarded-For": "203.0.113.9, 198.51.100.1" },
    });
    assert.equal(extractEdgePeerIp(spoofed), "unknown-peer");

    const edge = new Request("https://relay.example.com/v1/remote/exchange", {
      headers: {
        "CF-Connecting-IP": "198.51.100.42",
        "X-Forwarded-For": "203.0.113.9",
      },
    });
    assert.equal(extractEdgePeerIp(edge), "198.51.100.42");
  });

  it("applies FRAME_CSP to both .html and canonical /module static paths", async () => {
    const env = {
      RELAY_HUB: {} as never,
      ASSETS: {
        fetch: async () =>
          new Response("<!doctype html><script></script>", {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          }),
      },
    };

    for (const path of ["/module", "/module.html", "/remote/module", "/remote/module.html"]) {
      const response = await worker.fetch!(
        new Request(`https://relay.example.com${path}`),
        env as never,
        {} as never,
      );
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("Content-Security-Policy"), FRAME_CSP);
    }

    const appResponse = await worker.fetch!(
      new Request("https://relay.example.com/"),
      env as never,
      {} as never,
    );
    assert.equal(appResponse.headers.get("Content-Security-Policy"), APP_CSP);

    const healthResponse = await worker.fetch!(
      new Request("https://relay.example.com/healthz"),
      env as never,
      {} as never,
    );
    assert.equal(healthResponse.status, 200);
    assert.equal(healthResponse.headers.get("X-CoByte-Relay-Impl"), "cloudflare-worker");

    const pagesHeaders = buildPagesHeaders();
    for (const path of ["/module", "/module.html", "/remote/module", "/remote/module.html"]) {
      assert.ok(
        pagesHeaders.includes(
          `${path}\n  ! Content-Security-Policy\n  Content-Security-Policy: ${framePolicy}`,
        ),
      );
    }
  });
});

describe("YamuxClientSession protocol invariants", () => {
  it("keeps read side alive and credits receive windows after local half-close (FIN)", async () => {
    const socket = new MockSocket();
    const session = new YamuxClientSession(socket as unknown as WebSocket);
    const stream = session.openStream();
    await stream.write(new TextEncoder().encode("req"));
    stream.close();

    // Send 140 KiB (> 128 KiB window update threshold) after local FIN.
    const payload = new Uint8Array(140 * 1024).fill(0x41);
    session.onBinaryMessage(encodeFrame(TYPE_DATA, 0, stream.id, payload.byteLength, payload));
    const received = await stream.read();
    assert.equal(received?.byteLength, payload.byteLength);

    // Must have sent a WindowUpdate crediting the consumed bytes even while locally closed.
    const sentUpdates = socket.sent
      .flatMap(parseHeaders)
      .filter((h) => h.type === TYPE_WINDOW_UPDATE && h.streamId === stream.id && h.flags === 0);
    assert.ok(sentUpdates.some((u) => u.length === payload.byteLength));

    session.onBinaryMessage(encodeFrame(TYPE_WINDOW_UPDATE, FLAG_FIN, stream.id, 0));
    assert.equal(await stream.read(), null);
  });

  it("emits FIN followed by RST on reset() and rejects peer-initiated WindowUpdate(SYN)", async () => {
    const socket = new MockSocket();
    const session = new YamuxClientSession(socket as unknown as WebSocket);
    const stream = session.openStream();
    await stream.write(new Uint8Array([1, 2, 3]));
    socket.sent.length = 0;

    stream.reset("cancelled");
    const resetHeaders = socket.sent.flatMap(parseHeaders);
    assert.equal(resetHeaders.length, 2);
    assert.equal(resetHeaders[0]?.flags, FLAG_FIN);
    assert.equal(resetHeaders[1]?.flags, FLAG_RST);

    // Peer-initiated SYN on even stream ID 2 must be rejected with RST.
    socket.sent.length = 0;
    session.onBinaryMessage(encodeFrame(TYPE_WINDOW_UPDATE, FLAG_SYN, 2, 0));
    const reply = socket.sent.flatMap(parseHeaders);
    assert.equal(reply.length, 1);
    assert.equal(reply[0]?.type, TYPE_WINDOW_UPDATE);
    assert.equal(reply[0]?.flags, FLAG_RST);
    assert.equal(reply[0]?.streamId, 2);
  });

  it("drains active streams on normal GoAway before closing socket and closes immediately on error GoAway", async () => {
    const socket = new MockSocket();
    let closedCount = 0;
    const session = new YamuxClientSession(socket as unknown as WebSocket, {
      onClosed: () => {
        closedCount += 1;
      },
    });
    const stream = session.openStream();
    await stream.write(new Uint8Array([9]));

    session.onBinaryMessage(encodeFrame(TYPE_GO_AWAY, 0, 0, 0));
    assert.equal(session.isDraining(), true);
    assert.equal(session.isClosed(), false);
    assert.throws(() => session.openStream());
    assert.equal(socket.closedWith.length, 0);

    // Finish active stream cleanly -> triggers clean socket close.
    const replyBytes = new TextEncoder().encode("ok");
    session.onBinaryMessage(
      encodeFrame(TYPE_DATA, FLAG_FIN, stream.id, replyBytes.byteLength, replyBytes),
    );
    assert.deepEqual(await stream.read(), replyBytes);
    stream.close();
    assert.equal(session.isClosed(), true);
    assert.equal(closedCount, 1);
    assert.equal(socket.closedWith[0]?.code, 1000);

    // Error GoAway closes immediately even with an active stream.
    const errSocket = new MockSocket();
    const errSession = new YamuxClientSession(errSocket as unknown as WebSocket);
    const errStream = errSession.openStream();
    await errStream.write(new Uint8Array([1]));
    errSession.onBinaryMessage(encodeFrame(TYPE_GO_AWAY, 0, 0, 1));
    assert.equal(errSession.isClosed(), true);
    assert.equal(errSocket.closedWith[0]?.code, 1002);
  });

  it("rejects declared DATA lengths exceeding remaining receive window as soon as the header completes", async () => {
    const socket = new MockSocket();
    const session = new YamuxClientSession(socket as unknown as WebSocket);
    const stream = session.openStream();
    await stream.write(new Uint8Array([1]));

    // Send 12-byte header byte-by-byte declaring 300 KiB (> 256 KiB initial receive window) without sending payload.
    const oversizedHeader = new Uint8Array(encodeFrame(TYPE_DATA, 0, stream.id, 300 * 1024));
    for (let i = 0; i < oversizedHeader.byteLength; i += 1) {
      session.onBinaryMessage(oversizedHeader.slice(i, i + 1).buffer);
    }

    assert.equal(session.isClosed(), true);
    assert.equal(socket.closedWith[0]?.code, 1002);
  });
});

describe("RelayHub durability, resource bounds, and response semantics", () => {
  it("persists anonymous failure-breaker windows across hibernation and prunes them via alarm", async () => {
    const storage = new MockStorage();
    const env = { RELAY_HUB: {} as never };
    const hub1 = new RelayHub(createMockDurableObjectState(storage) as never, env);

    for (let i = 0; i < 7; i += 1) {
      const res = await hub1.fetch(
        new Request("https://relay.example.com/v1/remote/exchange", {
          method: "POST",
          headers: {
            "X-CoByte-Edge-Peer": "198.51.100.7",
            Authorization: "Bearer unknown-route-token-0123456789abcdef",
          },
          body: new Uint8Array([1]),
        }),
      );
      assert.equal(res.status, 401);
    }

    // 8th failure triggers 429 and persists hashed breaker entry.
    const eighth = await hub1.fetch(
      new Request("https://relay.example.com/v1/remote/exchange", {
        method: "POST",
        headers: {
          "X-CoByte-Edge-Peer": "198.51.100.7",
          Authorization: "Bearer unknown-route-token-0123456789abcdef",
        },
        body: new Uint8Array([1]),
      }),
    );
    assert.equal(eighth.status, 429);
    assert.equal(eighth.headers.get("Retry-After"), "60");
    assert.equal(storage.map.size, 1);
    const storedKey = Array.from(storage.map.keys())[0]!;
    assert.ok(storedKey.startsWith("breaker:"));
    assert.ok(!storedKey.includes("198.51.100.7"));

    // Brand-new instance simulating wakeup after hibernation must keep denying the peer.
    const hub2 = new RelayHub(createMockDurableObjectState(storage) as never, env);
    const afterWake = await hub2.fetch(
      new Request("https://relay.example.com/v1/remote/exchange", {
        method: "POST",
        headers: {
          "X-CoByte-Edge-Peer": "198.51.100.7",
          Authorization: "Bearer unknown-route-token-0123456789abcdef",
        },
        body: new Uint8Array([1]),
      }),
    );
    assert.equal(afterWake.status, 429);

    // Expire stored window and run alarm() -> entry and alarm are cleaned up.
    storage.map.set(storedKey, { count: 8, end: 1 });
    const hub3 = new RelayHub(createMockDurableObjectState(storage) as never, env);
    await hub3.alarm();
    assert.equal(storage.map.size, 0);
    assert.equal(storage.alarmAt, null);
  });

  it("returns null body for valid 204 responses, releases slots on aborted uploads, and closes sockets reciprocally", async () => {
    const routeToken = "valid-route-token-0123456789abcdefghijklmnopqrstuvwxyz";
    const routeDigest = await sha256Base64Url(routeToken);
    const socket = new MockSocket();
    socket.serializeAttachment({
      route: routeDigest,
      nextStreamId: 1,
      lastActivityAt: 1_800_000_000_000,
      pendingPingId: null,
      pendingPingAt: null,
    });

    const storage = new MockStorage();
    const hub = new RelayHub(createMockDurableObjectState(storage, [socket]) as never, {
      RELAY_HUB: {} as never,
    });

    // Respond with HTTP 204 No Content as soon as the host socket receives a yamux stream request.
    socket.onSend = (packet) => {
      const headers = parseHeaders(packet);
      const dataHeader = headers.find((h) => h.type === TYPE_DATA);
      if (!dataHeader) return;
      const reply = new TextEncoder().encode(
        "HTTP/1.1 204 No Content\r\nContent-Length: 0\r\n\r\n",
      );
      queueMicrotask(() => {
        hub.webSocketMessage(
          socket as unknown as WebSocket,
          encodeFrame(TYPE_DATA, FLAG_FIN, dataHeader.streamId, reply.byteLength, reply),
        );
      });
    };

    const res204 = await hub.fetch(
      new Request("https://relay.example.com/v1/remote/exchange", {
        method: "POST",
        headers: {
          "X-CoByte-Edge-Peer": "198.51.100.8",
          Authorization: `Bearer ${routeToken}`,
          "Content-Length": "4",
        },
        body: new Uint8Array([1, 2, 3, 4]),
      }),
    );
    assert.equal(res204.status, 204);
    assert.equal(res204.body, null);

    // Aborted slow upload must return 408 and cancel the active body reader cleanly.
    const abortController = new AbortController();
    let cancelledStream = false;
    let pulls = 0;
    const stalledBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls === 1) {
          controller.enqueue(new Uint8Array([1]));
          return;
        }
        queueMicrotask(() => abortController.abort());
        return new Promise<void>(() => {});
      },
      cancel() {
        cancelledStream = true;
      },
    });
    const stalledReq = new Request("https://relay.example.com/v1/remote/exchange", {
      method: "POST",
      headers: {
        "X-CoByte-Edge-Peer": "198.51.100.9",
        Authorization: `Bearer ${routeToken}`,
      },
      body: stalledBody,
      duplex: "half",
      signal: abortController.signal,
    } as RequestInit);
    const abortedRes = await hub.fetch(stalledReq);
    assert.equal(abortedRes.status, 408);
    assert.equal(cancelledStream, true);

    // Reciprocal close maps reserved code 1005 to 1000.
    hub.webSocketClose(socket as unknown as WebSocket, 1005, "gone", false);
    assert.equal(socket.closedWith.at(-1)?.code, 1000);
  });
});

describe("cobyte-relay-cf staging, CSP, zero-effect, and wrangler.toml validators", () => {
  async function writeValidRemoteFixture(
    repoRoot: string,
    options: { readonly apiOrigin?: string; readonly includeManifest?: boolean } = {},
  ) {
    const apiOrigin = options.apiOrigin ?? "";
    const distDir = NodePath.join(repoRoot, "apps", "remote", "dist");
    const appJsContent = "export const ok = 1;";
    await NodeFSP.mkdir(NodePath.join(distDir, "assets"), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(distDir, "index.html"), "<!doctype html><html></html>");
    await NodeFSP.writeFile(NodePath.join(distDir, "module.html"), "<!doctype html><html></html>");
    await NodeFSP.writeFile(NodePath.join(distDir, "module-frame.js"), "console.log('frame');");
    await NodeFSP.writeFile(NodePath.join(distDir, "module-frame.css"), "body{margin:0;}");
    await NodeFSP.writeFile(NodePath.join(distDir, "manifest.webmanifest"), "{}");
    const precacheFiles = [
      "index.html",
      "icon.svg",
      "manifest.webmanifest",
      "module.html",
      "module-frame.js",
      "module-frame.css",
      "assets/app.js",
      "assets/app.css",
    ];
    await NodeFSP.writeFile(
      NodePath.join(distDir, "offline-worker.js"),
      `const list = ${JSON.stringify(precacheFiles)}.map((file) => new URL(file, self.registration.scope).href);\n`,
    );
    await NodeFSP.writeFile(NodePath.join(distDir, "icon.svg"), "<svg></svg>");
    await NodeFSP.writeFile(NodePath.join(distDir, ".nojekyll"), "");
    await NodeFSP.writeFile(NodePath.join(distDir, "_headers"), buildPagesHeaders(apiOrigin));
    await NodeFSP.writeFile(NodePath.join(distDir, "assets", "app.js"), appJsContent);
    await NodeFSP.writeFile(NodePath.join(distDir, "assets", "app.css"), "body{}");

    const manifestPath = NodePath.join(
      repoRoot,
      "apps",
      "remote",
      "node_modules",
      ".cache",
      "zero-effect-manifest.json",
    );
    if (options.includeManifest !== false) {
      await NodeFSP.mkdir(NodePath.dirname(manifestPath), { recursive: true });
      const digest = NodeCrypto.createHash("sha256").update(appJsContent, "utf8").digest("hex");
      await NodeFSP.writeFile(
        manifestPath,
        JSON.stringify({ verifiedBy: "vite-guardBundle", chunks: { "assets/app.js": digest } }),
        "utf8",
      );
    }
    return { distDir, manifestPath };
  }

  async function writeTempRelayFixture(tempRelayDir: string, realRelayDir: string) {
    await NodeFSP.mkdir(NodePath.join(tempRelayDir, "src"), { recursive: true });
    const baseToml = await NodeFSP.readFile(NodePath.join(realRelayDir, "wrangler.toml"), "utf8");
    await NodeFSP.writeFile(NodePath.join(tempRelayDir, "wrangler.toml"), baseToml, "utf8");
    await NodeFSP.writeFile(
      NodePath.join(tempRelayDir, "src", "index.ts"),
      'export class RelayHub {}\nexport default { async fetch() { return new Response("ok"); } };\n',
      "utf8",
    );
  }

  it("validates committed wrangler.toml, allowlists [vars], rejects quoted/inline secrets, and never echoes secret values", async () => {
    const relayDir = NodePath.resolve(import.meta.dirname, "..");
    const baseToml = await NodeFSP.readFile(NodePath.join(relayDir, "wrangler.toml"), "utf8");
    const baseCheck = validateWranglerToml(baseToml, { baseDir: relayDir, requireAssets: false });
    assert.equal(baseCheck.ok, true, baseCheck.errors.join("\n"));

    const tmpDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cobyte-cf-toml-"));
    try {
      const fakePublic = NodePath.join(tmpDir, "public");
      await NodeFSP.mkdir(fakePublic, { recursive: true });
      const cohosted = buildCohostedWranglerConfig(baseToml, {
        mainRelative: NodePath.relative(tmpDir, NodePath.join(relayDir, "src", "index.ts")),
        assetsDirRelative: "./public",
      });
      const cohostedCheck = validateWranglerToml(cohosted, {
        baseDir: tmpDir,
        requireAssets: true,
        expectedAssetsDir: fakePublic,
      });
      assert.equal(cohostedCheck.ok, true, cohostedCheck.errors.join("\n"));

      const allowlistedVars = `${baseToml}\n[vars]\nALLOWED_ORIGINS = "https://remote.example.pages.dev"\n`;
      const allowlistedCheck = validateWranglerToml(allowlistedVars, { baseDir: relayDir });
      assert.equal(allowlistedCheck.ok, true, allowlistedCheck.errors.join("\n"));

      const sentinel = "SENTINEL_SECRET_NEVER_ECHO_9911_0123456789abcdef";
      for (const secretToml of [
        `${baseToml}\nCOBYTE_RELAY_HOST_TOKEN = "${sentinel}"\n`,
        `${baseToml}\n[vars]\n"COBYTE_RELAY_HOST_TOKEN" = "${sentinel}"\n`,
        `${baseToml}\n[vars]\n'COBYTE_RELAY_HOST_TOKEN' = '${sentinel}'\n`,
        `${baseToml}\nvars."COBYTE_RELAY_HOST_TOKEN" = "${sentinel}"\n`,
        `${baseToml}\nvars = { "COBYTE_RELAY_HOST_TOKEN" = "${sentinel}" }\n`,
        `${baseToml}\n[env.prod.vars]\n"COBYTE_RELAY_HOST_TOKEN" = "${sentinel}"\n`,
      ]) {
        const secretCheck = validateWranglerToml(secretToml, { baseDir: relayDir });
        assert.equal(secretCheck.ok, false);
        assert.ok(secretCheck.errors.some((msg) => msg.includes("plaintext secrets")));
        assert.ok(
          !secretCheck.errors.join("\n").includes(sentinel),
          "Validation errors must never echo secret values",
        );
      }

      // Parser errors must also never echo secret values on malformed lines.
      const malformedWithSecret = `${baseToml}\nBROKEN_LINE_${sentinel}\n`;
      const malformedCheck = validateWranglerToml(malformedWithSecret, { baseDir: relayDir });
      assert.equal(malformedCheck.ok, false);
      assert.ok(!malformedCheck.errors.join("\n").includes(sentinel));

      const unsupportedValueWithSecret = `${baseToml}\nfoo = unquoted_${sentinel}\n`;
      const unsupportedCheck = validateWranglerToml(unsupportedValueWithSecret, {
        baseDir: relayDir,
      });
      assert.equal(unsupportedCheck.ok, false);
      assert.ok(!unsupportedCheck.errors.join("\n").includes(sentinel));

      // Non-allowlisted [vars] key must be rejected even if it does not match a secret name.
      const unallowlistedVar = `${baseToml}\n[vars]\nCUSTOM_FLAG = "enabled"\n`;
      const unallowlistedCheck = validateWranglerToml(unallowlistedVar, { baseDir: relayDir });
      assert.equal(unallowlistedCheck.ok, false);
      assert.ok(unallowlistedCheck.errors.some((msg) => msg.includes("non-secret allowlist")));

      const withTelemetry = baseToml.replace("enabled = false", "enabled = true");
      const telemetryCheck = validateWranglerToml(withTelemetry, { baseDir: relayDir });
      assert.equal(telemetryCheck.ok, false);
      assert.ok(telemetryCheck.errors.some((msg) => msg.includes("enabled = false")));

      const withoutWorkerFirst = cohosted.replace(
        /\nrun_worker_first = true/u,
        "\nrun_worker_first = false",
      );
      const workerFirstCheck = validateWranglerToml(withoutWorkerFirst, {
        baseDir: tmpDir,
        requireAssets: true,
      });
      assert.equal(workerFirstCheck.ok, false);
      assert.ok(workerFirstCheck.errors.some((msg) => msg.includes("run_worker_first = true")));
    } finally {
      await NodeFSP.rm(tmpDir, { recursive: true, force: true });
    }

    const srcCheck = await verifyWorkerSources(NodePath.join(relayDir, "src"));
    assert.equal(srcCheck.ok, true, srcCheck.errors.join("\n"));
  });

  it("stages in isolated temp roots, protects unowned/overlapping targets, enforces split-origin & prerequisite rules, and runs wrangler dry-run", async () => {
    const realRelayDir = NodePath.resolve(import.meta.dirname, "..");
    const tmpDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cobyte-cf-wrangler-"));
    try {
      const tempRepoRoot = NodePath.join(tmpDir, "repo");
      const tempRelayDir = NodePath.join(tempRepoRoot, "infra", "cobyte-relay-cf");
      await writeTempRelayFixture(tempRelayDir, realRelayDir);
      const { distDir, manifestPath } = await writeValidRemoteFixture(tempRepoRoot);

      const logPath = NodePath.join(tmpDir, "args.json");
      const mockJs = NodePath.join(tmpDir, "mock-wrangler.mjs");
      await NodeFSP.writeFile(
        mockJs,
        `import * as fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(logPath)}, JSON.stringify(process.argv.slice(2)));\n`,
        "utf8",
      );
      // oxlint-disable-next-line cobyte/no-global-process-runtime -- Standalone node:test suite selects Windows .cmd vs POSIX mock executable.
      const isWin = NodeOS.platform() === "win32";
      const mockBin = isWin
        ? NodePath.join(tmpDir, "mock-wrangler.cmd")
        : NodePath.join(tmpDir, "mock-wrangler");
      if (isWin) {
        await NodeFSP.writeFile(
          mockBin,
          `@echo off\r\n"${process.execPath}" "${mockJs}" %*\r\n`,
          "ascii",
        );
      } else {
        await NodeFSP.writeFile(
          mockBin,
          `#!/bin/sh\nexec "${process.execPath}" "${mockJs}" "$@"\n`,
        );
        await NodeFSP.chmod(mockBin, 0o755);
      }

      const stagedPublic = NodePath.join(tempRelayDir, "public");
      const result = await stageAndVerify({
        relayDir: tempRelayDir,
        repoRoot: tempRepoRoot,
        assetsDir: stagedPublic,
        skipBuild: true,
        dryRun: true,
        wranglerBin: mockBin,
      });
      assert.equal(result.ok, true);
      assert.equal(result.zeroEffectBundle, true);
      assert.equal(result.wranglerDryRun.status, "passed");
      assert.equal(
        result.stagedConfigPath,
        NodePath.join(tempRelayDir, ".wrangler", "wrangler.cohosted.toml"),
      );
      const captured = JSON.parse(await NodeFSP.readFile(logPath, "utf8")) as string[];
      assert.equal(captured[0], "deploy");
      assert.equal(captured[1], "--dry-run");
      assert.equal(captured[2], "--config");
      assert.equal(captured[3], result.stagedConfigPath);
      assert.equal(captured[4], "--outdir");

      // Re-staging into an already-owned staged directory succeeds cleanly.
      const restaged = await stageAndVerify({
        relayDir: tempRelayDir,
        repoRoot: tempRepoRoot,
        assetsDir: stagedPublic,
        skipBuild: true,
      });
      assert.equal(restaged.ok, true);

      // Missing Wrangler CLI must fail default --dry-run unless --allow-missing-wrangler is passed.
      if (!resolveWranglerExecutable(tempRelayDir, tempRepoRoot, undefined)) {
        await assert.rejects(
          () =>
            stageAndVerify({
              relayDir: tempRelayDir,
              repoRoot: tempRepoRoot,
              assetsDir: stagedPublic,
              skipBuild: true,
              dryRun: true,
            }),
          /wrangler CLI is not installed locally/u,
        );
        const skippedRes = await stageAndVerify({
          relayDir: tempRelayDir,
          repoRoot: tempRepoRoot,
          assetsDir: stagedPublic,
          skipBuild: true,
          dryRun: true,
          allowMissingWrangler: true,
        });
        assert.equal(skippedRes.ok, true);
        assert.equal(skippedRes.wranglerDryRun.status, "skipped");
      }

      // Unsafe targets (overlapping source dist, relay src, or existing unowned non-empty dir)
      // must be rejected WITHOUT deleting any files.
      await assert.rejects(
        () =>
          stageAndVerify({
            relayDir: tempRelayDir,
            repoRoot: tempRepoRoot,
            assetsDir: distDir,
            skipBuild: true,
          }),
        /overlaps build source/u,
      );
      assert.equal(NodeFS.existsSync(NodePath.join(distDir, "index.html")), true);

      await assert.rejects(
        () =>
          stageAndVerify({
            relayDir: tempRelayDir,
            repoRoot: tempRepoRoot,
            assetsDir: NodePath.join(tempRelayDir, "src"),
            skipBuild: true,
          }),
        /protected relay directory/u,
      );
      assert.equal(NodeFS.existsSync(NodePath.join(tempRelayDir, "src", "index.ts")), true);

      const unownedDir = NodePath.join(tmpDir, "unowned-user-dir");
      await NodeFSP.mkdir(unownedDir, { recursive: true });
      const preciousFile = NodePath.join(unownedDir, "keep-me.txt");
      await NodeFSP.writeFile(preciousFile, "important", "utf8");
      await assert.rejects(
        () =>
          stageAndVerify({
            relayDir: tempRelayDir,
            repoRoot: tempRepoRoot,
            assetsDir: unownedDir,
            skipBuild: true,
          }),
        /staging ownership marker/u,
      );
      assert.equal(await NodeFSP.readFile(preciousFile, "utf8"), "important");

      // Split-origin --api-origin must be rejected for co-hosted Worker deployment...
      await assert.rejects(
        () =>
          stageAndVerify({
            relayDir: tempRelayDir,
            repoRoot: tempRepoRoot,
            assetsDir: NodePath.join(tmpDir, "split-cohosted"),
            apiOrigin: "https://relay.example.workers.dev",
            skipBuild: true,
          }),
        /incompatible with co-hosted Worker deployment/u,
      );

      // ...and allowed only with explicit --static-only (no co-hosted wrangler config generated).
      const splitRepo = NodePath.join(tmpDir, "split-repo");
      await writeValidRemoteFixture(splitRepo, { apiOrigin: "https://relay.example.workers.dev" });
      const splitResult = await stageAndVerify({
        relayDir: tempRelayDir,
        repoRoot: splitRepo,
        assetsDir: NodePath.join(tmpDir, "split-static-out"),
        apiOrigin: "https://relay.example.workers.dev",
        staticOnly: true,
        skipBuild: true,
      });
      assert.equal(splitResult.ok, true);
      assert.equal(splitResult.stagedConfigPath, null);
      assert.equal(splitResult.wranglerTomlVerified, false);

      // Missing Vite zero-effect manifest must fail --skip-build.
      await NodeFSP.rm(manifestPath, { force: true });
      await assert.rejects(
        () =>
          stageAndVerify({
            relayDir: tempRelayDir,
            repoRoot: tempRepoRoot,
            assetsDir: stagedPublic,
            skipBuild: true,
          }),
        /zero-effect manifest/u,
      );
    } finally {
      await NodeFSP.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("verifies staged assets _headers / /module CSP, precache completeness, and Vite zero-effect proof", async () => {
    const tmpDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cobyte-cf-assets-"));
    try {
      const { distDir, manifestPath } = await writeValidRemoteFixture(tmpDir);

      const valid = await verifyStagedAssets(distDir, {
        zeroEffectManifestPath: manifestPath,
        requireZeroEffectProof: true,
      });
      assert.equal(valid.ok, true, valid.errors.join("\n"));
      assert.equal(valid.zeroEffectProofVerified, true);

      // Missing module-frame.css must fail both required static file and precache verification.
      const moduleCssPath = NodePath.join(distDir, "module-frame.css");
      await NodeFSP.rm(moduleCssPath);
      const missingCss = await verifyStagedAssets(distDir, {
        zeroEffectManifestPath: manifestPath,
        requireZeroEffectProof: true,
      });
      assert.equal(missingCss.ok, false);
      assert.ok(missingCss.errors.some((msg) => msg.includes("module-frame.css")));
      assert.ok(missingCss.errors.some((msg) => msg.includes("precache entry is missing")));
      await NodeFSP.writeFile(moduleCssPath, "body{margin:0;}");

      // Stale/tampered JS chunk without matching Vite manifest proof must fail even without text markers.
      await NodeFSP.writeFile(NodePath.join(distDir, "assets", "app.js"), "export const ok = 2;");
      const staleProof = await verifyStagedAssets(distDir, {
        zeroEffectManifestPath: manifestPath,
        requireZeroEffectProof: true,
      });
      assert.equal(staleProof.ok, false);
      assert.ok(staleProof.errors.some((msg) => msg.includes("zero-effect proof")));

      // Inject an Effect runtime marker -> must also fail heuristic defense-in-depth scan.
      await NodeFSP.writeFile(
        NodePath.join(distDir, "assets", "app.js"),
        'export const tag = Symbol.for("effect/Effect");',
      );
      const leakedEffect = await verifyStagedAssets(distDir);
      assert.equal(leakedEffect.ok, false);
      assert.ok(leakedEffect.errors.some((msg) => msg.includes("Zero-effect")));

      // Restore JS, break /module CSP detachment -> must fail _headers check.
      await NodeFSP.writeFile(NodePath.join(distDir, "assets", "app.js"), "export const ok = 1;");
      await NodeFSP.writeFile(
        NodePath.join(distDir, "_headers"),
        buildPagesHeaders("").replace("  ! Content-Security-Policy\n", ""),
      );
      const badHeaders = await verifyStagedAssets(distDir, {
        zeroEffectManifestPath: manifestPath,
        requireZeroEffectProof: true,
      });
      assert.equal(badHeaders.ok, false);
      assert.ok(badHeaders.errors.some((msg) => msg.includes("detach inherited CSP")));
    } finally {
      await NodeFSP.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
