import * as NodeAssert from "node:assert/strict";
import * as NodeHttp from "node:http";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeEvents from "node:events";
import { chromium } from "playwright-core";
import { setHeaders } from "../headers.mjs";
import { gatewayFixture } from "./gateway-fixture.mjs";
const fixture = gatewayFixture();

const root = NodeURL.fileURLToPath(new URL("../dist/", import.meta.url));
const mime = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".webmanifest": "application/manifest+json",
};
const server = NodeHttp.createServer(async (req, res) => {
  try {
    const path = new URL(req.url, "http://localhost").pathname;
    if (path === "/v1/remote/exchange" || path === "/v1/remote/events") {
      await fixture.route(req, res);
      return;
    }
    const target = NodePath.resolve(root, "." + (path === "/" ? "/index.html" : path));
    if (!target.startsWith(NodePath.resolve(root) + NodePath.sep)) throw new Error();
    setHeaders(path, res);
    res.setHeader("Content-Type", mime[NodePath.extname(target)] ?? "application/octet-stream");
    res.end(await NodeFSP.readFile(target));
  } catch {
    res.writeHead(404).end();
  }
});
server.listen(0, "127.0.0.1");
await NodeEvents.once(server, "listening");
const origin = "http://127.0.0.1:" + server.address().port;
let browser;
try {
  const candidates = [
    process.env.CHROME_PATH,
    chromium.executablePath(),
    process.env.PROGRAMFILES &&
      NodePath.resolve(process.env.PROGRAMFILES, "Google/Chrome/Application/chrome.exe"),
    process.env["PROGRAMFILES(X86)"] &&
      NodePath.resolve(process.env["PROGRAMFILES(X86)"], "Microsoft/Edge/Application/msedge.exe"),
  ];
  let executablePath;
  for (const path of candidates.filter(Boolean)) {
    try {
      await NodeFSP.access(path);
      executablePath = path;
      break;
    } catch {}
  }
  browser = await chromium.launch({ executablePath, headless: true, args: ["--no-proxy-server"] });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  context.setDefaultTimeout(30000);
  const page = await context.newPage();
  const failures = [];
  page.on("pageerror", (error) => failures.push(error.message));
  const external = [];
  context.on("request", (req) => {
    if (!req.url().startsWith(origin + "/") && !req.url().startsWith("blob:"))
      external.push(req.url());
  });
  const main = await page.goto(origin + "/#code=example", { waitUntil: "commit" });
  await page.getByRole("button", { name: "Pair this device" }).waitFor();
  NodeAssert.match(main.headers()["content-security-policy"], /frame-ancestors 'none'/u);
  NodeAssert.equal(await page.evaluate(() => location.hash), "");
  await page.getByRole("button", { name: "Pair this device" }).waitFor();
  await page.getByLabel("Device storage").selectOption("0");
  await page.getByRole("button", { name: "Pair this device" }).click();
  await page.getByRole("alert").waitFor(); // An incomplete invitation must reach the Worker and fail closed.
  NodeAssert.ok(
    await page.evaluate(
      async () =>
        !(await indexedDB.databases()).length &&
        !localStorage.length &&
        !sessionStorage.length &&
        !(await caches.keys()).length,
    ),
  );
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto(origin);
  await page.getByRole("button", { name: "Reconnect saved device" }).click();
  await page.getByRole("alert").filter({ hasText: "No saved device" }).waitFor();
  // Exercise the real opaque frame response and its message handshake independently of a paired host.
  const report = await page.evaluate(async () => {
    const iframe = document.createElement("iframe");
    iframe.sandbox = "allow-scripts";
    iframe.src = "/module.html";
    const nonce = crypto.randomUUID();
    return await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(Error("sandbox handshake timed out")), 6000);
      addEventListener("message", function receive(event) {
        if (
          event.source !== iframe.contentWindow ||
          event.origin !== "null" ||
          event.data?.nonce !== nonce
        )
          return;
        if (event.data.type === "ready") {
          const source = `export async function mount() {
            const report = { type: "probe", nonce: ${JSON.stringify(nonce)} };
            try { void parent.document; } catch { report.parentBlocked = true; }
            try { void localStorage.length; } catch { report.storageBlocked = true; }
            try {
              const opened = indexedDB.open("sandbox-probe");
              await new Promise((resolve, reject) => {
                opened.onsuccess = () => { opened.result.close(); resolve(); };
                opened.onerror = () => reject(opened.error);
              });
            } catch { report.databaseBlocked = true; }
            try {
              await fetch(new URL("/sandbox-probe", location.href), { mode: "no-cors" });
            } catch { report.networkBlocked = true; }
            parent.postMessage(report, "*");
          }`;
          iframe.contentWindow.postMessage(
            { type: "mount", nonce, bytes: new TextEncoder().encode(source) },
            "*",
          );
        }
        if (event.data.type === "probe") {
          clearTimeout(timeout);
          removeEventListener("message", receive);
          iframe.remove();
          resolve(event.data);
        }
      });
      iframe.onload = () => iframe.contentWindow.postMessage({ type: "init", nonce }, "*");
      document.body.append(iframe);
    });
  });
  for (const key of ["parentBlocked", "storageBlocked", "databaseBlocked", "networkBlocked"])
    NodeAssert.equal(report[key], true, key);
  NodeAssert.deepEqual(failures, []);
  NodeAssert.deepEqual(external, []);
  async function pair(tab, tier) {
    const invitation = await fixture.gateway.invite();
    const fragment = new URLSearchParams(
      Object.entries(invitation).map(([k, v]) => [k, String(v)]),
    );
    await tab.goto(origin + "/#" + fragment);
    await tab.getByLabel("Device storage").selectOption(String(tier));
    await tab.getByRole("button", { name: "Pair this device" }).click();
    const digits = tab.locator("output");
    await digits.waitFor();
    const pending = fixture.gateway.status().devices.find((d) => d.state === "pending");
    NodeAssert.equal(await digits.innerText(), pending.sas);
    await tab.getByRole("button", { name: "Codes match" }).click();
    await tab.getByRole("alert").filter({ hasText: "Confirm the matching digits" }).waitFor();
    await fixture.gateway.confirm(pending.deviceId, pending.sas);
    await tab.getByRole("button", { name: "Codes match" }).click();
    await tab.getByRole("button", { name: "Shared conversation" }).click();
    return pending.deviceId;
  }
  fixture.local("Posted on desktop.");
  const device = await pair(page, 0);
  await page.getByText("Posted on desktop.", { exact: true }).waitFor();
  const mobile = await browser.newContext({ viewport: { width: 390, height: 844 } });
  mobile.setDefaultTimeout(30000);
  const phone = await mobile.newPage();
  await pair(phone, 2);
  fixture.dropAck();
  await phone.getByRole("textbox", { name: "Message", exact: true }).fill("Posted on phone.");
  await phone.getByRole("button", { name: "Send", exact: true }).click();
  await phone
    .getByText("Posted on phone.", { exact: true })
    .waitFor()
    .catch(async (error) => {
      throw new Error(
        "Phone did not display command. DOM: " +
          (await phone.locator("body").innerText()) +
          "; fixture messages: " +
          JSON.stringify(fixture.messages),
        { cause: error },
      );
    });
  await phone.evaluate(() => window.dispatchEvent(new Event("online")));
  await page.getByText("Posted on phone.", { exact: true }).waitFor({ timeout: 20000 });
  await phone.getByRole("button", { name: "Allow once" }).click();
  await phone.getByRole("button", { name: "Allow once" }).waitFor({ state: "hidden" });
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await page.getByRole("button", { name: "Allow once" }).waitFor({ state: "hidden" });
  await page.getByLabel("Branch", { exact: true }).selectOption("develop");
  await page.getByRole("button", { name: "Send answer" }).click();
  await page.getByRole("button", { name: "Send answer" }).waitFor({ state: "hidden" });
  await phone.evaluate(() => window.dispatchEvent(new Event("online")));
  await phone.getByRole("button", { name: "Send answer" }).waitFor({ state: "hidden" });
  NodeAssert.equal(fixture.messages.filter((m) => m.text === "Posted on phone.").length, 1);
  NodeAssert.ok(
    fixture.repeated() > 0,
    "expected the offline outbox to retry the identical command id",
  );
  await page.getByRole("button", { name: "Device & plugins" }).click();
  await page.getByRole("button", { name: "Open quick command reference" }).click();
  await page
    .frameLocator("iframe")
    .getByText(/Select a thread/u)
    .waitFor();
  const moduleFrame = page.frameLocator("iframe");
  await moduleFrame.getByText("Review changes", { exact: true }).click();
  await moduleFrame.getByText(/list the files that need review/u).waitFor({ state: "visible" });
  await page.getByRole("button", { name: "Close module and clear cache" }).click();
  await page.locator("iframe").waitFor({ state: "hidden" });
  await fixture.gateway.kick(device);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await page.getByText("Host access unavailable. Reconnect to verify this device.").waitFor();
  await page.close();
  const clean = await context.newPage();
  await clean.goto(origin);
  NodeAssert.ok(
    await clean.evaluate(
      async () =>
        !(await indexedDB.databases()).length &&
        !localStorage.length &&
        !sessionStorage.length &&
        !(await caches.keys()).length,
    ),
  );
  await phone.reload();
  await phone.getByRole("button", { name: "Reconnect saved device" }).click();
  await phone.getByRole("button", { name: "Shared conversation" }).click();
  await phone.getByText("Posted on phone.", { exact: true }).waitFor();
  await phone.evaluate(() => navigator.serviceWorker.ready.then(() => true));
  NodeAssert.ok(
    await phone.evaluate(
      async () => (await caches.keys()).length > 0 && (await indexedDB.databases()).length > 0,
    ),
  );
  fixture.transportUnavailable(true);
  await phone
    .getByRole("textbox", { name: "Message", exact: true })
    .fill("Retained offline command.");
  await phone.getByRole("button", { name: "Send", exact: true }).click();
  await phone.getByText("Host access unavailable. Reconnect to verify this device.").waitFor();
  fixture.transportUnavailable(false);
  await phone.getByRole("button", { name: "Reconnect saved device" }).click();
  await phone.getByRole("button", { name: "Shared conversation" }).click();
  await phone.getByText("Retained offline command.", { exact: true }).waitFor();

  fixture.startLongConversation();
  const streaming = phone.waitForResponse((r) => r.url().endsWith("/v1/remote/events"));
  await phone.evaluate(() => window.dispatchEvent(new Event("online")));
  await streaming;
  fixture.local("Stream caught up.");
  await phone.getByText("Stream caught up.", { exact: true }).waitFor();
  NodeAssert.ok((await phone.locator(".timeline [data-id]").count()) <= 35);
  await phone.locator(".timeline").evaluate((el) => el.scrollTo({ top: 0 }));
  await phone.getByRole("button", { name: "Latest", exact: false }).waitFor();
  fixture.local("New while reading history.");
  fixture.stopRun();
  await phone.getByText("Idle", { exact: true }).waitFor();
  NodeAssert.ok(await phone.locator(".timeline").evaluate((el) => el.scrollTop < 100));
  await pair(phone, 0);
  NodeAssert.ok(
    await phone.evaluate(
      async () =>
        !(await caches.keys()).length &&
        !(await indexedDB.databases()).length &&
        !(await navigator.serviceWorker.getRegistrations()).length,
    ),
  );
  await phone.clock.install();
  await phone.getByRole("textbox", { name: "Message", exact: true }).click();
  await phone.clock.fastForward(15 * 60 * 1000 + 1);
  await phone.getByText("Locked after 15 minutes of inactivity.").waitFor();
  NodeAssert.ok(fixture.audit.includes("remote.device.revoked"));
  NodeAssert.deepEqual(failures, []);
  NodeAssert.deepEqual(external, []);
  console.log(
    "Chromium smoke passed: dual-SAS encrypted pairing, two browser clients with simulated desktop events, idempotent retry, approval/question closure, signed module, revocation, persistent outbox recovery, active SSE, 1000-row virtualization/scroll anchoring, private-tier reset and idle lock.",
  );
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await fixture.gateway.pause();
  server.closeAllConnections();
  await Promise.all([browser?.close(), new Promise((resolve) => server.close(resolve))]);
}
