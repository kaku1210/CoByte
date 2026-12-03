import "~/index.css";

import {
  EnvironmentId,
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  type ScopedThreadRef,
} from "@cobyte/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { useState, useSyncExternalStore } from "react";

import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import { act, render } from "../../../test/render";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import { ScrollArea } from "../ui/scroll-area";
import { CoByteControlCenterModal } from "./CoByteControlCenterModal";
import {
  TokenOptimizerMetricsPill,
  useTokenOptimizerObservability,
} from "./TokenOptimizerStatusBar";
import {
  applyUiControlCommand,
  getPluginSlotSnapshot,
  handleControlPlaneStreamPayload,
  openCoByteModal,
  resetPluginSlotStoreForTest,
} from "./PluginSlotStore";

const testState = vi.hoisted(() => {
  let nowMs = 1_700_000_000_000;
  const nowListeners = new Set<() => void>();
  return {
    runCommand: vi.fn(),
    readThread: vi.fn(),
    persistClientSettingsPatch: vi.fn(),
    environments: [] as Array<unknown>,
    getNowMs: () => nowMs,
    setNowMs: (next: number) => {
      nowMs = next;
      for (const listener of nowListeners) listener();
    },
    subscribeNow: (listener: () => void) => {
      nowListeners.add(listener);
      return () => {
        nowListeners.delete(listener);
      };
    },
  };
});

const testPrimaryEnvironmentIdAtom = vi.hoisted(() => ({
  atom: null as Atom.Writable<EnvironmentId | null, EnvironmentId | null> | null,
}));

vi.mock("../../state/primaryEnvironment", () => {
  const atom = Atom.make<EnvironmentId | null>(null);
  testPrimaryEnvironmentIdAtom.atom = atom;
  return {
    primaryEnvironmentIdAtom: atom,
  };
});

vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({ environments: testState.environments }),
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => testState.runCommand,
}));

vi.mock(import("../../state/threads"), async (original) => ({
  ...(await original()),
  useEnvironmentThread: testState.readThread,
}));

vi.mock("../../hooks/useSettings", () => ({
  persistClientSettingsPatch: (patch: Record<string, unknown>) =>
    testState.persistClientSettingsPatch(patch),
}));

vi.mock("~/hooks/useNowSecond", () => ({
  useNowSecond: () =>
    useSyncExternalStore(testState.subscribeNow, testState.getNowMs, testState.getNowMs),
}));

const MODAL_NAME = "CoByte Plugins & Data Importer";

function pluginSlotStoreScope(): Disposable {
  resetPluginSlotStoreForTest();
  testState.runCommand.mockReset();
  testState.readThread.mockReset().mockReturnValue({ data: Option.none() });
  testState.persistClientSettingsPatch.mockReset();
  testState.setNowMs(1_700_000_000_000);
  if (testPrimaryEnvironmentIdAtom.atom) {
    appAtomRegistry.set(testPrimaryEnvironmentIdAtom.atom, null);
  }
  return {
    [Symbol.dispose]() {
      resetPluginSlotStoreForTest();
      testState.runCommand.mockReset();
      testState.persistClientSettingsPatch.mockReset();
      testState.setNowMs(1_700_000_000_000);
      if (testPrimaryEnvironmentIdAtom.atom) {
        appAtomRegistry.set(testPrimaryEnvironmentIdAtom.atom, null);
      }
    },
  };
}

function SettingsAndChatHarness({
  initialShowSettings = true,
  onOuterSettingsOpenChange,
}: {
  readonly initialShowSettings?: boolean;
  readonly onOuterSettingsOpenChange?: (open: boolean) => void;
}) {
  const [showSettings, setShowSettings] = useState(initialShowSettings);
  return (
    <div data-testid="app-shell">
      <div data-testid="chat-entry">
        <button type="button" onClick={() => openCoByteModal("plugins", "chat")}>
          Open from Chat
        </button>
        <CoByteControlCenterModal host="chat" />
      </div>

      {showSettings ? (
        <Dialog
          open
          onOpenChange={(nextOpen) => {
            onOuterSettingsOpenChange?.(nextOpen);
            if (!nextOpen) setShowSettings(false);
          }}
        >
          <DialogPopup aria-label="Settings">
            <DialogTitle>Settings</DialogTitle>
            <div style={{ display: "flex", width: "900px", height: "500px" }}>
              <nav
                data-testid="settings-sidebar"
                style={{
                  width: "240px",
                  flexShrink: 0,
                  overflow: "hidden",
                }}
              >
                <ScrollArea
                  hideScrollbars
                  scrollFade
                  scrollFadePadding={false}
                  style={{ height: "100%" }}
                >
                  <button type="button" onClick={() => openCoByteModal("plugins", "settings")}>
                    Plugins &amp; Guard
                  </button>
                  <button type="button" onClick={() => openCoByteModal("import", "settings")}>
                    Import Data to CoByte
                  </button>
                  <CoByteControlCenterModal host="settings" />
                </ScrollArea>
              </nav>
              <main data-testid="settings-general" style={{ flex: 1 }}>
                <button type="button" onClick={() => setShowSettings(false)}>
                  Exit Settings
                </button>
              </main>
            </div>
          </DialogPopup>
        </Dialog>
      ) : null}
    </div>
  );
}

