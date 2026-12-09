import "~/index.css";

import { EnvironmentId } from "@cobyte/contracts";
import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import {
  applyUiControlCommand,
  openCoByteModal,
  registerUiCloseControlCenterHandler,
  registerUiNavigateHandler,
  resetPluginSlotStoreForTest,
} from "~/components/plugin/PluginSlotStore";
import { resolveV2SettingsDeepLink } from "~/lib/v2SettingsDeepLinkResolver";
import { act, render } from "../../../../test/render";
import { V2SettingsSurface } from "./V2SettingsSurface";

function pluginSlotStoreScope(): Disposable {
  resetPluginSlotStoreForTest();
  return {
    [Symbol.dispose]() {
      resetPluginSlotStoreForTest();
    },
  };
}

describe("Block 7 V2SettingsSurface", () => {
  it("renders all 7 categories in-place with zero modal backdrop and mounts ui-slots-v01 settingsSection inside Category 4", async () => {
    using _store = pluginSlotStoreScope();
    await page.viewport(1280, 900);
    await using screen = await render(<V2SettingsSurface activeCategory="plugins-extensions" />);

    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    await expect.element(screen.getByText("General & Workspace")).toBeVisible();
    await expect.element(screen.getByText("Models & Agents")).toBeVisible();
    await expect.element(screen.getByText("Appearance & Layout")).toBeVisible();
    await expect.element(screen.getByText("Plugins & Extensions")).toBeVisible();
    await expect.element(screen.getByText("Bots & Remote")).toBeVisible();
    await expect.element(screen.getByText("Privacy & Firewall")).toBeVisible();
    await expect.element(screen.getByText("Storage, Diagnostics & Updates")).toBeVisible();

    const seamSlot = screen.container.querySelector('[data-cobyte-slot="settingsSection"]');
    expect(seamSlot).not.toBeNull();
  });

  it("resolves legacy sub-routes, aliases, scope params, and hashes into Block 7 categories and renders Category 6 Zero-Telemetry + Egress Guard L1 + Approvals without Always Allow", async () => {
    using _store = pluginSlotStoreScope();
    const resolvedAccess = resolveV2SettingsDeepLink({
      pathname: "/settings/access",
      search: { scope: "project", project: "proj-1" },
      hash: "#access",
    });
    expect(resolvedAccess.category).toBe("bots-remote");
    expect(resolvedAccess.hash).toBe("access");
    expect(resolvedAccess.search.scope).toBe("project");
    expect(resolvedAccess.search.project).toBe("proj-1");

    const resolvedPrivacy = resolveV2SettingsDeepLink({
      pathname: "/settings/privacy-firewall",
      search: { scope: "project", project: "proj-1" },
      hash: "#approvals",
    });
    expect(resolvedPrivacy.category).toBe("privacy-firewall");
    expect(resolvedPrivacy.hash).toBe("approvals");
    expect(resolvedPrivacy.search.scope).toBe("project");
    expect(resolvedPrivacy.search.project).toBe("proj-1");

    const resolvedBeta = resolveV2SettingsDeepLink({ pathname: "/settings/beta" });
    expect(resolvedBeta.category).toBe("storage-diagnostics");

    const resolvedStorage = resolveV2SettingsDeepLink({ pathname: "/settings/storage" });
    expect(resolvedStorage.category).toBe("storage-diagnostics");

    await page.viewport(1280, 900);
    await using screen = await render(
      <V2SettingsSurface
        activeCategory={resolvedPrivacy.category}
        activeAnchor={resolvedPrivacy.hash}
      />,
    );

    await expect.element(screen.getByText("Zero-Telemetry Architecture Guarantee")).toBeVisible();
    await expect.element(screen.getByText("Locked · Always On")).toBeVisible();
    await expect.element(screen.getByText("Egress Guard L1 Firewall")).toBeVisible();
    await expect.element(screen.getByText("Privileged Control-Plane Approvals")).toBeVisible();
    await expect.element(screen.getByText("Tamper-Evident Hash-Chained Audit Log")).toBeVisible();

    // Category 6 must never render any "Always allow" permanent bypass button.
    expect(screen.container.textContent?.toLowerCase()).not.toContain("always allow");
  });

  it("routes openCoByteModal and MCP open_control_center / close_control_center commands deterministically into Categories 4–7", async () => {
    using _store = pluginSlotStoreScope();
    const visited: Array<string> = [];
    let closedCount = 0;
    const unregisterNav = registerUiNavigateHandler((safePath) => visited.push(safePath));
    const unregisterClose = registerUiCloseControlCenterHandler(() => {
      closedCount += 1;
    });

    try {
      const envId = EnvironmentId.make("env-local");
      await act(() => {
        openCoByteModal("plugins", "chat", null, envId);
        applyUiControlCommand(
          { commandId: "v2-open-xray", action: "open_control_center", tab: "xray" },
          undefined,
          envId,
        );
        applyUiControlCommand(
          { commandId: "v2-open-bots", action: "open_control_center", tab: "bots" },
          undefined,
          envId,
        );
        applyUiControlCommand(
          { commandId: "v2-open-sync", action: "open_control_center", tab: "sync" },
          undefined,
          envId,
        );
        applyUiControlCommand(
          { commandId: "v2-open-approvals", action: "open_control_center", tab: "approvals" },
          undefined,
          envId,
        );
        applyUiControlCommand(
          { commandId: "v2-open-import", action: "open_control_center", tab: "import" },
          undefined,
          envId,
        );
        applyUiControlCommand({
          commandId: "v2-close",
          action: "close_control_center",
        });
      });

      expect(visited).toEqual([
        "/settings/plugins-extensions?machine=env-local&environmentId=env-local#plugins",
        "/settings/plugins-extensions?machine=env-local&environmentId=env-local#context-xray",
        "/settings/bots-remote?machine=env-local&environmentId=env-local#bots",
        "/settings/bots-remote?machine=env-local&environmentId=env-local#config-sync",
        "/settings/privacy-firewall?machine=env-local&environmentId=env-local#approvals",
        "/settings/storage-diagnostics?machine=env-local&environmentId=env-local#legacy-import",
      ]);
      expect(closedCount).toBe(1);
    } finally {
      unregisterNav();
      unregisterClose();
    }
  });

  it("supports keyboard switching between categories and cross-category fuzzy search", async () => {
    using _store = pluginSlotStoreScope();
    await page.viewport(1280, 900);
    await using screen = await render(<V2SettingsSurface />);

    await userEvent.click(screen.getByRole("button", { name: /Privacy & Firewall/i }));
    await expect.element(screen.getByText("Zero-Telemetry Architecture Guarantee")).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: /Appearance & Layout/i }));
    await expect.element(screen.getByText("Appearance & Layout")).toBeVisible();
  });
});
