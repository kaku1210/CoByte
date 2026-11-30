// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
// Launches a packaged desktop app against a seeded T3 home, opens a thread, and checks its
// messages render. Release jobs run it so a build whose backend or bundle cannot start fails
// before it is published.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeUtil from "node:util";
import * as HostProcess from "@cobyte/shared/HostProcess";
import * as Effect from "effect/Effect";
import { _electron, type ElectronApplication } from "playwright-core";

// A snapshot from an older build on purpose: the packaged server must migrate it forward, as it
// does for every upgrading user. It holds one project and two threads, nothing else.
const FIXTURE_DB = NodePath.join(import.meta.dirname, "fixtures/desktop-launch/statev2.sqlite");
const THREAD_TITLE = "Release launch check";
const THREAD_MESSAGE = "The release opens and shows this thread.";
const STEP_TIMEOUT_MS = 60_000;

const { values } = NodeUtil.parseArgs({
  options: {
    executable: { type: "string" },
    // An unpackaged app directory for a plain Electron executable, as PR CI runs it.
    app: { type: "string" },
    "artifacts-dir": { type: "string" },
  },
});
const executable = values.executable;
if (!executable)
  throw new Error(
    "Usage: smoke-desktop-app.ts --executable <app> [--app <dir>] [--artifacts-dir <dir>]",
  );
const artifactsDir = NodePath.resolve(values["artifacts-dir"] ?? "desktop-launch-check");

const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-desktop-launch-"));
const cobyteHome = NodePath.join(home, "cobyte");
NodeFS.mkdirSync(NodePath.join(cobyteHome, "userdata"), { recursive: true });
NodeFS.copyFileSync(FIXTURE_DB, NodePath.join(cobyteHome, "userdata/statev2.sqlite"));

let step = "launching the app";
let app: ElectronApplication | undefined;
const desktopEnv = { ...process.env };
delete desktopEnv.ELECTRON_RUN_AS_NODE;
const isWindows = (await Effect.runPromise(HostProcess.Platform)) === "win32";
try {
  app = await _electron.launch({
    executablePath: executable,
    // Linux CI runners do not allow the Chromium sandbox's user namespaces.
    args: [...(values.app ? [NodePath.resolve(values.app)] : []), "--no-sandbox"],
    // HOME stays real: on macOS a fake HOME has no login keychain, and safeStorage blocks the
    // main process on a keychain dialog. macOS keeps its Electron profile in the runner's HOME.
    env: {
      ...desktopEnv,
      ...(isWindows
        ? {
            APPDATA: NodePath.join(home, "roaming"),
            LOCALAPPDATA: NodePath.join(home, "local"),
          }
        : {}),
      XDG_CONFIG_HOME: NodePath.join(home, ".config"),
      XDG_DATA_HOME: NodePath.join(home, ".local/share"),
      COBYTE_HOME: cobyteHome,
      COBYTE_TELEMETRY_ENABLED: "false",
      COBYTE_DISABLE_AUTO_UPDATE: "true",
    },
    timeout: STEP_TIMEOUT_MS,
  });
  // A backend that never starts leaves no window, or only the "could not start" window, so the
  // thread wait below fails either way and its screenshot shows the startup error.
  step = "waiting for the first window";
  const page = await app.firstWindow({ timeout: STEP_TIMEOUT_MS });
  try {
    step = `finding "${THREAD_TITLE}" in the sidebar`;
    const thread = page.locator("li[data-thread-item]", { hasText: THREAD_TITLE });
    await thread.waitFor({ timeout: STEP_TIMEOUT_MS });
    step = "opening the thread";
    await thread.click();
    await page.getByText(THREAD_MESSAGE).waitFor({ timeout: STEP_TIMEOUT_MS });
    if (isWindows) {
      step = "checking the native hit target of the update entry";
      const updateEntry = page.getByRole("button", { name: /^(Updates|检查更新)$/ });
      const point = await updateEntry.evaluate((element) => {
        const bounds = element.getBoundingClientRect();
        const pixelRatio = element.ownerDocument.defaultView!.devicePixelRatio;
        return {
          x: Math.round((bounds.x + bounds.width / 2) * pixelRatio),
          y: Math.round((bounds.y + bounds.height / 2) * pixelRatio),
        };
      });
      const hit = await app.evaluate(({ app, BrowserWindow }, point) => {
        const require = process
          .getBuiltinModule("node:module")
          .createRequire(`${app.getAppPath()}/package.json`);
        const { DataType, load, open } = require("ffi-rs");
        open({ library: "desktop-launch-hit-test", path: "user32.dll" });
        const handle = BrowserWindow.getAllWindows()[0]!.getNativeWindowHandle().readBigUInt64LE();
        const coordinates = Buffer.alloc(8);
        coordinates.writeInt32LE(point.x, 0);
        coordinates.writeInt32LE(point.y, 4);
        if (
          !load({
            library: "desktop-launch-hit-test",
            funcName: "ClientToScreen",
            retType: DataType.Boolean,
            paramsType: [DataType.BigInt, DataType.U8Array],
            paramsValue: [handle, coordinates],
          })
        )
          throw new Error("ClientToScreen failed for the update entry.");
        return Number(
          load({
            library: "desktop-launch-hit-test",
            funcName: "SendMessageW",
            retType: DataType.BigInt,
            paramsType: [DataType.BigInt, DataType.U32, DataType.BigInt, DataType.BigInt],
            paramsValue: [
              handle,
              0x84,
              0n,
              BigInt((coordinates.readInt32LE(4) << 16) | (coordinates.readInt32LE(0) & 0xffff)),
            ],
          }),
        );
      }, point);
      // A renderer click bypasses Windows caption hit testing, which can swallow a real pointer.
      if (hit !== 1)
        throw new Error(`The update entry is not a client hit target (WM_NCHITTEST=${hit}).`);
      step = "opening the desktop update center";
      await updateEntry.click();
      await page
        .getByRole("dialog")
        .getByRole("button", { name: /^(Check now|立即检查)$/ })
        .waitFor();
      await page.keyboard.press("Escape");
      console.log("Windows update entry passed native hit testing and opened the update center.");
    }
  } catch (error) {
    NodeFS.mkdirSync(artifactsDir, { recursive: true });
    await page
      .screenshot({ path: NodePath.join(artifactsDir, "window.png"), timeout: 10_000 })
      .catch(() => {});
    throw error;
  }
  console.log("Desktop launch check passed: the app opened and showed the seeded thread.");
} catch (error) {
  console.error(`Desktop launch check failed while ${step}.`);
  NodeFS.mkdirSync(artifactsDir, { recursive: true });
  console.error(error instanceof Error ? error.message : error);
  const logs = NodePath.join(cobyteHome, "userdata/logs");
  if (NodeFS.existsSync(logs)) {
    NodeFS.cpSync(logs, NodePath.join(artifactsDir, "logs"), { recursive: true });
    const serverLog = NodePath.join(logs, "server-child.log");
    if (NodeFS.existsSync(serverLog)) {
      console.error("\nLast backend output (server-child.log):");
      console.error(NodeFS.readFileSync(serverLog, "utf8").split("\n").slice(-20).join("\n"));
    }
  }
  process.exitCode = 1;
} finally {
  if (app) {
    // A hung app never finishes closing; kill it so the job does not wait for its timeout.
    // Playwright drops the process handle once the app closes, so read it first.
    const child = app.process();
    const closed = app.close().catch(() => {});
    await Promise.race([closed, NodeTimersPromises.setTimeout(10_000, undefined, { ref: false })]);
    child.kill("SIGKILL");
  }
  NodeFS.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
}
