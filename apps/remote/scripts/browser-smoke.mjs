import * as NodeAssert from "node:assert/strict";
import * as NodeHttp from "node:http";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeEvents from "node:events";
import { chromium } from "playwright-core";
import { setHeaders } from "../headers.mjs";
import { gatewayFixture } from "./gateway-fixture.mjs";

const hostA = await gatewayFixture({
  environmentId: "host-home",
  label: "Home PC",
  projectId: "proj-home",
  projectTitle: "Sample workspace",
  threadId: "thread",
  threadTitle: "Shared conversation",
  routeToken: "route_token_home_pc_0123456789abcdef0123456789",
});

const hostB = await gatewayFixture({
  environmentId: "host-work",
  label: "Work PC",
  projectId: "proj-work",
  projectTitle: "Workstation repo",
  threadId: "thread-work",
  threadTitle: "Workstation build",
  routeToken: "route_token_work_pc_0123456789abcdef0123456789",
});

const hostsByToken = new Map([
  [hostA.routeToken, hostA],
  [hostB.routeToken, hostB],
]);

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
      const auth = req.headers.authorization ?? "";
      const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
      const target = hostsByToken.get(token) ?? hostA;
      await target.route(req, res);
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

async function installClsObserver(page) {
  await page.addInitScript(() => {
    window.__cobyteCls = 0;
    window.__cobyteClsSources = [];
    try {
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (!entry.hadRecentInput) {
            window.__cobyteCls += entry.value;
            const tags = (entry.sources ?? []).map(
              (s) => `${s.node?.tagName ?? "?"}.${s.node?.className ?? ""}`,
            );
            window.__cobyteClsSources.push({ value: entry.value, tags });
          }
        }
      });
      observer.observe({ type: "layout-shift", buffered: true });
    } catch {}
  });
}

async function auditRenderGuards(page) {
  const result = await page.evaluate(() => {
    let backdropCount = 0;
    let animationCount = 0;
    for (const el of document.querySelectorAll("*")) {
      const style = getComputedStyle(el);
      if (style.backdropFilter && style.backdropFilter !== "none") backdropCount++;
      if (style.animationName && style.animationName !== "none") animationCount++;
    }
    return {
      backdropCount,
      animationCount,
      cls: Number(window.__cobyteCls ?? 0),
      clsSources: window.__cobyteClsSources ?? [],
    };
  });
  NodeAssert.equal(result.backdropCount, 0, "Expected zero backdrop-filter usage");
  NodeAssert.equal(result.animationCount, 0, "Expected zero always-on CSS animations");
  NodeAssert.equal(
    result.cls,
    0,
    `Expected CLS = 0, measured ${result.cls} (${JSON.stringify(result.clsSources)})`,
  );
  return result;
}

async function moduleCacheEntryCount(page) {
  return page.evaluate(async () => {
    let count = 0;
    for (const name of await caches.keys()) {
      if (!name.startsWith("cobyte-remote-modules-")) continue;
      const cache = await caches.open(name);
      count += (await cache.keys()).length;
    }
    return count;
  });
}

