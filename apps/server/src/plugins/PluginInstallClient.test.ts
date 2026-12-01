import { describe, expect, it } from "vite-plus/test";
import { isLocalPluginInstallClient } from "./PluginInstallClient.ts";

describe("catalog install client", () => {
  it.each([
    ["desktop-bootstrap", "127.0.0.1", "127.0.0.1", {}, true],
    ["desktop-bootstrap", "172.24.16.1", "172.24.17.2", {}, true],
    ["administrative-bootstrap", "::1", "localhost", {}, true],
    ["one-time-token", "::ffff:127.0.0.1", "[::1]", {}, true],
    ["one-time-token", "192.168.10.2", "localhost", {}, false],
    ["one-time-token", "127.0.0.1", "relay.example", {}, false],
    ["desktop-bootstrap", "127.0.0.1", "localhost", { "x-forwarded-for": "127.0.0.1" }, false],
    ["cloud-connect", "127.0.0.1", "localhost", {}, false],
    ["peer-link", "127.0.0.1", "localhost", {}, false],
  ] as const)(
    "checks %s over %s to %s with %j",
    (subject, remoteAddress, host, headers, allowed) => {
      expect(
        isLocalPluginInstallClient({ source: { remoteAddress }, headers } as never, host, subject),
      ).toBe(allowed);
    },
  );
});
