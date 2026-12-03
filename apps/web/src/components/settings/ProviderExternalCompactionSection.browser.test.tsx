import {
  DEFAULT_EXTERNAL_COMPACTION_MID_TURN_BREAK_TOKENS,
  DEFAULT_EXTERNAL_COMPACTION_MID_TURN_MAX_AUTO_CONTINUATIONS,
  DEFAULT_EXTERNAL_COMPACTION_MID_TURN_MAX_TOOL_CALLS,
  DEFAULT_EXTERNAL_COMPACTION_RAW_TOOL_RECENT_TURNS,
  DEFAULT_EXTERNAL_COMPACTION_SUMMARY_MAX_TOKENS,
  DEFAULT_EXTERNAL_COMPACTION_TRIGGER_TOKENS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderExternalCompactionSettings,
  type ProviderInstanceConfig,
  type ServerProvider,
  type UnifiedSettings,
} from "@cobyte/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@cobyte/contracts/settings";
import { StrictMode, useState, type ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "../../index.css";
import { render } from "../../../test/render";

vi.mock(import("./settingsLayout"), async (original) => ({
  ...(await original()),
  SettingsRow: ({ title, description, status, control, resetAction, children }) => (
    <div>
      <h3>{title}</h3>
      {description ? <div>{description}</div> : null}
      {status ? <div>{status}</div> : null}
      {control}
      {resetAction}
      {children}
    </div>
  ),
  SettingsSection: (({ title, children }: { title: string; children: ReactNode }) => (
    <section>
      <h2>{title}</h2>
      {children}
    </section>
  )) as never,
}));

import { ProviderExternalCompactionSection } from "./ProviderExternalCompactionSection";

const ENV_ID = EnvironmentId.make("env-local");
const FABLE_ID = ProviderInstanceId.make("claudeAgent_fableai");
const NEON_ID = ProviderInstanceId.make("antigravity_gemini_ultra_endto1217");

const SERVER_PROVIDERS: ReadonlyArray<ServerProvider> = [
  {
    instanceId: FABLE_ID,
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Fable Claude",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    supportsTextGeneration: true,
    models: [
      { slug: "claude-fable-5-2", name: "Claude Fable 5.2", isCustom: false, capabilities: null },
    ],
    slashCommands: [],
    skills: [],
  },
  {
    instanceId: NEON_ID,
    driver: ProviderDriverKind.make("antigravity"),
    displayName: "Antigravity Ultra",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    supportsTextGeneration: true,
    models: [{ slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  },
];

describe("ProviderExternalCompactionSection", () => {
  it("toggles external compaction, warns when no model is chosen, validates numeric inputs, and persists valid changes", async () => {
    const savedChanges: ProviderExternalCompactionSettings[] = [];
    const baseSettings: UnifiedSettings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [FABLE_ID]: { driver: ProviderDriverKind.make("claudeAgent"), enabled: true },
        [NEON_ID]: { driver: ProviderDriverKind.make("antigravity"), enabled: true },
      },
    };

    function Harness() {
      const [instance, setInstance] = useState<ProviderInstanceConfig>({
        driver: ProviderDriverKind.make("claudeAgent"),
        enabled: true,
      });
      return (
        <ProviderExternalCompactionSection
          instanceId={FABLE_ID}
          instance={instance}
          environmentId={ENV_ID}
          settings={baseSettings}
          serverProviders={SERVER_PROVIDERS}
          onChange={(next) => {
            savedChanges.push(next);
            setInstance((current) => ({ ...current, externalCompaction: next }));
          }}
        />
      );
    }

    await render(
      <StrictMode>
        <Harness />
      </StrictMode>,
    );

    const toggle = page.getByTestId("provider-external-compaction-enabled-switch");
    await expect.element(toggle).toBeVisible();
    await userEvent.click(toggle);

    expect(savedChanges.at(-1)).toEqual({
      enabled: true,
      triggerContextTokens: DEFAULT_EXTERNAL_COMPACTION_TRIGGER_TOKENS,
      rawToolOutputRecentTurns: DEFAULT_EXTERNAL_COMPACTION_RAW_TOOL_RECENT_TURNS,
      modelSelection: null,
      summaryMaxTokens: DEFAULT_EXTERNAL_COMPACTION_SUMMARY_MAX_TOKENS,
      midTurnBreakContextTokens: DEFAULT_EXTERNAL_COMPACTION_MID_TURN_BREAK_TOKENS,
      midTurnMaxToolCalls: DEFAULT_EXTERNAL_COMPACTION_MID_TURN_MAX_TOOL_CALLS,
      midTurnMaxAutoContinuations: DEFAULT_EXTERNAL_COMPACTION_MID_TURN_MAX_AUTO_CONTINUATIONS,
    });

    // Missing model warning is shown until a summarizer model is selected.
    await expect
      .element(page.getByTestId("provider-external-compaction-target-warning"))
      .toBeVisible();

    // Invalid trigger threshold shows alert and does not save.
    const triggerInput = page.getByTestId("provider-external-compaction-trigger-input");
    await userEvent.clear(triggerInput);
    await userEvent.type(triggerInput, "5000");
    await userEvent.tab();
    expect(savedChanges).toHaveLength(1);
    await expect.element(page.getByRole("alert")).toBeVisible();

    // Valid trigger threshold commits and persists.
    await userEvent.clear(triggerInput);
    await userEvent.type(triggerInput, "82000");
    await userEvent.tab();
    expect(savedChanges.at(-1)?.triggerContextTokens).toBe(82_000);

    // Pressing Escape cancels a numeric edit and must NOT commit on blur.
    const commitCountBeforeEscape = savedChanges.length;
    await userEvent.clear(triggerInput);
    await userEvent.type(triggerInput, "77000");
    await userEvent.keyboard("{Escape}");
    expect(savedChanges).toHaveLength(commitCountBeforeEscape);
    await expect.element(triggerInput).toHaveValue("82000");

    // Valid raw tool turns and summary budget commit and persist.
    const rawTurnsInput = page.getByTestId("provider-external-compaction-raw-turns-input");
    await userEvent.clear(rawTurnsInput);
    await userEvent.type(rawTurnsInput, "2");
    await userEvent.tab();
    expect(savedChanges.at(-1)?.rawToolOutputRecentTurns).toBe(2);

    const summaryBudgetInput = page.getByTestId(
      "provider-external-compaction-summary-budget-input",
    );
    await userEvent.clear(summaryBudgetInput);
    await userEvent.type(summaryBudgetInput, "38000");
    await userEvent.tab();
    expect(savedChanges.at(-1)?.summaryMaxTokens).toBe(38_000);

    // Mid-turn context break and max tool calls accept valid numbers and clear to null.
    const midTurnBreakInput = page.getByTestId("provider-external-compaction-midturn-break-input");
    await userEvent.clear(midTurnBreakInput);
    await userEvent.type(midTurnBreakInput, "105000");
    await userEvent.tab();
    expect(savedChanges.at(-1)?.midTurnBreakContextTokens).toBe(105_000);

    await userEvent.click(page.getByTestId("provider-external-compaction-midturn-break-clear"));
    expect(savedChanges.at(-1)?.midTurnBreakContextTokens).toBeNull();

    const midTurnToolsInput = page.getByTestId("provider-external-compaction-midturn-tools-input");
    await userEvent.clear(midTurnToolsInput);
    await userEvent.type(midTurnToolsInput, "18");
    await userEvent.tab();
    expect(savedChanges.at(-1)?.midTurnMaxToolCalls).toBe(18);

    await userEvent.clear(midTurnToolsInput);
    await userEvent.tab();
    expect(savedChanges.at(-1)?.midTurnMaxToolCalls).toBeNull();
  });

  it("renders a model strength picker beside the summarizer model and persists strength changes", async () => {
    const savedChanges: ProviderExternalCompactionSettings[] = [];
    const providersWithStrength: ReadonlyArray<ServerProvider> = [
      SERVER_PROVIDERS[0]!,
      {
        ...SERVER_PROVIDERS[1]!,
        models: [
          {
            slug: "gemini-4-hydrogen",
            name: "Gemini 4 Hydrogen",
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: "thought_level",
                  label: "Thought level",
                  type: "select",
                  role: "reasoning",
                  options: [
                    { id: "low", label: "Low" },
                    { id: "medium", label: "Medium" },
                    { id: "high", label: "High", isDefault: true },
                    { id: "xhigh", label: "Extra High" },
                  ],
                  currentValue: "high",
                },
              ],
            },
          },
        ],
      },
    ];
    const baseSettings: UnifiedSettings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [FABLE_ID]: { driver: ProviderDriverKind.make("claudeAgent"), enabled: true },
        [NEON_ID]: { driver: ProviderDriverKind.make("antigravity"), enabled: true },
      },
    };

    function Harness() {
      const [instance, setInstance] = useState<ProviderInstanceConfig>({
        driver: ProviderDriverKind.make("claudeAgent"),
        enabled: true,
        externalCompaction: {
          enabled: true,
          triggerContextTokens: 85_000,
          rawToolOutputRecentTurns: 3,
          // Legacy saved selection without explicit options must display runtime "Low" default.
          modelSelection: { instanceId: NEON_ID, model: "gemini-4-hydrogen" },
          summaryMaxTokens: 36_000,
        },
      });
      return (
        <ProviderExternalCompactionSection
          instanceId={FABLE_ID}
          instance={instance}
          environmentId={ENV_ID}
          settings={baseSettings}
          serverProviders={providersWithStrength}
          onChange={(next) => {
            savedChanges.push(next);
            setInstance((current) => ({ ...current, externalCompaction: next }));
          }}
        />
      );
    }

    await using _screen = await render(
      <StrictMode>
        <Harness />
      </StrictMode>,
    );

    const lowTrigger = page.getByRole("button", { name: "Low" });
    await expect.element(lowTrigger).toBeVisible();

    await userEvent.click(lowTrigger);
    await userEvent.click(page.getByRole("menuitemradio", { name: /High/i }).first());

    expect(savedChanges.at(-1)?.modelSelection).toEqual({
      instanceId: NEON_ID,
      model: "gemini-4-hydrogen",
      options: [{ id: "thought_level", value: "high" }],
    });
    const highTrigger = page.getByRole("button", { name: "High" });
    await expect.element(highTrigger).toBeVisible();

    await userEvent.click(highTrigger);
    await userEvent.click(page.getByRole("menuitemradio", { name: /Low/i }).first());

    expect(savedChanges.at(-1)?.modelSelection).toEqual({
      instanceId: NEON_ID,
      model: "gemini-4-hydrogen",
      options: [{ id: "thought_level", value: "low" }],
    });

    await userEvent.click(page.getByTestId("provider-external-compaction-clear-model"));
    expect(savedChanges.at(-1)?.modelSelection).toBeNull();
    await expect.element(page.getByRole("button", { name: "Low" })).not.toBeInTheDocument();
  });
});