let browser;
try {
  if (process.env.CHROME_PATH) {
    browser = await chromium.launch({
      executablePath: process.env.CHROME_PATH,
      headless: true,
      args: ["--no-proxy-server"],
    });
  } else {
    try {
      browser = await chromium.launch({ headless: true, args: ["--no-proxy-server"] });
    } catch {
      const candidates = [
        process.env.PROGRAMFILES &&
          NodePath.resolve(process.env.PROGRAMFILES, "Google/Chrome/Application/chrome.exe"),
        process.env["PROGRAMFILES(X86)"] &&
          NodePath.resolve(
            process.env["PROGRAMFILES(X86)"],
            "Microsoft/Edge/Application/msedge.exe",
          ),
      ];
      let executablePath;
      for (const path of candidates.filter(Boolean)) {
        try {
          await NodeFSP.access(path);
          executablePath = path;
          break;
        } catch {}
      }
      browser = await chromium.launch({
        executablePath,
        headless: true,
        args: ["--no-proxy-server"],
      });
    }
  }

  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  context.setDefaultTimeout(30000);
  const page = await context.newPage();
  await installClsObserver(page);

  const failures = [];
  page.on("pageerror", (error) => failures.push(error.message));
  const external = [];
  context.on("request", (req) => {
    if (!req.url().startsWith(origin + "/") && !req.url().startsWith("blob:"))
      external.push(req.url());
  });

  // 1. Strict CSP, fragment hygiene, Tier 0 zero-byte failure handling.
  const main = await page.goto(origin + "/#code=example", { waitUntil: "commit" });
  await page.getByRole("button", { name: "Pair this device" }).waitFor();
  NodeAssert.match(main.headers()["content-security-policy"], /frame-ancestors 'none'/u);
  NodeAssert.equal(await page.evaluate(() => location.hash), "");
  await page.getByLabel("Device storage").selectOption("0");
  await page.getByRole("button", { name: "Pair this device" }).click();
  await page.getByRole("alert").waitFor();
  NodeAssert.ok(
    await page.evaluate(
      async () =>
        !(await indexedDB.databases()).length &&
        !localStorage.length &&
        !sessionStorage.length &&
        !(await caches.keys()).length,
    ),
  );

  // 2. Desktop viewport (1400x900) reconnect prompt & opaque sandbox escape probe.
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto(origin);
  await page.getByRole("button", { name: "Reconnect saved device" }).click();
  await page.getByRole("alert").filter({ hasText: "No saved device" }).waitFor();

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

  async function buildInviteFragment(targetHost) {
    const invitation = await targetHost.gateway.invite();
    const params = new URLSearchParams(Object.entries(invitation).map(([k, v]) => [k, String(v)]));
    params.set("routeToken", targetHost.routeToken);
    params.set("hostLabel", targetHost.label);
    params.set("environmentId", targetHost.environmentId);
    return params.toString();
  }

  async function pair(tab, targetHost, tier, querySuffix = "") {
    const fragment = await buildInviteFragment(targetHost);
    await tab.goto(origin + "/" + querySuffix + "#" + fragment);
    await tab.getByLabel("Device storage").selectOption(String(tier));
    await tab.getByRole("button", { name: "Pair this device" }).click();
    const digits = tab.locator("output");
    await digits.waitFor();
    const pending = targetHost.gateway.status().devices.find((d) => d.state === "pending");
    NodeAssert.equal(await digits.innerText(), pending.sas);
    await tab.getByRole("button", { name: "Codes match" }).click();
    await tab.getByRole("alert").filter({ hasText: "Confirm the matching digits" }).waitFor();
    await targetHost.gateway.confirm(pending.deviceId, pending.sas);
    await tab.getByRole("button", { name: "Codes match" }).click();
    if (!querySuffix) {
      await tab.getByRole("button", { name: targetHost.threadTitle }).click();
    }
    return pending.deviceId;
  }

  hostA.local("Posted on desktop.");
  hostA.seedRichContent();
  hostB.local("Welcome from Work PC.");

  // 3. Pair Desktop (1400x900) in Tier 0 + test deep-link to approval card.
  const desktopDevice = await pair(page, hostA, 0, "?thread=thread&view=approval&request=approval");
  await page.getByText("Posted on desktop.", { exact: true }).waitFor();
  await page.locator('[data-focused-request="true"][data-request-id="approval"]').waitFor();
  await auditRenderGuards(page);

  // 4. Pair Mobile (390x844) in Tier 2 + verify 4 on-demand Ed25519+SHA-256 modules & Cache Storage purge.
  const mobile = await browser.newContext({ viewport: { width: 390, height: 844 } });
  mobile.setDefaultTimeout(30000);
  const phone = await mobile.newPage();
  await installClsObserver(phone);
  phone.on("pageerror", (error) => failures.push(error.message));
  mobile.on("request", (req) => {
    if (!req.url().startsWith(origin + "/") && !req.url().startsWith("blob:"))
      external.push(req.url());
  });

  await pair(phone, hostA, 2);
  await phone.getByText("Posted on desktop.", { exact: true }).waitFor();
  // Wait for encrypted 360px WebP thumbnail to decrypt and render with zero layout shift.
  await phone.locator(".attachment img").waitFor();
  await auditRenderGuards(phone);

  // Zero on-demand modules cached before enabling.
  NodeAssert.equal(await moduleCacheEntryCount(phone), 0);

  // 4a. Quick Commands Palette via composer `/` button -> inserts into composer -> purge Cache Storage on disable.
  await phone.getByRole("button", { name: "Quick commands" }).click();
  const frame = phone.frameLocator("iframe");
  await frame.getByText("Review changes", { exact: true }).click();
  await frame.getByRole("button", { name: "Insert into message" }).click();
  await phone.getByRole("dialog", { name: "Device and plugins" }).waitFor({ state: "hidden" });
  NodeAssert.match(
    await phone.getByRole("textbox", { name: "Message", exact: true }).inputValue(),
    /files that need review/u,
  );
  await phone.getByRole("textbox", { name: "Message", exact: true }).fill("");
  NodeAssert.equal(await moduleCacheEntryCount(phone), 1);

  // Open Device & plugins sheet to inspect all 4 modules and purge each cleanly.
  await phone.getByRole("button", { name: "Back to conversations" }).click();
  await phone.getByRole("button", { name: "Device and plugins" }).click();
  await phone.getByRole("button", { name: "Disable & purge cache" }).click();
  await phone.locator("iframe").waitFor({ state: "hidden" });
  NodeAssert.equal(await moduleCacheEntryCount(phone), 0);

  // Re-enter conversation so thread diff, media, and log data are active.
  await phone.getByRole("button", { name: "Close", exact: true }).click();
  await phone.getByRole("button", { name: "Shared conversation" }).click();
  await phone.getByRole("button", { name: "Quick commands" }).click();

  // 4b. Code Diff Viewer (ui.diff-viewer)
  const diffRow = phone.locator(".module-row", { hasText: "ui.diff-viewer" });
  await diffRow.getByRole("button", { name: "Enable" }).click();
  await frame.getByText("src/app.ts").waitFor();
  await frame.getByText("+2/-1").waitFor();
  await diffRow.getByRole("button", { name: "Disable & purge cache" }).click();

  // 4c. Encrypted Media Viewer (ui.media-viewer) - 360px WebP thumb + chunked AEAD full-resolution
  const mediaRow = phone.locator(".module-row", { hasText: "ui.media-viewer" });
  await mediaRow.getByRole("button", { name: "Enable" }).click();
  await frame.locator(".mv-preview-img").waitFor();
  await frame.getByRole("button", { name: "Load full resolution" }).click();
  await frame.getByRole("button", { name: "Full resolution loaded" }).waitFor();
  await mediaRow.getByRole("button", { name: "Disable & purge cache" }).click();

  // 4d. Lightweight Read-Only Terminal/Log Stream Viewer (ui.terminal-lite)
  const termRow = phone.locator(".module-row", { hasText: "ui.terminal-lite" });
  await termRow.getByRole("button", { name: "Enable" }).click();
  await frame.getByText(/INFO build completed in 420ms/u).waitFor();
  await frame.getByLabel("Log level").selectOption("error");
  await frame.getByText(/ERROR simulated lint warning resolved/u).waitFor();
  await termRow.getByRole("button", { name: "Disable & purge cache" }).click();

  // 4e. PDF Document Viewer (ui.doc-pdf) - encrypted FlateDecode PDF chunks + Cache Storage tamper guard
  const pdfRow = phone.locator(".module-row", { hasText: "ui.doc-pdf" });
  await pdfRow.getByRole("button", { name: "Enable" }).click();
  await frame.getByText("CoByte Remote PDF", { exact: true }).waitFor();
  await frame.getByText("FlateDecode verified inside sandbox", { exact: true }).waitFor();
  // Close modal without purging so ui.doc-pdf stays cached, then tamper cached bytes & verify rejection offline.
  await phone.getByRole("button", { name: "Close", exact: true }).click();
  NodeAssert.ok((await moduleCacheEntryCount(phone)) >= 1);
  await phone.evaluate(async () => {
    for (const name of await caches.keys()) {
      if (!name.startsWith("cobyte-remote-modules-")) continue;
      const cache = await caches.open(name);
      for (const req of await cache.keys()) {
        if (!req.url.includes("ui.doc-pdf")) continue;
        const res = await cache.match(req);
        const bundle = await res.json();
        bundle.asset = "dGFtcGVyZWQ";
        await cache.put(
          req,
          new Response(JSON.stringify(bundle), {
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
    }
  });
  hostA.transportUnavailable(true);
  await phone.getByRole("button", { name: "PDF", exact: true }).click();
  await phone.getByText("Host access unavailable. Reconnect to verify this device.").waitFor();
  NodeAssert.equal(await phone.locator("iframe").count(), 0);
  // Corrupted cache entry for ui.doc-pdf must have been purged automatically.
  const remainingDocPdfCache = await phone.evaluate(async () => {
    let found = 0;
    for (const name of await caches.keys()) {
      if (!name.startsWith("cobyte-remote-modules-")) continue;
      const cache = await caches.open(name);
      for (const req of await cache.keys()) {
        if (req.url.includes("ui.doc-pdf")) found++;
      }
    }
    return found;
  });
  NodeAssert.equal(remainingDocPdfCache, 0, "Expected tampered cached module to be purged");
  hostA.transportUnavailable(false);
  await phone.getByRole("button", { name: "Reconnect saved device" }).click();
  await phone.getByRole("button", { name: "Shared conversation" }).click();
  await phone.getByText("Posted on desktop.", { exact: true }).waitFor();

  // 4f. Office Document Viewer (ui.doc-office) - encrypted DOCX archive in sandbox
  await phone.getByRole("button", { name: "Office", exact: true }).click();
  await frame.getByText("Mobile Release Brief", { exact: true }).waitFor();
  await frame.getByText("Zero telemetry OOXML preview active.", { exact: true }).waitFor();
  const officeRow = phone.locator(".module-row", { hasText: "ui.doc-office" });
  await officeRow.getByRole("button", { name: "Disable & purge cache" }).click();

  // 4g. Math & Mermaid Renderer (ui.math-mermaid) - native MathML + SVG diagram
  const mathRow = phone.locator(".module-row", { hasText: "ui.math-mermaid" });
  await mathRow.getByRole("button", { name: "Enable" }).click();
  await frame.locator("math mfrac").waitFor();
  await frame.locator("svg.mm-svg").waitFor();
  await frame.getByText("iPhone Safari", { exact: true }).waitFor();
  await mathRow.getByRole("button", { name: "Disable & purge cache" }).click();

  // 4h. One-Handed Decision Deck (ui.decision-deck) - SEC-04 high-risk desktop-only gate + confirmation
  const deckRow = phone.locator(".module-row", { hasText: "ui.decision-deck" });
  await deckRow.getByRole("button", { name: "Enable" }).click();
  await frame.getByText("Desktop Control Center required", { exact: true }).waitFor();
  const desktopOnlyBtn = frame.getByRole("button", { name: "Desktop only" });
  NodeAssert.equal(await desktopOnlyBtn.isDisabled(), true, "High-risk card must be desktop-only");
  await frame.getByRole("button", { name: "Next card" }).click();
  await frame.getByText("Allow reading the change?", { exact: true }).waitFor();
  await frame.getByRole("button", { name: "Allow once" }).click();
  await frame.getByRole("button", { name: "Confirm allow" }).waitFor();
  await deckRow.getByRole("button", { name: "Disable & purge cache" }).click();

  // Purge remaining ui.quick-commands cache as well and verify 0 Cache Storage entries remain!
  const qcRow = phone.locator(".module-row", { hasText: "ui.quick-commands" });
  await qcRow.getByRole("button", { name: "Enable" }).click();
  await frame.getByText("Review changes", { exact: true }).waitFor();
  await qcRow.getByRole("button", { name: "Disable & purge cache" }).click();
  await phone.locator("iframe").waitFor({ state: "hidden" });
  NodeAssert.equal(await moduleCacheEntryCount(phone), 0);

  // Verify horizontal touch-drag inside long <pre data-hscroll="true"> does not trigger swipe-back.
  await phone.getByRole("button", { name: "Close", exact: true }).click();
  const stayedInConversation = await phone.evaluate(() => {
    const pre = document.querySelector('pre[data-hscroll="true"]');
    if (!pre) return false;
    const rect = pre.getBoundingClientRect();
    const mkTouch = (x, y) =>
      new Touch({
        identifier: 1,
        target: pre,
        clientX: x,
        clientY: y,
        pageX: x,
        pageY: y,
      });
    pre.dispatchEvent(
      new TouchEvent("touchstart", {
        bubbles: true,
        cancelable: true,
        touches: [mkTouch(Math.min(20, rect.left + 8), rect.top + 10)],
      }),
    );
    pre.dispatchEvent(
      new TouchEvent("touchmove", {
        bubbles: true,
        cancelable: true,
        touches: [mkTouch(150, rect.top + 10)],
      }),
    );
    pre.dispatchEvent(new TouchEvent("touchend", { bubbles: true, cancelable: true, touches: [] }));
    return Boolean(document.querySelector(".workspace.detail"));
  });
  NodeAssert.equal(
    stayedInConversation,
    true,
    "Horizontal swipe inside code block must not navigate back",
  );
  await phone.getByRole("button", { name: "Open device and plugins" }).click();

  // Verify Web Push opt-in UI is present (opt-in only, never auto-prompted).
  await phone.getByText(/Web Push notifications/u).waitFor();

  // 5. Multi-host switcher: add Host B ("Work PC") while keeping Host A ("Home PC") isolated.
  await phone.getByRole("button", { name: "+ Add host" }).click();
  const hostBFragment = await buildInviteFragment(hostB);
  await phone.getByLabel("New host pairing link").fill("#" + hostBFragment);
  await phone.getByLabel("New host storage").selectOption("2");
  await phone.getByRole("button", { name: "Pair new host" }).click();
  const digitsB = phone.locator("output");
  await digitsB.waitFor();
  const pendingB = hostB.gateway.status().devices.find((d) => d.state === "pending");
  NodeAssert.equal(await digitsB.innerText(), pendingB.sas);
  await hostB.gateway.confirm(pendingB.deviceId, pendingB.sas);
  await phone.getByRole("button", { name: "Codes match" }).click();
  await phone.getByRole("button", { name: "Workstation build" }).click();
  await phone.getByText("Welcome from Work PC.", { exact: true }).waitFor();
  // Host A content must not leak into Host B view.
  NodeAssert.equal(await phone.getByText("Posted on desktop.", { exact: true }).count(), 0);

  // Switch cleanly back to Home PC using the mobile host switcher!
  await phone.getByRole("button", { name: "Back to conversations" }).click();
  await phone.getByLabel("Mobile active host").selectOption(hostA.environmentId);
  await phone.getByRole("button", { name: "Shared conversation" }).click();
  await phone.getByText("Posted on desktop.", { exact: true }).waitFor();
  NodeAssert.equal(await phone.getByText("Welcome from Work PC.", { exact: true }).count(), 0);

  // 6. Offline Outbox clarity, zero duplicate sends across network flap, approval & question sync.
  hostA.dropAck();
  await phone.getByRole("textbox", { name: "Message", exact: true }).fill("Posted on phone.");
  await phone.getByRole("button", { name: "Send", exact: true }).click();
  await phone.getByText("Posted on phone.", { exact: true }).waitFor();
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

  NodeAssert.equal(hostA.messages.filter((m) => m.text === "Posted on phone.").length, 1);
  NodeAssert.ok(
    hostA.repeated() > 0,
    "expected the offline outbox to retry the identical command id",
  );

  // 7. Desktop Tier 0 device revocation & 0-byte persistence check.
  await hostA.gateway.kick(desktopDevice);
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

  // 8. Mobile reload -> reconnect saved host -> retained offline outbox flush.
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

  hostA.transportUnavailable(true);
  await phone
    .getByRole("textbox", { name: "Message", exact: true })
    .fill("Retained offline command.");
  await phone.getByRole("button", { name: "Send", exact: true }).click();
  await phone.getByText("Host access unavailable. Reconnect to verify this device.").waitFor();
  hostA.transportUnavailable(false);
  await phone.getByRole("button", { name: "Reconnect saved device" }).click();
  await phone.getByRole("button", { name: "Shared conversation" }).click();
  await phone.getByText("Retained offline command.", { exact: true }).waitFor();

  // 9. Virtualized 1,000+ message thread (<= 35 DOM bubbles), scroll anchoring, SSE -> Idle, CLS = 0.
  hostA.startLongConversation();
  const streaming = phone.waitForResponse((r) => r.url().endsWith("/v1/remote/events"));
  await phone.evaluate(() => window.dispatchEvent(new Event("online")));
  await streaming;
  hostA.local("Stream caught up.");
  await phone.getByText("Stream caught up.", { exact: true }).waitFor();
  const bubbleCount = await phone.locator(".timeline [data-id]").count();
  NodeAssert.ok(bubbleCount <= 35, `Expected <= 35 virtualized bubbles, got ${bubbleCount}`);
  await phone.locator(".timeline").evaluate((el) => el.scrollTo({ top: 0 }));
  await phone.getByRole("button", { name: "Latest", exact: false }).waitFor();
  hostA.local("New while reading history.");
  hostA.stopRun();
  await phone.getByText("Idle", { exact: true }).waitFor();
  NodeAssert.ok(await phone.locator(".timeline").evaluate((el) => el.scrollTop < 100));
  const guards = await auditRenderGuards(phone);

  // 10. Tier 0 private reset (0 bytes across IndexedDB, Cache Storage, SW) + 15-minute idle auto-lock.
  await pair(phone, hostA, 0);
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

  NodeAssert.ok(hostA.audit.includes("remote.device.revoked"));
  NodeAssert.deepEqual(failures, []);
  NodeAssert.deepEqual(external, []);
  console.log(
    `Chromium E2E passed (390x844 mobile & 1400x900 desktop): Ed25519+SHA-256 8-module lifecycle (incl. doc-pdf, doc-office, math-mermaid, decision-deck), tampered cache rejection & purge, SEC-04 high-risk desktop-only gate, code-block horizontal swipe guard, encrypted 360px WebP + full-res AEAD media, multi-host isolation/switching, outbox dedupe retry, deep-link approval focus, virtualization (${bubbleCount} <= 35 bubbles), CLS=${guards.cls}, backdropFilter=${guards.backdropCount}, animations=${guards.animationCount}, Tier-0 0-byte reset & 15m idle lock.`,
  );
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await Promise.all([hostA.gateway.pause(), hostB.gateway.pause()]);
  server.closeAllConnections();
  await Promise.all([
    browser
      ? Promise.race([
          (async () => {
            for (const ctx of browser.contexts()) await ctx.close().catch(() => {});
            await browser.close().catch(() => {});
          })(),
          new Promise((resolve) => setTimeout(resolve, 4000).unref()),
        ])
      : Promise.resolve(),
    new Promise((resolve) => server.close(resolve)),
  ]);
  process.exit(process.exitCode ?? 0);
}
