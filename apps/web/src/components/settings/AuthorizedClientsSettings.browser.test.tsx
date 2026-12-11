import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import type { ServerPairingLinkRecord } from "~/environments/primary";
import { render } from "../../../test/render";
import { PairingClientsList } from "./AuthorizedClientsSettings";
import { resolveExternalTunnelAdvertisedEndpoint } from "./ConnectionsSettings.logic";

const PAIRING_LINK: ServerPairingLinkRecord = {
  id: "pairing-link-1",
  subject: "pairing-subject-1",
  label: "Pairing link",
  createdAt: "2026-01-01T00:00:00.000Z",
  expiresAt: "2099-01-01T00:00:00.000Z",
  scopes: ["orchestration:read", "orchestration:operate"],
};

describe("PairingClientsList", () => {
  it("displays and copies the backend host address alongside the pairing code when no shareable link exists", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    await using screen = await render(
      <PairingClientsList
        servedByEnvironment={false}
        endpointUrl={null}
        hostUrl="http://127.0.0.1:3773/"
        endpoints={[]}
        defaultEndpointKey={null}
        isLoading={false}
        pairingLinks={[PAIRING_LINK]}
        createdPairingCredentials={new Map([[PAIRING_LINK.id, "pair-token-123"]])}
        sharedPairingLinkId={PAIRING_LINK.id}
        clientSessions={[]}
        revokingPairingLinkId={null}
        revokingClientSessionId={null}
        onRevokePairingLink={() => undefined}
        onRevokeClientSession={() => undefined}
        canRevoke={true}
      />,
    );

    await expect.element(screen.getByText("http://127.0.0.1:3773")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Copy code" })).toBeVisible();
    const copyAddressButton = screen.getByRole("button", { name: "Copy address" });
    await expect.element(copyAddressButton).toBeVisible();

    await userEvent.click(copyAddressButton);
    expect(writeText).toHaveBeenCalledWith("http://127.0.0.1:3773");
  });

  it("renders and copies the full external tunnel pairing link and code when an external tunnel endpoint is configured", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const externalTunnelEndpoint = resolveExternalTunnelAdvertisedEndpoint({
      healthUrl: "https://t3.didyou.eat/.well-known/cobyte/environment",
    });
    expect(externalTunnelEndpoint).not.toBeNull();

    await using screen = await render(
      <PairingClientsList
        servedByEnvironment={true}
        endpointUrl={null}
        hostUrl="https://t3.didyou.eat"
        endpoints={[externalTunnelEndpoint!]}
        defaultEndpointKey="external-tunnel:public:https"
        isLoading={false}
        pairingLinks={[PAIRING_LINK]}
        createdPairingCredentials={new Map([[PAIRING_LINK.id, "pair-token-123"]])}
        sharedPairingLinkId={PAIRING_LINK.id}
        clientSessions={[]}
        revokingPairingLinkId={null}
        revokingClientSessionId={null}
        onRevokePairingLink={() => undefined}
        onRevokeClientSession={() => undefined}
        canRevoke={true}
      />,
    );

    await expect
      .element(screen.getByText("https://t3.didyou.eat/pair#token=pair-token-123"))
      .toBeVisible();
    const copyLinkButton = screen.getByRole("button", { name: "Copy link" });
    await expect.element(copyLinkButton).toBeVisible();
    const copyCodeButton = screen.getByRole("button", { name: "Copy code only" });
    await expect.element(copyCodeButton).toBeVisible();

    await userEvent.click(copyLinkButton);
    expect(writeText).toHaveBeenCalledWith("https://t3.didyou.eat/pair#token=pair-token-123");

    await userEvent.click(copyCodeButton);
    expect(writeText).toHaveBeenCalledWith("pair-token-123");
  });
});
