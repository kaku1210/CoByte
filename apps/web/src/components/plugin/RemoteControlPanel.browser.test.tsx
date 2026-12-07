import {
  PRIMARY_LOCAL_ENVIRONMENT_ID,
  type RemoteControlAction,
  type RemoteControlDiagnostics,
  type RemoteControlStatus,
} from "@cobyte/contracts";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { RemoteControlPanel } from "./RemoteControlPanel";

function desktopAt(base: string) {
  const getLocalEnvironmentBearerToken = vi.fn(async () => "fixture-only");
  vi.stubGlobal("desktopBridge", {
    getLocalEnvironmentBootstraps: () => [{ id: PRIMARY_LOCAL_ENVIRONMENT_ID, httpBaseUrl: base }],
    getLocalEnvironmentBearerToken,
  });
  return { getLocalEnvironmentBearerToken, [Symbol.dispose]: () => vi.unstubAllGlobals() };
}

it("pairs by matching SAS, grants read access, disconnects one device and pauses locally", async () => {
  using _desktop = desktopAt("http://127.0.0.1:3773");
  let status: RemoteControlStatus = { enabled: false, devices: [] };
  const calls: RemoteControlAction[] = [];
  const device = { deviceId: "phone", lastSeen: 1_700_000_000_000 };
  vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
    expect(url.href).toBe("http://127.0.0.1:3773/api/remote/control");
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer fixture-only");
    expect(init.redirect).toBe("error");
    const request = JSON.parse(String(init.body)) as RemoteControlAction;
    calls.push(request);
    switch (request.action) {
      case "enable":
        status = { enabled: true, devices: [] };
        break;
      case "invite":
        status = { enabled: true, devices: [{ ...device, state: "pending", sas: "001234" }] };
        return Response.json({
          clientOrigin: "https://remote.example/remote/",
          fragment: "invite=opaque",
        });
      case "confirm":
        status = {
          enabled: true,
          devices: [{ ...device, state: "paired", access: request.access }],
        };
        break;
      case "kick":
        status = { enabled: true, devices: [] };
        break;
      case "pause":
        status = { enabled: false, devices: [] };
        break;
    }
    return Response.json(status);
  });
  await using screen = await render(<RemoteControlPanel />);
  await screen.getByRole("button", { name: "Enable remote access" }).click();
  await screen.getByRole("button", { name: "Pair device" }).click();
  await expect
    .element(screen.getByRole("textbox", { name: "Pairing link" }))
    .toHaveValue("https://remote.example/remote/#invite=opaque");
  await expect.element(screen.getByText("001234")).toBeVisible();
  await screen.getByRole("combobox", { name: "Device access" }).selectOptions("read");
  await screen.getByRole("button", { name: "Codes match" }).click();
  expect(calls).toContainEqual({
    action: "confirm",
    deviceId: "phone",
    sas: "001234",
    access: "read",
  });
  await screen.getByRole("button", { name: "Disconnect device" }).click();
  await expect.element(screen.getByText("No remote devices")).toBeVisible();
  await screen.getByRole("button", { name: "Pause remote access" }).click();
  await expect.element(screen.getByRole("button", { name: "Enable remote access" })).toBeEnabled();
});

