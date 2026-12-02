#!/usr/bin/env node
/* oxlint-disable cobyte/no-global-process-runtime -- Standalone Node verification runner runs outside an Effect runtime. */
// Document-12 automated loopback security & latency verification harness.
// Runs the locally verifiable subset against a real ephemeral Go cobyte-relay + RemoteGateway stack
// and honestly marks physical-device, public-4G-VPS, and long-soak items as NOT_RUN.
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeURL from "node:url";
import { buildDocumentPolicy, framePolicy } from "../apps/remote/headers.mjs";
import { RemoteGateway } from "../plugins/plugin-remote-gateway/src/index.ts";
import {
  base64url,
  beginPair,
  fromBase64url,
  identityKeys,
  moduleSigningKeys,
  openReply,
  publicKey,
  sealRequest,
  verifySignedModule,
} from "../packages/surface-bridge/src/remote.ts";
import {
  decodeRemoteReply,
  encodeRemoteRequest,
} from "../packages/surface-bridge/src/transport.ts";

const NOT_RUN_CATALOG = [
  {
    id: "SEC-06",
    category: "Security",
    name: "Incognito mode idle auto-lock (15m) & zero browser storage residue",
    reason: "Requires interactive remote browser DevTools storage audit (Application/IDB/Cache).",
  },
  {
    id: "SEC-10",
    category: "Security",
    name: "Desktop host netstat, Electron sandbox config, and live dual-segment EgressProof",
    reason:
      "Verified separately via repo gates (check-seams, check-zero-telemetry) and desktop EgressProof.",
  },
  {
    id: "LAT-01",
    category: "Latency",
    name: "Mobile cold start over throttled 4G (Core <= 120 KiB gzip, TTI < 300ms)",
    reason:
      "Requires physical mobile browser over throttled 4G network (bundle size checked in relay-cf staging).",
  },
  {
    id: "LAT-02",
    category: "Latency",
    name: "Mobile warm start & P0 shell list incremental sync",
    reason: "Requires physical phone / remote PWA browser session with cached history.",
  },
  {
    id: "LAT-03",
    category: "Latency",
    name: "Thread open P1 body arrival (cached <= 50ms, cold P95 < 400ms)",
    reason: "Requires physical phone + public relay / LAN end-to-end measurement.",
  },
  {
    id: "LAT-04",
    category: "Latency",
    name: "Encrypted 360px WebP thumbnail waterfall without blocking P0/P1",
    reason: "Requires physical phone browser Network waterfall with multi-image thread.",
  },
  {
    id: "LAT-05",
    category: "Latency",
    name: "Optimistic bubble placement (<= 16ms) & IDLE -> ack receipt",
    reason: "Requires physical mobile touch-to-DOM & ack telemetry.",
  },
  {
    id: "LAT-06",
    category: "Latency",
    name: "Active streaming delta end-to-end render overhead (<= 80ms)",
    reason: "Requires physical mobile rAF batching telemetry under live provider stream.",
  },
  {
    id: "LAT-07",
    category: "Latency",
    name: "Wi-Fi <-> 5G handoff & 15s airplane-mode silent recovery",
    reason: "Requires physical phone cellular/Wi-Fi network transition.",
  },
  {
    id: "LAT-09",
    category: "Latency",
    name: "Desktop Electron cold start & V2 wire regression vs Wave 0",
    reason: "Requires desktop Electron profile-startup.mjs and test:perf:v2-wire run.",
  },
  {
    id: "FPS-01",
    category: "Framerate",
    name: "Mobile 60/120Hz list scrolling & Telegram-style gestures",
    reason: "Requires physical iPhone/Android frame-stats profiling.",
  },
  {
    id: "FPS-02",
    category: "Framerate",
    name: "High-rate streaming (80-120 tok/s) with concurrent history scroll",
    reason: "Requires physical phone Performance Timeline Long Task capture.",
  },
  {
    id: "FPS-03",
    category: "Framerate",
    name: "1,000+ message virtual scroll DOM cap (<= 35 bubbles) & CLS = 0",
    reason: "Requires physical phone DevTools DOM + LayoutShift observation.",
  },
  {
    id: "FPS-04",
    category: "Framerate",
    name: "Compositor-only animations & zero idle paint flashing",
    reason: "Requires DevTools Paint Flashing / Layer Borders inspection.",
  },
  {
    id: "FPS-05",
    category: "Framerate",
    name: "Desktop render-metrics.ts & 5-minute dual-screen fluency",
    reason: "Requires desktop + mobile simultaneous interactive session.",
  },
  {
    id: "PWR-01",
    category: "Power & Memory",
    name: "Mobile 30-min foreground IDLE traffic (< 100 KB) & CPU (< 2%)",
    reason: "Requires 30-minute physical phone soak.",
  },
  {
    id: "PWR-02",
    category: "Power & Memory",
    name: "Mobile 60-min background/lock-screen zero heartbeats & <= 1%/h drain",
    reason: "Requires 60-minute physical phone lock-screen soak.",
  },
  {
    id: "PWR-03",
    category: "Power & Memory",
    name: "Mobile 15-min ACTIVE_STREAM drain & 15s SSE teardown",
    reason: "Requires 15-minute physical phone active streaming soak.",
  },
  {
    id: "PWR-04",
    category: "Power & Memory",
    name: "Mobile 30-min peak memory (< 80 MB) & zero iOS Safari Jetsam reloads",
    reason: "Requires 30-minute physical iOS/Android memory soak.",
  },
  {
    id: "PWR-05",
    category: "Power & Memory",
    name: "PC host 30-min server-metrics.ts --soak 30 with 3 remote clients",
    reason: "Requires 30-minute PC server soak run.",
  },
  {
    id: "PWR-06",
    category: "Power & Memory",
    name: "1C1G VPS 15-min Go relay soak (10 hosts + 30 clients, RSS < 25 MB)",
    reason: "Requires 15-minute public 1C1G VPS soak & goroutine/RSS profile.",
  },
];

function randomToken(bytes = 32) {
  return base64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

async function allocateLoopbackPort() {
  const server = NodeNet.createServer();
  server.listen(0, "127.0.0.1");
  await NodeEvents.once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    server.close();
    throw new Error("Failed to allocate loopback TCP port");
  }
  const port = addr.port;
  server.close();
  await NodeEvents.once(server, "close");
  return port;
}

/**
 * Lightweight transparent loopback TCP proxy recording raw wire bytes while `recording` is true.
 * @param {number} targetPort
 */
