import {
  DEFAULT_COORDINATOR_REVIEW_SETTINGS,
  DEFAULT_UNIFIED_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type CoordinatorReviewSettings,
  type ServerProvider,
  type UnifiedSettings,
} from "@cobyte/contracts";
import { createModelSelection } from "@cobyte/shared/model";
import { GTProvider } from "gt-react";
import { StrictMode, useState, type ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "../../index.css";
import { render } from "../../../test/render";
import { UiLanguageContext } from "../../i18n/useUiLanguage";
import { deriveProviderInstanceEntries, providerInstanceEntriesFor } from "../../providerInstances";

vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: (() => vi.fn()) as never,
}));
vi.mock(import("./settingsLayout"), async (original) => ({
  ...(await original()),
  SettingsRow: ({
    title,
    description,
    status,
    control,
    resetAction,
    children,
  }: {
    readonly title: ReactNode;
    readonly description?: ReactNode;
    readonly status?: ReactNode;
    readonly control?: ReactNode;
    readonly resetAction?: ReactNode;
    readonly children?: ReactNode;
  }) => (
    <div>
      <h3>{title}</h3>
      {description ? <div>{description}</div> : null}
      {status ? <div>{status}</div> : null}
      {control}
      {resetAction}
      {children}
    </div>
  ),
  SettingsSection: ({
    title,
    headerAction,
    children,
  }: {
    readonly title?: ReactNode;
    readonly headerAction?: ReactNode;
    readonly children: ReactNode;
  }) => (
    <section>
      {title ? <h2>{title}</h2> : null}
      {headerAction}
      {children}
    </section>
  ),
}));

import { AiReviewModelBindingsSettingsView } from "./AiReviewModelBindingsSettings";

const FABLE_ID = ProviderInstanceId.make("fableai");
const CODEX_ID = ProviderInstanceId.make("codex-main");
const CLAUDE_ID = ProviderInstanceId.make("claude-reviewer");

