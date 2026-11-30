import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeEvents from "node:events";
import * as NodeNet from "node:net";
import * as NodeTimersPromises from "node:timers/promises";
import { RemoteGateway } from "../src/index.ts";
import { base64url, beginPair, openReply, sealRequest } from "@cobyte/surface-bridge/remote";
import { decodeRemoteReply, encodeRemoteRequest } from "@cobyte/surface-bridge/transport";
const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cobyte-relay-smoke-"));
const binary = NodePath.join(directory, "cobyte-relay.exe");
try {
  NodeChildProcess.execFileSync("go", ["build", "-o", binary, "."], {
    cwd: NodeURL.fileURLToPath(new URL("../../../infra/cobyte-relay/", import.meta.url)),
    stdio: "inherit",
    windowsHide: true,
  });
  const temp = NodeNet.createServer();
  temp.listen(0, "127.0.0.1");
  await NodeEvents.once(temp, "listening");
  const port = temp.address().port;
  temp.close();
  await NodeEvents.once(temp, "close");
  const url = "http://127.0.0.1:" + port;
  const key = () => base64url(crypto.getRandomValues(new Uint8Array(32)));
  const routeToken = key(),
    hostToken = key();
  const proc = NodeChildProcess.spawn(binary, ["--listen", "127.0.0.1:" + port], {
    windowsHide: true,
    env: { ...process.env, COBYTE_RELAY_HOST_TOKEN: hostToken },
    stdio: "inherit",
  });
  const closed = NodeEvents.once(proc, "exit");
  const gateway = new RemoteGateway({
    audit: async () => {},
    dispatch: async (op, params) =>
      op === "hb" ? { seq: Number.MAX_SAFE_INTEGER } : { op, params },
    stream: async function* (params, { signal }) {
      yield { seq: 1 };
      if (params.watch) {
        if (!signal.aborted) await NodeEvents.once(signal, "abort");
        return;
      }
      yield { seq: 2 };
    },
  });
  try {
    let ready = false;
    for (let i = 0; i < 50; i++) {
      try {
        if ((await fetch(url + "/healthz")).ok) {
          ready = true;
          break;
        }
      } catch {}
      await NodeTimersPromises.setTimeout(100);
    }
    NodeAssert.ok(ready);
    gateway.enable();
    await gateway.startRelay({
      url: url.replace("http:", "ws:"),
      hostToken,
      routeToken,
      authorizeEgress: async (href) => NodeAssert.equal(new URL(href).hostname, "127.0.0.1"),
    });
    const request = async (wire, path = "exchange") => {
      const r = await fetch(url + "/v1/remote/" + path, {
        method: "POST",
        body: wire instanceof Uint8Array ? wire : JSON.stringify(wire),
        headers: {
          Authorization: "Bearer " + routeToken,
          "Content-Type": "application/octet-stream",
        },
        signal: AbortSignal.timeout(10000),
      });
      if (!r.ok) throw new Error("relay HTTP " + r.status + " " + path);
      return r;
    };
    const post = async (wire) => (await request(wire)).json();
    const exchange = async (session, op, params) => {
      const q = await sealRequest(session, op, params);
      return openReply(session, q, await post(q));
    };
    const pair = async () => {
      const { hello, session, sas } = await beginPair(await gateway.invite());
      NodeAssert.deepEqual(await post(hello), { ok: true });
      await gateway.confirm(session.deviceId, sas);
      NodeAssert.deepEqual(await exchange(session, "pair.confirm", { sas }), { ok: true });
      return session;
    };
    const session = await pair();
    const heartbeat = await sealRequest(session, "hb", {});
    const sent = encodeRemoteRequest(heartbeat);
    const received = new Uint8Array(await (await request(sent)).arrayBuffer());
    NodeAssert.deepEqual(await openReply(session, heartbeat, decodeRemoteReply(received)), {
      seq: Number.MAX_SAFE_INTEGER,
    });
    NodeAssert.ok(sent.length + received.length <= 250);
    console.log(
      `PASS authenticated heartbeat HTTP bodies: ${sent.length} B request + ${received.length} B reply`,
    );
    for (const size of [1, 70000, 250000]) {
      const msg = "x".repeat(size);
      NodeAssert.deepEqual(await exchange(session, "message.send", { msg }), {
        op: "message.send",
        params: { msg },
      });
    }
    const q = await sealRequest(session, "stream.thread", {});
    const data = await (await request(q, "events")).text();
    const events = await Promise.all(
      data
        .trim()
        .split("\n\n")
        .map((line) => openReply(session, q, JSON.parse(line.replace(/^data: /u, "")))),
    );
    NodeAssert.deepEqual(events, [{ seq: 1 }, { seq: 2 }]);
    for (const action of ["kick", "pause"]) {
      const device = action === "kick" ? session : await pair();
      const wire = await sealRequest(device, "stream.thread", { watch: true });
      const reader = (await request(wire, "events")).body.getReader();
      const decoder = new TextDecoder();
      let firstFrame = "";
      while (!firstFrame.includes("\n\n")) {
        const { done, value } = await reader.read();
        NodeAssert.equal(done, false, "SSE closed before its first frame");
        firstFrame += decoder.decode(value, { stream: true });
      }
      NodeAssert.deepEqual(await openReply(device, wire, JSON.parse(firstFrame.slice(6))), {
        seq: 1,
      });
      const start = performance.now();
      const ended = reader.read().then(
        ({ done }) => NodeAssert.equal(done, true, "Data arrived after revocation"),
        (error) => NodeAssert.equal(error.name, "TypeError", "Unexpected reader failure"),
      );
      if (action === "kick") await gateway.kick(device.deviceId);
      else await gateway.pause();
      await ended;
      const elapsed = performance.now() - start;
      NodeAssert.ok(elapsed <= 1000, action + " took " + elapsed.toFixed(1) + " ms");
      reader.releaseLock();
      await NodeAssert.rejects(exchange(device, "hb", {}), /relay HTTP (401|403)/u);
      console.log("PASS " + action + " closed live relay SSE in " + elapsed.toFixed(1) + " ms");
    }
    console.log(
      "PASS Go relay ↔ WS/yamux gateway; SAS pairing, PoP writes, 250k bidirectional flow control, encrypted SSE (2 frames)",
    );
  } finally {
    await gateway.pause();
    proc.kill();
    await closed;
  }
} finally {
  await NodeFSP.rm(directory, { recursive: true, maxRetries: 10, retryDelay: 200 });
}
