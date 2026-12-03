import "~/index.css";

import { EnvironmentId } from "@cobyte/contracts";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { PortableConfigSyncPanel } from "./PortableConfigSyncPanel";

const mockRunInvoke = vi.fn();

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => mockRunInvoke,
}));

const ENV_ID = EnvironmentId.make("env-sync-test");

describe("PortableConfigSyncPanel", () => {
  it("loads status, inspects pulled snapshot, lets user customize provider mappings, and applies import with stub follow-up", async () => {
    using _reset = { [Symbol.dispose]: () => mockRunInvoke.mockReset() };
    const appliedPayloads: Array<Record<string, unknown>> = [];
    const onNavigateToProviders = vi.fn();

    mockRunInvoke.mockImplementation(
      async (call: {
        readonly input: {
          readonly pluginId: string;
          readonly method: string;
          readonly payload?: Record<string, unknown>;
        };
      }) => {
        const req = call.input;
        if (req.method === "configSyncStatus") {
          return AsyncResult.success({
            revision: 1,
            auditId: "audit-1",
            result: {
              config: {
                repoDir: "C:\\Users\\demo\\.cobyte\\userdata\\config-sync",
                remoteUrl: "git@github.com:demo/cobyte-config.git",
                branch: "main",
              },
              git: {
                repoExists: true,
                isGitRepo: true,
                currentBranch: "main",
                configuredRemoteUrl: "git@github.com:demo/cobyte-config.git",
                headCommitSha: "abcdef1234567890",
                headCommitSubject: "chore(cobyte-sync): export portable config",
                headCommitDate: "2026-12-03T10:00:00Z",
                hasUncommittedChanges: false,
              },
              hasSnapshot: true,
              snapshotManifest: null,
            },
          });
        }
        if (req.method === "configSyncPullInspect") {
          return AsyncResult.success({
            revision: 1,
            auditId: "audit-2",
            result: {
              repoDir: "C:\\Users\\demo\\.cobyte\\userdata\\config-sync",
              branch: "main",
              pulledFromRemote: true,
              manifest: {
                schemaVersion: 1,
                exportedAt: "2026-12-03T10:00:00Z",
                sourceHost: "workstation-a",
                sections: { settings: true, plugins: true, keybindings: true, themes: true },
                summary: {
                  providersCount: 2,
                  coordinatorTemplatesCount: 2,
                  coordinatorProfilesCount: 3,
                  pluginsCount: 4,
                  keybindingsCount: 2,
                  themesCount: 1,
                  strippedFieldCount: 5,
                },
                secretAuditPassed: true,
              },
              secretAuditPassed: true,
              sourceProviders: [
                {
                  sourceInstanceId: "gemini_a",
                  driver: "antigravity",
                  displayName: "Gemini Ultra A",
                  referencedBy: ["template:fable_5_2_resident_auto.L1"],
                },
                {
                  sourceInstanceId: "fable_a",
                  driver: "codex",
                  displayName: "FableAI Primary",
                  referencedBy: ["template:fable_5_2_resident_auto.L0"],
                },
              ],
              localProviders: [
                {
                  instanceId: "gemini_local",
                  driver: "antigravity",
                  displayName: "Local Gemini",
                  enabled: true,
                },
              ],
              suggestedMappings: [
                {
                  sourceInstanceId: "gemini_a",
                  driver: "antigravity",
                  displayName: "Gemini Ultra A",
                  referencedBy: ["template:fable_5_2_resident_auto.L1"],
                  hasExternalCompaction: false,
                  defaultDecision: {
                    mode: "map_existing",
                    targetInstanceId: "gemini_local",
                    updateExternalCompaction: false,
                  },
                  matchingLocalInstanceIds: ["gemini_local"],
                  reason: 'Single local "antigravity" provider available.',
                },
                {
                  sourceInstanceId: "fable_a",
                  driver: "codex",
                  displayName: "FableAI Primary",
                  referencedBy: ["template:fable_5_2_resident_auto.L0"],
                  hasExternalCompaction: true,
                  defaultDecision: {
                    mode: "create_stub",
                    targetInstanceId: "fable_a",
                    displayName: "FableAI Primary",
                  },
                  matchingLocalInstanceIds: [],
                  reason:
                    'No local "codex" provider found; creates a disabled unconfigured stub for local sign-in / API setup.',
                },
              ],
              sections: { settings: true, plugins: true, keybindings: true, themes: true },
              pluginsCount: 4,
              keybindingsCount: 2,
              themeFiles: ["midnight.json"],
            },
          });
        }
        if (req.method === "configSyncApplyImport") {
          appliedPayloads.push(req.payload ?? {});
          return AsyncResult.success({
            revision: 2,
            auditId: "audit-3",
            result: {
              appliedSections: ["settings", "plugins", "keybindings", "themes"],
              mappedProviders: [
                {
                  sourceInstanceId: "gemini_a",
                  targetInstanceId: "gemini_local",
                  driver: "antigravity",
                  externalCompactionUpdated: false,
                },
              ],
              createdStubs: [
                {
                  sourceInstanceId: "fable_a",
                  targetInstanceId: "fable_local_stub",
                  driver: "codex",
                  displayName: "FableAI (Local Key)",
                },
              ],
              skippedProviders: [],
              pluginsUpdated: ["builtin.token-optimizer"],
              pluginsSkipped: [],
              keybindingsApplied: 2,
              themesImported: ["midnight.json"],
              warnings: [],
              importedAt: "2026-12-03T10:05:00Z",
            },
          });
        }
        return AsyncResult.success({ revision: 1, auditId: "audit-x", result: {} });
      },
    );

    await using _screen = await render(
      <PortableConfigSyncPanel
        environmentId={ENV_ID}
        active
        onNavigateToProviders={onNavigateToProviders}
      />,
    );

    await expect.element(page.getByText("abcdef1")).toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "Pull & Inspect" }));
    await expect.element(page.getByTestId("config-sync-inspect-result")).toBeVisible();
    await expect.element(page.getByTestId("provider-mapping-row-gemini_a")).toBeVisible();
    await expect.element(page.getByTestId("provider-mapping-row-fable_a")).toBeVisible();

    const stubIdInput = page.getByLabelText("New local provider ID for fable_a");
    await stubIdInput.fill("fable_local_stub");
    const stubNameInput = page.getByLabelText("Display name for fable_a");
    await stubNameInput.fill("FableAI (Local Key)");

    await userEvent.click(page.getByRole("button", { name: "Apply Import" }));
    await expect.element(page.getByTestId("config-sync-import-result")).toBeVisible();
    expect(appliedPayloads).toHaveLength(1);
    expect(appliedPayloads[0]?.providerMappings).toEqual({
      gemini_a: {
        mode: "map_existing",
        targetInstanceId: "gemini_local",
        updateExternalCompaction: false,
      },
      fable_a: {
        mode: "create_stub",
        targetInstanceId: "fable_local_stub",
        displayName: "FableAI (Local Key)",
      },
    });

    const openProvidersBtn = page.getByRole("button", { name: "Open Provider Settings" });
    await expect.element(openProvidersBtn).toBeVisible();
    await userEvent.click(openProvidersBtn);
    expect(onNavigateToProviders).toHaveBeenCalledOnce();
  });
});