const FABLE_PROVIDER: ServerProvider = {
  instanceId: FABLE_ID,
  driver: ProviderDriverKind.make("openaiCompatible"),
  displayName: "FableAI",
  supportsTextGeneration: true,
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "unknown" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  models: [{ slug: "gpt-5.4-mini", name: "GPT-5.4 Mini", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
};

const CODEX_PROVIDER: ServerProvider = {
  instanceId: CODEX_ID,
  driver: ProviderDriverKind.make("codex"),
  displayName: "Codex Main",
  supportsTextGeneration: true,
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
};

const CLAUDE_PROVIDER: ServerProvider = {
  instanceId: CLAUDE_ID,
  driver: ProviderDriverKind.make("claudeAgent"),
  displayName: "Claude Reviewer",
  supportsTextGeneration: false,
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  models: [
    { slug: "claude-opus-4-6", name: "Claude Opus 4.6", isCustom: false, capabilities: null },
  ],
  slashCommands: [],
  skills: [],
};

function Harness({
  initialDefaults = DEFAULT_COORDINATOR_REVIEW_SETTINGS,
  onDefaultsUpdated,
}: {
  readonly initialDefaults?: CoordinatorReviewSettings;
  readonly onDefaultsUpdated?: (next: CoordinatorReviewSettings, settings: UnifiedSettings) => void;
}) {
  const [settings, setSettings] = useState<UnifiedSettings>({
    ...DEFAULT_UNIFIED_SETTINGS,
    defaultModelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
    providerInstances: {
      ...DEFAULT_UNIFIED_SETTINGS.providerInstances,
      [CODEX_ID]: {
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        displayName: "Codex Main",
        config: {},
      },
      [CLAUDE_ID]: {
        driver: ProviderDriverKind.make("claudeAgent"),
        enabled: true,
        displayName: "Claude Reviewer",
        config: {},
      },
    } as UnifiedSettings["providerInstances"],
    textGenerators: {
      [FABLE_ID]: {
        kind: "openaiCompatible",
        baseUrl: "https://api.fableai.example/v1",
        apiKey: "",
        label: "FableAI",
        enabled: true,
      },
    } as UnifiedSettings["textGenerators"],
    coordinatorReviewDefaults: initialDefaults,
  });

  const textGenerationProviders = [CODEX_PROVIDER, FABLE_PROVIDER];
  const textGenerationEntries = [
    ...providerInstanceEntriesFor([CODEX_PROVIDER], settings, null),
    ...deriveProviderInstanceEntries([FABLE_PROVIDER]),
  ];
  const deepReviewProviders = [CODEX_PROVIDER, CLAUDE_PROVIDER];
  const deepReviewEntries = providerInstanceEntriesFor(deepReviewProviders, settings, null);

  return (
    <StrictMode>
      <GTProvider locale="en" translations={{ en: {} }}>
        <UiLanguageContext.Provider value="en">
          <div data-testid="main-default-model">
            {settings.defaultModelSelection?.instanceId}/{settings.defaultModelSelection?.model}
          </div>
          <AiReviewModelBindingsSettingsView
            environmentId={null}
            hasServerTargets={true}
            settings={settings}
            mixedReviewDefaults={false}
            readOnly={false}
            textGenerationProviders={textGenerationProviders}
            textGenerationEntries={textGenerationEntries}
            deepReviewProviders={deepReviewProviders}
            deepReviewEntries={deepReviewEntries}
            singlePassDisabledReason={() => null}
            deepReviewDisabledReason={() => null}
            onUpdateReviewDefaults={(next) => {
              const updated = { ...settings, coordinatorReviewDefaults: next };
              setSettings(updated);
              onDefaultsUpdated?.(next, updated);
            }}
          />
        </UiLanguageContext.Provider>
      </GTProvider>
    </StrictMode>
  );
}

describe("AiReviewModelBindingsSettings", () => {
  it("renders two independent review model pickers and keeps single-pass, deep, and main chat models strictly independent", async () => {
    const updates: Array<{
      readonly defaults: CoordinatorReviewSettings;
      readonly mainModel: string | null;
    }> = [];

    await using _screen = await render(
      <Harness
        onDefaultsUpdated={(next, settings) => {
          updates.push({
            defaults: next,
            mainModel: settings.defaultModelSelection
              ? `${settings.defaultModelSelection.instanceId}/${settings.defaultModelSelection.model}`
              : null,
          });
        }}
      />,
    );

    const singlePickerWrap = page.getByTestId("ai-review-single-pass-picker");
    const deepPickerWrap = page.getByTestId("ai-review-deep-picker");
    await expect.element(singlePickerWrap).toHaveTextContent("Not configured");
    await expect.element(deepPickerWrap).toHaveTextContent("Not configured");

    // 1. Bind single-pass review to configured provider Codex Main / gpt-5.4 (no separate text generator required).
    const singleButton = singlePickerWrap.getByRole("button", { name: "Single-pass review model" });
    await userEvent.click(singleButton);
    await userEvent.click(page.getByRole("option", { name: /GPT-5\.4(?! Mini)/ }));

    expect(updates).toHaveLength(1);
    expect(updates[0]!.defaults.singleTurnModelSelection).toMatchObject({
      instanceId: CODEX_ID,
      model: "gpt-5.4",
    });
    expect(updates[0]!.defaults.deepReviewModelSelection ?? null).toBeNull();
    expect(updates[0]!.mainModel).toBe("codex-main/gpt-5.4");

    // 1b. Switch single-pass review to text generator FableAI / gpt-5.4-mini as well.
    await userEvent.click(singleButton);
    await userEvent.click(page.getByRole("button", { name: /FableAI/i }).first());
    await userEvent.click(page.getByRole("option", { name: /GPT-5\.4 Mini/ }));

    expect(updates).toHaveLength(2);
    expect(updates[1]!.defaults.singleTurnModelSelection).toMatchObject({
      instanceId: FABLE_ID,
      model: "gpt-5.4-mini",
    });
    expect(updates[1]!.defaults.deepReviewModelSelection ?? null).toBeNull();
    expect(updates[1]!.mainModel).toBe("codex-main/gpt-5.4");

    // 2. Bind deep review to workspace-capable Claude Reviewer / claude-opus-4-6.
    const deepButton = deepPickerWrap.getByRole("button", { name: "Deep review model" });
    await userEvent.click(deepButton);
    await userEvent.click(page.getByRole("button", { name: /Claude/i }).first());
    await userEvent.click(page.getByRole("option", { name: /Claude Opus 4\.6/ }));

    expect(updates).toHaveLength(3);
    expect(updates[2]!.defaults.singleTurnModelSelection).toMatchObject({
      instanceId: FABLE_ID,
      model: "gpt-5.4-mini",
    });
    expect(updates[2]!.defaults.deepReviewModelSelection).toMatchObject({
      instanceId: CLAUDE_ID,
      model: "claude-opus-4-6",
    });
    expect(updates[2]!.mainModel).toBe("codex-main/gpt-5.4");

    // 3. Clearing single-pass binding clears ONLY singleTurnModelSelection, keeping deepReviewModelSelection & main model intact.
    await userEvent.click(page.getByRole("button", { name: "Clear single-pass review model" }));
    expect(updates).toHaveLength(4);
    expect(updates[3]!.defaults.singleTurnModelSelection).toBeNull();
    expect(updates[3]!.defaults.deepReviewModelSelection).toMatchObject({
      instanceId: CLAUDE_ID,
      model: "claude-opus-4-6",
    });
    await expect
      .element(page.getByTestId("main-default-model"))
      .toHaveTextContent("codex-main/gpt-5.4");
  });

  it("warns only when a single-pass binding points to a provider that does not support text generation", async () => {
    await using screen = await render(
      <Harness
        initialDefaults={{
          ...DEFAULT_COORDINATOR_REVIEW_SETTINGS,
          singleTurnModelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
        }}
      />,
    );

    expect(
      document.body.textContent?.includes(
        "Single-pass review requires a provider or text generator that supports text generation.",
      ),
    ).toBe(false);

    // Claude Reviewer in this test fixture has supportsTextGeneration: false.
    await screen.rerender(
      <StrictMode>
        <GTProvider locale="en" translations={{ en: {} }}>
          <UiLanguageContext.Provider value="en">
            <AiReviewModelBindingsSettingsView
              environmentId={null}
              hasServerTargets={true}
              settings={{
                ...DEFAULT_UNIFIED_SETTINGS,
                coordinatorReviewDefaults: {
                  ...DEFAULT_COORDINATOR_REVIEW_SETTINGS,
                  singleTurnModelSelection: createModelSelection(CLAUDE_ID, "claude-opus-4-6"),
                },
              }}
              mixedReviewDefaults={false}
              readOnly={false}
              textGenerationProviders={[CLAUDE_PROVIDER]}
              textGenerationEntries={providerInstanceEntriesFor(
                [CLAUDE_PROVIDER],
                DEFAULT_UNIFIED_SETTINGS,
                null,
              )}
              deepReviewProviders={[CLAUDE_PROVIDER]}
              deepReviewEntries={providerInstanceEntriesFor(
                [CLAUDE_PROVIDER],
                DEFAULT_UNIFIED_SETTINGS,
                null,
              )}
              singlePassDisabledReason={() => null}
              deepReviewDisabledReason={() => null}
              onUpdateReviewDefaults={() => {}}
            />
          </UiLanguageContext.Provider>
        </GTProvider>
      </StrictMode>,
    );

    await expect
      .element(
        page.getByText(
          "Single-pass review requires a provider or text generator that supports text generation.",
        ),
      )
      .toBeVisible();
  });
});
