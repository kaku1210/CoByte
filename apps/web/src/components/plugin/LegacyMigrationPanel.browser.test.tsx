import "~/index.css";

import { EnvironmentId } from "@cobyte/contracts";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import {
  LegacyMigrationPanel,
  pickBestLegacySource,
  type LegacyScanPayload,
  type LegacyScanSource,
} from "./LegacyMigrationPanel";

const mockRunInvoke = vi.fn();

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => mockRunInvoke,
}));

const SAMPLE_SCAN: LegacyScanPayload = {
  targetStateDir: "C:\\Users\\test\\.cobyte\\userdata",
  hasImportReceipt: false,
  sources: [
    {
      brand: "t3-plus",
      baseDir: "C:\\Users\\test\\.t3-plus",
      userdataDir: "C:\\Users\\test\\.t3-plus\\userdata",
      exists: true,
      schemaCompatible: true,
      projectCount: 12,
      threadCount: 48,
      categories: [
        {
          category: "settings",
          available: true,
          fileCount: 3,
          totalBytes: 4096,
          detail: "settings.json",
        },
        {
          category: "keybindings",
          available: true,
          fileCount: 1,
          totalBytes: 1024,
          detail: "keybindings.json",
        },
        {
          category: "themes",
          available: false,
          fileCount: 0,
          totalBytes: 0,
          detail: "themes/",
        },
        {
          category: "stateDb",
          available: true,
          fileCount: 1,
          totalBytes: 10_000_000,
          detail: "statev2.sqlite (12 projects, 48 threads)",
        },
        {
          category: "attachments",
          available: true,
          fileCount: 5,
          totalBytes: 2_000_000,
          detail: "attachments/",
        },
        {
          category: "usageDb",
          available: true,
          fileCount: 1,
          totalBytes: 5_000_000,
          detail: "usage-estimates.sqlite",
        },
        {
          category: "secrets",
          available: true,
          fileCount: 2,
          totalBytes: 512,
          detail: "secrets/",
        },
        {
          category: "providerAuth",
          available: true,
          fileCount: 3,
          totalBytes: 2048,
          detail: "2 Antigravity accounts · 1 Codex account",
        },
        {
          category: "acpRuntime",
          available: true,
          fileCount: 3,
          totalBytes: 243_374_205,
          detail: "Antigravity ACP v1.5.17 (win32-x64)",
        },
        {
          category: "antigravitySessions",
          available: true,
          fileCount: 12,
          totalBytes: 42_000_000,
          detail: "2 Antigravity profiles (conversations + brain)",
        },
      ],
      excludedTelemetryItems: ["clerk", "anonymous-id"],
    },
  ],
};

