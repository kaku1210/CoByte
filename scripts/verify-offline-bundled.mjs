import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeUtil from "node:util";

// Run the packaged Windows server in Electron's Node mode with a fresh, disposable profile.
// Usage: node scripts/verify-offline-bundled.mjs <win-unpacked> [offline-plugin-mirror]
NodeAssert.ok(
  process.argv[2],
  "Usage: node scripts/verify-offline-bundled.mjs <win-unpacked> [offline-plugin-mirror]",
);
const dir = NodePath.resolve(process.argv[2]);
const mirror = NodePath.resolve(process.argv[3] ?? "release/plugins");
const exe = NodePath.join(dir, "CoByte.exe");
const entry = NodePath.join(dir, "resources/server.asar/apps/server/dist/bin.mjs");
NodeAssert.ok(NodeFS.statSync(exe).isFile());
NodeAssert.ok(NodeFS.statSync(NodePath.join(dir, "resources/server.asar")).isFile());
NodeAssert.ok(
  NodeFS.statSync(mirror).isDirectory(),
  "An offline mirror of the signed archives is required",
);
const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-offline-"));
const reserve = NodeNet.createServer();
reserve.listen(0, "127.0.0.1");
await NodeEvents.once(reserve, "listening");
const port = reserve.address().port;
await new Promise((resolve) => reserve.close(resolve));
const origin = "http://127.0.0.1:" + port;
const env = {
  ...process.env,
  ELECTRON_RUN_AS_NODE: "1",
  COBYTE_HOME: home,
  HOME: home,
  USERPROFILE: home,
  APPDATA: home,
  LOCALAPPDATA: home,
  HTTP_PROXY: "http://127.0.0.1:1",
  HTTPS_PROXY: "http://127.0.0.1:1",
  ALL_PROXY: "http://127.0.0.1:1",
  NO_PROXY: "localhost,127.0.0.1",
  COBYTE_PLUGIN_ARCHIVE_MIRROR: mirror,
  COBYTE_BOOTSTRAP_FD: "3",
  COBYTE_NO_BROWSER: "true",
  COBYTE_HOST: "127.0.0.1",
  COBYTE_PORT: String(port),
};
delete env.COBYTE_BUNDLED_PLUGINS_DIR;
delete env.VITE_DEV_SERVER_URL;
delete env.COBYTE_PLUGIN_REGISTRY_DIR;
env.NODE_USE_ENV_PROXY = "1";
let child, ws;
const execFile = NodeUtil.promisify(NodeChildProcess.execFile);
function withTimeout(operation, milliseconds, label) {
  return Promise.race([
    operation,
    NodeTimersPromises.setTimeout(milliseconds, undefined, { ref: false }).then(() => {
      throw new Error(label + " timed out");
    }),
  ]);
}
async function stop() {
  ws?.close();
  if (child && child.exitCode === null && child.signalCode === null) {
    // The packaged backend can start probes which inherit its handles on Windows.
    // Terminate only this fixture's process tree, as the Windows metrics smoke does.
    const pid = String(child.pid);
    const options = { windowsHide: true, timeout: 60_000 };
    try {
      await execFile("taskkill", ["/PID", pid, "/T", "/F"], options);
    } catch (error) {
      // taskkill can race a process/tree that has already exited. Accept that only
      // after the native process list confirms the PID is absent.
      const { stdout } = await execFile(
        "tasklist",
        ["/FI", "PID eq " + pid, "/FO", "CSV", "/NH"],
        options,
      );
      if (stdout.includes('","' + pid + '","')) throw error;
    }
    // Windows may retain the ChildProcess handle after taskkill has removed the tree.
    // A successful exclusive bind proves the listener is gone before this profile restarts.
    const deadline = performance.now() + 30_000;
    while (true) {
      const probe = NodeNet.createServer();
      try {
        probe.listen({ port, host: "127.0.0.1", exclusive: true });
        await NodeEvents.once(probe, "listening");
        await new Promise((resolve) => probe.close(resolve));
        break;
      } catch (error) {
        if (error.code !== "EADDRINUSE" || performance.now() >= deadline) throw error;
        await NodeTimersPromises.setTimeout(100);
      }
    }
    child.stdout.destroy();
    child.stderr.destroy();
    child.unref();
  }
  child = undefined;
}
async function connect() {
  const credential = NodeCrypto.randomBytes(32).toString("hex");
  const bootstrap = NodePath.join(home, "bootstrap.json");
  NodeFS.writeFileSync(
    bootstrap,
    JSON.stringify({
      mode: "desktop",
      port,
      host: "127.0.0.1",
      noBrowser: true,
      cobyteHome: home,
      tailscaleServeEnabled: false,
      tailscaleServePort: 443,
      desktopBootstrapToken: credential,
    }) + "\n",
  );
  const fd = NodeFS.openSync(bootstrap, "r");
  child = NodeChildProcess.spawn(exe, [entry, "serve"], {
    env,
    cwd: home,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe", fd],
  });
  NodeFS.closeSync(fd);
  let stderr = "";
  child.stderr.on("data", (b) => (stderr = (stderr + b.toString()).slice(-1600)));
  child.stdout.on("data", (b) => {
    for (const line of b.toString().split("\n"))
      if (/error|fail|invalid|cannot|unknown/i.test(line))
        stderr = (stderr + line + "\n").slice(-1600);
  });

  let ready = false;
  for (let i = 0; i < 180 && child.exitCode === null; i++) {
    try {
      const probe = await fetch(origin + "/api/auth/session", {
        signal: AbortSignal.timeout(1000),
      });
      await probe.body?.cancel();
      if (probe.ok) {
        ready = true;
        break;
      }
    } catch {
      /* The service may still be starting. */
    }
    await NodeTimersPromises.setTimeout(500);
  }
  if (!ready)
    throw Error(
      "Server did not start. Exit " +
        child.exitCode +
        " " +
        stderr.replaceAll(credential, "[test credential]"),
    );
  const session = await fetch(origin + "/api/auth/browser-session", {
    method: "POST",
    headers: { "Content-Type": "application/json", origin },
    body: JSON.stringify({ credential }),
    signal: AbortSignal.timeout(30_000),
  });
  NodeAssert.equal(session.status, 200, await session.text());
  const cookie = session.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  const ticketResult = await fetch(origin + "/api/auth/websocket-ticket/rpc", {
    method: "POST",
    headers: { cookie, origin },
    signal: AbortSignal.timeout(30_000),
  });
  const t = await ticketResult.json();
  NodeAssert.equal(ticketResult.status, 200, JSON.stringify(t));
  ws = new WebSocket(
    origin.replace("http:", "ws:") +
      "/ws?orchestrationProtocol=2&wsTicket=" +
      encodeURIComponent(t.ticket),
  );
  await withTimeout(NodeEvents.once(ws, "open"), 30_000, "Authenticated WebSocket");
  let sequence = 0;
  const rpc = async (method, payload = {}) => {
    const id = String(++sequence);
    const reply = new Promise((resolve, reject) => {
      ws.onmessage = (e) => {
        const message = JSON.parse(e.data);
        if (message._tag === "Ping") return ws.send(JSON.stringify({ _tag: "Pong" }));
        if (message._tag !== "Exit" || String(message.requestId) !== id) return;
        if (message.exit._tag !== "Success") reject(Error(JSON.stringify(message.exit)));
        else resolve(message.exit.value);
      };
    });
    ws.send(
      JSON.stringify({
        _tag: "Request",
        id,
        tag: "plugins.invoke",
        payload: { pluginId: "builtin.control-plane", method, payload },
        headers: [],
      }),
    );
    return (await withTimeout(reply, 60_000, method)).result;
  };
  return { rpc, cookie };
}
let verificationError;
try {
  let { rpc, cookie } = await connect();
  const value = { result: await rpc("getState") };
  const bundled = value.result.plugins
    .filter((p) => p.bundled)
    .sort((a, b) => a.id.localeCompare(b.id));
  NodeAssert.deepEqual(
    bundled.map((p) => p.id),
    [
      "builtin.legacy-importer",
      "official.preview",
      "official.scm-github",
      "official.scm-gitlab",
      "official.snapshot",
    ],
  );
  for (const p of bundled) {
    NodeAssert.ok(
      p.enabled && p.status === "active" && p.entryMode === "prebuilt" && !p.overridden,
    );
    console.log(p.id, p.status, p.entryMode);
  }
  const pluginId = "official.doc-pdf";
  NodeAssert.ok(!value.result.plugins.some((p) => p.id === pluginId));
  const catalog = await rpc("getRegistryCatalog");
  NodeAssert.ok(catalog.signatureVerified, "The packaged registry signature must verify");
  NodeAssert.equal(catalog.hostPlatform, "win32-x64");
  const transports = ["dingtalk", "feishu", "napcat-qq", "qq-official", "telegram", "wecom"];
  const providers = ["cursor", "fx", "grok", "kiro", "muse", "opencode", "pi"];
  const expected = [
    "builtin.legacy-importer",
    "official.context-xray",
    "official.doc-office",
    pluginId,
    "official.speech-native",
    ...transports.map((id) => "official.transport-" + id),
    ...providers.map((id) => "official.provider-" + id),
  ];
  NodeAssert.deepEqual(catalog.entries.map((entry) => entry.id).sort(), expected.sort());
  for (const entry of catalog.entries) {
    NodeAssert.ok(
      entry.compatible && entry.signatureVerified,
      entry.id + " must be compatible and verified",
    );
    const native = entry.id === "official.provider-cursor" || entry.id === "official.speech-native";
    NodeAssert.equal(entry.platformLabel, native ? "win32-x64" : "noarch", entry.id);
  }
  console.log(catalog.entries.length, "signed catalog entries compatible with Windows x64");
  await rpc("installCatalogPlugin", { pluginId });
  const installed = (await rpc("getState")).plugins.find((p) => p.id === pluginId);
  NodeAssert.ok(
    installed &&
      installed.enabled &&
      installed.status === "active" &&
      !installed.bundled &&
      installed.entryMode === "prebuilt",
    JSON.stringify(installed),
  );
  const entryAsset = installed.clientAssets.find((a) => a.path === "index.mjs");
  NodeAssert.ok(entryAsset);
  const file = origin + "/api/plugins/" + pluginId + "/" + installed.version + "/client/index.mjs";
  const getAsset = () =>
    fetch(file, { headers: { cookie }, cache: "no-store", signal: AbortSignal.timeout(30_000) });
  const assertAssetStatus = async (expected) => {
    const response = await getAsset();
    try {
      NodeAssert.equal(response.status, expected);
    } finally {
      await response.body?.cancel();
    }
  };
  const assetResponse = await getAsset();
  NodeAssert.equal(assetResponse.status, 200);
  NodeAssert.equal(
    NodeCrypto.createHash("sha256")
      .update(Buffer.from(await assetResponse.arrayBuffer()))
      .digest("hex"),
    entryAsset.sha256,
  );
  await rpc("setEnabled", { pluginId, enabled: false });
  await assertAssetStatus(403);
  await rpc("setEnabled", { pluginId, enabled: true });
  await assertAssetStatus(200);
  await stop();
  ({ rpc, cookie } = await connect());
  const resumed = (await rpc("getState")).plugins.find((p) => p.id === pluginId);
  NodeAssert.ok(
    resumed?.enabled && resumed.status === "active",
    "Installed PDF plugin did not survive a server restart",
  );
  await assertAssetStatus(200);
  await rpc("uninstallPlugin", { pluginId, deleteData: false });
  await assertAssetStatus(404);
  NodeAssert.ok(!(await rpc("getState")).plugins.some((p) => p.id === pluginId));
  console.log(
    pluginId,
    "signed installation, verified asset, disable, enable, restart and uninstall passed",
  );
} catch (error) {
  verificationError = error;
  throw error;
} finally {
  try {
    await stop();
    NodeFS.rmSync(home, { recursive: true, maxRetries: 5, retryDelay: 200 });
  } catch (cleanupError) {
    if (verificationError)
      throw new AggregateError(
        [verificationError, cleanupError],
        "Verification and cleanup both failed",
      );
    throw cleanupError;
  }
}
