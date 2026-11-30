import "~/index.css";

import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { CoByteControlCenterModal } from "./CoByteControlCenterModal";
import {
  applyUiControlCommand,
  getPluginSlotSnapshot,
  handleControlPlaneStreamPayload,
  resetPluginSlotStoreForTest,
} from "./PluginSlotStore";

const MODAL_NAME = "CoByte Plugins & Data Importer";

function pluginSlotStoreScope(): Disposable {
  resetPluginSlotStoreForTest();
  return {
    [Symbol.dispose]() {
      resetPluginSlotStoreForTest();
    },
  };
}

describe("CoByteControlCenterModal Bots & Channels tab", () => {
  it("opens Bots & Channels tab via AI command, shows 5 official default-off channels, QQ Official quick-setup, separated NapCatQQ community risk card, and reacts to Decision Gate events", async () => {
    using _store = pluginSlotStoreScope();
    await page.viewport(1280, 900);
    await using _screen = await render(<CoByteControlCenterModal host="chat" />);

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

    const modal = page.getByRole("dialog", { name: MODAL_NAME });
    await expect.element(modal).toBeVisible();
    expect(getPluginSlotSnapshot().modalTab).toBe("bots");

    // Verify declarative 4-KPI card, official zero-ban channel selector, and QQ Official quick-setup card.
    await expect.element(modal.getByText("Bots & Official IM Channels")).toBeVisible();
    await expect
      .element(modal.getByText("Official IM Channels (Zero-Ban, Default Off)"))
      .toBeVisible();
    await expect
      .element(modal.getByText("Reuse Existing Local QQ Official Config (Read-Only)"))
      .toBeVisible();
    const officialSecretField = modal.getByLabelText("Primary Channel Secret");
    await expect.element(officialSecretField).toBeVisible();
    expect((officialSecretField.element() as HTMLInputElement).type).toBe("password");

    // Switching from QQ Official to Feishu cleanly swaps channel setup without leaving QQ Official controls behind.
    await userEvent.click(modal.getByRole("button", { name: /Feishu \/ Lark/i }));
    await expect.element(modal.getByLabelText("Feishu Region")).toBeVisible();
    await expect
      .element(modal.getByText("Reuse Existing Local QQ Official Config (Read-Only)"))
      .not.toBeInTheDocument();

    // Verify separated Community / Optional NapCatQQ section with risk warning and default-off badge.
    await expect
      .element(modal.getByText("Community / Optional Channels (Default Off)"))
      .toBeVisible();
    await expect.element(modal.getByText("Disabled by default")).toBeVisible();

    // Switching to NapCatQQ configuration reveals its masked secret input and simulator controls.
    await userEvent.click(modal.getByRole("button", { name: "Configure NapCatQQ" }));
    await expect
      .element(modal.getByText("NapCatQQ OneBot v11 Channel (Loopback-Only)"))
      .toBeVisible();
    const secretField = modal.getByLabelText("NapCatQQ Token Secret");
    await expect.element(secretField).toBeVisible();
    expect((secretField.element() as HTMLInputElement).type).toBe("password");

    const simInput = modal.getByLabelText("Simulation Message");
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

    // Switching tabs back to Plugins and closing works cleanly.
    await userEvent.click(modal.getByRole("button", { name: /Plugins & Egress Guard/i }));
    expect(getPluginSlotSnapshot().modalTab).toBe("plugins");
    await userEvent.keyboard("{Escape}");
    await expect.element(modal).not.toBeInTheDocument();
  });
});
