// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- Unit test exercises atomic bridge files in temporary directories.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  QUICK_LOCAL_UPDATE_BRIDGE_REQUEST_FILE,
  QUICK_LOCAL_UPDATE_BRIDGE_STATUS_FILE,
  type QuickLocalUpdateBridgeStatus,
} from "@cobyte/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { it } from "@effect/vitest";
import { afterEach, describe, expect } from "vite-plus/test";

import { getQuickLocalUpdateStatus, triggerQuickLocalUpdate } from "./QuickLocalUpdateBridge.ts";

const tempDirs: Array<string> = [];

function mkTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && NodeFS.existsSync(dir)) {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeStatus(
  overrides: Partial<QuickLocalUpdateBridgeStatus> = {},
): QuickLocalUpdateBridgeStatus {
  return {
    schemaVersion: 1,
    pid: process.pid,
    supported: true,
    localAllowed: true,
    checkingEnabled: true,
    quickUpdateEnabled: true,
    autoInstallQuickUpdate: false,
    allowRemoteQuickUpdate: true,
    sourcePath: "E:\\CoByte",
    installedVersion: "0.1.0-plus.20261203.3",
    installing: false,
    local: {
      status: "available",
      current: "0.1.0-plus.20261203.3",
      latest: "0.1.0-plus.20261203.4",
      message: "New local build ready.",
      url: null,
      checkedAt: "2026-12-03T06:00:00.000Z",
      majorUpdate: false,
    },
    lastResult: null,
    updatedAt: "2026-12-03T06:00:00.000Z",
    ...overrides,
  };
}

describe("QuickLocalUpdateBridge", () => {
  it.effect("reports desktopRunning=false when bridge status file is missing or PID is dead", () =>
    Effect.gen(function* () {
      const stateDir = mkTempDir("cobyte-qlu-missing-");
      const missing = yield* getQuickLocalUpdateStatus(stateDir);
      expect(missing.desktopRunning).toBe(false);
      expect(missing.bridge).toBeNull();

      NodeFS.writeFileSync(
        NodePath.join(stateDir, QUICK_LOCAL_UPDATE_BRIDGE_STATUS_FILE),
        JSON.stringify(makeStatus({ pid: 999_999_999 })),
        "utf8",
      );
      const stale = yield* getQuickLocalUpdateStatus(stateDir);
      expect(stale.desktopRunning).toBe(false);
      expect(stale.bridge?.installedVersion).toBe("0.1.0-plus.20261203.3");
    }),
  );

  it.effect(
    "refuses remote install when allowRemoteQuickUpdate is disabled or no update is ready",
    () =>
      Effect.gen(function* () {
        const stateDir = mkTempDir("cobyte-qlu-refuse-");
        NodeFS.writeFileSync(
          NodePath.join(stateDir, QUICK_LOCAL_UPDATE_BRIDGE_STATUS_FILE),
          JSON.stringify(makeStatus({ allowRemoteQuickUpdate: false })),
          "utf8",
        );

        const denied = yield* Effect.exit(
          triggerQuickLocalUpdate(stateDir, {
            action: "install",
            requestedBy: "remote:user-1",
            waitForAckMs: 0,
          }),
        );
        expect(Exit.isFailure(denied)).toBe(true);
        if (Exit.isFailure(denied)) {
          expect(String(denied.cause)).toMatch(/Allow remote Quick Local Update/i);
        }

        NodeFS.writeFileSync(
          NodePath.join(stateDir, QUICK_LOCAL_UPDATE_BRIDGE_STATUS_FILE),
          JSON.stringify(
            makeStatus({
              allowRemoteQuickUpdate: true,
              local: {
                status: "current",
                current: "0.1.0-plus.20261203.3",
                latest: "0.1.0-plus.20261203.3",
                message: "Already up to date.",
                url: null,
                checkedAt: "2026-12-03T06:00:00.000Z",
                majorUpdate: false,
              },
            }),
          ),
          "utf8",
        );
        const notReady = yield* Effect.exit(
          triggerQuickLocalUpdate(stateDir, {
            action: "install",
            requestedBy: "remote:user-1",
            waitForAckMs: 0,
          }),
        );
        expect(Exit.isFailure(notReady)).toBe(true);
        if (Exit.isFailure(notReady)) {
          expect(String(notReady.cause)).toMatch(/up to date/i);
        }
      }),
  );

  it.effect("writes atomic request file and returns desktop acknowledgement when launching", () =>
    Effect.gen(function* () {
      const stateDir = mkTempDir("cobyte-qlu-ack-");
      const statusPath = NodePath.join(stateDir, QUICK_LOCAL_UPDATE_BRIDGE_STATUS_FILE);
      const requestPath = NodePath.join(stateDir, QUICK_LOCAL_UPDATE_BRIDGE_REQUEST_FILE);
      const baseStatus = makeStatus();
      NodeFS.writeFileSync(statusPath, JSON.stringify(baseStatus), "utf8");

      const queued = yield* triggerQuickLocalUpdate(stateDir, {
        action: "install",
        requestedBy: "remote:work-laptop",
        targetVersion: "0.1.0-plus.20261203.4",
        waitForAckMs: 0,
      });
      expect(queued.state).toBe("queued");
      expect(queued.targetVersion).toBe("0.1.0-plus.20261203.4");
      expect(NodeFS.existsSync(requestPath)).toBe(true);

      const reqObj = JSON.parse(NodeFS.readFileSync(requestPath, "utf8")) as {
        readonly requestId: string;
        readonly action: string;
        readonly requestedBy: string;
        readonly targetVersion?: string;
      };
      expect(reqObj.requestId).toBe(queued.requestId);
      expect(reqObj.action).toBe("install");
      expect(reqObj.requestedBy).toBe("remote:work-laptop");
      expect(reqObj.targetVersion).toBe("0.1.0-plus.20261203.4");
    }),
  );

  it.effect(
    "allows local-ai configure and direct local-ai install without allowRemoteQuickUpdate, while rejecting remote configure",
    () =>
      Effect.gen(function* () {
        const stateDir = mkTempDir("cobyte-qlu-local-ai-");
        const statusPath = NodePath.join(stateDir, QUICK_LOCAL_UPDATE_BRIDGE_STATUS_FILE);
        const requestPath = NodePath.join(stateDir, QUICK_LOCAL_UPDATE_BRIDGE_REQUEST_FILE);
        NodeFS.writeFileSync(
          statusPath,
          JSON.stringify(makeStatus({ allowRemoteQuickUpdate: false })),
          "utf8",
        );

        const remoteConfigureDenied = yield* Effect.exit(
          triggerQuickLocalUpdate(stateDir, {
            action: "configure",
            triggerOrigin: "remote",
            requestedBy: "remote:user",
            preferences: { allowRemoteQuickUpdate: true },
            waitForAckMs: 0,
          }),
        );
        expect(Exit.isFailure(remoteConfigureDenied)).toBe(true);

        const localConfigure = yield* triggerQuickLocalUpdate(stateDir, {
          action: "configure",
          triggerOrigin: "local-ai",
          requestedBy: "mcp:main",
          preferences: { autoInstallQuickUpdate: false, allowRemoteQuickUpdate: true },
          waitForAckMs: 0,
        });
        expect(localConfigure.action).toBe("configure");
        expect(localConfigure.state).toBe("queued");

        const localInstall = yield* triggerQuickLocalUpdate(stateDir, {
          action: "install",
          triggerOrigin: "local-ai",
          requestedBy: "mcp:main",
          targetVersion: "0.1.0-plus.20261203.4",
          waitForAckMs: 0,
        });
        expect(localInstall.state).toBe("queued");
        const parsedReq = JSON.parse(NodeFS.readFileSync(requestPath, "utf8")) as {
          readonly action: string;
          readonly triggerOrigin: string;
        };
        expect(parsedReq.action).toBe("install");
        expect(parsedReq.triggerOrigin).toBe("local-ai");
      }),
  );
});