it("rejects a non-loopback primary before reading the desktop credential", async () => {
  using desktop = desktopAt("https://remote.example");
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  await using screen = await render(<RemoteControlPanel />);
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("Remote access request failed.");
  expect(desktop.getLocalEnvironmentBearerToken).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it("runs read-only multi-transport diagnostics and renders security and channel health", async () => {
  using _desktop = desktopAt("http://127.0.0.1:3773");
  const status: RemoteControlStatus = {
    enabled: true,
    relay: {
      configured: true,
      hasHostToken: true,
      url: "wss://relay.example.workers.dev",
      state: "connected",
      connected: true,
    },
    devices: [{ deviceId: "phone", state: "paired", access: "chat", lastSeen: 1_700_000_000_000 }],
  };
  const report: RemoteControlDiagnostics = {
    checkedAt: 1_700_000_000_000,
    gatewayEnabled: true,
    activeTunnelCount: 1,
    pairedDeviceCount: 1,
    pendingDeviceCount: 0,
    activeStreamCount: 1,
    security: {
      e2eeReady: true,
      popReady: true,
      killSwitchReady: true,
      originPolicyCompliant: true,
      egressGuardEnforced: true,
      zeroPlaintextSecrets: true,
    },
    transports: [
      {
        kind: "lan-direct",
        configured: true,
        reachable: true,
        status: "ready",
        endpoint: "http://127.0.0.1:3773",
        rttMs: 1.5,
        tlsRequired: false,
        originPolicyCompliant: true,
        wssHandshakeCompliant: null,
      },
      {
        kind: "go-relay",
        configured: false,
        reachable: false,
        status: "unconfigured",
        endpoint: null,
        rttMs: null,
        tlsRequired: true,
        originPolicyCompliant: true,
        wssHandshakeCompliant: null,
      },
      {
        kind: "cloudflare-relay",
        configured: true,
        reachable: true,
        status: "ready",
        endpoint: "wss://relay.example.workers.dev",
        rttMs: 24.2,
        tlsRequired: true,
        originPolicyCompliant: true,
        wssHandshakeCompliant: true,
      },
      {
        kind: "tailscale",
        configured: false,
        reachable: false,
        status: "unavailable",
        endpoint: null,
        rttMs: null,
        tlsRequired: true,
        originPolicyCompliant: true,
        wssHandshakeCompliant: null,
      },
    ],
  };

  const calls: RemoteControlAction[] = [];
  vi.stubGlobal("fetch", async (_url: URL, init: RequestInit) => {
    const request = JSON.parse(String(init.body)) as RemoteControlAction;
    calls.push(request);
    if (request.action === "diagnostics") return Response.json(report);
    return Response.json(status);
  });

  await using screen = await render(<RemoteControlPanel />);
  await screen.getByRole("button", { name: "Run Diagnostics" }).click();
  expect(calls).toContainEqual({ action: "diagnostics" });
  await expect.element(screen.getByText("Connectivity & security diagnostics")).toBeVisible();
  await expect.element(screen.getByText("E2EE ready")).toBeVisible();
  await expect.element(screen.getByText("PoP ready")).toBeVisible();
  await expect.element(screen.getByText("Kill switch armed")).toBeVisible();
  await expect.element(screen.getByText("Cloudflare Workers Relay")).toBeVisible();
  await expect.element(screen.getByText("WSS OK")).toBeVisible();
  await expect.element(screen.getByText("24.2 ms")).toBeVisible();
  await expect.element(screen.getByText("Tunnels: 1")).toBeVisible();
  await screen.getByRole("button", { name: "Hide diagnostics" }).click();
  await expect
    .element(screen.getByText("Connectivity & security diagnostics"))
    .not.toBeInTheDocument();
});

it("aborts and discards an in-flight diagnostics refresh when Hide diagnostics is clicked", async () => {
  using _desktop = desktopAt("http://127.0.0.1:3773");
  const status: RemoteControlStatus = {
    enabled: true,
    devices: [],
  };
  const report: RemoteControlDiagnostics = {
    checkedAt: 1_700_000_000_000,
    gatewayEnabled: true,
    activeTunnelCount: 0,
    pairedDeviceCount: 0,
    pendingDeviceCount: 0,
    activeStreamCount: 0,
    security: {
      e2eeReady: true,
      popReady: true,
      killSwitchReady: true,
      originPolicyCompliant: true,
      egressGuardEnforced: true,
      zeroPlaintextSecrets: true,
    },
    transports: [
      {
        kind: "lan-direct",
        configured: true,
        reachable: true,
        status: "ready",
        endpoint: "http://127.0.0.1:3773",
        rttMs: 1.0,
        tlsRequired: false,
        originPolicyCompliant: true,
        wssHandshakeCompliant: null,
      },
    ],
  };

  let diagCount = 0;
  let secondSignal: AbortSignal | undefined;
  const pendingSecond: { resolve: ((res: Response) => void) | null } = { resolve: null };
  vi.stubGlobal("fetch", async (_url: URL, init: RequestInit) => {
    const request = JSON.parse(String(init.body)) as RemoteControlAction;
    if (request.action === "diagnostics") {
      diagCount += 1;
      if (diagCount === 1) return Response.json(report);
      secondSignal = init.signal ?? undefined;
      return new Promise<Response>((resolve) => {
        pendingSecond.resolve = resolve;
      });
    }
    return Response.json(status);
  });

  await using screen = await render(<RemoteControlPanel />);
  await screen.getByRole("button", { name: "Run Diagnostics" }).click();
  await expect.element(screen.getByText("Connectivity & security diagnostics")).toBeVisible();

  // Trigger a repeat refresh and click Hide diagnostics before it completes.
  await screen.getByRole("button", { name: "Run Diagnostics" }).click();
  await expect.element(screen.getByRole("button", { name: "Running diagnostics…" })).toBeDisabled();

  await screen.getByRole("button", { name: "Hide diagnostics" }).click();
  expect(secondSignal?.aborted).toBe(true);
  await expect
    .element(screen.getByText("Connectivity & security diagnostics"))
    .not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "Run Diagnostics" })).toBeEnabled();

  // Even if the stale promise resolves after abort, the panel must remain hidden.
  pendingSecond.resolve?.(Response.json(report));
  await Promise.resolve();
  await Promise.resolve();
  await expect.element(screen.getByRole("button", { name: "Run Diagnostics" })).toBeEnabled();
  await expect
    .element(screen.getByText("Connectivity & security diagnostics"))
    .not.toBeInTheDocument();
});

