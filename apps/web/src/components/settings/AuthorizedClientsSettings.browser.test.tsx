import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import type { ServerPairingLinkRecord } from "~/environments/primary";
import { render } from "../../../test/render";
import { PairingClientsList } from "./AuthorizedClientsSettings";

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
});
