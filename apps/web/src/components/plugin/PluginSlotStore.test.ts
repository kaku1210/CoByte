import { EnvironmentId } from "@cobyte/contracts";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import type { JsonNode } from "@cobyte/plugin-ui-renderer/protocol";

import {
  applyUiControlCommand,
  clearEnvironmentPendingApprovals,
  clearUiNotification,
  getPluginSlotSnapshot,
  handleControlPlaneStreamPayload,
  isSafeInternalRoutePath,
  openCoByteModal,
  registerCoByteModalHost,
  registerUiCloseControlCenterHandler,
  registerUiNavigateHandler,
  resetPluginSlotStoreForTest,
  setPendingApprovalCount,
} from "./PluginSlotStore";

describe("PluginSlotStore real-time CoByte UI control bus", () => {
  beforeEach(() => {
    resetPluginSlotStoreForTest();
  });

  it("opens and closes Control Center modal tabs and deduplicates commandIds", () => {
    const first = applyUiControlCommand({
      commandId: "cmd-open-1",
      action: "open_control_center",
      tab: "import",
    });
    expect(first.applied).toBe(true);
    expect(getPluginSlotSnapshot().modalOpen).toBe(true);
    expect(getPluginSlotSnapshot().modalTab).toBe("import");

    const dup = applyUiControlCommand({
      commandId: "cmd-open-1",
      action: "open_control_center",
      tab: "plugins",
    });
    expect(dup.applied).toBe(false);
    expect(dup.reason).toBe("duplicate-command");
    expect(getPluginSlotSnapshot().modalTab).toBe("import");

    const closed = applyUiControlCommand({
      commandId: "cmd-close-1",
      action: "close_control_center",
    });
    expect(closed.applied).toBe(true);
    expect(getPluginSlotSnapshot().modalOpen).toBe(false);

    const openXray = applyUiControlCommand({
      commandId: "cmd-open-xray",
      action: "open_control_center",
      tab: "xray",
    });
    expect(openXray.applied).toBe(true);
    expect(getPluginSlotSnapshot().modalOpen).toBe(true);
    expect(getPluginSlotSnapshot().modalTab).toBe("xray");

    const openBots = applyUiControlCommand({
      commandId: "cmd-open-bots",
      action: "open_control_center",
      tab: "bots",
    });
    expect(openBots.applied).toBe(true);
    expect(getPluginSlotSnapshot().modalOpen).toBe(true);
    expect(getPluginSlotSnapshot().modalTab).toBe("bots");

    const beforeRev = getPluginSlotSnapshot().configRevision;
    handleControlPlaneStreamPayload({ kind: "state-updated" });
    expect(getPluginSlotSnapshot().configRevision).toBe(beforeRev + 1);

    handleControlPlaneStreamPayload({ kind: "decision-gate-created", pendingDecisionGates: 2 });
    expect(getPluginSlotSnapshot().pendingDecisionGateCount).toBe(2);
    handleControlPlaneStreamPayload({ kind: "decision-gate-resolved", pendingDecisionGates: 1 });
    expect(getPluginSlotSnapshot().pendingDecisionGateCount).toBe(1);
    const beforeBotsRev = getPluginSlotSnapshot().botsRevision;
    handleControlPlaneStreamPayload({ kind: "napcat-event", direction: "inbound" });
    expect(getPluginSlotSnapshot().botsRevision).toBe(beforeBotsRev + 1);
  });

  it("opens and closes right plugin dock panels with validated JsonNode trees", () => {
    const card: JsonNode = {
      t: "Card",
      p: { titleI18n: "Host Diagnostics" },
      c: [{ t: "Text", p: { i18n: "All systems operational" } }],
    };
    const opened = applyUiControlCommand({
      commandId: "cmd-dock-1",
      action: "open_dock_panel",
      pluginId: "builtin.egress-guard",
      node: card,
    });
    expect(opened.applied).toBe(true);
    expect(getPluginSlotSnapshot().activeDockPluginId).toBe("builtin.egress-guard");
    expect(getPluginSlotSnapshot().activeDockTree).toEqual(card);

    const invalid = applyUiControlCommand({
      commandId: "cmd-dock-bad",
      action: "open_dock_panel",
      pluginId: "builtin.egress-guard",
      node: "not-an-object",
    });
    expect(invalid.applied).toBe(false);

    const closed = applyUiControlCommand({
      commandId: "cmd-dock-close",
      action: "close_dock_panel",
    });
    expect(closed.applied).toBe(true);
    expect(getPluginSlotSnapshot().activeDockPluginId).toBeNull();
  });

  it("navigates strictly to safe internal '/' routes and rejects external/script URLs", () => {
    expect(isSafeInternalRoutePath("/settings/general")).toBe(true);
    expect(isSafeInternalRoutePath("/env-1/thread-2?tab=diff")).toBe(true);
    expect(isSafeInternalRoutePath("https://evil.example/phish")).toBe(false);
    expect(isSafeInternalRoutePath("//evil.example/phish")).toBe(false);
    expect(isSafeInternalRoutePath("javascript:alert(1)")).toBe(false);
    expect(isSafeInternalRoutePath("data:text/html,hi")).toBe(false);
    expect(isSafeInternalRoutePath("settings/general")).toBe(false);

    const visited: Array<string> = [];
    const unregister = registerUiNavigateHandler((safePath) => {
      visited.push(safePath);
    });

    const ok = applyUiControlCommand({
      commandId: "cmd-nav-1",
      action: "navigate",
      path: "/settings/general",
    });
    expect(ok.applied).toBe(true);
    expect(visited).toEqual(["/settings/general"]);

    const badHttps = applyUiControlCommand({
      commandId: "cmd-nav-2",
      action: "navigate",
      path: "https://example.com",
    });
    expect(badHttps.applied).toBe(false);
    expect(badHttps.reason).toBe("unsafe-navigation-path");

    const badJs = applyUiControlCommand({
      commandId: "cmd-nav-3",
      action: "navigate",
      path: "javascript:alert(1)",
    });
    expect(badJs.applied).toBe(false);
    expect(visited).toEqual(["/settings/general"]);

    unregister();
  });

  it("handles notification banners and real-time approval badge deltas from stream events", () => {
    handleControlPlaneStreamPayload({
      kind: "ui-command",
      command: {
        commandId: "cmd-notify-1",
        action: "notify",
        message: "CoByte settings updated",
        level: "success",
        issuedAt: "2026-11-27T00:00:00Z",
      },
    });
    expect(getPluginSlotSnapshot().activeNotification?.message).toBe("CoByte settings updated");
    expect(getPluginSlotSnapshot().activeNotification?.level).toBe("success");

    clearUiNotification();
    expect(getPluginSlotSnapshot().activeNotification).toBeNull();

    expect(getPluginSlotSnapshot().approvalsRevision).toBe(0);

    handleControlPlaneStreamPayload({ kind: "approval-created", requestId: "req-1" });
    handleControlPlaneStreamPayload({ kind: "approval-created", requestId: "req-2" });
    expect(getPluginSlotSnapshot().pendingApprovalCount).toBe(2);
    expect(getPluginSlotSnapshot().approvalsRevision).toBe(2);

    handleControlPlaneStreamPayload({ kind: "approval-resolved", requestId: "req-1" });
    expect(getPluginSlotSnapshot().pendingApprovalCount).toBe(1);
    expect(getPluginSlotSnapshot().approvalsRevision).toBe(3);

    handleControlPlaneStreamPayload({ kind: "approval-resolved", requestId: "req-2" });
    handleControlPlaneStreamPayload({ kind: "approval-resolved", requestId: "req-3" });
    expect(getPluginSlotSnapshot().pendingApprovalCount).toBe(0);
    expect(getPluginSlotSnapshot().approvalsRevision).toBe(5);
  });

  it("tracks authoritative pendingApprovals and approvalsRevision across created, resolved, and expired events", () => {
    handleControlPlaneStreamPayload({
      kind: "approval-created",
      requestId: "req-a",
      pendingApprovals: 3,
    });
    expect(getPluginSlotSnapshot().pendingApprovalCount).toBe(3);
    expect(getPluginSlotSnapshot().approvalsRevision).toBe(1);

    handleControlPlaneStreamPayload({
      kind: "approval-expired",
      requestIds: ["req-a", "req-b"],
      pendingApprovals: 1,
    });
    expect(getPluginSlotSnapshot().pendingApprovalCount).toBe(1);
    expect(getPluginSlotSnapshot().approvalsRevision).toBe(2);

    handleControlPlaneStreamPayload({
      kind: "approval-resolved",
      requestId: "req-c",
      pendingApprovals: 0,
    });
    expect(getPluginSlotSnapshot().pendingApprovalCount).toBe(0);
    expect(getPluginSlotSnapshot().approvalsRevision).toBe(3);

    // Repeating an expired event at 0 still advances approvalsRevision so open modals refresh history.
    handleControlPlaneStreamPayload({
      kind: "approval-expired",
      requestIds: ["req-late"],
      pendingApprovals: 0,
    });
    expect(getPluginSlotSnapshot().pendingApprovalCount).toBe(0);
    expect(getPluginSlotSnapshot().approvalsRevision).toBe(4);

    // Non-finite values fall back cleanly to delta math, and decimals/negatives clamp.
    handleControlPlaneStreamPayload({
      kind: "approval-created",
      requestId: "req-d",
      pendingApprovals: Number.NaN,
    });
    expect(getPluginSlotSnapshot().pendingApprovalCount).toBe(1);
    expect(getPluginSlotSnapshot().approvalsRevision).toBe(5);

    handleControlPlaneStreamPayload({
      kind: "approval-created",
      requestId: "req-e",
      pendingApprovals: 2.9,
    });
    expect(getPluginSlotSnapshot().pendingApprovalCount).toBe(2);
    expect(getPluginSlotSnapshot().approvalsRevision).toBe(6);

    handleControlPlaneStreamPayload({
      kind: "approval-expired",
      requestIds: ["req-d", "req-e"],
    });
    expect(getPluginSlotSnapshot().pendingApprovalCount).toBe(0);
    expect(getPluginSlotSnapshot().approvalsRevision).toBe(7);

    handleControlPlaneStreamPayload({
      kind: "approval-resolved",
      requestId: "req-clamp",
      pendingApprovals: -4,
    });
    expect(getPluginSlotSnapshot().pendingApprovalCount).toBe(0);
    expect(getPluginSlotSnapshot().approvalsRevision).toBe(8);
  });

  it("clears stale open state when Settings unmounts and routes subsequent AI open_control_center commands to Chat", () => {
    const unregisterChat = registerCoByteModalHost("chat");
    const unregisterSettings = registerCoByteModalHost("settings");

    // While Settings is mounted, AI commands prefer the Settings host so the modal layers above Settings.
    const openInSettings = applyUiControlCommand({
      commandId: "cmd-host-settings-1",
      action: "open_control_center",
      tab: "plugins",
    });
    expect(openInSettings.applied).toBe(true);
    expect(getPluginSlotSnapshot().modalOpen).toBe(true);
    expect(getPluginSlotSnapshot().modalHost).toBe("settings");

    // Leaving Settings without closing the modal resets modalOpen and falls back to the mounted Chat host.
    unregisterSettings();
    expect(getPluginSlotSnapshot().modalOpen).toBe(false);
    expect(getPluginSlotSnapshot().modalHost).toBe("chat");

    // After leaving Settings, AI commands must open on the live Chat host rather than stale "settings".
    const openInChat = applyUiControlCommand({
      commandId: "cmd-host-chat-1",
      action: "open_control_center",
      tab: "import",
    });
    expect(openInChat.applied).toBe(true);
    expect(getPluginSlotSnapshot().modalOpen).toBe(true);
    expect(getPluginSlotSnapshot().modalHost).toBe("chat");
    expect(getPluginSlotSnapshot().modalTab).toBe("import");

    // Re-opening from Settings, closing, and exiting Settings also leaves modalHost on Chat.
    const unregisterSettingsAgain = registerCoByteModalHost("settings");
    openCoByteModal("plugins", "settings");
    expect(getPluginSlotSnapshot().modalHost).toBe("settings");
    const closeCmd = applyUiControlCommand({
      commandId: "cmd-host-close-1",
      action: "close_control_center",
    });
    expect(closeCmd.applied).toBe(true);
    expect(getPluginSlotSnapshot().modalOpen).toBe(false);
    unregisterSettingsAgain();
    expect(getPluginSlotSnapshot().modalHost).toBe("chat");

    unregisterChat();
  });

  it("tracks pending approval counts per connected environment and targets remote open_control_center commands", () => {
    const localEnv = EnvironmentId.make("env-local");
    const remoteEnv = EnvironmentId.make("env-remote-home");

    setPendingApprovalCount(0, localEnv);
    handleControlPlaneStreamPayload(
      { kind: "approval-created", requestId: "req-remote-1", pendingApprovals: 1 },
      remoteEnv,
    );
    expect(getPluginSlotSnapshot().pendingApprovalCount).toBe(1);
    expect(getPluginSlotSnapshot().pendingApprovalCountsByEnv[remoteEnv]).toBe(1);

    handleControlPlaneStreamPayload(
      {
        kind: "ui-command",
        command: {
          commandId: "cmd-remote-open-1",
          action: "open_control_center",
          tab: "plugins",
        },
      },
      remoteEnv,
    );
    expect(getPluginSlotSnapshot().modalOpen).toBe(true);
    expect(getPluginSlotSnapshot().modalEnvironmentId).toBe(remoteEnv);

    clearEnvironmentPendingApprovals(remoteEnv);
    expect(getPluginSlotSnapshot().pendingApprovalCount).toBe(0);
    expect(getPluginSlotSnapshot().pendingApprovalCountsByEnv[remoteEnv]).toBeUndefined();
  });

  it("routes open_control_center and openCoByteModal deterministically into Block 7 Settings Categories 4–7 and invokes close handler", () => {
    const visited: Array<string> = [];
    let closeCount = 0;
    const unregisterNav = registerUiNavigateHandler((safePath) => visited.push(safePath));
    const unregisterClose = registerUiCloseControlCenterHandler(() => {
      closeCount += 1;
    });

    try {
      const envId = EnvironmentId.make("env-v2");
      openCoByteModal("plugins", "chat", null, envId);
      openCoByteModal("xray", "chat", null, envId);
      openCoByteModal("bots", "chat", null, envId);
      openCoByteModal("sync", "chat", null, envId);
      openCoByteModal("approvals", "chat", null, envId);
      openCoByteModal("import", "chat", null, envId);

      expect(visited).toEqual([
        "/settings/plugins-extensions?machine=env-v2&environmentId=env-v2#plugins",
        "/settings/plugins-extensions?machine=env-v2&environmentId=env-v2#context-xray",
        "/settings/bots-remote?machine=env-v2&environmentId=env-v2#bots",
        "/settings/bots-remote?machine=env-v2&environmentId=env-v2#config-sync",
        "/settings/privacy-firewall?machine=env-v2&environmentId=env-v2#approvals",
        "/settings/storage-diagnostics?machine=env-v2&environmentId=env-v2#legacy-import",
      ]);

      const closed = applyUiControlCommand({
        commandId: "cmd-close-v2",
        action: "close_control_center",
      });
      expect(closed.applied).toBe(true);
      expect(closeCount).toBe(1);
    } finally {
      unregisterNav();
      unregisterClose();
    }
  });
});
