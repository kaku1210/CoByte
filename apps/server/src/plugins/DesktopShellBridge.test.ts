// @effect-diagnostics nodeBuiltinImport:off -- Test fixture writes temporary status/request files.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { it } from "@effect/vitest";
import {
  DESKTOP_SHELL_BRIDGE_REQUEST_FILE,
  DESKTOP_SHELL_BRIDGE_STATUS_FILE,
  type DesktopShellBridgeStatus,
} from "@cobyte/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { afterEach, describe, expect } from "vite-plus/test";

import { getDesktopShellStatus, triggerDesktopShellControl } from "./DesktopShellBridge.ts";

const tempDirs: Array<string> = [];

function mkTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeStatus(overrides: Partial<DesktopShellBridgeStatus> = {}): DesktopShellBridgeStatus {
  return {
    schemaVersion: 1,
    pid: process.pid,
    platform: "win32",
    arch: "x64",
    appVersion: "0.1.0-plus.20261203.5",
    isPackaged: true,
    settings: {
      updateChannel: "latest",
      serverExposureMode: "local-only",
      tailscaleServeEnabled: false,
      tailscaleServePort: 443,
      wslBackendEnabled: false,
      wslDistro: null,
      wslOnly: false,
      localEnvironmentEnabled: true,
    },
    lastResult: null,
    updatedAt: "2026-12-03T07:00:00.000Z",
    ...overrides,
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("DesktopShellBridge", () => {
  it.effect("reads live desktop shell status and writes atomic configure/relaunch requests", () =>
    Effect.gen(function* () {
      const stateDir = mkTempDir("cobyte-shell-bridge-srv-");
      const empty = yield* getDesktopShellStatus(stateDir);
      expect(empty.desktopRunning).toBe(false);
      expect(empty.bridge).toBeNull();

      NodeFS.writeFileSync(
        NodePath.join(stateDir, DESKTOP_SHELL_BRIDGE_STATUS_FILE),
        JSON.stringify(makeStatus()),
        "utf8",
      );

      const live = yield* getDesktopShellStatus(stateDir);
      expect(live.desktopRunning).toBe(true);
      expect(live.bridge?.settings.updateChannel).toBe("latest");

      const emptyPatchExit = yield* Effect.exit(
        triggerDesktopShellControl(stateDir, {
          action: "configure",
          requestedBy: "mcp:main",
          patch: {},
          waitForAckMs: 0,
        }),
      );
      expect(Exit.isFailure(emptyPatchExit)).toBe(true);

      const configured = yield* triggerDesktopShellControl(stateDir, {
        action: "configure",
        requestedBy: "mcp:main",
        patch: { updateChannel: "nightly", serverExposureMode: "network-accessible" },
        waitForAckMs: 0,
      });
      expect(configured.state).toBe("queued");

      const requestPath = NodePath.join(stateDir, DESKTOP_SHELL_BRIDGE_REQUEST_FILE);
      expect(NodeFS.existsSync(requestPath)).toBe(true);
      const parsed = JSON.parse(NodeFS.readFileSync(requestPath, "utf8")) as {
        readonly action: string;
        readonly patch?: { readonly updateChannel?: string; readonly serverExposureMode?: string };
      };
      expect(parsed.action).toBe("configure");
      expect(parsed.patch?.updateChannel).toBe("nightly");
      expect(parsed.patch?.serverExposureMode).toBe("network-accessible");
    }),
  );
});
