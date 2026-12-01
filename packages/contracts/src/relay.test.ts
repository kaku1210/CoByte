import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { RelayClientApi, RelayDeviceRegistrationRequest } from "./relay.ts";
import { RelayApi } from "./relayServer.ts";

const decodeDevice = Schema.decodeUnknownExit(RelayDeviceRegistrationRequest);
const device = {
  deviceId: "device",
  label: "Phone",
  pushToken: "token",
  preferences: {
    notificationsEnabled: true,
    liveActivitiesEnabled: true,
    notifyOnApproval: true,
    notifyOnInput: true,
    notifyOnCompletion: true,
    notifyOnFailure: true,
  },
};

describe("mobile device platforms", () => {
  it("rejects missing platform versions and Apple activity tokens on Android", () => {
    expect(decodeDevice({ ...device, platform: "ios" })._tag).toBe("Failure");
    expect(decodeDevice({ ...device, platform: "android" })._tag).toBe("Failure");
    expect(
      decodeDevice({
        ...device,
        platform: "android",
        androidApiLevel: 36,
        pushToStartToken: "apple-token",
      })._tag,
    ).toBe("Failure");
  });
});

describe("relay client operations", () => {
  it("uses the full relay's authenticated route groups and leaves inbound webhooks on the server", () => {
    const groups = ["mobile", "client", "token", "dpopClient", "server"] as const;
    expect(Object.keys(RelayClientApi.groups).sort()).toEqual([...groups].sort());
    for (const group of groups) {
      expect(RelayClientApi.groups[group]).toBe(RelayApi.groups[group]);
    }
    expect(RelayApi.groups.accountWebhooks.endpoints.clerk.path).toBe("/v1/webhooks/clerk");
  });
});
