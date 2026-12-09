import "~/index.css";

import type {
  DesktopBridge,
  DesktopUpdateState,
  InternalDeviceRegistrationState,
} from "@cobyte/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { AboutVersionSection } from "./SettingsPanels";

let mockUpdateState: DesktopUpdateState = {
  enabled: true,
  status: "idle",
  channel: "latest",
  currentVersion: "0.1.9",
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

vi.mock("../../state/desktopUpdate", () => ({
  useDesktopUpdateState: () => mockUpdateState,
}));

vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({ environments: [] }),
  useEnvironmentProviders: () => [],
  usePrimaryEnvironment: () => null,
  usePrimaryEnvironmentId: () => null,
}));

vi.mock("../ProviderUpdatesAction", () => ({
  useCheckProviderUpdates: () => vi.fn(async () => undefined),
}));

vi.mock("../sidebar/updateEverythingRun", () => ({
  useUpdateEverythingRun: () => null,
}));

vi.mock("../sidebar/useUpdateEverything", () => ({
  isHostedByThisApp: () => false,
  useUpdateEverything: () => ({
    hasUpdates: false,
    rows: [],
    restarts: [],
    run: vi.fn(async () => undefined),
  }),
}));

vi.mock("./CliCommandSettingsRow", () => ({
  CliCommandSettingsRow: () => null,
}));

vi.mock("./settingsSearch", () => ({
  useSearchableSetting: () => (id: string) => ({ id, title: id }),
}));

