import "~/index.css";

import type { DesktopBridge, DesktopUpdateState } from "@cobyte/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { UpdateTrackSwitchDialog } from "./UpdateTrackSwitchDialog";

const mockRun = vi.fn();

const mockUpdateState: DesktopUpdateState = {
  enabled: true,
  status: "up-to-date",
  channel: "latest",
  currentVersion: "0.1.0",
  hostArch: "x64",
  appArch: "x64",
  runningUnderArm64Translation: false,
  availableVersion: null,
  downloadedVersion: null,
  releaseNotes: [],
  omittedReleaseCount: 0,
  downloadPercent: null,
  checkedAt: null,
  message: null,
  errorContext: null,
  canRetry: false,
};

vi.mock("~/state/desktopUpdate", () => ({
  useDesktopUpdateState: () => mockUpdateState,
}));

vi.mock("~/state/environments", () => ({
  useEnvironments: () => ({ environments: [] }),
}));

vi.mock("../sidebar/useUpdateEverything", () => ({
  isHostedByThisApp: () => false,
  useUpdateEverything: () => ({
    hasUpdates: false,
    rows: [
      {
        environmentId: null,
        label: "This computer",
        app: "this-app",
        skipped: null,
        providers: [],
      },
    ],
    restarts: [],
    run: mockRun,
  }),
}));

describe("UpdateTrackSwitchDialog", () => {
  it("switches to Beta directly through the desktop feed without blocking on npm lookup", async () => {
    const setUpdateChannel = vi.fn<DesktopBridge["setUpdateChannel"]>(async (channel) => ({
      ...mockUpdateState,
      channel,
      status: "available",
      availableVersion: "0.2.0-beta.1",
    }));
    const onClose = vi.fn();
    mockRun.mockResolvedValue(undefined);
    vi.stubGlobal("desktopBridge", {
      setUpdateChannel,
      getUpdateState: vi.fn(async () => ({
        ...mockUpdateState,
        channel: "beta",
        status: "downloaded",
        downloadedVersion: "0.2.0-beta.1",
      })),
      getInternalDeviceRegistration: vi.fn(async () => ({
        configuredFeedUrl: null,
        defaultRelayOrigin: null,
        encryptionAvailable: true,
        registered: false,
        registration: null,
      })),
      registerInternalDevice: vi.fn(),
      clearInternalDeviceRegistration: vi.fn(),
      getLocalEnvironmentBootstraps: () => [],
    } as unknown as DesktopBridge);

    using _cleanup = {
      [Symbol.dispose]: () => {
        vi.unstubAllGlobals();
        mockRun.mockReset();
      },
    };

    await using _screen = await render(
      <UpdateTrackSwitchDialog channel="beta" onClose={onClose} />,
    );

    await expect.element(page.getByText("Switch to Beta?")).toBeVisible();
    await expect.element(page.getByText(/desktop update feed directly/i)).toBeVisible();
    await expect.element(page.getByText("0.0.0")).not.toBeInTheDocument();

    await userEvent.click(page.getByRole("button", { name: "Switch to Beta" }));

    expect(setUpdateChannel).toHaveBeenCalledWith("beta", "0.0.0");
    expect(onClose).toHaveBeenCalledOnce();
    expect(mockRun).toHaveBeenCalledWith(
      expect.objectContaining({
        localVersionOverride: "0.2.0-beta.1",
      }),
    );
  });

  it("switches to Internal directly through the desktop feed without blocking on npm lookup", async () => {
    const setUpdateChannel = vi.fn<DesktopBridge["setUpdateChannel"]>(async (channel) => ({
      ...mockUpdateState,
      channel,
      status: "available",
      availableVersion: "0.2.0-internal.20261208.1",
    }));
    const onClose = vi.fn();
    mockRun.mockResolvedValue(undefined);
    vi.stubGlobal("desktopBridge", {
      setUpdateChannel,
      getUpdateState: vi.fn(async () => ({
        ...mockUpdateState,
        channel: "internal",
        status: "downloaded",
        downloadedVersion: "0.2.0-internal.20261208.1",
      })),
      getInternalDeviceRegistration: vi.fn(async () => ({
        configuredFeedUrl: "https://relay.example.com/internal.json",
        defaultRelayOrigin: "https://relay.example.com",
        encryptionAvailable: true,
        registered: true,
        registration: {
          deviceId: "dev-1",
          registeredAt: "2026-12-08T06:00:00.000Z",
          relayOrigin: "https://relay.example.com",
        },
      })),
      registerInternalDevice: vi.fn(),
      clearInternalDeviceRegistration: vi.fn(),
      getLocalEnvironmentBootstraps: () => [],
    } as unknown as DesktopBridge);

    using _cleanup = {
      [Symbol.dispose]: () => {
        vi.unstubAllGlobals();
        mockRun.mockReset();
      },
    };

    await using _screen = await render(
      <UpdateTrackSwitchDialog channel="internal" onClose={onClose} />,
    );

    await expect.element(page.getByText("Switch to Internal?")).toBeVisible();
    await expect.element(page.getByText(/desktop update feed directly/i)).toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "Switch to Internal" }));

    expect(setUpdateChannel).toHaveBeenCalledWith("internal", "0.0.0");
    expect(onClose).toHaveBeenCalledOnce();
    expect(mockRun).toHaveBeenCalledWith(
      expect.objectContaining({
        localVersionOverride: "0.2.0-internal.20261208.1",
      }),
    );
  });
});
