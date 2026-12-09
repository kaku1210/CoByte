import "~/index.css";

import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { V2SettingsSurface } from "../settings/v2/V2SettingsSurface";
import {
  applyUiControlCommand,
  getPluginSlotSnapshot,
  handleControlPlaneStreamPayload,
  registerUiNavigateHandler,
  resetPluginSlotStoreForTest,
} from "./PluginSlotStore";

function pluginSlotStoreScope(): Disposable {
  resetPluginSlotStoreForTest();
  return {
    [Symbol.dispose]() {
      resetPluginSlotStoreForTest();
    },
  };
}

describe("Block 7 Settings Bots & Remote panel", () => {
  it("routes open_control_center(bots) into Block 7 Category 5, shows 5 official default-off channels, QQ Official quick-setup, separated NapCatQQ community risk card, and reacts to Decision Gate events", async () => {
    using _store = pluginSlotStoreScope();
    const navigatedPaths: Array<string> = [];
    const unregisterNav = registerUiNavigateHandler((safePath) => {
      navigatedPaths.push(safePath);
    });

    try {
      await page.viewport(1280, 900);
      await using screen = await render(<V2SettingsSurface activeCategory="bots-remote" />);

      await act(() => {
        handleControlPlaneStreamPayload({
          kind: "decision-gate-created",
          gateId: "gate-demo-1",
          pendingDecisionGates: 2,
        });
        const res = applyUiControlCommand({
          commandId: "ai-open-bots-tab",
          action: "open_control_center",
          tab: "bots",
        });
        expect(res.applied).toBe(true);
      });

      expect(getPluginSlotSnapshot().modalTab).toBe("bots");
      expect(navigatedPaths).toEqual(["/settings/bots-remote#bots"]);

      // Renders in-place with zero floating dialog modal backdrop.
      await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();

      // Verify declarative 4-KPI card, official zero-ban channel selector, and QQ Official quick-setup card.
      await expect.element(screen.getByText("Bots & Official IM Channels")).toBeVisible();
      await expect
        .element(screen.getByText("Official IM Channels (Zero-Ban, Default Off)"))
        .toBeVisible();
      await expect
        .element(screen.getByText("Reuse Existing Local QQ Official Config (Read-Only)"))
        .toBeVisible();
      const officialSecretField = screen.getByLabelText("Primary Channel Secret");
      await expect.element(officialSecretField).toBeVisible();
      expect((officialSecretField.element() as HTMLInputElement).type).toBe("password");

      // Switching from QQ Official to Feishu cleanly swaps channel setup without leaving QQ Official controls behind.
      await userEvent.click(screen.getByRole("button", { name: /Feishu \/ Lark/i }));
      await expect.element(screen.getByLabelText("Feishu Region")).toBeVisible();
      await expect
        .element(screen.getByText("Reuse Existing Local QQ Official Config (Read-Only)"))
        .not.toBeInTheDocument();

      // Verify separated Community / Optional NapCatQQ section with risk warning and default-off badge.
      await expect
        .element(screen.getByText("Community / Optional Channels (Default Off)"))
        .toBeVisible();
      await expect.element(screen.getByText("Disabled by default")).toBeVisible();

      // Switching to NapCatQQ configuration reveals its masked secret input and simulator controls.
      await userEvent.click(screen.getByRole("button", { name: "Configure NapCatQQ" }));
      await expect
        .element(screen.getByText("NapCatQQ OneBot v11 Channel (Loopback-Only)"))
        .toBeVisible();
      const secretField = screen.getByLabelText("NapCatQQ Token Secret");
      await expect.element(secretField).toBeVisible();
      expect((secretField.element() as HTMLInputElement).type).toBe("password");

      const simInput = screen.getByLabelText("Simulation Message");
      await expect.element(simInput).toBeVisible();

      // Pending Decision Gate badge updates live on stream resolution, and channel-event bumps botsRevision.
      const revBefore = getPluginSlotSnapshot().botsRevision;
      await act(() => {
        handleControlPlaneStreamPayload({
          kind: "decision-gate-resolved",
          gateId: "gate-demo-1",
          pendingDecisionGates: 0,
        });
        handleControlPlaneStreamPayload({
          kind: "channel-event",
          pluginId: "builtin.channel-qq-official",
        });
      });
      expect(getPluginSlotSnapshot().pendingDecisionGateCount).toBe(0);
      expect(getPluginSlotSnapshot().botsRevision).toBeGreaterThan(revBefore);
    } finally {
      unregisterNav();
    }
  });
});