describe("AboutVersionSection", () => {
  it("shows the online Check for Updates button on Windows and runs Internal enrollment inline", async () => {
    mockUpdateState = {
      enabled: true,
      status: "idle",
      channel: "latest",
      currentVersion: "0.1.9",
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

    const checkForUpdate = vi.fn<DesktopBridge["checkForUpdate"]>(async () => ({
      checked: true,
      state: mockUpdateState,
    }));
    const setUpdateChannel = vi.fn<DesktopBridge["setUpdateChannel"]>(async (channel) => ({
      ...mockUpdateState,
      channel,
      status: "available",
      availableVersion: "0.2.0-internal.20261208.1",
    }));
    const getInternalDeviceRegistration = vi.fn<DesktopBridge["getInternalDeviceRegistration"]>(
      async () => ({
        configuredFeedUrl: null,
        defaultRelayOrigin: "https://relay.example.com",
        encryptionAvailable: true,
        registered: false,
        registration: null,
      }),
    );
    const enrolledRegistration: InternalDeviceRegistrationState = {
      configuredFeedUrl: "https://relay.example.com/internal.json",
      defaultRelayOrigin: "https://relay.example.com",
      encryptionAvailable: true,
      registered: true,
      registration: {
        deviceId: "dev-win-42",
        registeredAt: "2026-12-08T06:00:00.000Z",
        relayOrigin: "https://relay.example.com",
      },
    };
    const registerInternalDevice = vi.fn<DesktopBridge["registerInternalDevice"]>(
      async () => enrolledRegistration,
    );
    const clearInternalDeviceRegistration = vi.fn<DesktopBridge["clearInternalDeviceRegistration"]>(
      async () => ({
        configuredFeedUrl: null,
        defaultRelayOrigin: "https://relay.example.com",
        encryptionAvailable: true,
        registered: false,
        registration: null,
      }),
    );

    vi.stubGlobal("desktopBridge", {
      checkForUpdate,
      setUpdateChannel,
      getUpdateState: vi.fn(async () => mockUpdateState),
      getInternalDeviceRegistration,
      registerInternalDevice,
      clearInternalDeviceRegistration,
      getLocalEnvironmentBootstraps: () => [],
      updateCenter: {
        getState: vi.fn(),
        configure: vi.fn(),
        chooseSource: vi.fn(),
        check: vi.fn(),
        install: vi.fn(),
        onState: () => () => undefined,
      },
    } as unknown as DesktopBridge);

    using _cleanup = {
      [Symbol.dispose]: () => {
        vi.unstubAllGlobals();
      },
    };

    await using _screen = await render(<AboutVersionSection />);

    // Online track button is visible even when updateCenter (Windows Quick Local Update) is present.
    const checkButton = page.getByRole("button", { name: "Check for Updates" });
    await expect.element(checkButton).toBeVisible();
    await userEvent.click(checkButton);
    expect(checkForUpdate).toHaveBeenCalledOnce();

    // No Internal panel clutter for regular unregistered Stable users.
    await expect.element(page.getByTestId("internal-device-access-panel")).not.toBeInTheDocument();

    // Selecting Internal opens the inline enrollment panel without prematurely changing the track.
    await userEvent.click(page.getByRole("combobox", { name: "Update track" }));
    await userEvent.click(page.getByRole("option", { name: "Internal" }));

    await expect.element(page.getByTestId("internal-device-access-panel")).toBeVisible();
    await expect
      .element(page.getByTestId("internal-relay-url-input"))
      .toHaveValue("https://relay.example.com");
    await expect.element(page.getByTestId("internal-enroll-submit")).toBeDisabled();

    await userEvent.fill(page.getByTestId("internal-enrollment-token-input"), "secret-enroll-123");
    await expect.element(page.getByTestId("internal-enroll-submit")).toBeEnabled();
    await userEvent.click(page.getByTestId("internal-enroll-submit"));

    expect(registerInternalDevice).toHaveBeenCalledWith({
      relayUrl: "https://relay.example.com",
      enrollmentToken: "secret-enroll-123",
    });
    expect(setUpdateChannel).toHaveBeenCalledWith("internal", "0.0.0");

    // Enrolled panel renders metadata and Disconnect revokes remotely.
    await expect.element(page.getByText("Enrolled")).toBeVisible();
    await expect.element(page.getByText("Relay URL: https://relay.example.com")).toBeVisible();
    await expect.element(page.getByText("Device ID: dev-win-42")).toBeVisible();

    await userEvent.click(page.getByTestId("internal-device-disconnect"));
    expect(clearInternalDeviceRegistration).toHaveBeenCalledWith({ revokeRemote: true });
    await expect.element(page.getByTestId("internal-device-access-panel")).not.toBeInTheDocument();
  });

  it("shows Re-enroll on Internal auth error and shows encryption-unavailable Alert when safeStorage is unavailable", async () => {
    mockUpdateState = {
      enabled: true,
      status: "error",
      channel: "internal",
      currentVersion: "0.1.9-internal.20261208.1",
      hostArch: "x64",
      appArch: "x64",
      runningUnderArm64Translation: false,
      availableVersion: null,
      downloadedVersion: null,
      releaseNotes: [],
      omittedReleaseCount: 0,
      downloadPercent: null,
      checkedAt: null,
      message: "Register this device again to access Internal updates.",
      errorContext: "check",
      canRetry: false,
      unrecoverable: true,
    };

    vi.stubGlobal("desktopBridge", {
      getInternalDeviceRegistration: vi.fn(async () => ({
        configuredFeedUrl: "https://relay.example.com/internal.json",
        defaultRelayOrigin: "https://relay.example.com",
        encryptionAvailable: false,
        registered: true,
        registration: {
          deviceId: "dev-linux-7",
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
      },
    };

    await using _screen = await render(<AboutVersionSection />);

    await expect.element(page.getByTestId("internal-device-access-panel")).toBeVisible();
    const reenrollButton = page.getByRole("button", { name: "Re-enroll" });
    await expect.element(reenrollButton).toBeVisible();
    await userEvent.click(reenrollButton);

    await expect.element(page.getByText("Credential encryption unavailable")).toBeVisible();
    await expect
      .element(page.getByTestId("internal-enrollment-token-input"))
      .not.toBeInTheDocument();
  });

  it("clears the enrollment token input while keeping the error alert visible when enrollment fails", async () => {
    mockUpdateState = {
      enabled: true,
      status: "idle",
      channel: "latest",
      currentVersion: "0.1.9",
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

    const registerInternalDevice = vi.fn<DesktopBridge["registerInternalDevice"]>(async () => {
      throw new Error("Enrollment token was rejected by the Internal Release Relay.");
    });

    vi.stubGlobal("desktopBridge", {
      getInternalDeviceRegistration: vi.fn(async () => ({
        configuredFeedUrl: null,
        defaultRelayOrigin: "https://relay.example.com",
        encryptionAvailable: true,
        registered: false,
        registration: null,
      })),
      registerInternalDevice,
      setUpdateChannel: vi.fn(),
      clearInternalDeviceRegistration: vi.fn(),
      getLocalEnvironmentBootstraps: () => [],
    } as unknown as DesktopBridge);

    using _cleanup = {
      [Symbol.dispose]: () => {
        vi.unstubAllGlobals();
      },
    };

    await using _screen = await render(<AboutVersionSection />);

    await userEvent.click(page.getByRole("combobox", { name: "Update track" }));
    await userEvent.click(page.getByRole("option", { name: "Internal" }));

    const tokenInput = page.getByTestId("internal-enrollment-token-input");
    await userEvent.fill(tokenInput, "rejected-secret-token");
    await userEvent.click(page.getByTestId("internal-enroll-submit"));

    expect(registerInternalDevice).toHaveBeenCalledWith({
      relayUrl: "https://relay.example.com",
      enrollmentToken: "rejected-secret-token",
    });
    await expect.element(tokenInput).toHaveValue("");
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("Enrollment token was rejected by the Internal Release Relay.");
  });

  it("disables the Internal track option when desktopBridge omits getInternalDeviceRegistration", async () => {
    mockUpdateState = {
      enabled: true,
      status: "idle",
      channel: "latest",
      currentVersion: "0.1.9",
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

    vi.stubGlobal("desktopBridge", {
      getLocalEnvironmentBootstraps: () => [],
    } as unknown as DesktopBridge);

    using _cleanup = {
      [Symbol.dispose]: () => {
        vi.unstubAllGlobals();
      },
    };

    await using _screen = await render(<AboutVersionSection />);

    await expect.element(page.getByRole("button", { name: "Check for Updates" })).toBeVisible();
    await expect.element(page.getByTestId("internal-device-access-panel")).not.toBeInTheDocument();

    await userEvent.click(page.getByRole("combobox", { name: "Update track" }));
    const internalOption = page.getByRole("option", { name: "Internal" });
    await expect.element(internalOption).toHaveAttribute("aria-disabled", "true");
    await expect.element(page.getByTestId("internal-device-access-panel")).not.toBeInTheDocument();
  });

  it("disables submit with a clear alert when on Internal without registerInternalDevice, and clears token if registerInternalDevice disappears before submit", async () => {
    // Part A: Already on Internal with getInternalDeviceRegistration but missing registerInternalDevice.
    mockUpdateState = {
      enabled: true,
      status: "idle",
      channel: "internal",
      currentVersion: "0.1.9-internal.20261208.1",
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

    vi.stubGlobal("desktopBridge", {
      getInternalDeviceRegistration: vi.fn(async () => ({
        configuredFeedUrl: null,
        defaultRelayOrigin: "https://relay.example.com",
        encryptionAvailable: true,
        registered: false,
        registration: null,
      })),
      getLocalEnvironmentBootstraps: () => [],
    } as unknown as DesktopBridge);

    {
      using _cleanupA = {
        [Symbol.dispose]: () => {
          vi.unstubAllGlobals();
        },
      };
      await using _screenA = await render(<AboutVersionSection />);
      await expect.element(page.getByTestId("internal-device-access-panel")).toBeVisible();
      await userEvent.fill(page.getByTestId("internal-enrollment-token-input"), "partial-token-1");
      await expect.element(page.getByTestId("internal-enroll-submit")).toBeDisabled();
      await expect
        .element(page.getByRole("alert"))
        .toHaveTextContent("Internal device registration is unavailable in this desktop build.");
    }

    // Part B: registerInternalDevice is initially present, then disappears before form submit ->
    // token input must still be cleared immediately and explicit error feedback shown.
    mockUpdateState = {
      ...mockUpdateState,
      channel: "latest",
      currentVersion: "0.1.9",
    };
    const mutableBridge = {
      getInternalDeviceRegistration: vi.fn(async () => ({
        configuredFeedUrl: null,
        defaultRelayOrigin: "https://relay.example.com",
        encryptionAvailable: true,
        registered: false,
        registration: null,
      })),
      registerInternalDevice: vi.fn() as DesktopBridge["registerInternalDevice"] | undefined,
      setUpdateChannel: vi.fn() as DesktopBridge["setUpdateChannel"] | undefined,
      clearInternalDeviceRegistration: vi.fn(),
      getLocalEnvironmentBootstraps: () => [],
    };
    vi.stubGlobal("desktopBridge", mutableBridge as unknown as DesktopBridge);

    {
      using _cleanupB = {
        [Symbol.dispose]: () => {
          vi.unstubAllGlobals();
        },
      };
      await using _screenB = await render(<AboutVersionSection />);
      await userEvent.click(page.getByRole("combobox", { name: "Update track" }));
      await userEvent.click(page.getByRole("option", { name: "Internal" }));

      const tokenInput = page.getByTestId("internal-enrollment-token-input");
      await userEvent.fill(tokenInput, "must-be-cleared-secret");
      mutableBridge.registerInternalDevice = undefined;

      await userEvent.click(page.getByTestId("internal-enroll-submit"));
      await expect.element(tokenInput).toHaveValue("");
      await expect
        .element(page.getByRole("alert"))
        .toHaveTextContent("Internal device registration is unavailable in this desktop build.");
    }
  });

  it("requires setUpdateChannel to switch into Internal from Stable or Beta, while allowing Re-enroll when already on Internal", async () => {
    // Part A: On Stable and Beta with getInternalDeviceRegistration + registerInternalDevice +
    // getUpdateState + onUpdateState, but missing setUpdateChannel -> Internal option is disabled.
    for (const channel of ["latest", "beta"] as const) {
      mockUpdateState = {
        enabled: true,
        status: "idle",
        channel,
        currentVersion: channel === "beta" ? "0.1.9-beta.20261208.1" : "0.1.9",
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

      const registerInternalDevice = vi.fn<DesktopBridge["registerInternalDevice"]>();
      vi.stubGlobal("desktopBridge", {
        getUpdateState: vi.fn(async () => mockUpdateState),
        onUpdateState: vi.fn(() => () => undefined),
        getInternalDeviceRegistration: vi.fn(async () => ({
          configuredFeedUrl: null,
          defaultRelayOrigin: "https://relay.example.com",
          encryptionAvailable: true,
          registered: false,
          registration: null,
        })),
        registerInternalDevice,
        getLocalEnvironmentBootstraps: () => [],
      } as unknown as DesktopBridge);

      using _cleanupChannel = {
        [Symbol.dispose]: () => {
          vi.unstubAllGlobals();
        },
      };
      await using _screenChannel = await render(<AboutVersionSection />);
      await userEvent.click(page.getByRole("combobox", { name: "Update track" }));
      await expect
        .element(page.getByRole("option", { name: "Internal" }))
        .toHaveAttribute("aria-disabled", "true");
      await expect
        .element(page.getByTestId("internal-device-access-panel"))
        .not.toBeInTheDocument();
      expect(registerInternalDevice).not.toHaveBeenCalled();
    }

    // Part B: If setUpdateChannel disappears after opening the combined form from Stable,
    // submitting clears the token input, skips registration, and shows an explicit error alert.
    mockUpdateState = {
      ...mockUpdateState,
      channel: "latest",
      currentVersion: "0.1.9",
    };
    const registerDuringDisappear = vi.fn<DesktopBridge["registerInternalDevice"]>();
    const disappearingSwitchBridge = {
      getUpdateState: vi.fn(async () => mockUpdateState),
      onUpdateState: vi.fn(() => () => undefined),
      getInternalDeviceRegistration: vi.fn(async () => ({
        configuredFeedUrl: null,
        defaultRelayOrigin: "https://relay.example.com",
        encryptionAvailable: true,
        registered: false,
        registration: null,
      })),
      registerInternalDevice: registerDuringDisappear,
      setUpdateChannel: vi.fn() as DesktopBridge["setUpdateChannel"] | undefined,
      getLocalEnvironmentBootstraps: () => [],
    };
    vi.stubGlobal("desktopBridge", disappearingSwitchBridge as unknown as DesktopBridge);

    {
      using _cleanupDisappear = {
        [Symbol.dispose]: () => {
          vi.unstubAllGlobals();
        },
      };
      await using _screenDisappear = await render(<AboutVersionSection />);
      await userEvent.click(page.getByRole("combobox", { name: "Update track" }));
      await userEvent.click(page.getByRole("option", { name: "Internal" }));

      const tokenInput = page.getByTestId("internal-enrollment-token-input");
      await userEvent.fill(tokenInput, "must-clear-without-switch");
      disappearingSwitchBridge.setUpdateChannel = undefined;

      await userEvent.click(page.getByTestId("internal-enroll-submit"));
      expect(registerDuringDisappear).not.toHaveBeenCalled();
      await expect.element(tokenInput).toHaveValue("");
      await expect
        .element(page.getByRole("alert"))
        .toHaveTextContent(
          "Switching to the Internal update track is unavailable in this desktop build.",
        );
    }

    // Part C: Already on Internal without setUpdateChannel -> Re-enroll and Save & Reconnect
    // work, call registerInternalDevice, and clear the token input immediately.
    mockUpdateState = {
      ...mockUpdateState,
      status: "error",
      channel: "internal",
      currentVersion: "0.1.9-internal.20261208.1",
      message: "Register this device again to access Internal updates.",
      errorContext: "check",
      unrecoverable: true,
    };

    const reenrolledRegistration: InternalDeviceRegistrationState = {
      configuredFeedUrl: "https://relay.example.com/internal.json",
      defaultRelayOrigin: "https://relay.example.com",
      encryptionAvailable: true,
      registered: true,
      registration: {
        deviceId: "dev-internal-reenrolled",
        registeredAt: "2026-12-08T08:00:00.000Z",
        relayOrigin: "https://relay.example.com",
      },
    };
    let resolveReenroll!: (value: InternalDeviceRegistrationState) => void;
    const registerInternalDevice = vi.fn<DesktopBridge["registerInternalDevice"]>(
      () =>
        new Promise<InternalDeviceRegistrationState>((resolve) => {
          resolveReenroll = resolve;
        }),
    );

    vi.stubGlobal("desktopBridge", {
      getUpdateState: vi.fn(async () => mockUpdateState),
      onUpdateState: vi.fn(() => () => undefined),
      getInternalDeviceRegistration: vi.fn(async () => ({
        configuredFeedUrl: "https://relay.example.com/internal.json",
        defaultRelayOrigin: "https://relay.example.com",
        encryptionAvailable: true,
        registered: true,
        registration: {
          deviceId: "dev-internal-old",
          registeredAt: "2026-12-08T06:00:00.000Z",
          relayOrigin: "https://relay.example.com",
        },
      })),
      registerInternalDevice,
      getLocalEnvironmentBootstraps: () => [],
    } as unknown as DesktopBridge);

    {
      using _cleanupInternal = {
        [Symbol.dispose]: () => {
          vi.unstubAllGlobals();
        },
      };
      await using _screenInternal = await render(<AboutVersionSection />);
      const reenrollButton = page.getByRole("button", { name: "Re-enroll" });
      await expect.element(reenrollButton).toBeEnabled();
      await userEvent.click(reenrollButton);

      const tokenInput = page.getByTestId("internal-enrollment-token-input");
      const submitButton = page.getByTestId("internal-enroll-submit");
      await expect.element(submitButton).toHaveTextContent("Save & Reconnect");

      await userEvent.fill(tokenInput, "reenroll-secret-token");
      await expect.element(submitButton).toBeEnabled();
      await userEvent.click(submitButton);

      // Token input is cleared immediately on submit before registerInternalDevice resolves.
      await expect.element(tokenInput).toHaveValue("");
      expect(registerInternalDevice).toHaveBeenCalledWith({
        relayUrl: "https://relay.example.com",
        enrollmentToken: "reenroll-secret-token",
      });

      resolveReenroll(reenrolledRegistration);
      await expect.element(page.getByText("Device ID: dev-internal-reenrolled")).toBeVisible();
    }
  });

  it("gates all three channel switches and Internal Disconnect on setUpdateChannel while keeping same-channel Internal re-registration working (R8-6)", async () => {
    // 1. With getInternalDeviceRegistration + registerInternalDevice + clearInternalDeviceRegistration
    //    but NO setUpdateChannel: switching among Stable, Beta, and Internal is disabled on every track.
    for (const activeChannel of ["latest", "beta", "internal"] as const) {
      mockUpdateState = {
        enabled: true,
        status: "idle",
        channel: activeChannel,
        currentVersion:
          activeChannel === "beta"
            ? "0.1.9-beta.20261208.1"
            : activeChannel === "internal"
              ? "0.1.9-internal.20261208.1"
              : "0.1.9",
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

      const registerInternalDevice = vi.fn<DesktopBridge["registerInternalDevice"]>();
      const clearInternalDeviceRegistration =
        vi.fn<DesktopBridge["clearInternalDeviceRegistration"]>();
      vi.stubGlobal("desktopBridge", {
        getUpdateState: vi.fn(async () => mockUpdateState),
        onUpdateState: vi.fn(() => () => undefined),
        getInternalDeviceRegistration: vi.fn(async () => ({
          configuredFeedUrl: "https://relay.example.com/internal.json",
          defaultRelayOrigin: "https://relay.example.com",
          encryptionAvailable: true,
          registered: activeChannel === "internal",
          registration:
            activeChannel === "internal"
              ? {
                  deviceId: "dev-r8-6-1",
                  registeredAt: "2026-12-08T06:00:00.000Z",
                  relayOrigin: "https://relay.example.com",
                }
              : null,
        })),
        registerInternalDevice,
        clearInternalDeviceRegistration,
        getLocalEnvironmentBootstraps: () => [],
      } as unknown as DesktopBridge);

      using _cleanupTrack = {
        [Symbol.dispose]: () => {
          vi.unstubAllGlobals();
        },
      };
      await using _screenTrack = await render(<AboutVersionSection />);

      await userEvent.click(page.getByRole("combobox", { name: "Update track" }));
      const optionByChannel = {
        latest: page.getByRole("option", { name: "Stable" }),
        beta: page.getByRole("option", { name: "Beta" }),
        internal: page.getByRole("option", { name: "Internal" }),
      } as const;

      for (const targetChannel of ["latest", "beta", "internal"] as const) {
        if (targetChannel === activeChannel) continue;
        await expect
          .element(optionByChannel[targetChannel])
          .toHaveAttribute("aria-disabled", "true");
      }
      await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
      expect(registerInternalDevice).not.toHaveBeenCalled();

      // Close popup by pressing Escape before checking Disconnect state on Internal.
      await userEvent.keyboard("{Escape}");

      if (activeChannel === "internal") {
        const disconnectButton = page.getByTestId("internal-device-disconnect");
        await expect.element(disconnectButton).toBeVisible();
        await expect.element(disconnectButton).toBeDisabled();
        expect(clearInternalDeviceRegistration).not.toHaveBeenCalled();
      }
    }

    // 2. If setUpdateChannel disappears before clicking Disconnect on Internal, handleDisconnectInternal
    //    refuses to call clearInternalDeviceRegistration.
    mockUpdateState = {
      enabled: true,
      status: "error",
      channel: "internal",
      currentVersion: "0.1.9-internal.20261208.1",
      hostArch: "x64",
      appArch: "x64",
      runningUnderArm64Translation: false,
      availableVersion: null,
      downloadedVersion: null,
      releaseNotes: [],
      omittedReleaseCount: 0,
      downloadPercent: null,
      checkedAt: null,
      message: "Register this device again to access Internal updates.",
      errorContext: "check",
      canRetry: false,
      unrecoverable: true,
    };

    const guardedClear = vi.fn<DesktopBridge["clearInternalDeviceRegistration"]>();
    const disappearingDisconnectBridge = {
      getUpdateState: vi.fn(async () => mockUpdateState),
      onUpdateState: vi.fn(() => () => undefined),
      getInternalDeviceRegistration: vi.fn(async () => ({
        configuredFeedUrl: "https://relay.example.com/internal.json",
        defaultRelayOrigin: "https://relay.example.com",
        encryptionAvailable: true,
        registered: true,
        registration: {
          deviceId: "dev-r8-6-guard",
          registeredAt: "2026-12-08T06:00:00.000Z",
          relayOrigin: "https://relay.example.com",
        },
      })),
      registerInternalDevice: vi.fn(),
      clearInternalDeviceRegistration: guardedClear,
      setUpdateChannel: vi.fn() as DesktopBridge["setUpdateChannel"] | undefined,
      getLocalEnvironmentBootstraps: () => [],
    };
    vi.stubGlobal("desktopBridge", disappearingDisconnectBridge as unknown as DesktopBridge);

    {
      using _cleanupGuard = {
        [Symbol.dispose]: () => {
          vi.unstubAllGlobals();
        },
      };
      await using _screenGuard = await render(<AboutVersionSection />);
      const disconnectButton = page.getByTestId("internal-device-disconnect");
      await expect.element(disconnectButton).toBeEnabled();
      disappearingDisconnectBridge.setUpdateChannel = undefined;
      await userEvent.click(disconnectButton);
      expect(guardedClear).not.toHaveBeenCalled();
    }

    // 3. On Internal without setUpdateChannel, same-channel re-registration STILL succeeds and
    //    clears the enrollment token input synchronously BEFORE registerInternalDevice resolves.
    const reenrolled: InternalDeviceRegistrationState = {
      configuredFeedUrl: "https://relay.example.com/internal.json",
      defaultRelayOrigin: "https://relay.example.com",
      encryptionAvailable: true,
      registered: true,
      registration: {
        deviceId: "dev-r8-6-reenrolled",
        registeredAt: "2026-12-08T09:00:00.000Z",
        relayOrigin: "https://relay.example.com",
      },
    };
    let resolveReenroll!: (value: InternalDeviceRegistrationState) => void;
    const registerInternalDevice = vi.fn<DesktopBridge["registerInternalDevice"]>(
      () =>
        new Promise<InternalDeviceRegistrationState>((resolve) => {
          resolveReenroll = resolve;
        }),
    );
    const clearInternalDeviceRegistration =
      vi.fn<DesktopBridge["clearInternalDeviceRegistration"]>();
    vi.stubGlobal("desktopBridge", {
      getUpdateState: vi.fn(async () => mockUpdateState),
      onUpdateState: vi.fn(() => () => undefined),
      getInternalDeviceRegistration: vi.fn(async () => ({
        configuredFeedUrl: "https://relay.example.com/internal.json",
        defaultRelayOrigin: "https://relay.example.com",
        encryptionAvailable: true,
        registered: true,
        registration: {
          deviceId: "dev-r8-6-old",
          registeredAt: "2026-12-08T06:00:00.000Z",
          relayOrigin: "https://relay.example.com",
        },
      })),
      registerInternalDevice,
      clearInternalDeviceRegistration,
      getLocalEnvironmentBootstraps: () => [],
    } as unknown as DesktopBridge);

    {
      using _cleanupReenroll = {
        [Symbol.dispose]: () => {
          vi.unstubAllGlobals();
        },
      };
      await using _screenReenroll = await render(<AboutVersionSection />);
      await expect.element(page.getByTestId("internal-device-disconnect")).toBeDisabled();
      await userEvent.click(page.getByRole("button", { name: "Re-enroll" }));

      const tokenInput = page.getByTestId("internal-enrollment-token-input");
      await userEvent.fill(tokenInput, "r8-6-same-channel-secret");
      await userEvent.click(page.getByTestId("internal-enroll-submit"));

      // Token input is cleared synchronously BEFORE registerInternalDevice resolves.
      await expect.element(tokenInput).toHaveValue("");
      expect(registerInternalDevice).toHaveBeenCalledWith({
        relayUrl: "https://relay.example.com",
        enrollmentToken: "r8-6-same-channel-secret",
      });

      resolveReenroll(reenrolled);
      await expect.element(page.getByText("Device ID: dev-r8-6-reenrolled")).toBeVisible();
      expect(clearInternalDeviceRegistration).not.toHaveBeenCalled();
    }
  });
});