it("toggles LAN direct and saves APNs credentials without echoing the private key", async () => {
  using _desktop = desktopAt("http://127.0.0.1:3773");
  let status: RemoteControlStatus = {
    enabled: true,
    lanDirect: {
      enabled: false,
      candidateWindowSeconds: 60,
      endpointCount: 0,
      fingerprint: "sha256:test",
    },
    apns: {
      enabled: false,
      configured: false,
      hasPrivateKey: false,
      environment: "production",
      teamId: null,
      keyId: null,
      bundleId: null,
      registeredDeviceCount: 0,
      invalidTokenDeviceCount: 0,
    },
    devices: [],
  };
  const calls: RemoteControlAction[] = [];
  vi.stubGlobal("fetch", async (_url: URL, init: RequestInit) => {
    const request = JSON.parse(String(init.body)) as RemoteControlAction;
    calls.push(request);
    if (request.action === "configure-lan-direct") {
      status = {
        ...status,
        lanDirect: {
          enabled: request.enabled,
          candidateWindowSeconds: 60,
          endpointCount: request.enabled ? 1 : 0,
          fingerprint: "sha256:test",
        },
      };
    } else if (request.action === "configure-apns") {
      status = {
        ...status,
        apns: {
          enabled: request.enabled,
          configured: Boolean(
            request.teamId && request.keyId && request.bundleId && request.privateKeyPem,
          ),
          hasPrivateKey: Boolean(request.privateKeyPem) && !request.clearPrivateKey,
          environment: request.environment ?? "production",
          teamId: request.teamId ?? null,
          keyId: request.keyId ?? null,
          bundleId: request.bundleId ?? null,
          registeredDeviceCount: 0,
          invalidTokenDeviceCount: 0,
        },
      };
    } else if (request.action === "test-apns") {
      return Response.json({
        ok: true,
        attempted: 1,
        delivered: 1,
        results: [
          {
            deviceId: "11111111-1111-4111-8111-111111111111",
            ok: true,
            status: 200,
            invalidToken: false,
          },
        ],
      });
    }
    return Response.json(status);
  });

  await using screen = await render(<RemoteControlPanel />);
  await screen.getByRole("button", { name: "Enable LAN direct" }).click();
  expect(calls).toContainEqual({ action: "configure-lan-direct", enabled: true });
  await expect.element(screen.getByRole("button", { name: "Disable LAN direct" })).toBeVisible();

  await screen.getByRole("button", { name: "Configure APNs" }).click();
  await screen.getByPlaceholder("ABCDE12345").fill("TEAM123456");
  await screen.getByPlaceholder("12345ABCDE").fill("KEY1234567");
  await screen
    .getByRole("textbox", { name: "APNs .p8 private key" })
    .fill("-----BEGIN PRIVATE KEY-----\ntest\n-----END PRIVATE KEY-----");
  await screen.getByRole("checkbox", { name: "Enable direct APNs notifications" }).click();
  await screen.getByRole("button", { name: "Save APNs" }).click();

  expect(calls).toContainEqual(
    expect.objectContaining({
      action: "configure-apns",
      enabled: true,
      teamId: "TEAM123456",
      keyId: "KEY1234567",
      bundleId: "eat.didyou.cobyte",
      environment: "production",
    }),
  );
  await expect
    .element(screen.getByRole("textbox", { name: "APNs .p8 private key" }))
    .toHaveValue("");
  await expect.element(screen.getByText("APNs settings saved securely.")).toBeVisible();

  await screen.getByRole("button", { name: "Send test push" }).click();
  expect(calls).toContainEqual({ action: "test-apns" });
  await expect.element(screen.getByText("Test push delivered to 1 device(s).")).toBeVisible();
});
