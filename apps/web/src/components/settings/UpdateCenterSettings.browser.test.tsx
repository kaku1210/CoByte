import "~/index.css";

import { EnvironmentId, type DesktopUpdateCenterState } from "@cobyte/contracts";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { UpdateCenterSettings } from "./UpdateCenterSettings";

const mockConfigure = vi.fn();
const mockInvoke = vi.fn();

const REMOTE_ENV_ID = EnvironmentId.make("env-home-pc");

const mockDesktopState: DesktopUpdateCenterState = {
  supported: true,
  localAllowed: true,
  preferences: {
    checkingEnabled: true,
    quickUpdateEnabled: true,
    autoInstallQuickUpdate: false,
    allowRemoteQuickUpdate: false,
    sourcePath: "E:\\CoByte",
  },
  build: {
    artifactVersion: "0.1.0-plus.20261203.3",
    upstreamVersion: "0.1.0",
    repository: "kaku1210/CoByte",
    sourceBranch: "develop",
    sourceRevision: "a".repeat(40),
    sourceDirty: false,
    builtAt: "2026-12-03T06:00:00.000Z",
    platform: "win32",
    arch: "x64",
  },
  upstream: {
    status: "current",
    current: "0.1.0",
    latest: "0.1.0",
    message: null,
    url: null,
    checkedAt: null,
    majorUpdate: false,
  },
  repository: {
    status: "current",
    current: "a".repeat(40),
    latest: "a".repeat(40),
    message: null,
    url: null,
    checkedAt: null,
    majorUpdate: false,
  },
  release: {
    status: "idle",
    current: "0.1.0-plus.20261203.3",
    latest: null,
    message: null,
    url: null,
    checkedAt: null,
    majorUpdate: false,
  },
  local: {
    status: "current",
    current: "0.1.0-plus.20261203.3",
    latest: "0.1.0-plus.20261203.3",
    message: null,
    url: null,
    checkedAt: null,
    majorUpdate: false,
  },
  installing: false,
  autoInstallPending: null,
};

vi.mock("../../state/desktopUpdateCenter", () => ({
  useDesktopUpdateCenter: () => mockDesktopState,
  getUpdateCenterBridge: () => ({
    configure: mockConfigure,
    chooseSource: vi.fn(),
  }),
}));

vi.mock("../../hooks/useStartUpdateSession", () => ({
  useStartUpdateSession: () => vi.fn(),
  useUpdateSessionStartingKind: () => null,
}));

vi.mock("../../state/environments", () => ({
  usePrimaryEnvironment: () => null,
  usePrimaryEnvironmentId: () => null,
  useEnvironments: () => ({
    environments: [
      {
        environmentId: REMOTE_ENV_ID,
        label: "Home PC",
        connection: { phase: "connected" },
        descriptor: { isLocal: false },
      },
    ],
  }),
}));

vi.mock("../sidebar/useUpdateEverything", () => ({
  isHostedByThisApp: () => false,
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => mockInvoke,
}));

vi.mock("./settingsSearch", () => ({
  useSearchableSetting: () => (id: string) => ({ id, title: id }),
}));

describe("UpdateCenterSettings", () => {
  it("toggles local auto-install / remote opt-in switches and triggers remote quick local update", async () => {
    using _reset = {
      [Symbol.dispose]: () => {
        mockConfigure.mockReset();
        mockInvoke.mockReset();
      },
    };

    mockConfigure.mockResolvedValue(mockDesktopState);
    mockInvoke.mockImplementation(
      async (call: {
        readonly input: {
          readonly method: string;
          readonly payload?: Record<string, unknown>;
        };
      }) => {
        if (call.input.method === "quickLocalUpdateStatus") {
          return AsyncResult.success({
            revision: 1,
            auditId: "a-1",
            result: {
              desktopRunning: true,
              statusPath: "C:\\Users\\home\\.cobyte\\userdata\\quick-local-update-status.json",
              bridge: {
                schemaVersion: 1,
                pid: 4242,
                supported: true,
                localAllowed: true,
                checkingEnabled: true,
                quickUpdateEnabled: true,
                autoInstallQuickUpdate: true,
                allowRemoteQuickUpdate: true,
                sourcePath: "D:\\CoByte",
                installedVersion: "0.1.0-plus.20261203.3",
                installing: false,
                local: {
                  status: "available",
                  current: "0.1.0-plus.20261203.3",
                  latest: "0.1.0-plus.20261203.4",
                  message: "Ready",
                  url: null,
                  checkedAt: "2026-12-03T06:00:00.000Z",
                  majorUpdate: false,
                },
                lastResult: null,
                updatedAt: "2026-12-03T06:00:00.000Z",
              },
            },
          });
        }
        if (call.input.method === "quickLocalUpdateTrigger") {
          return AsyncResult.success({
            revision: 1,
            auditId: "a-2",
            result: {
              requestId: "req-1",
              action: "install",
              state: "launching",
              targetVersion: "0.1.0-plus.20261203.4",
              installedVersion: "0.1.0-plus.20261203.3",
              message: "Launching Quick Local Update to 0.1.0-plus.20261203.4.",
              bridge: null,
            },
          });
        }
        return AsyncResult.success({ revision: 1, auditId: "a-x", result: {} });
      },
    );

    await using _screen = await render(<UpdateCenterSettings />);

    await userEvent.click(page.getByRole("switch", { name: "Auto-install quick local updates" }));
    expect(mockConfigure).toHaveBeenCalledWith({ autoInstallQuickUpdate: true });

    await userEvent.click(page.getByRole("switch", { name: "Allow remote quick local update" }));
    expect(mockConfigure).toHaveBeenCalledWith({ allowRemoteQuickUpdate: true });

    const remoteRow = page.getByTestId(`remote-qlu-row-${REMOTE_ENV_ID}`);
    await expect.element(remoteRow).toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "Check status" }));
    await expect.element(page.getByText("0.1.0-plus.20261203.3")).toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "Update & Restart" }));
    await expect
      .element(page.getByText("Launching Quick Local Update to 0.1.0-plus.20261203.4."))
      .toBeVisible();
  });
});