async function createWireTapProxy(targetPort) {
  /** @type {Buffer[]} */
  const capturedChunks = [];
  let recording = false;
  /** @type {Set<NodeNet.Socket>} */
  const sockets = new Set();

  const server = NodeNet.createServer((clientSocket) => {
    const upstream = NodeNet.connect({ host: "127.0.0.1", port: targetPort });
    sockets.add(clientSocket);
    sockets.add(upstream);

    const cleanup = () => {
      sockets.delete(clientSocket);
      sockets.delete(upstream);
      clientSocket.destroy();
      upstream.destroy();
    };

    clientSocket.on("data", (chunk) => {
      if (recording) capturedChunks.push(Buffer.from(chunk));
      upstream.write(chunk);
    });
    upstream.on("data", (chunk) => {
      if (recording) capturedChunks.push(Buffer.from(chunk));
      clientSocket.write(chunk);
    });
    clientSocket.on("end", () => upstream.end());
    upstream.on("end", () => clientSocket.end());
    clientSocket.on("error", cleanup);
    upstream.on("error", cleanup);
    clientSocket.on("close", () => sockets.delete(clientSocket));
    upstream.on("close", () => sockets.delete(upstream));
  });

  server.listen(0, "127.0.0.1");
  await NodeEvents.once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    server.close();
    throw new Error("Failed to start wire-tap proxy");
  }

  return {
    port: addr.port,
    setRecording(enabled) {
      recording = enabled;
    },
    getCapturedBuffer() {
      return Buffer.concat(capturedChunks);
    },
    clearCaptured() {
      capturedChunks.length = 0;
    },
    async close() {
      for (const s of sockets) s.destroy();
      sockets.clear();
      server.close();
      await NodeEvents.once(server, "close").catch(() => {});
    },
  };
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function roundMs(value) {
  return Number(value.toFixed(2));
}

