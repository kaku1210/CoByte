import {
  PRIMARY_LOCAL_ENVIRONMENT_ID,
  type RemoteControlAction,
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