describe("CoByteControlCenterModal", () => {
  it("opens the remote thread metrics and refreshes its observer with the locally installed plugin", async () => {
    using _scope = pluginSlotStoreScope();
    const local = EnvironmentId.make("local");
    const remote = EnvironmentId.make("remote");
    const threadRef = { environmentId: remote, threadId: ThreadId.make("shared-id") };
    appAtomRegistry.set(testPrimaryEnvironmentIdAtom.atom!, local);
    const projection = makeThreadProjectionFixture();
    const remoteProjection = {
      ...projection,
      thread: { ...projection.thread, id: threadRef.threadId },
      providerTurns: [
        {
          id: ProviderTurnId.make("remote-turn"),
          providerThreadId: ProviderThreadId.make("provider-thread"),
          nodeId: NodeId.make("node"),
          runAttemptId: null,
          nativeTurnRef: null,
          ordinal: 1,
          status: "completed" as const,
          startedAt: DateTime.makeUnsafe(0),
          completedAt: DateTime.makeUnsafe(2000),
          turnTokenUsage: {
            usageScope: "main_agent" as const,
            usageStatus: "complete" as const,
            hasSubagents: false,
            inputTokens: 100,
            cachedInputTokens: 70,
            outputTokens: 50,
          },
        },
      ],
    };
    testState.readThread.mockImplementation((environmentId, threadId) => ({
      data: Option.some(
        environmentId === remote && threadId === threadRef.threadId ? remoteProjection : projection,
      ),
    }));
    const summaryRequests: EnvironmentId[] = [];
    testState.runCommand.mockImplementation(({ environmentId, input }) => {
      if (input.method === "threadSummary") {
        summaryRequests.push(environmentId);
      }
      const result =
        input.method === "getState" && environmentId === local
          ? { plugins: [{ id: "official.context-xray", trust: "builtin", status: "active" }] }
          : {};
      return Promise.resolve(AsyncResult.success({ revision: 1, result }));
    });
    function Metrics({ thread }: { thread: ScopedThreadRef }) {
      const { config, summary } = useTokenOptimizerObservability(thread);
      return <TokenOptimizerMetricsPill threadRef={thread} config={config} summary={summary} />;
    }
    await using _screen = await render(
      <AppAtomRegistryProvider>
        <Metrics thread={threadRef} />
        <CoByteControlCenterModal host="chat" />
      </AppAtomRegistryProvider>,
    );
    const pill = page.getByRole("button", { name: "Open Context X-Ray performance breakdown" });
    await expect.element(pill.getByText("25.0 tok/s", { exact: true })).toBeVisible();
    await userEvent.click(pill);
    const modal = page.getByRole("dialog", { name: MODAL_NAME });
    await expect.element(modal.getByText("70%", { exact: true }).first()).toBeVisible();
    expect(summaryRequests).toEqual([remote]);
    await userEvent.click(modal.getByRole("button", { name: "Refresh X-Ray" }));
    await expect.poll(() => [...summaryRequests]).toEqual([remote, remote]);
  });

  it("keeps an installed but unverified X-Ray out of the install flow", async () => {
    using _scope = pluginSlotStoreScope();
    appAtomRegistry.set(testPrimaryEnvironmentIdAtom.atom!, EnvironmentId.make("local"));
    testState.runCommand.mockImplementation(({ input }) =>
      Promise.resolve(
        AsyncResult.success({
          revision: 1,
          result:
            input.method === "getState"
              ? {
                  plugins: [
                    { id: "official.context-xray", trust: "community", status: "disabled" },
                  ],
                }
              : { signatureVerified: false, entries: [] },
        }),
      ),
    );
    openCoByteModal("xray", "chat");
    await using _screen = await render(
      <AppAtomRegistryProvider>
        <CoByteControlCenterModal host="chat" />
      </AppAtomRegistryProvider>,
    );
    await expect
      .element(page.getByText("Context X-Ray is installed but unavailable.", { exact: false }))
      .toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Install Context X-Ray" }))
      .not.toBeInTheDocument();
  });

  it("installs a missing Bot transport and uses the refreshed configuration revision to enable its channel", async () => {
    using _scope = pluginSlotStoreScope();
    appAtomRegistry.set(testPrimaryEnvironmentIdAtom.atom!, EnvironmentId.make("env-bot-setup"));
    const channel = "builtin.channel-telegram";
    const transport = "official.transport-telegram";
    const calls: Array<{ method: string; payload: unknown }> = [];
    let installed = false;
    let enabled = false;
    testState.runCommand.mockImplementation(({ input }) => {
      const { pluginId, method, payload } = input;
      let result: unknown = {};
      if (pluginId === "builtin.control-plane") {
        calls.push({ method, payload });
        if (method === "installCatalogPlugin") installed = true;
        if (method === "setEnabled") enabled = true;
        if (method === "getState") {
          const plugin = {
            version: "1.0.0",
            revision: 1,
            execution: "trusted-worker",
            trust: "builtin",
            bundled: false,
          };
          result = {
            mtimeMs: installed ? 200 : 100,
            activeRevision: 1,
            approvals: [],
            plugins: [
              {
                ...plugin,
                id: channel,
                name: "Telegram",
                status: enabled ? "active" : "disabled",
                enabled,
                transportPluginId: transport,
              },
              ...(installed
                ? [
                    {
                      ...plugin,
                      id: transport,
                      name: "Telegram Transport",
                      status: "active",
                      enabled: true,
                    },
                  ]
                : []),
            ],
          };
        } else if (method === "getRegistryCatalog") {
          result = { entries: [], hostPlatform: "win32-x64", signatureVerified: true };
        }
      }
      return Promise.resolve(AsyncResult.success({ revision: 1, result }));
    });
    await using _screen = await render(
      <AppAtomRegistryProvider>
        <SettingsAndChatHarness initialShowSettings={false} />
      </AppAtomRegistryProvider>,
    );
    await userEvent.click(page.getByRole("button", { name: "Open from Chat" }));
    const install = page.getByRole("button", { name: "Install and enable", exact: true });
    await expect.element(install).toBeVisible();
    const start = calls.length;
    await userEvent.click(install);
    await vi.waitFor(() =>
      expect(calls.slice(start, start + 3)).toEqual([
        { method: "installCatalogPlugin", payload: { pluginId: transport } },
        { method: "getState", payload: {} },
        {
          method: "setEnabled",
          payload: { pluginId: channel, enabled: true, expectedMtimeMs: 200 },
        },
      ]),
    );
  });

  it("portals out of the masked Settings sidebar ScrollArea and closes without dismissing Settings", async () => {
    using _store = pluginSlotStoreScope();
    await page.viewport(1280, 900);
    const onOuterSettingsOpenChange = vi.fn();
    await using _screen = await render(
      <SettingsAndChatHarness onOuterSettingsOpenChange={onOuterSettingsOpenChange} />,
    );

    const sidebar = page.getByTestId("settings-sidebar");
    await expect.element(sidebar).toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "Plugins & Guard" }));

    const modal = page.getByRole("dialog", { name: MODAL_NAME });
    await expect.element(modal).toBeVisible();

    const modalEl = modal.element() as HTMLElement;
    const sidebarEl = sidebar.element() as HTMLElement;
    expect(modalEl.dataset.cobyteModalHost).toBe("settings");
    // Must render via DialogPortal outside the 240px scrollFade sidebar so mask-image cannot clip it.
    expect(sidebarEl.contains(modalEl)).toBe(false);
    const modalRect = modalEl.getBoundingClientRect();
    const sidebarRect = sidebarEl.getBoundingClientRect();
    expect(modalRect.width).toBeGreaterThan(500);
    expect(modalRect.right).toBeGreaterThan(sidebarRect.right);

    // Switching tabs inside the modal works while nested above Settings.
    await userEvent.click(modal.getByRole("button", { name: /Import into CoByte/i }));
    expect(getPluginSlotSnapshot().modalTab).toBe("import");

    // Closing via Escape closes only the CoByte Control Center, leaving outer Settings intact.
    await userEvent.keyboard("{Escape}");
    await expect.element(modal).not.toBeInTheDocument();
    expect(getPluginSlotSnapshot().modalOpen).toBe(false);
    expect(onOuterSettingsOpenChange).not.toHaveBeenCalled();
    await expect.element(sidebar).toBeVisible();

    // Re-open and close via the built-in DialogPopup Close button.
    await userEvent.click(page.getByRole("button", { name: "Import Data to CoByte" }));
    await expect.element(modal).toBeVisible();
    await userEvent.click(modal.getByRole("button", { name: "Close" }));
    await expect.element(modal).not.toBeInTheDocument();
    expect(getPluginSlotSnapshot().modalOpen).toBe(false);
    expect(onOuterSettingsOpenChange).not.toHaveBeenCalled();
  });

  it("opens and closes cleanly from the Chat entry", async () => {
    using _store = pluginSlotStoreScope();
    await page.viewport(1280, 900);
    await using _screen = await render(<SettingsAndChatHarness initialShowSettings={false} />);

    await userEvent.click(page.getByRole("button", { name: "Open from Chat" }));

    const modal = page.getByRole("dialog", { name: MODAL_NAME });
    await expect.element(modal).toBeVisible();
    expect((modal.element() as HTMLElement).dataset.cobyteModalHost).toBe("chat");

    await userEvent.click(modal.getByRole("button", { name: "Close" }));
    await expect.element(modal).not.toBeInTheDocument();
    expect(getPluginSlotSnapshot().modalOpen).toBe(false);
  });

  it("resets stale Settings host state on exit so AI open_control_center opens in Chat", async () => {
    using _store = pluginSlotStoreScope();
    await page.viewport(1280, 900);
    await using screen = await render(<SettingsAndChatHarness />);

    // Open from Settings, close, then exit Settings.
    await userEvent.click(page.getByRole("button", { name: "Plugins & Guard" }));
    const modal = page.getByRole("dialog", { name: MODAL_NAME });
    await expect.element(modal).toBeVisible();
    expect((modal.element() as HTMLElement).dataset.cobyteModalHost).toBe("settings");

    await userEvent.click(modal.getByRole("button", { name: "Close" }));
    await expect.element(modal).not.toBeInTheDocument();
    await userEvent.click(page.getByRole("button", { name: "Exit Settings" }));
    await expect.element(page.getByTestId("settings-sidebar")).not.toBeInTheDocument();

    expect(getPluginSlotSnapshot().modalOpen).toBe(false);
    expect(getPluginSlotSnapshot().modalHost).toBe("chat");

    // AI control-plane command must now target the mounted Chat host and open visibly.
    await act(() => {
      const result = applyUiControlCommand({
        commandId: "ai-open-after-settings-exit",
        action: "open_control_center",
        tab: "import",
      });
      expect(result.applied).toBe(true);
    });

    await expect.element(modal).toBeVisible();
    expect((modal.element() as HTMLElement).dataset.cobyteModalHost).toBe("chat");
    expect(getPluginSlotSnapshot().modalTab).toBe("import");

    await userEvent.keyboard("{Escape}");
    await expect.element(modal).not.toBeInTheDocument();

    // Unmounting Settings while the control center is still open must clear modalOpen and fall back to Chat.
    await screen.rerender(<SettingsAndChatHarness key="reopen-settings" initialShowSettings />);
    await userEvent.click(page.getByRole("button", { name: "Plugins & Guard" }));
    await expect.element(modal).toBeVisible();
    expect((modal.element() as HTMLElement).dataset.cobyteModalHost).toBe("settings");

    await screen.rerender(
      <SettingsAndChatHarness key="unmount-settings" initialShowSettings={false} />,
    );
    await expect.element(modal).not.toBeInTheDocument();
    expect(getPluginSlotSnapshot().modalOpen).toBe(false);
    expect(getPluginSlotSnapshot().modalHost).toBe("chat");

    await act(() => {
      const result = applyUiControlCommand({
        commandId: "ai-open-after-forced-settings-unmount",
        action: "open_control_center",
        tab: "plugins",
      });
      expect(result.applied).toBe(true);
    });

    await expect.element(modal).toBeVisible();
    expect((modal.element() as HTMLElement).dataset.cobyteModalHost).toBe("chat");
  });

  it("auto-refreshes approvals on stream events, renders TTL countdowns, disables locally expired actions, and separates expired/resolved history", async () => {
    using _store = pluginSlotStoreScope();
    await page.viewport(1280, 900);

    const BASE_NOW_MS = 1_700_000_000_000;
    testState.setNowMs(BASE_NOW_MS);
    if (testPrimaryEnvironmentIdAtom.atom) {
      appAtomRegistry.set(testPrimaryEnvironmentIdAtom.atom, EnvironmentId.make("env-approvals"));
    }

    let serverApprovals: Array<Record<string, unknown>> = [
      {
        requestId: "req-approved-old",
        kind: "plugin-config-patch",
        pluginId: "builtin.egress-guard",
        riskLevel: "high",
        reasons: ["firewall-mode-change"],
        summary: "Earlier approved firewall update",
        diffPreview: { before: { mode: "audit-only" }, after: { mode: "strict" } },
        status: "approved",
        createdAt: "2023-11-14T22:00:00.000Z",
        createdAtMs: BASE_NOW_MS - 800_000,
        expiresAt: "2023-11-14T22:10:00.000Z",
        expiresAtMs: BASE_NOW_MS - 200_000,
        resolvedAt: "2023-11-14T22:01:00.000Z",
        resolvedBy: "desktop-user",
      },
    ];

    testState.runCommand.mockImplementation(
      async (call: {
        readonly input?: { readonly pluginId?: string; readonly method?: string };
      }) => {
        if (call.input?.pluginId === "builtin.control-plane" && call.input?.method === "getState") {
          return AsyncResult.success({
            revision: 3,
            result: {
              activeRevision: 3,
              mtimeMs: 1234,
              plugins: [],
              approvals: serverApprovals,
            },
          });
        }
        return AsyncResult.success({
          revision: 3,
          result: { policy: { mode: "audit-only" }, blockedCount: 0, allowedCount: 0 },
        });
      },
    );

    openCoByteModal("plugins", "chat");
    await using _screen = await render(
      <AppAtomRegistryProvider>
        <CoByteControlCenterModal host="chat" />
      </AppAtomRegistryProvider>,
    );

    const modal = page.getByRole("dialog", { name: MODAL_NAME });
    await expect.element(modal).toBeVisible();
    await expect.element(modal.getByText("Earlier approved firewall update")).toBeVisible();
    await expect.element(modal.getByText("Recent Expired & Resolved Approvals")).toBeVisible();

    // Emit approval-created while modal is already open -> modal auto-refreshes via approvalsRevision.
    serverApprovals = [
      {
        requestId: "req-live-pending",
        kind: "plugin-config-patch",
        pluginId: "builtin.egress-guard",
        riskLevel: "high",
        reasons: ["firewall-relaxation"],
        summary: "Allow api.example.com egress",
        diffPreview: { before: { allowedHosts: [] }, after: { allowedHosts: ["api.example.com"] } },
        status: "pending",
        createdAt: "2023-11-14T22:13:20.000Z",
        createdAtMs: BASE_NOW_MS,
        expiresAt: "2023-11-14T22:23:20.000Z",
        expiresAtMs: BASE_NOW_MS + 10 * 60_000,
      },
      ...serverApprovals,
    ];
    await act(() => {
      handleControlPlaneStreamPayload({
        kind: "approval-created",
        requestId: "req-live-pending",
        pendingApprovals: 1,
      });
    });

    await expect.element(modal.getByText("Allow api.example.com egress")).toBeVisible();
    await expect.element(modal.getByText("10:00")).toBeVisible();
    const approveBtn = modal.getByRole("button", { name: "Approve & Apply" });
    const rejectBtn = modal.getByRole("button", { name: "Reject" });
    await expect.element(approveBtn).toBeEnabled();
    await expect.element(rejectBtn).toBeEnabled();

    // Advance wall-clock hook to < 60s remaining -> warning color and mm:ss format.
    await act(() => {
      testState.setNowMs(BASE_NOW_MS + 9 * 60_000 + 15_000);
    });
    const countdown = modal.getByText("00:45");
    await expect.element(countdown).toBeVisible();
    expect((countdown.element() as HTMLElement).className).toContain("text-warning");

    // Advance wall-clock hook past expiresAtMs -> shows "Expired" and disables Approve/Reject immediately.
    await act(() => {
      testState.setNowMs(BASE_NOW_MS + 10 * 60_000 + 1_000);
    });
    await expect.element(modal.getByText("Expired", { exact: true })).toBeVisible();
    await expect.element(approveBtn).toBeDisabled();
    await expect.element(rejectBtn).toBeDisabled();

    // Server emits approval-expired -> modal refreshes and moves record into Expired / Resolved section with note.
    serverApprovals = [
      {
        ...serverApprovals[0],
        status: "expired",
        resolvedAt: "2023-11-14T22:23:21.000Z",
        resolutionNote: "Expired before human review.",
      },
      serverApprovals[1]!,
    ];
    await act(() => {
      handleControlPlaneStreamPayload({
        kind: "approval-expired",
        requestIds: ["req-live-pending"],
        pendingApprovals: 0,
      });
    });

    await expect.element(modal.getByText("Expired before human review.")).toBeVisible();
    expect(getPluginSlotSnapshot().pendingApprovalCount).toBe(0);
  });

  it("renders bundled, installed, and registry sections, triggers revertBundled and uninstallPlugin with deleteData, and shows restart banner", async () => {
    using _scope = pluginSlotStoreScope();
    const envId = EnvironmentId.make("env-plugins-wave2");
    appAtomRegistry.set(testPrimaryEnvironmentIdAtom.atom!, envId);

    const invokedCalls: Array<{ readonly method: string; readonly payload: unknown }> = [];
    const catalogEntries = (
      [
        ["official.provider-cursor", "Cursor provider", "win32-x64"],
        ["official.provider-fx", "fx provider", "noarch"],
        ["official.provider-grok", "Grok provider", "noarch"],
        ["official.provider-kiro", "Kiro provider", "noarch"],
        ["official.provider-muse", "Muse provider", "noarch"],
        ["official.provider-opencode", "OpenCode provider", "noarch"],
        ["official.provider-pi", "Pi provider", "noarch"],
        ["official.speech-native", "Local Speech", "win32-x64"],
        ["builtin.legacy-importer", "Legacy Importer", "noarch"],
        ["official.context-xray", "Context X-Ray", "noarch"],
      ] as const
    ).map(([id, name, platformLabel]) => ({
      id,
      name,
      platformLabel,
      version: "1.0.0",
      minApiVersion: "1.0.0",
      signatureVerified: true,
      compatible: true,
      installed: false,
      updateAvailable: false,
    }));

    testState.runCommand.mockImplementation(
      (arg?: {
        readonly input?: {
          readonly pluginId?: string;
          readonly method?: string;
          readonly payload?: unknown;
        };
      }) => {
        const pluginId = arg?.input?.pluginId;
        const method = arg?.input?.method;
        if (pluginId === "builtin.control-plane" && method) {
          invokedCalls.push({ method, payload: arg?.input?.payload });
        }
        if (pluginId === "builtin.control-plane" && method === "getState") {
          return Promise.resolve(
            AsyncResult.success({
              revision: 4,
              result: {
                activeRevision: 4,
                mtimeMs: 1_700_000_000_000,
                restartRequiredPlugins: ["official.preview"],
                plugins: [
                  {
                    id: "official.scm-github",
                    name: "GitHub Integration",
                    version: "1.1.0",
                    bundledVersion: "1.0.0",
                    revision: 4,
                    execution: "trusted-worker",
                    trust: "builtin",
                    status: "active",
                    enabled: true,
                    bundled: true,
                    overridden: true,
                    runtimeKind: "pure-js",
                  },
                  {
                    id: "community.cursor-provider",
                    name: "Cursor Provider Plugin",
                    version: "2.0.0",
                    revision: 4,
                    execution: "trusted-worker",
                    trust: "community",
                    status: "active",
                    enabled: true,
                    bundled: false,
                    runtimeKind: "child-process-native",
                    diskSizeBytes: 204_800,
                  },
                ],
                approvals: [],
              },
            }),
          );
        }
        if (pluginId === "builtin.control-plane" && method === "getRegistryCatalog") {
          return Promise.resolve(
            AsyncResult.success({
              revision: 4,
              result: {
                hostPlatform: "win32-x64",
                signatureVerified: true,
                entries: catalogEntries,
              },
            }),
          );
        }
        if (pluginId === "builtin.egress-guard" && method === "status") {
          return Promise.resolve(
            AsyncResult.success({
              revision: 4,
              result: { policy: { mode: "enforce" }, blockedCount: 0, allowedCount: 1 },
            }),
          );
        }
        return Promise.resolve(AsyncResult.success({ revision: 4, result: { ok: true } }));
      },
    );

    await using _screen = await render(
      <AppAtomRegistryProvider>
        <SettingsAndChatHarness initialShowSettings={false} />
      </AppAtomRegistryProvider>,
    );

    await userEvent.click(page.getByRole("button", { name: "Open from Chat" }));
    const modal = page.getByRole("dialog", { name: MODAL_NAME });
    await expect.element(modal).toBeVisible();

    await expect
      .element(modal.getByText("Restart required to finish plugin changes"))
      .toBeVisible();
    await expect.element(modal.getByText("Bundled · Default On")).toBeVisible();
    await expect.element(modal.getByText("Installed On-Demand")).toBeVisible();
    await expect.element(modal.getByText("Registry Catalog")).toBeVisible();
    await expect.element(modal.getByText("Ed25519 verified")).toBeVisible();

    for (const entry of catalogEntries) {
      const item = modal.getByText(entry.name, { exact: true }).last();
      await expect.element(item).toBeVisible();
      const row = page.elementLocator(item.element().closest("[data-cobyte-catalog-item]")!);
      await userEvent.click(row.getByRole("button", { name: "Install", exact: true }));
      expect(invokedCalls).toContainEqual({
        method: "installCatalogPlugin",
        payload: { pluginId: entry.id },
      });
    }

    await userEvent.click(modal.getByRole("button", { name: "Revert to bundled" }));
    expect(
      invokedCalls.some(
        (c) =>
          c.method === "revertBundled" &&
          (c.payload as { pluginId?: string })?.pluginId === "official.scm-github",
      ),
    ).toBe(true);

    await userEvent.click(modal.getByRole("button", { name: "Uninstall" }));
    await userEvent.click(modal.getByLabelText("Also delete plugin data"));
    await userEvent.click(modal.getByRole("button", { name: "Confirm Uninstall" }));
    expect(
      invokedCalls.some(
        (c) =>
          c.method === "uninstallPlugin" &&
          (c.payload as { pluginId?: string; deleteData?: boolean })?.pluginId ===
            "community.cursor-provider" &&
          (c.payload as { deleteData?: boolean })?.deleteData === true,
      ),
    ).toBe(true);

    await userEvent.click(modal.getByRole("button", { name: "Context X-Ray", exact: true }));
    await userEvent.click(modal.getByRole("button", { name: "Install Context X-Ray" }));
    expect(invokedCalls).toContainEqual({
      method: "installCatalogPlugin",
      payload: { pluginId: "official.context-xray" },
    });
  });

  it("clears the active remote thread ref on chat unmount so standalone Settings X-Ray does not query the departed environment", async () => {
    using _scope = pluginSlotStoreScope();
    const local = EnvironmentId.make("local");
    const remote = EnvironmentId.make("remote");
    const remoteRef = { environmentId: remote, threadId: ThreadId.make("departed-remote") };
    appAtomRegistry.set(testPrimaryEnvironmentIdAtom.atom!, local);

    const summaryRequests: Array<EnvironmentId> = [];
    testState.runCommand.mockImplementation(({ environmentId, input }) => {
      if (input.method === "threadSummary") {
        summaryRequests.push(environmentId);
      }
      const result =
        input.method === "getState" && environmentId === local
          ? { plugins: [{ id: "official.context-xray", trust: "builtin", status: "active" }] }
          : {};
      return Promise.resolve(AsyncResult.success({ revision: 1, result }));
    });

    function ChatStatusProbe({ thread }: { readonly thread: ScopedThreadRef }) {
      const { config, summary } = useTokenOptimizerObservability(thread);
      return <TokenOptimizerMetricsPill threadRef={thread} config={config} summary={summary} />;
    }

    function Harness({ showChat }: { readonly showChat: boolean }) {
      return (
        <AppAtomRegistryProvider>
          {showChat ? <ChatStatusProbe thread={remoteRef} /> : null}
          <CoByteControlCenterModal host="settings" />
        </AppAtomRegistryProvider>
      );
    }

    await using screen = await render(<Harness showChat />);
    expect(getPluginSlotSnapshot().activeThread).toEqual(remoteRef);

    // Leaving the remote chat unmounts its status bar and must release the global activeThread ref.
    await screen.rerender(<Harness showChat={false} />);
    expect(getPluginSlotSnapshot().activeThread).toBeNull();

    await act(() => {
      openCoByteModal("xray", "settings");
    });
    const modal = page.getByRole("dialog", { name: MODAL_NAME });
    await expect.element(modal).toBeVisible();
    await expect
      .element(modal.getByText("Open a chat thread to inspect per-turn latency and token usage."))
      .toBeVisible();
    expect(summaryRequests).toEqual([]);
  });

  it("keys control-plane inventory and catalog by environment and discards stale refreshes across environment switches", async () => {
    using _scope = pluginSlotStoreScope();
    const envA = EnvironmentId.make("env-a");
    const envB = EnvironmentId.make("env-b");
    appAtomRegistry.set(testPrimaryEnvironmentIdAtom.atom!, envA);

    let resolveEnvACatalog!: (value: unknown) => void;
    let resolveEnvBState!: (value: unknown) => void;
    let resolveEnvBCatalog!: (value: unknown) => void;
    let envACatalogCalls = 0;

    testState.runCommand.mockImplementation(({ environmentId, input }) => {
      if (environmentId === envA && input.method === "getState") {
        return Promise.resolve(AsyncResult.success({ revision: 1, result: { plugins: [] } }));
      }
      if (environmentId === envA && input.method === "getRegistryCatalog") {
        envACatalogCalls += 1;
        if (envACatalogCalls === 1) {
          return Promise.resolve(
            AsyncResult.success({
              revision: 1,
              result: {
                signatureVerified: true,
                entries: [
                  {
                    id: "official.context-xray",
                    name: "Context X-Ray",
                    version: "1.0.0",
                    signatureVerified: true,
                    compatible: true,
                    installed: false,
                    updateAvailable: false,
                  },
                ],
              },
            }),
          );
        }
        return new Promise((resolve) => {
          resolveEnvACatalog = resolve;
        });
      }
      if (environmentId === envB && input.method === "getState") {
        return new Promise((resolve) => {
          resolveEnvBState = resolve;
        });
      }
      if (environmentId === envB && input.method === "getRegistryCatalog") {
        return new Promise((resolve) => {
          resolveEnvBCatalog = resolve;
        });
      }
      return Promise.resolve(AsyncResult.success({ revision: 1, result: {} }));
    });

    await using _screen = await render(
      <AppAtomRegistryProvider>
        <CoByteControlCenterModal host="chat" />
      </AppAtomRegistryProvider>,
    );

    await act(() => {
      openCoByteModal("xray", "chat");
    });
    const modal = page.getByRole("dialog", { name: MODAL_NAME });
    await expect
      .element(modal.getByRole("button", { name: "Install Context X-Ray" }))
      .toBeVisible();

    // Start an action-triggered refresh on envA (Refresh button), then switch primary env to envB before envA resolves.
    await userEvent.click(modal.getByRole("button", { name: "Plugins & Egress Guard" }));
    await userEvent.click(modal.getByRole("button", { name: "Refresh Registry" }));
    await expect.poll(() => envACatalogCalls).toBe(2);

    await act(() => {
      appAtomRegistry.set(testPrimaryEnvironmentIdAtom.atom!, envB);
    });
    await userEvent.click(modal.getByRole("button", { name: "Context X-Ray", exact: true }));

    // While envB is still loading, envA's install button must NOT appear.
    await expect.element(modal.getByText("Loading…")).toBeVisible();
    await expect
      .element(modal.getByRole("button", { name: "Install Context X-Ray" }))
      .not.toBeInTheDocument();

    // Late envA catalog response must be discarded and must not resurrect envA's install button on envB.
    resolveEnvACatalog(
      AsyncResult.success({
        revision: 2,
        result: {
          signatureVerified: true,
          entries: [
            {
              id: "official.context-xray",
              name: "Context X-Ray",
              version: "1.0.0",
              signatureVerified: true,
              compatible: true,
              installed: false,
              updateAvailable: false,
            },
          ],
        },
      }),
    );
    await expect.element(modal.getByText("Loading…")).toBeVisible();

    // Resolve envB with no compatible release; UI must settle on envB's actual empty state.
    resolveEnvBState(AsyncResult.success({ revision: 5, result: { plugins: [] } }));
    await expect.poll(() => typeof resolveEnvBCatalog).toBe("function");
    resolveEnvBCatalog(
      AsyncResult.success({ revision: 5, result: { signatureVerified: false, entries: [] } }),
    );
    await expect
      .element(modal.getByText("No verified compatible release of Context X-Ray is available."))
      .toBeVisible();
  });

  it("displays and resolves pending approval cards for a connected remote environment", async () => {
    resetPluginSlotStoreForTest();
    testState.runCommand.mockReset();
    const localEnv = EnvironmentId.make("env-local-laptop");
    const remoteEnv = EnvironmentId.make("env-remote-home");
    appAtomRegistry.set(testPrimaryEnvironmentIdAtom.atom!, localEnv);
    testState.environments = [
      {
        environmentId: localEnv,
        label: "Work Laptop",
        connection: { phase: "connected" },
        entry: {
          target: {
            _tag: "PrimaryConnectionTarget",
            environmentId: localEnv,
            label: "Work Laptop",
            httpBaseUrl: "http://127.0.0.1:3773",
            wsBaseUrl: "ws://127.0.0.1:3773",
          },
        },
        descriptor: {
          environmentId: localEnv,
          label: "Work Laptop",
          platform: { os: "windows", arch: "x64" },
          transport: { kind: "local" },
        },
        source: "local-desktop",
      },
      {
        environmentId: remoteEnv,
        label: "Home PC",
        connection: { phase: "connected" },
        entry: {
          target: {
            _tag: "BearerConnectionTarget",
            environmentId: remoteEnv,
            label: "Home PC",
            connectionId: "conn-remote-home",
          },
        },
        descriptor: {
          environmentId: remoteEnv,
          label: "Home PC",
          platform: { os: "windows", arch: "x64" },
          transport: { kind: "remote" },
        },
        source: "remote",
      },
    ];

    const resolvedCalls: Array<{
      readonly environmentId: EnvironmentId;
      readonly requestId: string;
    }> = [];
    testState.runCommand.mockImplementation(
      ({
        environmentId,
        input,
      }: {
        readonly environmentId: EnvironmentId;
        readonly input: {
          readonly pluginId?: string;
          readonly method?: string;
          readonly payload?: Record<string, unknown>;
        };
      }) => {
        if (input.pluginId === "builtin.control-plane" && input.method === "getState") {
          if (environmentId === remoteEnv) {
            return Promise.resolve(
              AsyncResult.success({
                revision: 4,
                result: {
                  activeRevision: 4,
                  plugins: [],
                  approvals: [
                    {
                      requestId: "req-remote-shell-1",
                      kind: "system-action",
                      pluginId: "host.system:quick_local_update",
                      riskLevel: "high",
                      reasons: ["modifies-desktop-update-settings"],
                      summary: "Update Quick Local Update switches (allowRemoteQuickUpdate)",
                      diffPreview: {
                        before: { allowRemoteQuickUpdate: false },
                        after: { allowRemoteQuickUpdate: true },
                      },
                      status: "pending",
                      createdAt: "2026-12-03T07:00:00.000Z",
                      expiresAt: new Date(testState.getNowMs() + 300_000).toISOString(),
                    },
                  ],
                },
              }),
            );
          }
          return Promise.resolve(
            AsyncResult.success({
              revision: 1,
              result: { activeRevision: 1, plugins: [], approvals: [] },
            }),
          );
        }
        if (input.pluginId === "builtin.control-plane" && input.method === "resolveApproval") {
          resolvedCalls.push({
            environmentId,
            requestId: String(input.payload?.requestId ?? ""),
          });
          return Promise.resolve(
            AsyncResult.success({
              revision: 5,
              result: {
                request: {
                  requestId: "req-remote-shell-1",
                  kind: "config-sync",
                  status: "approved",
                },
                hostResult: {
                  clientSettingsPatch: {
                    language: "zh",
                    chatWidth: "comfortable",
                  },
                },
              },
            }),
          );
        }
        return Promise.resolve(AsyncResult.success({ revision: 1, result: {} }));
      },
    );

    try {
      await using _screen = await render(
        <AppAtomRegistryProvider>
          <CoByteControlCenterModal host="chat" />
        </AppAtomRegistryProvider>,
      );

      // Remote machine emits an approval-created event before modal opens.
      await act(() => {
        handleControlPlaneStreamPayload(
          { kind: "approval-created", requestId: "req-remote-shell-1", pendingApprovals: 1 },
          remoteEnv,
        );
        openCoByteModal("plugins", "chat");
      });

      const modal = page.getByRole("dialog", { name: MODAL_NAME });
      // Modal auto-selects Home PC (the remote env with pending approvals) and shows the approval card.
      await expect
        .element(modal.getByText("Update Quick Local Update switches (allowRemoteQuickUpdate)"))
        .toBeVisible();

      await userEvent.click(modal.getByRole("button", { name: "Approve & Apply" }));
      await expect
        .poll(() => resolvedCalls)
        .toEqual([{ environmentId: remoteEnv, requestId: "req-remote-shell-1" }]);
      expect(testState.persistClientSettingsPatch).not.toHaveBeenCalled();
    } finally {
      testState.environments = [];
    }
  });

  it("persists clientSettingsPatch only for approved config-sync requests on local primary or local desktop secondary targets", async () => {
    const sharedPatch = {
      language: "zh",
      chatWidth: "comfortable",
    };

    const cases: ReadonlyArray<{
      readonly name: string;
      readonly envId: EnvironmentId;
      readonly primaryEnvId: EnvironmentId;
      readonly approvalKind: string;
      readonly environments: ReadonlyArray<Record<string, unknown>>;
      readonly expectPersisted: boolean;
    }> = [
      {
        name: "local primary connection",
        envId: EnvironmentId.make("env-local-primary"),
        primaryEnvId: EnvironmentId.make("env-local-primary"),
        approvalKind: "config-sync",
        environments: [
          {
            environmentId: EnvironmentId.make("env-local-primary"),
            label: "Work Laptop",
            connection: { phase: "connected" },
            entry: {
              target: {
                _tag: "PrimaryConnectionTarget",
                environmentId: EnvironmentId.make("env-local-primary"),
                label: "Work Laptop",
                httpBaseUrl: "http://127.0.0.1:3773",
                wsBaseUrl: "ws://127.0.0.1:3773",
              },
            },
          },
        ],
        expectPersisted: true,
      },
      {
        name: "local desktop secondary connection",
        envId: EnvironmentId.make("env-local-secondary"),
        primaryEnvId: EnvironmentId.make("env-local-primary-host"),
        approvalKind: "config-sync",
        environments: [
          {
            environmentId: EnvironmentId.make("env-local-primary-host"),
            label: "Work Laptop",
            connection: { phase: "connected" },
            entry: {
              target: {
                _tag: "PrimaryConnectionTarget",
                environmentId: EnvironmentId.make("env-local-primary-host"),
                label: "Work Laptop",
                httpBaseUrl: "http://127.0.0.1:3773",
                wsBaseUrl: "ws://127.0.0.1:3773",
              },
            },
          },
          {
            environmentId: EnvironmentId.make("env-local-secondary"),
            label: "WSL Ubuntu",
            connection: { phase: "connected" },
            entry: {
              target: {
                _tag: "BearerConnectionTarget",
                environmentId: EnvironmentId.make("env-local-secondary"),
                label: "WSL Ubuntu",
                connectionId: "local:wsl-ubuntu",
              },
            },
          },
        ],
        expectPersisted: true,
      },
      {
        name: "remote secondary connection",
        envId: EnvironmentId.make("env-remote-secondary"),
        primaryEnvId: EnvironmentId.make("env-local-primary-host-2"),
        approvalKind: "config-sync",
        environments: [
          {
            environmentId: EnvironmentId.make("env-local-primary-host-2"),
            label: "Work Laptop",
            connection: { phase: "connected" },
            entry: {
              target: {
                _tag: "PrimaryConnectionTarget",
                environmentId: EnvironmentId.make("env-local-primary-host-2"),
                label: "Work Laptop",
                httpBaseUrl: "http://127.0.0.1:3773",
                wsBaseUrl: "ws://127.0.0.1:3773",
              },
            },
          },
          {
            environmentId: EnvironmentId.make("env-remote-secondary"),
            label: "Remote Home PC",
            connection: { phase: "connected" },
            entry: {
              target: {
                _tag: "BearerConnectionTarget",
                environmentId: EnvironmentId.make("env-remote-secondary"),
                label: "Remote Home PC",
                connectionId: "conn-remote-home",
              },
            },
          },
        ],
        expectPersisted: false,
      },
      {
        name: "remote web primary connection",
        envId: EnvironmentId.make("env-remote-web-primary"),
        primaryEnvId: EnvironmentId.make("env-remote-web-primary"),
        approvalKind: "config-sync",
        environments: [
          {
            environmentId: EnvironmentId.make("env-remote-web-primary"),
            label: "Remote VPS Web",
            connection: { phase: "connected" },
            entry: {
              target: {
                _tag: "PrimaryConnectionTarget",
                environmentId: EnvironmentId.make("env-remote-web-primary"),
                label: "Remote VPS Web",
                httpBaseUrl: "https://remote.cobyte.test",
                wsBaseUrl: "wss://remote.cobyte.test",
              },
            },
          },
        ],
        expectPersisted: false,
      },
      {
        name: "non-config-sync approval on local primary connection",
        envId: EnvironmentId.make("env-local-non-sync"),
        primaryEnvId: EnvironmentId.make("env-local-non-sync"),
        approvalKind: "system-action",
        environments: [
          {
            environmentId: EnvironmentId.make("env-local-non-sync"),
            label: "Work Laptop",
            connection: { phase: "connected" },
            entry: {
              target: {
                _tag: "PrimaryConnectionTarget",
                environmentId: EnvironmentId.make("env-local-non-sync"),
                label: "Work Laptop",
                httpBaseUrl: "http://127.0.0.1:3773",
                wsBaseUrl: "ws://127.0.0.1:3773",
              },
            },
          },
        ],
        expectPersisted: false,
      },
    ];

    for (const testCase of cases) {
      using _scope = pluginSlotStoreScope();
      appAtomRegistry.set(testPrimaryEnvironmentIdAtom.atom!, testCase.primaryEnvId);
      testState.environments = [...testCase.environments];

      let resolved = false;
      const summary = `Approval case: ${testCase.name}`;
      const requestId = `req-${testCase.envId}`;
      testState.runCommand.mockImplementation(
        ({
          environmentId,
          input,
        }: {
          readonly environmentId: EnvironmentId;
          readonly input: {
            readonly pluginId?: string;
            readonly method?: string;
            readonly payload?: Record<string, unknown>;
          };
        }) => {
          if (input.pluginId === "builtin.control-plane" && input.method === "getState") {
            const hasPending = !resolved && environmentId === testCase.envId;
            return Promise.resolve(
              AsyncResult.success({
                revision: resolved ? 2 : 1,
                result: {
                  activeRevision: resolved ? 2 : 1,
                  plugins: [],
                  approvals: hasPending
                    ? [
                        {
                          requestId,
                          kind: testCase.approvalKind,
                          pluginId: "builtin.control-plane",
                          riskLevel: "high",
                          reasons: ["portable-config-sync:apply_import"],
                          summary,
                          diffPreview: {
                            before: { source: "file" },
                            after: {
                              sections: { settings: true, clientSettings: true },
                              sourceProviders: [{ sourceInstanceId: "codex", driver: "codex" }],
                            },
                          },
                          status: "pending",
                          createdAt: "2026-12-03T07:00:00.000Z",
                          expiresAt: new Date(testState.getNowMs() + 300_000).toISOString(),
                        },
                      ]
                    : [],
                },
              }),
            );
          }
          if (input.pluginId === "builtin.control-plane" && input.method === "resolveApproval") {
            resolved = true;
            return Promise.resolve(
              AsyncResult.success({
                revision: 2,
                result: {
                  request: {
                    requestId,
                    kind: testCase.approvalKind,
                    status: "approved",
                  },
                  hostResult: {
                    clientSettingsPatch: sharedPatch,
                  },
                },
              }),
            );
          }
          return Promise.resolve(AsyncResult.success({ revision: 1, result: {} }));
        },
      );

      try {
        await using _screen = await render(
          <AppAtomRegistryProvider>
            <CoByteControlCenterModal host="chat" />
          </AppAtomRegistryProvider>,
        );

        await act(() => {
          if (testCase.envId !== testCase.primaryEnvId) {
            handleControlPlaneStreamPayload(
              { kind: "approval-created", requestId, pendingApprovals: 1 },
              testCase.envId,
            );
          }
          openCoByteModal("plugins", "chat");
        });

        const modal = page.getByRole("dialog", { name: MODAL_NAME });
        await expect.element(modal.getByText(summary)).toBeVisible();

        await userEvent.click(modal.getByRole("button", { name: "Approve & Apply" }));
        await expect.poll(() => resolved).toBe(true);
        if (testCase.expectPersisted) {
          await expect
            .poll(() => testState.persistClientSettingsPatch.mock.calls)
            .toEqual([[sharedPatch]]);
        } else {
          expect(testState.persistClientSettingsPatch).not.toHaveBeenCalled();
        }
      } finally {
        testState.environments = [];
      }
    }
  });
});