function detectGoToolchain() {
  const res = NodeChildProcess.spawnSync("go", ["version"], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (res.status !== 0) return null;
  return res.stdout.trim();
}

/**
 * @param {Array<{ id: string; category: string; name: string; status: "PASS" | "FAIL" | "NOT_RUN"; detail: string; metrics?: Record<string, unknown> }>} results
 * @param {{ generatedAt: string; goVersion: string | null; floodSeconds: number; latSamples: number }} meta
 */
function formatMarkdownReport(results, meta) {
  const passed = results.filter((r) => r.status === "PASS").length;
  const failed = results.filter((r) => r.status === "FAIL").length;
  const notRun = results.filter((r) => r.status === "NOT_RUN").length;

  const lines = [
    "# Document 12 — Automated Loopback Verification & Stress Report",
    "",
    `- **Generated at**: \`${meta.generatedAt}\``,
    `- **Environment**: \`${NodeOS.platform()}/${NodeOS.arch()}\`, Node \`${process.version}\`, Go \`${meta.goVersion ?? "not installed"}\``,
    `- **Parameters**: flood duration \`${meta.floodSeconds}s\`, latency samples \`${meta.latSamples}\``,
    `- **Summary**: **${passed} PASS**, **${failed} FAIL**, **${notRun} NOT_RUN** (total ${results.length} Document-12 items tracked)`,
    "",
    "## Executed Loopback Checks",
    "",
    "| ID | Category | Check | Status | Observed Evidence |",
    "| --- | --- | --- | --- | --- |",
  ];

  for (const row of results.filter((r) => r.status !== "NOT_RUN")) {
    lines.push(
      `| \`${row.id}\` | ${row.category} | ${row.name} | **${row.status}** | ${row.detail.replaceAll("|", "\\|")} |`,
    );
  }

  lines.push(
    "",
    "## Not Run Locally (Requires Physical Device, Public 4G VPS, or Long Soak)",
    "",
    "| ID | Category | Check | Status | Reason |",
    "| --- | --- | --- | --- | --- |",
  );
  for (const row of results.filter((r) => r.status === "NOT_RUN")) {
    lines.push(
      `| \`${row.id}\` | ${row.category} | ${row.name} | \`NOT_RUN\` | ${row.detail.replaceAll("|", "\\|")} |`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

function parseArgs(argv) {
  const parsed = {
    format: "markdown",
    floodSeconds: 3,
    latSamples: 200,
    allowMissingGo: false,
    jsonOut: "",
    mdOut: "",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--format" && argv[i + 1]) parsed.format = argv[++i];
    else if (arg === "--flood-seconds" && argv[i + 1]) {
      parsed.floodSeconds = Math.max(1, Math.min(60, Number(argv[++i]) || 3));
    } else if (arg === "--lat-samples" && argv[i + 1]) {
      parsed.latSamples = Math.max(20, Math.min(2000, Number(argv[++i]) || 200));
    } else if (arg === "--allow-missing-go") parsed.allowMissingGo = true;
    else if (arg === "--json-out" && argv[i + 1]) parsed.jsonOut = argv[++i];
    else if (arg === "--md-out" && argv[i + 1]) parsed.mdOut = argv[++i];
    else if (arg === "--help" || arg === "-h") {
      console.log(
        [
          "Usage: node scripts/verify-doc12-loopback.mjs [options]",
          "",
          "Options:",
          "  --format <markdown|json>   Stdout output format (default: markdown)",
          "  --flood-seconds <n>        SEC-09 flood duration in seconds (default: 3, max: 60)",
          "  --lat-samples <n>          LAT-08 relay exchange samples (default: 200)",
          "  --allow-missing-go         Exit 0 with NOT_RUN report when Go toolchain is unavailable",
          "  --json-out <path>          Optional path to write structured JSON report",
          "  --md-out <path>            Optional path to write Markdown report",
        ].join("\n"),
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (parsed.format !== "markdown" && parsed.format !== "json") {
    throw new Error(`Unsupported --format value: ${parsed.format}`);
  }
  return parsed;
}

async function runHarness(options) {
  const repoRoot = NodePath.resolve(import.meta.dirname, "..");
  const goVersion = detectGoToolchain();
  const generatedAt = new Date().toISOString();

  /** @type {Array<{ id: string; category: string; name: string; status: "PASS" | "FAIL" | "NOT_RUN"; detail: string; metrics?: Record<string, unknown> }>} */
  const results = [];

  if (!goVersion) {
    for (const [id, category, name] of [
      ["SEC-01", "Security", "Canary zero-plaintext wire & relay log check (E2EE)"],
      ["SEC-02", "Security", "60s pairing anti-leak, single-use, expired & SAS mismatch rejection"],
      [
        "SEC-03",
        "Security",
        "Device PoP non-extractability, forgery, replay, clock-skew & tamper rejection",
      ],
      ["SEC-04", "Security", "High-risk control-plane verb hard rejection & read-only enforcement"],
      ["SEC-05", "Security", "Kill-switch (kick & pause) live SSE teardown <= 1000ms"],
      ["SEC-07", "Security", "Signed lazy module signature & SHA-256 tamper rejection"],
      ["SEC-08", "Security", "Strict app CSP & /module.html iframe sandbox header check"],
      ["SEC-09", "Security", "Flood rate-limiting (429) without dropping healthy host"],
      ["LAT-08", "Latency", "Single-hop Go relay P50/P99 loopback latency"],
    ]) {
      results.push({
        id,
        category,
        name,
        status: "NOT_RUN",
        detail: "Go toolchain not installed; cannot build/spawn local cobyte-relay binary.",
      });
    }
    for (const item of NOT_RUN_CATALOG) {
      results.push({
        id: item.id,
        category: item.category,
        name: item.name,
        status: "NOT_RUN",
        detail: item.reason,
      });
    }
    return {
      generatedAt,
      goVersion,
      floodSeconds: options.floodSeconds,
      latSamples: options.latSamples,
      ok: Boolean(options.allowMissingGo),
      results,
    };
  }

  const tmpDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cobyte-doc12-"));
  const binaryPath = NodePath.join(
    tmpDir,
    NodeOS.platform() === "win32" ? "cobyte-relay.exe" : "cobyte-relay",
  );
  const staticFixtureDir = NodePath.join(tmpDir, "static");
  let proc = null;
  let procExit = null;
  let wireTap = null;
  let gateway = null;
  let shortTtlGateway = null;

  try {
    // 1. Build the real Go cobyte-relay binary.
    const goBuild = NodeChildProcess.spawnSync("go", ["build", "-o", binaryPath, "."], {
      cwd: NodePath.join(repoRoot, "infra", "cobyte-relay"),
      encoding: "utf8",
      windowsHide: true,
    });
    if (goBuild.status !== 0) {
      throw new Error(`go build infra/cobyte-relay failed:\n${goBuild.stdout}${goBuild.stderr}`);
    }

    // Prepare static directory for SEC-08 CSP header verification (prefer built apps/remote/dist if present).
    const builtRemoteDist = NodePath.join(repoRoot, "apps", "remote", "dist");
    let staticDir = builtRemoteDist;
    if (
      !NodeFS.existsSync(NodePath.join(builtRemoteDist, "index.html")) ||
      !NodeFS.existsSync(NodePath.join(builtRemoteDist, "module.html"))
    ) {
      await NodeFSP.mkdir(staticFixtureDir, { recursive: true });
      await NodeFSP.writeFile(
        NodePath.join(staticFixtureDir, "index.html"),
        "<!doctype html><title>CoByte Remote Fixture</title>",
      );
      await NodeFSP.writeFile(
        NodePath.join(staticFixtureDir, "module.html"),
        "<!doctype html><title>CoByte Module Frame</title>",
      );
      staticDir = staticFixtureDir;
    }

    const relayPort = await allocateLoopbackPort();
    const relayBaseUrl = `http://127.0.0.1:${relayPort}`;
    const hostToken = randomToken(32);
    let routeToken = randomToken(32);
    const shortTtlRouteToken = randomToken(32);

    /** @type {Buffer[]} */
    const relayStdoutChunks = [];
    /** @type {Buffer[]} */
    const relayStderrChunks = [];

    proc = NodeChildProcess.spawn(
      binaryPath,
      ["--listen", `127.0.0.1:${relayPort}`, "--static-dir", staticDir, "--trust-loopback-proxy"],
      {
        windowsHide: true,
        env: { ...process.env, COBYTE_RELAY_HOST_TOKEN: hostToken },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    proc.stdout?.on("data", (chunk) => relayStdoutChunks.push(Buffer.from(chunk)));
    proc.stderr?.on("data", (chunk) => relayStderrChunks.push(Buffer.from(chunk)));
    procExit = NodeEvents.once(proc, "exit");

    // Wait for Go relay /healthz readiness.
    let relayReady = false;
    for (let i = 0; i < 60; i += 1) {
      try {
        const res = await fetch(`${relayBaseUrl}/healthz`, { signal: AbortSignal.timeout(1_000) });
        if (res.status === 200 && (await res.text()).trim() === "ok") {
          relayReady = true;
          break;
        }
      } catch {
        // Retry until listener binds.
      }
      await NodeTimersPromises.setTimeout(100);
    }
    if (!relayReady) throw new Error("Timed out waiting for cobyte-relay /healthz");

    wireTap = await createWireTapProxy(relayPort);
    const tapBaseUrl = `http://127.0.0.1:${wireTap.port}`;

    /** @type {Array<{ event: string; deviceId?: string }>} */
    const auditLog = [];
    let dispatchCount = 0;
    let lastHostHandleMs = 0;

    const createGateway = (extraOptions = {}) => {
      const gw = new RemoteGateway({
        audit: async (event, deviceId) => {
          auditLog.push(deviceId ? { event, deviceId } : { event });
        },
        dispatch: async (op, params) => {
          dispatchCount += 1;
          if (op === "hb") return { seq: dispatchCount };
          if (op === "message.send") {
            return {
              seq: dispatchCount,
              echo: "COBYTE_REPLY_CANARY_992",
              received: params,
            };
          }
          return { op, params };
        },
        readMedia: async () => ({
          bytes: new Blob([
            Buffer.concat([
              Buffer.from("COBYTE_MEDIA_CANARY_993:"),
              Buffer.alloc(65_536 - 24, 0x42),
            ]),
          ]),
          mimeType: "application/octet-stream",
        }),
        stream: async function* (params, { signal }) {
          const watch = Boolean(
            params && typeof params === "object" && "watch" in params && params.watch,
          );
          yield { seq: 1, delta: "COBYTE_SSE_CANARY_994" };
          if (watch) {
            if (!signal.aborted) {
              await NodeEvents.once(signal, "abort").catch(() => {});
            }
            return;
          }
          yield { seq: 2, delta: "done" };
        },
        ...extraOptions,
      });

      // Instrument handle() duration to separate host WebCrypto/dispatch time from Go relay hop latency in LAT-08.
      const originalHandle = gw.handle.bind(gw);
      gw.handle = async (input) => {
        const t0 = performance.now();
        try {
          return await originalHandle(input);
        } finally {
          lastHostHandleMs = performance.now() - t0;
        }
      };
      return gw;
    };

    const connectGatewayToRelay = async (gw, baseUrl, token) => {
      gw.enable();
      await gw.startRelay({
        url: baseUrl.replace("http:", "ws:"),
        hostToken,
        routeToken: token,
        authorizeEgress: async (href) => {
          if (new URL(href).hostname !== "127.0.0.1") {
            throw new Error("Non-loopback dial blocked in loopback harness");
          }
        },
      });
    };

    const postRelay = async (
      baseUrl,
      token,
      wire,
      { path = "exchange", peerIp = "198.51.100.1", rawBody } = {},
    ) => {
      const body = rawBody ?? (wire instanceof Uint8Array ? wire : JSON.stringify(wire));
      return fetch(`${baseUrl}/v1/remote/${path}`, {
        method: "POST",
        body,
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/octet-stream",
          "X-Forwarded-For": peerIp,
        },
        signal: AbortSignal.timeout(10_000),
      });
    };

    const pairOverRelay = async (
      gw,
      baseUrl,
      token,
      { access = "chat", peerIp = "198.51.100.1" } = {},
    ) => {
      const invite = await gw.invite();
      const pair = await beginPair(invite);
      const helloRes = await postRelay(baseUrl, token, pair.hello, { peerIp });
      if (helloRes.status !== 200) throw new Error(`Pairing hello failed: HTTP ${helloRes.status}`);
      await gw.confirm(pair.session.deviceId, pair.sas, access);
      const confirmWire = await sealRequest(pair.session, "pair.confirm", { sas: pair.sas });
      const confirmRes = await postRelay(baseUrl, token, confirmWire, { peerIp });
      if (confirmRes.status !== 200)
        throw new Error(`pair.confirm failed: HTTP ${confirmRes.status}`);
      const confirmReply = await openReply(pair.session, confirmWire, await confirmRes.json());
      if (!confirmReply || typeof confirmReply !== "object" || confirmReply.ok !== true) {
        throw new Error("Unexpected pair.confirm reply");
      }
      return { ...pair, invite };
    };

    const recordCheck = async (id, category, name, fn) => {
      try {
        const outcome = await fn();
        results.push({
          id,
          category,
          name,
          status: outcome.ok ? "PASS" : "FAIL",
          detail: outcome.detail,
          ...(outcome.metrics ? { metrics: outcome.metrics } : {}),
        });
      } catch (error) {
        results.push({
          id,
          category,
          name,
          status: "FAIL",
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    };

    // Connect main gateway through the wire-tap first for SEC-01 full raw TCP inspection.
    gateway = createGateway();
    await connectGatewayToRelay(gateway, tapBaseUrl, routeToken);

    // SEC-01: Canary zero-plaintext check over raw TCP wire + relay stdout/stderr.
    await recordCheck(
      "SEC-01",
      "Security",
      "Canary zero-plaintext wire & relay log check (E2EE)",
      async () => {
        wireTap.clearCaptured();
        wireTap.setRecording(true);
        try {
          const { session, invite } = await pairOverRelay(gateway, tapBaseUrl, routeToken, {
            peerIp: "198.51.100.11",
          });

          // 1. Chat message canary + host reply canary
          const msgWire = await sealRequest(session, "message.send", {
            commandId: crypto.randomUUID(),
            text: "COBYTE_CANARY_991 const secret = 'COBYTE_CANARY_991';",
          });
          const msgRes = await postRelay(tapBaseUrl, routeToken, msgWire, {
            peerIp: "198.51.100.11",
          });
          if (msgRes.status !== 200) throw new Error(`message.send failed: HTTP ${msgRes.status}`);
          const msgReply = await openReply(session, msgWire, await msgRes.json());
          if (msgReply?.echo !== "COBYTE_REPLY_CANARY_992") {
            throw new Error("Decrypted reply canary mismatch");
          }

          // 2. 64 KiB media chunk canary
          const mediaWire = await sealRequest(session, "media.chunk", {
            attachmentId: "canary-img",
            index: 0,
          });
          const mediaRes = await postRelay(tapBaseUrl, routeToken, mediaWire, {
            peerIp: "198.51.100.11",
          });
          if (mediaRes.status !== 200)
            throw new Error(`media.chunk failed: HTTP ${mediaRes.status}`);
          const mediaReply = await openReply(session, mediaWire, await mediaRes.json());
          const mediaBytes = Buffer.from(
            mediaReply.data.replaceAll("-", "+").replaceAll("_", "/"),
            "base64",
          );
          if (!mediaBytes.includes(Buffer.from("COBYTE_MEDIA_CANARY_993"))) {
            throw new Error("Decrypted media chunk canary mismatch");
          }

          // 3. Encrypted SSE frame canary
          const sseWire = await sealRequest(session, "stream.thread", {});
          const sseRes = await postRelay(tapBaseUrl, routeToken, sseWire, {
            path: "events",
            peerIp: "198.51.100.11",
          });
          if (sseRes.status !== 200) throw new Error(`stream.thread failed: HTTP ${sseRes.status}`);
          const sseText = await sseRes.text();
          const frames = sseText
            .trim()
            .split("\n\n")
            .map((block) => JSON.parse(block.replace(/^data:\s*/u, "")));
          const firstDecrypted = await openReply(session, sseWire, frames[0]);
          if (firstDecrypted?.delta !== "COBYTE_SSE_CANARY_994") {
            throw new Error("Decrypted SSE canary mismatch");
          }

          const wireBuf = wireTap.getCapturedBuffer();
          const logBuf = Buffer.concat([...relayStdoutChunks, ...relayStderrChunks]);
          const wireAndLogCanaries = [
            ["chat_canary", "COBYTE_CANARY_991"],
            ["reply_canary", "COBYTE_REPLY_CANARY_992"],
            ["media_canary", "COBYTE_MEDIA_CANARY_993"],
            ["sse_canary", "COBYTE_SSE_CANARY_994"],
            ["invite_code", invite.code],
          ];
          const logOnlyCredentials = [
            ["host_token", hostToken],
            ["route_token", routeToken],
          ];
          const hits = [];
          for (const [label, secret] of wireAndLogCanaries) {
            const needle = Buffer.from(secret, "utf8");
            if (wireBuf.includes(needle)) hits.push(`wire:${label}`);
            if (logBuf.includes(needle)) hits.push(`log:${label}`);
          }
          for (const [label, secret] of logOnlyCredentials) {
            const needle = Buffer.from(secret, "utf8");
            if (logBuf.includes(needle)) hits.push(`log:${label}`);
          }
          return {
            ok: wireBuf.byteLength > 0 && hits.length === 0,
            detail:
              hits.length === 0
                ? `0 plaintext hits across ${wireBuf.byteLength} captured TCP wire bytes + ${logBuf.byteLength} relay log bytes (chat, reply, 64KiB media, SSE, invite code, host/route log checks verified)`
                : `Plaintext canary/credential leak detected: ${hits.join(", ")}`,
            metrics: {
              wireBytes: wireBuf.byteLength,
              logBytes: logBuf.byteLength,
              canaryHits: hits.length,
            },
          };
        } finally {
          wireTap.setRecording(false);
          wireTap.clearCaptured();
        }
      },
    );

    // Reconnect main gateway directly to Go relay with a fresh route token (matching host pause/re-enable semantics).
    await gateway.pause();
    await wireTap.close();
    wireTap = null;
    routeToken = randomToken(32);
    await connectGatewayToRelay(gateway, relayBaseUrl, routeToken);

    // SEC-02: Expired/reused pairing, SAS mismatch, and query-string rejection.
    await recordCheck(
      "SEC-02",
      "Security",
      "60s pairing anti-leak, single-use, expired & SAS mismatch rejection",
      async () => {
        const queryRes = await fetch(`${relayBaseUrl}/?code=leaked-invite-secret`, {
          headers: { "X-Forwarded-For": "198.51.100.12" },
        });
        if (queryRes.status !== 400) {
          throw new Error(`Expected 400 for query string on relay, got ${queryRes.status}`);
        }

        // Single-use invite consumption + replay rejection
        const invite = await gateway.invite();
        const pair = await beginPair(invite);
        if (JSON.stringify(pair.hello).includes(invite.code)) {
          throw new Error("Pairing hello leaked invite.code");
        }
        const firstHello = await postRelay(relayBaseUrl, routeToken, pair.hello, {
          peerIp: "198.51.100.12",
        });
        if (firstHello.status !== 200) {
          throw new Error(`Initial hello failed: HTTP ${firstHello.status}`);
        }
        const reusedHello = await postRelay(relayBaseUrl, routeToken, pair.hello, {
          peerIp: "198.51.100.12",
        });
        if (reusedHello.status !== 403) {
          throw new Error(`Expected 403 on reused pairing hello, got ${reusedHello.status}`);
        }

        // SAS mismatch rejection + immediate pending device purge
        const wrongSas = pair.sas === "000000" ? "111111" : "000000";
        const wrongConfirmWire = await sealRequest(pair.session, "pair.confirm", { sas: wrongSas });
        const wrongConfirmRes = await postRelay(relayBaseUrl, routeToken, wrongConfirmWire, {
          peerIp: "198.51.100.12",
        });
        if (wrongConfirmRes.status !== 403) {
          throw new Error(`Expected 403 on SAS mismatch, got ${wrongConfirmRes.status}`);
        }
        if (gateway.status().devices.some((d) => d.deviceId === pair.session.deviceId)) {
          throw new Error("Pending device remained registered after SAS mismatch");
        }

        // Real wall-clock expired invite rejection (60ms bounded TTL)
        shortTtlGateway = createGateway({ inviteTtlMs: 60 });
        await connectGatewayToRelay(shortTtlGateway, relayBaseUrl, shortTtlRouteToken);
        const expiringInvite = await shortTtlGateway.invite();
        const latePair = await beginPair(expiringInvite);
        await NodeTimersPromises.setTimeout(120);
        const expiredRes = await postRelay(relayBaseUrl, shortTtlRouteToken, latePair.hello, {
          peerIp: "198.51.100.13",
        });
        await shortTtlGateway.pause();
        shortTtlGateway = null;
        if (expiredRes.status !== 403) {
          throw new Error(`Expected 403 on expired pairing invite, got ${expiredRes.status}`);
        }

        return {
          ok: true,
          detail:
            "Query-string rejected (400), hello secret-free, reused invite rejected (403), SAS mismatch rejected & purged (403), expired invite rejected (403)",
        };
      },
    );

    // SEC-03: Non-extractable device key, forged PoP, nonce replay, +-45s clock skew, ciphertext tamper.
    await recordCheck(
      "SEC-03",
      "Security",
      "Device PoP non-extractability, forgery, replay, clock-skew & tamper rejection",
      async () => {
        const { session } = await pairOverRelay(gateway, relayBaseUrl, routeToken, {
          peerIp: "198.51.100.14",
        });
        const auditBefore = auditLog.filter(
          (entry) => entry.event === "remote.proof.denied",
        ).length;

        // 1. Non-extractable private key
        let exportRejected = false;
        try {
          await crypto.subtle.exportKey("pkcs8", session.identity);
        } catch (err) {
          exportRejected =
            err instanceof Error &&
            (err.name === "InvalidAccessError" || err.name === "InvalidAccessException");
        }
        if (!exportRejected) {
          throw new Error("Device identity private key was unexpectedly exportable");
        }

        // 2. Forged PoP signature using another device's private key
        const attackerId = await identityKeys();
        const forgedWire = await sealRequest(
          { ...session, identity: attackerId.privateKey },
          "message.send",
          { text: "forged" },
        );
        const forgedRes = await postRelay(relayBaseUrl, routeToken, forgedWire, {
          peerIp: "198.51.100.14",
        });
        if (forgedRes.status !== 401) {
          throw new Error(`Expected 401 for forged PoP, got ${forgedRes.status}`);
        }

        // 3. Valid request followed by exact nonce replay
        const validWire = await sealRequest(session, "hb", {});
        const firstOk = await postRelay(relayBaseUrl, routeToken, validWire, {
          peerIp: "198.51.100.14",
        });
        if (firstOk.status !== 200) {
          throw new Error(`Expected 200 for valid PoP request, got ${firstOk.status}`);
        }
        const replayRes = await postRelay(relayBaseUrl, routeToken, validWire, {
          peerIp: "198.51.100.14",
        });
        if (replayRes.status !== 401) {
          throw new Error(`Expected 401 for nonce replay, got ${replayRes.status}`);
        }

        // 4. Clock skew -45s and +45s (beyond +-30s window)
        const pastWire = await sealRequest(session, "hb", {}, Date.now() - 45_000);
        const pastRes = await postRelay(relayBaseUrl, routeToken, pastWire, {
          peerIp: "198.51.100.14",
        });
        const futureWire = await sealRequest(session, "hb", {}, Date.now() + 45_000);
        const futureRes = await postRelay(relayBaseUrl, routeToken, futureWire, {
          peerIp: "198.51.100.14",
        });
        if (pastRes.status !== 401 || futureRes.status !== 401) {
          throw new Error(
            `Expected 401 for +-45s clock skew, got past=${pastRes.status}, future=${futureRes.status}`,
          );
        }

        // 5. 1-byte ciphertext tamper
        const tamperBase = await sealRequest(session, "hb", {});
        const flippedBody = (tamperBase.body[0] === "A" ? "B" : "A") + tamperBase.body.slice(1);
        const tamperRes = await postRelay(
          relayBaseUrl,
          routeToken,
          { ...tamperBase, body: flippedBody },
          { peerIp: "198.51.100.14" },
        );
        if (tamperRes.status !== 401) {
          throw new Error(`Expected 401 for tampered ciphertext, got ${tamperRes.status}`);
        }

        const deniedDelta =
          auditLog.filter((entry) => entry.event === "remote.proof.denied").length - auditBefore;
        if (deniedDelta < 5) {
          throw new Error(`Expected >= 5 audited remote.proof.denied entries, got ${deniedDelta}`);
        }

        return {
          ok: true,
          detail: `Non-extractable key confirmed; forged (401), replay (401), -45s/+45s skew (401/401), 1-byte tamper (401) all rejected & audited (${deniedDelta} entries)`,
        };
      },
    );

    // SEC-04: High-risk control-plane verb hard rejection & read-only enforcement.
    await recordCheck(
      "SEC-04",
      "Security",
      "High-risk control-plane verb hard rejection & read-only enforcement",
      async () => {
        const { session: chatSession } = await pairOverRelay(gateway, relayBaseUrl, routeToken, {
          access: "chat",
          peerIp: "198.51.100.15",
        });
        const beforeDispatch = dispatchCount;
        for (const forbiddenOp of [
          "firewall.modify",
          "plugin.enable",
          "provider.secret.set",
          "terminal.write",
        ]) {
          const wire = await sealRequest(chatSession, forbiddenOp, {});
          const res = await postRelay(relayBaseUrl, routeToken, wire, {
            peerIp: "198.51.100.15",
          });
          if (res.status !== 403) {
            throw new Error(`Expected 403 for high-risk verb ${forbiddenOp}, got ${res.status}`);
          }
        }
        const { session: readSession } = await pairOverRelay(gateway, relayBaseUrl, routeToken, {
          access: "read",
          peerIp: "198.51.100.16",
        });
        const writeAttempt = await postRelay(
          relayBaseUrl,
          routeToken,
          await sealRequest(readSession, "message.send", { text: "blocked" }),
          { peerIp: "198.51.100.16" },
        );
        if (writeAttempt.status !== 403) {
          throw new Error(`Expected 403 for read-only write attempt, got ${writeAttempt.status}`);
        }
        if (dispatchCount !== beforeDispatch) {
          throw new Error("Forbidden operation reached host dispatch");
        }
        return {
          ok: true,
          detail:
            "4/4 high-risk verbs + read-only write attempt hard-rejected (403) before host dispatch",
        };
      },
    );

    // SEC-05: Kill-switch (kick + pause) latency <= 1000ms on active SSE stream.
    await recordCheck(
      "SEC-05",
      "Security",
      "Kill-switch (kick & pause) live SSE teardown <= 1000ms",
      async () => {
        /** @type {Record<string, number>} */
        const timings = {};
        for (const action of ["kick", "pause"]) {
          const { session } = await pairOverRelay(gateway, relayBaseUrl, routeToken, {
            peerIp: "198.51.100.17",
          });
          const streamWire = await sealRequest(session, "stream.thread", { watch: true });
          const sseRes = await postRelay(relayBaseUrl, routeToken, streamWire, {
            path: "events",
            peerIp: "198.51.100.17",
          });
          if (sseRes.status !== 200 || !sseRes.body) {
            throw new Error(`Failed to open live SSE stream for ${action}: HTTP ${sseRes.status}`);
          }
          const reader = sseRes.body.getReader();
          const decoder = new TextDecoder();
          let firstChunk = "";
          while (!firstChunk.includes("\n\n")) {
            const { done, value } = await reader.read();
            if (done) throw new Error(`SSE closed prematurely before ${action}`);
            firstChunk += decoder.decode(value, { stream: true });
          }
          const firstEvent = await openReply(
            session,
            streamWire,
            JSON.parse(firstChunk.slice(6).trim()),
          );
          if (firstEvent?.seq !== 1) throw new Error("Unexpected first SSE event");

          const started = performance.now();
          const waitClosed = reader.read().then(
            ({ done }) => {
              if (!done) throw new Error(`Data arrived after ${action}`);
            },
            () => undefined,
          );
          if (action === "kick") await gateway.kick(session.deviceId);
          else await gateway.pause();
          await Promise.race([
            waitClosed,
            NodeTimersPromises.setTimeout(1_500).then(() => {
              throw new Error(`${action} exceeded 1500ms timeout`);
            }),
          ]);
          const elapsed = roundMs(performance.now() - started);
          reader.releaseLock();
          timings[action] = elapsed;
          if (elapsed > 1_000) {
            throw new Error(`${action} teardown latency ${elapsed}ms exceeded 1000ms red line`);
          }

          const postRevoke = await postRelay(
            relayBaseUrl,
            routeToken,
            await sealRequest(session, "hb", {}),
            { peerIp: "198.51.100.17" },
          );
          if (![401, 403, 502].includes(postRevoke.status)) {
            throw new Error(`Expected post-${action} rejection, got HTTP ${postRevoke.status}`);
          }
        }

        // Restore gateway + relay with a fresh route token for subsequent checks.
        routeToken = randomToken(32);
        await connectGatewayToRelay(gateway, relayBaseUrl, routeToken);
        return {
          ok: true,
          detail: `kick closed active SSE in ${timings.kick} ms, global pause closed active SSE in ${timings.pause} ms (red line <= 1000 ms); post-revoke heartbeats rejected`,
          metrics: timings,
        };
      },
    );

    // SEC-07: Signed lazy module host signature + SHA-256 verification.
    await recordCheck(
      "SEC-07",
      "Security",
      "Signed lazy module signature & SHA-256 tamper rejection",
      async () => {
        const { session } = await pairOverRelay(gateway, relayBaseUrl, routeToken, {
          peerIp: "198.51.100.18",
        });
        const modWire = await sealRequest(session, "module.load", {
          pluginId: "builtin.remote-gateway",
        });
        const modRes = await postRelay(relayBaseUrl, routeToken, modWire, {
          peerIp: "198.51.100.18",
        });
        if (modRes.status !== 200) throw new Error(`module.load failed: HTTP ${modRes.status}`);
        const bundle = await openReply(session, modWire, await modRes.json());
        const verifiedBytes = await verifySignedModule(session.signingKey, bundle);
        if (verifiedBytes.byteLength === 0) throw new Error("Empty signed module bytes");

        // Exercise a real, successfully imported foreign Ed25519 key (not an incompatible ECDSA key).
        const foreignSigning = await moduleSigningKeys();
        const foreignKey = await publicKey(foreignSigning.publicKey);
        const importedForeign = await crypto.subtle.importKey(
          "spki",
          fromBase64url(foreignKey),
          { name: "Ed25519" },
          false,
          ["verify"],
        );
        if (importedForeign.algorithm.name !== "Ed25519") {
          throw new Error("Expected imported foreign Ed25519 verification key");
        }
        let wrongKeyRejected = false;
        try {
          await verifySignedModule(foreignKey, bundle);
        } catch (err) {
          wrongKeyRejected = err instanceof Error && err.message === "Invalid module signature";
        }
        let tamperRejected = false;
        try {
          await verifySignedModule(session.signingKey, { ...bundle, asset: "YQ" });
        } catch (err) {
          tamperRejected = err instanceof Error && err.message === "Module digest mismatch";
        }
        if (!wrongKeyRejected || !tamperRejected) {
          throw new Error(
            `Signed module verification mismatch (wrongKeyRejected=${wrongKeyRejected}, tamperRejected=${tamperRejected})`,
          );
        }
        return {
          ok: true,
          detail: `Valid module verified (${verifiedBytes.byteLength} B); valid foreign Ed25519 key rejected at signature check & tampered asset rejected at SHA-256 digest check`,
        };
      },
    );

    // SEC-08: Exact app CSP + /module and /module.html iframe sandbox header verification on relay static responses.
    await recordCheck(
      "SEC-08",
      "Security",
      "Strict app CSP & /module iframe sandbox header check",
      async () => {
        const expectedAppCsp = buildDocumentPolicy("");
        const rootRes = await fetch(`${relayBaseUrl}/`, {
          headers: { "X-Forwarded-For": "198.51.100.19" },
        });
        const frameHtmlRes = await fetch(`${relayBaseUrl}/module.html`, {
          headers: { "X-Forwarded-For": "198.51.100.19" },
        });
        const frameAliasRes = await fetch(`${relayBaseUrl}/module`, {
          headers: { "X-Forwarded-For": "198.51.100.19" },
        });
        const remoteAliasRes = await fetch(`${relayBaseUrl}/remote/module`, {
          headers: { "X-Forwarded-For": "198.51.100.19" },
        });
        const remoteHtmlAliasRes = await fetch(`${relayBaseUrl}/remote/module.html`, {
          headers: { "X-Forwarded-For": "198.51.100.19" },
        });

        const assertSecurityHeaders = (label, res, expectedCsp) => {
          const actualCsp = res.headers.get("content-security-policy") ?? "";
          if (res.status !== 200) {
            throw new Error(`${label} expected HTTP 200, got ${res.status}`);
          }
          if (actualCsp !== expectedCsp) {
            throw new Error(
              `${label} CSP mismatch.\n  expected: ${expectedCsp}\n  actual:   ${actualCsp}`,
            );
          }
          for (const [name, expected] of [
            ["referrer-policy", "no-referrer"],
            ["x-content-type-options", "nosniff"],
            ["cache-control", "no-store"],
          ]) {
            const actual = res.headers.get(name) ?? "";
            if (actual !== expected) {
              throw new Error(
                `${label} header ${name} mismatch: expected "${expected}", got "${actual}"`,
              );
            }
          }
        };

        assertSecurityHeaders("/", rootRes, expectedAppCsp);
        assertSecurityHeaders("/module.html", frameHtmlRes, framePolicy);
        assertSecurityHeaders("/module", frameAliasRes, framePolicy);

        // Root-hosted Go relay must reject unmounted /remote/module* aliases with 404 (never serve 200 with weak CSP).
        if (remoteAliasRes.status !== 404 || remoteHtmlAliasRes.status !== 404) {
          throw new Error(
            `Expected 404 for unmounted /remote/module aliases on root-hosted Go relay, got /remote/module=${remoteAliasRes.status}, /remote/module.html=${remoteHtmlAliasRes.status}`,
          );
        }
        return {
          ok: true,
          detail:
            "/ matches exact appPolicy; /module and /module.html match exact framePolicy (+ no-referrer, nosniff, no-store); unmounted /remote/module* aliases rejected (404)",
        };
      },
    );

    // SEC-09: Flood rate-limiting without dropping healthy host/client session.
    await recordCheck(
      "SEC-09",
      "Security",
      "Flood rate-limiting (429) without dropping healthy host",
      async () => {
        const { session: healthySession } = await pairOverRelay(gateway, relayBaseUrl, routeToken, {
          peerIp: "198.51.100.20",
        });
        const floodEndAt = performance.now() + options.floodSeconds * 1_000;
        let attackerSent = 0;
        let attacker401 = 0;
        let attacker429 = 0;
        let attacker429MissingRetryAfter = 0;
        let attackerOther = 0;

        let healthyOk = 0;
        let healthyFailed = 0;

        const attackerWorker = async () => {
          const badBody = JSON.stringify({ kind: "hello", deviceId: "flood" });
          while (performance.now() < floodEndAt) {
            attackerSent += 1;
            try {
              const res = await fetch(`${relayBaseUrl}/v1/remote/exchange`, {
                method: "POST",
                body: badBody,
                headers: {
                  Authorization: "Bearer invalid-attacker-token-0123456789abcdef",
                  "Content-Type": "application/octet-stream",
                  "X-Forwarded-For": "203.0.113.99",
                },
                signal: AbortSignal.timeout(5_000),
              });
              if (res.status === 429) {
                attacker429 += 1;
                if (res.headers.get("retry-after") !== "60") {
                  attacker429MissingRetryAfter += 1;
                }
              } else if (res.status === 401) {
                attacker401 += 1;
              } else {
                attackerOther += 1;
              }
            } catch {
              attackerOther += 1;
            }
          }
        };

        const healthyWorker = async () => {
          while (performance.now() < floodEndAt) {
            try {
              const wire = await sealRequest(healthySession, "hb", {});
              const res = await postRelay(relayBaseUrl, routeToken, wire, {
                peerIp: "198.51.100.20",
              });
              if (res.status !== 200) {
                healthyFailed += 1;
              } else {
                const reply = await openReply(healthySession, wire, await res.json());
                if (typeof reply?.seq === "number") healthyOk += 1;
                else healthyFailed += 1;
              }
            } catch {
              healthyFailed += 1;
            }
            await NodeTimersPromises.setTimeout(40);
          }
        };

        await Promise.all([
          attackerWorker(),
          attackerWorker(),
          attackerWorker(),
          attackerWorker(),
          healthyWorker(),
        ]);

        // Verify sustained limiting after the flood: sequential probes from the tripped IP must all return 429 + Retry-After: 60.
        let sustained429 = 0;
        for (let i = 0; i < 3; i += 1) {
          const res = await fetch(`${relayBaseUrl}/v1/remote/exchange`, {
            method: "POST",
            body: JSON.stringify({ kind: "hello", deviceId: "flood-post" }),
            headers: {
              Authorization: "Bearer invalid-attacker-token-0123456789abcdef",
              "Content-Type": "application/octet-stream",
              "X-Forwarded-For": "203.0.113.99",
            },
            signal: AbortSignal.timeout(5_000),
          });
          if (res.status === 429 && res.headers.get("retry-after") === "60") {
            sustained429 += 1;
          } else {
            attackerOther += 1;
          }
        }

        const healthAfter = await fetch(`${relayBaseUrl}/healthz`, {
          headers: { "X-Forwarded-For": "198.51.100.20" },
        });
        const healthOk = healthAfter.status === 200 && (await healthAfter.text()).trim() === "ok";
        const rate = Math.round(attackerSent / options.floodSeconds);
        const ok =
          attackerOther === 0 &&
          attacker429MissingRetryAfter === 0 &&
          attacker401 <= 11 &&
          attacker429 >= 10 &&
          sustained429 === 3 &&
          healthyOk > 0 &&
          healthyFailed === 0 &&
          healthOk;
        return {
          ok,
          detail: `Attacker flood ${attackerSent} reqs (~${rate} req/s, ${options.floodSeconds}s): ${attacker401}x 401 -> ${attacker429}x 429 (all Retry-After: 60), ${sustained429}/3 post-flood 429, ${attackerOther} unexpected; healthy client: ${healthyOk}/${healthyOk + healthyFailed} OK (0 drops); /healthz ok`,
          metrics: {
            attackerSent,
            attackerReqPerSec: rate,
            attacker401,
            attacker429,
            attacker429MissingRetryAfter,
            attackerOther,
            sustained429,
            healthyOk,
            healthyFailed,
          },
        };
      },
    );

    // LAT-08: Single-hop relay P50/P95/P99 latency benchmark.
    await recordCheck(
      "LAT-08",
      "Latency",
      "Single-hop Go relay P50/P99 loopback latency",
      async () => {
        const { session } = await pairOverRelay(gateway, relayBaseUrl, routeToken, {
          peerIp: "198.51.100.21",
        });

        const runCompactHb = async () => {
          const wire = await sealRequest(session, "hb", {});
          const encodedReq = encodeRemoteRequest(wire);
          const start = performance.now();
          const res = await postRelay(relayBaseUrl, routeToken, encodedReq, {
            peerIp: "198.51.100.21",
          });
          if (res.status !== 200) throw new Error(`Compact hb failed: HTTP ${res.status}`);
          const encodedReply = new Uint8Array(await res.arrayBuffer());
          const totalMs = performance.now() - start;
          const hopMs = Math.max(0, totalMs - lastHostHandleMs);
          const opened = await openReply(session, wire, decodeRemoteReply(encodedReply));
          if (typeof opened?.seq !== "number") throw new Error("Unexpected compact hb reply");
          return {
            totalMs,
            hopMs,
            wireBytes: encodedReq.byteLength + encodedReply.byteLength,
          };
        };

        // Warm up JIT, sockets, and yamux streams.
        for (let i = 0; i < 20; i += 1) {
          await runCompactHb();
        }

        /** @type {number[]} */
        const hopSamples = [];
        /** @type {number[]} */
        const totalSamples = [];
        let maxWireBytes = 0;

        for (let i = 0; i < options.latSamples; i += 1) {
          const sample = await runCompactHb();
          hopSamples.push(sample.hopMs);
          totalSamples.push(sample.totalMs);
          if (sample.wireBytes > maxWireBytes) maxWireBytes = sample.wireBytes;
        }

        hopSamples.sort((a, b) => a - b);
        totalSamples.sort((a, b) => a - b);
        const hopP50 = percentile(hopSamples, 50);
        const hopP95 = percentile(hopSamples, 95);
        const hopP99 = percentile(hopSamples, 99);
        const totalP50 = percentile(totalSamples, 50);
        const totalP99 = percentile(totalSamples, 99);

        // Document 12 LAT-08 red line: single-hop relay P99 <= 25ms (target P50 < 2ms, P99 < 8ms).
        const withinRedLine = hopP99 <= 25 && maxWireBytes <= 250;
        const targetMet = hopP50 < 2 && hopP99 < 8;
        return {
          ok: withinRedLine,
          detail: `n=${options.latSamples} compact E2EE hb (max ${maxWireBytes} B <= 250 B): relay hop P50=${hopP50}ms, P95=${hopP95}ms, P99=${hopP99}ms (${targetMet ? "within Target <2ms/<8ms" : "within Red Line <=25ms"}); full E2EE RTT P50=${totalP50}ms, P99=${totalP99}ms`,
          metrics: {
            samples: options.latSamples,
            maxWireBytes,
            relayHopP50Ms: hopP50,
            relayHopP95Ms: hopP95,
            relayHopP99Ms: hopP99,
            totalRttP50Ms: totalP50,
            totalRttP99Ms: totalP99,
            targetMet,
          },
        };
      },
    );

    for (const item of NOT_RUN_CATALOG) {
      results.push({
        id: item.id,
        category: item.category,
        name: item.name,
        status: "NOT_RUN",
        detail: item.reason,
      });
    }

    const ok = results.every((r) => r.status !== "FAIL");
    return {
      generatedAt,
      goVersion,
      floodSeconds: options.floodSeconds,
      latSamples: options.latSamples,
      ok,
      results,
    };
  } finally {
    await shortTtlGateway?.pause().catch(() => {});
    await gateway?.pause().catch(() => {});
    await wireTap?.close().catch(() => {});
    if (proc) {
      proc.kill();
      await procExit?.catch(() => {});
    }
    await NodeFSP.rm(tmpDir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 200,
    }).catch(() => {});
  }
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodeURL.fileURLToPath(import.meta.url);

if (isEntrypoint) {
  try {
    const args = parseArgs(process.argv.slice(2));
    const report = await runHarness(args);
    const markdown = formatMarkdownReport(report.results, report);
    const jsonText = JSON.stringify(report, null, 2);

    if (args.jsonOut) {
      await NodeFSP.mkdir(NodePath.dirname(NodePath.resolve(args.jsonOut)), { recursive: true });
      await NodeFSP.writeFile(NodePath.resolve(args.jsonOut), jsonText + "\n", "utf8");
    }
    if (args.mdOut) {
      await NodeFSP.mkdir(NodePath.dirname(NodePath.resolve(args.mdOut)), { recursive: true });
      await NodeFSP.writeFile(NodePath.resolve(args.mdOut), markdown, "utf8");
    }

    console.log(args.format === "json" ? jsonText : markdown);
    if (!report.ok) {
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(
      `[verify-doc12-loopback] FAILED: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}