describe("LegacyMigrationPanel one-click flow", () => {
  it("auto-scans, selects all available categories including providerAuth and acpRuntime, syncs Defender exclusions with legacy removal, and relaunches in one click", async () => {
    mockRunInvoke.mockReset();
    const relaunchApp = vi.fn().mockResolvedValue(true);
    const applyDefender = vi.fn().mockResolvedValue({
      supported: true,
      realTimeProtectionEnabled: false,
      verificationSource: "live",
      allExcluded: true,
      entries: [],
      manualCommand: null,
      promptDismissed: false,
      lastVerifiedAt: "2026-11-30T00:00:00.000Z",
    });
    const originalBridge = window.desktopBridge;
    Object.defineProperty(window, "desktopBridge", {
      configurable: true,
      writable: true,
      value: {
        relaunchApp,
        windowsDefenderExclusions: {
          apply: applyDefender,
        },
      },
    });

    try {
      mockRunInvoke.mockImplementation(
        async (req: { readonly input: { readonly method: string } }) => {
          if (req.input.method === "scan") {
            return AsyncResult.success({ result: SAMPLE_SCAN });
          }
          return AsyncResult.success({
            result: {
              sourceBrand: "t3-plus",
              targetStateDir: SAMPLE_SCAN.targetStateDir,
              restartRequired: true,
              outcomes: [
                {
                  category: "stateDb",
                  status: "staged-for-restart",
                  filesCopied: 1,
                  bytesCopied: 10_000_000,
                },
                {
                  category: "usageDb",
                  status: "staged-for-restart",
                  filesCopied: 1,
                  bytesCopied: 5_000_000,
                },
                {
                  category: "acpRuntime",
                  status: "imported",
                  filesCopied: 3,
                  bytesCopied: 243_374_205,
                },
              ],
            },
          });
        },
      );

      await using _screen = await render(
        <LegacyMigrationPanel environmentId={EnvironmentId.make("env-local")} mode="panel" />,
      );

      await expect.element(page.getByText(/Antigravity ACP v1\.5\.17/)).toBeVisible();
      const migrateBtn = page.getByRole("button", { name: /One-Click Migrate & Restart/i });
      await expect.element(migrateBtn).toBeEnabled();

      await userEvent.click(migrateBtn);

      expect(mockRunInvoke).toHaveBeenCalledWith(
        expect.objectContaining({
          input: expect.objectContaining({
            pluginId: "builtin.legacy-importer",
            method: "import",
            payload: expect.objectContaining({
              sourceBaseDir: "C:\\Users\\test\\.t3-plus",
              overwrite: true,
              deferLockedStateDb: true,
              categories: expect.arrayContaining([
                "settings",
                "keybindings",
                "stateDb",
                "attachments",
                "usageDb",
                "secrets",
                "providerAuth",
                "acpRuntime",
                "antigravitySessions",
              ]),
            }),
          }),
        }),
      );
      expect(applyDefender).toHaveBeenCalledWith({ removeLegacyExclusions: true });
      expect(relaunchApp).toHaveBeenCalledWith("legacy-t3-migration");
    } finally {
      Object.defineProperty(window, "desktopBridge", {
        configurable: true,
        writable: true,
        value: originalBridge,
      });
    }
  });

  it("prioritizes ByteDock over T3 Code Plus and T3 Code, renders ByteDock label, and supports desktop Browse Folder", async () => {
    mockRunInvoke.mockReset();
    const pickFolder = vi.fn().mockResolvedValue("D:\\Backups\\OldByteDock");
    const originalBridge = window.desktopBridge;
    Object.defineProperty(window, "desktopBridge", {
      configurable: true,
      writable: true,
      value: {
        pickFolder,
      },
    });

    const baseCategories = SAMPLE_SCAN.sources![0]!.categories;
    const t3Source: LegacyScanSource = {
      brand: "t3",
      baseDir: "C:\\Users\\test\\.t3",
      userdataDir: "C:\\Users\\test\\.t3\\userdata",
      exists: true,
      schemaCompatible: true,
      projectCount: 3,
      threadCount: 9,
      categories: baseCategories,
      excludedTelemetryItems: [],
    };
    const t3PlusSource: LegacyScanSource = SAMPLE_SCAN.sources![0]!;
    const byteDockSource: LegacyScanSource = {
      brand: "bytedock",
      baseDir: "C:\\Users\\test\\.bytedock",
      userdataDir: "C:\\Users\\test\\.bytedock\\userdata",
      exists: true,
      schemaCompatible: true,
      projectCount: 5,
      threadCount: 18,
      categories: baseCategories,
      excludedTelemetryItems: [],
    };

    // Priority check regardless of input order: bytedock > t3-plus > t3
    expect(pickBestLegacySource([t3Source, t3PlusSource, byteDockSource])?.brand).toBe("bytedock");
    expect(pickBestLegacySource([t3Source, t3PlusSource])?.brand).toBe("t3-plus");

    try {
      mockRunInvoke.mockResolvedValue(
        AsyncResult.success({
          result: {
            targetStateDir: "C:\\Users\\test\\.cobyte\\userdata",
            hasImportReceipt: false,
            sources: [byteDockSource, t3PlusSource, t3Source],
          } satisfies LegacyScanPayload,
        }),
      );

      await using _screen = await render(
        <LegacyMigrationPanel environmentId={EnvironmentId.make("env-local")} mode="panel" />,
      );

      await expect.element(page.getByText("ByteDock (~/.bytedock)")).toBeVisible();
      await expect.element(page.getByText("T3 Code Plus (~/.t3-plus)")).toBeVisible();
      await expect.element(page.getByText("T3 Code (~/.t3)")).toBeVisible();

      const browseBtn = page.getByRole("button", { name: /Browse Folder/i });
      await expect.element(browseBtn).toBeVisible();
      await userEvent.click(browseBtn);

      expect(pickFolder).toHaveBeenCalledTimes(1);
      expect(mockRunInvoke).toHaveBeenLastCalledWith(
        expect.objectContaining({
          input: expect.objectContaining({
            pluginId: "builtin.legacy-importer",
            method: "scan",
            payload: { customSourceDir: "D:\\Backups\\OldByteDock" },
          }),
        }),
      );
    } finally {
      Object.defineProperty(window, "desktopBridge", {
        configurable: true,
        writable: true,
        value: originalBridge,
      });
    }
  });
});
