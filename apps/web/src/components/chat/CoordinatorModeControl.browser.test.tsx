import {
  CoordinatorRoleTemplateId,
  DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
  DEFAULT_SERVER_SETTINGS,
  GENERAL_BATCH_COORDINATOR_ROLE_TEMPLATE_ID,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
  type ThreadCoordinatorMode,
} from "@cobyte/contracts";
import { createModelSelection } from "@cobyte/shared/model";
import { GTProvider } from "gt-react";
import { StrictMode, type ComponentProps, type ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "../../index.css";
import { render } from "../../../test/render";
import zh from "../../i18n/translations/zh.json";
import { UiLanguageContext } from "../../i18n/useUiLanguage";

const ZH_TRANSLATIONS = { en: {}, zh } as unknown as ComponentProps<
  typeof GTProvider
>["translations"];

function ZhWrapper({ children }: { readonly children: ReactNode }) {
  return (
    <GTProvider locale="zh" translations={ZH_TRANSLATIONS}>
      <UiLanguageContext.Provider value="zh-CN">{children}</UiLanguageContext.Provider>
    </GTProvider>
  );
}

function EnWrapper({ children }: { readonly children: ReactNode }) {
  return (
    <StrictMode>
      <GTProvider locale="en" translations={{ en: {} }}>
        <UiLanguageContext.Provider value="en">{children}</UiLanguageContext.Provider>
      </GTProvider>
    </StrictMode>
  );
}

const routerMocks = vi.hoisted(() => ({
  navigate: vi.fn(),
}));

vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: (() => routerMocks.navigate) as never,
}));

import { CoordinatorModeControl } from "./CoordinatorModeControl";

function makeProvider(input: {
  instanceId: string;
  displayName?: string;
  models: ReadonlyArray<{ slug: string; name: string }>;
}): ServerProvider {
  const instanceId = ProviderInstanceId.make(input.instanceId);
  return {
    instanceId,
    driver: ProviderDriverKind.make("codex"),
    displayName: input.displayName ?? input.instanceId,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: input.models.map((model) => ({
      slug: model.slug,
      name: model.name,
      isCustom: false,
      capabilities: null,
    })),
    slashCommands: [],
    skills: [],
  };
}

const PROVIDERS: ReadonlyArray<ServerProvider> = [
  makeProvider({
    instanceId: "inst-alpha",
    displayName: "Alpha Provider",
    models: [
      { slug: "vendor-flagship-pro", name: "Vendor Flagship Pro" },
      { slug: "vendor-balanced-standard", name: "Vendor Balanced Standard" },
      { slug: "vendor-fast-mini", name: "Vendor Fast Mini" },
    ],
  }),
];

const ALPHA_INSTANCE_ID = ProviderInstanceId.make("inst-alpha");
const CUSTOM_TEMPLATE_ID = CoordinatorRoleTemplateId.make("architect-review");

const SETTINGS_WITH_CUSTOM_TEMPLATE: ServerSettings = {
  ...DEFAULT_SERVER_SETTINGS,
  coordinatorRoleTemplates: {
    [CUSTOM_TEMPLATE_ID]: {
      name: "Architect Review",
      description: "Prioritizes deep design review before delegating subtasks.",
      mode: "code",
      preferDelegation: true,
      delegationStrategy: "tiered",
      tierModels: {
        L0: null,
        L1: createModelSelection(ALPHA_INSTANCE_ID, "vendor-balanced-standard"),
        L2: createModelSelection(ALPHA_INSTANCE_ID, "removed-legacy-model"),
      },
      instructions: "",
    },
  },
};

describe("CoordinatorModeControl", () => {
  it("shows a compact summary when disabled, reveals 3-row follow-current/pinned/unavailable tier table when enabled, switches template, and navigates to settings", async () => {
    routerMocks.navigate.mockReset();
    const onChange = vi.fn<(next: ThreadCoordinatorMode) => void>();
    const rootModelSelection = createModelSelection(ALPHA_INSTANCE_ID, "vendor-flagship-pro");

    await using screen = await render(
      <StrictMode>
        <CoordinatorModeControl
          coordinatorMode={{ enabled: false, templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID }}
          settings={SETTINGS_WITH_CUSTOM_TEMPLATE}
          providers={PROVIDERS}
          projectId={null}
          rootModelSelection={rootModelSelection}
          onChange={onChange}
        />
      </StrictMode>,
    );

    const trigger = page.getByTestId("coordinator-mode-trigger");
    await expect.element(trigger).toHaveAttribute("data-coordinator-enabled", "false");
    await expect.element(trigger).toHaveTextContent("Collaborate");
    await userEvent.click(trigger);

    await expect.element(page.getByTestId("coordinator-mode-popover")).toBeVisible();
    await expect.element(page.getByTestId("coordinator-strategy-list")).toBeVisible();
    await expect.element(page.getByTestId("coordinator-mode-disabled-summary")).toBeVisible();
    expect(document.querySelector('[data-testid="coordinator-preview-tiers"]')).toBeNull();

    // Toggle Collaboration on -> enables Auto strategy with resident main model recorded.
    await userEvent.click(page.getByTestId("coordinator-mode-toggle"));
    expect(onChange).toHaveBeenLastCalledWith({
      enabled: true,
      strategy: "auto",
      source: "user_menu",
      templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
      tierModelOverrides: undefined,
      residentMainModelSelection: rootModelSelection,
      preferredLocale: "en",
    });

    // Switch strategy to Model relay via the 1-click strategy radio list.
    await userEvent.click(page.getByTestId("coordinator-strategy-option-model_relay"));
    expect(onChange).toHaveBeenLastCalledWith({
      enabled: true,
      strategy: "model_relay",
      source: "user_menu",
      templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
      tierModelOverrides: undefined,
      residentMainModelSelection: rootModelSelection,
      preferredLocale: "en",
    });

    // Re-render as enabled -> shows strategy label, Advanced section, and compact 3-row tier table
    await screen.rerender(
      <StrictMode>
        <CoordinatorModeControl
          coordinatorMode={{
            enabled: true,
            strategy: "auto",
            templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
          }}
          settings={SETTINGS_WITH_CUSTOM_TEMPLATE}
          providers={PROVIDERS}
          projectId={null}
          rootModelSelection={rootModelSelection}
          onChange={onChange}
        />
      </StrictMode>,
    );

    await expect.element(trigger).toHaveTextContent("Auto");
    await userEvent.click(page.getByTestId("coordinator-advanced-toggle"));
    await expect
      .element(page.getByTestId("coordinator-preview-model-L0"))
      .toHaveTextContent("Vendor Flagship Pro");
    await expect
      .element(page.getByTestId("coordinator-preview-source-L0"))
      .toHaveTextContent("Follows current");
    await expect
      .element(page.getByTestId("coordinator-preview-model-L1"))
      .toHaveTextContent("Vendor Flagship Pro");
    await expect
      .element(page.getByTestId("coordinator-preview-source-L1"))
      .toHaveTextContent("Follows current");
    await expect
      .element(page.getByTestId("coordinator-preview-model-L2"))
      .toHaveTextContent("Vendor Flagship Pro");
    await expect.element(page.getByTestId("coordinator-l2-follow-hint")).toBeVisible();
    expect(page.getByTestId("coordinator-mode-popover").element().textContent).toContain("Code");

    await userEvent.click(page.getByTestId("coordinator-template-select"));
    await userEvent.click(page.getByTestId(`coordinator-template-option-${CUSTOM_TEMPLATE_ID}`));
    expect(onChange).toHaveBeenLastCalledWith({
      enabled: true,
      strategy: "auto",
      source: "user_menu",
      templateId: CUSTOM_TEMPLATE_ID,
      tierModelOverrides: undefined,
      preferredLocale: "en",
    });

    // Re-render with custom template -> L1 Pinned, L2 Unavailable with warning reason
    await screen.rerender(
      <StrictMode>
        <CoordinatorModeControl
          coordinatorMode={{ enabled: true, strategy: "auto", templateId: CUSTOM_TEMPLATE_ID }}
          settings={SETTINGS_WITH_CUSTOM_TEMPLATE}
          providers={PROVIDERS}
          projectId={null}
          rootModelSelection={rootModelSelection}
          onChange={onChange}
        />
      </StrictMode>,
    );

    await expect
      .element(page.getByTestId("coordinator-preview-source-L1"))
      .toHaveTextContent("Pinned");
    await expect.element(page.getByTestId("coordinator-preview-fallback-L2")).toBeVisible();
    await expect
      .element(page.getByTestId("coordinator-preview-source-L2"))
      .toHaveTextContent("Unavailable");

    // Click Manage templates -> navigates to /settings/threads
    await userEvent.click(page.getByTestId("coordinator-manage-templates"));
    expect(routerMocks.navigate).toHaveBeenCalledWith({ to: "/settings/threads" });
  });

  it("renders L1 Sub-Coordinator view with only L2 row and inherits root template on first opt-in", async () => {
    const onChange = vi.fn<(next: ThreadCoordinatorMode) => void>();
    const bModelSelection = createModelSelection(ALPHA_INSTANCE_ID, "vendor-balanced-standard");

    await using screen = await render(
      <ZhWrapper>
        <CoordinatorModeControl
          coordinatorMode={null}
          callerTier="L1"
          inheritedRootTemplateId={GENERAL_BATCH_COORDINATOR_ROLE_TEMPLATE_ID}
          settings={SETTINGS_WITH_CUSTOM_TEMPLATE}
          providers={PROVIDERS}
          projectId={null}
          rootModelSelection={bModelSelection}
          onChange={onChange}
        />
      </ZhWrapper>,
    );

    const trigger = page.getByTestId("coordinator-mode-trigger");
    await expect.element(trigger).toHaveTextContent("子总控");
    await userEvent.click(trigger);

    const popover = page.getByTestId("coordinator-mode-popover");
    await expect.element(popover).toBeVisible();
    expect(popover.element().textContent).toContain("子总控 (L1)");

    await userEvent.click(page.getByTestId("coordinator-mode-toggle"));
    expect(onChange).toHaveBeenLastCalledWith({
      enabled: true,
      strategy: "auto",
      source: "user_menu",
      templateId: GENERAL_BATCH_COORDINATOR_ROLE_TEMPLATE_ID,
      tierModelOverrides: undefined,
      residentMainModelSelection: bModelSelection,
      preferredLocale: "zh",
    });

    await screen.rerender(
      <ZhWrapper>
        <CoordinatorModeControl
          coordinatorMode={{
            enabled: true,
            strategy: "auto",
            templateId: GENERAL_BATCH_COORDINATOR_ROLE_TEMPLATE_ID,
          }}
          callerTier="L1"
          inheritedRootTemplateId={GENERAL_BATCH_COORDINATOR_ROLE_TEMPLATE_ID}
          settings={SETTINGS_WITH_CUSTOM_TEMPLATE}
          providers={PROVIDERS}
          projectId={null}
          rootModelSelection={bModelSelection}
          onChange={onChange}
        />
      </ZhWrapper>,
    );

    expect(document.querySelector('[data-testid="coordinator-preview-tier-L0"]')).toBeNull();
    expect(document.querySelector('[data-testid="coordinator-preview-tier-L1"]')).toBeNull();
    await expect
      .element(page.getByTestId("coordinator-preview-model-L2"))
      .toHaveTextContent("Vendor Balanced Standard");
    await expect
      .element(page.getByTestId("coordinator-preview-source-L2"))
      .toHaveTextContent("跟随当前");
    const enabledText = popover.element().textContent ?? "";
    expect(enabledText).toContain("通用");
  });

  it("renders natural Chinese copy in zh-CN mode for both disabled and enabled L0 states", async () => {
    const rootModelSelection = createModelSelection(ALPHA_INSTANCE_ID, "vendor-flagship-pro");

    await using screen = await render(
      <ZhWrapper>
        <CoordinatorModeControl
          coordinatorMode={{ enabled: false, templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID }}
          settings={SETTINGS_WITH_CUSTOM_TEMPLATE}
          providers={PROVIDERS}
          projectId={null}
          rootModelSelection={rootModelSelection}
          onChange={vi.fn()}
        />
      </ZhWrapper>,
    );

    const trigger = page.getByTestId("coordinator-mode-trigger");
    await expect.element(trigger).toHaveTextContent("协作");
    await userEvent.click(trigger);

    const popover = page.getByTestId("coordinator-mode-popover");
    await expect.element(popover).toBeVisible();
    const disabledPopoverText = popover.element().textContent ?? "";
    expect(disabledPopoverText).toContain("普通对话");
    expect(disabledPopoverText).toContain("自动");
    expect(disabledPopoverText).toContain("模型接力");
    expect(disabledPopoverText).toContain("后台拆分");
    expect(disabledPopoverText).toContain("管理模板");

    await screen.rerender(
      <ZhWrapper>
        <CoordinatorModeControl
          coordinatorMode={{
            enabled: true,
            strategy: "auto",
            templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
          }}
          settings={SETTINGS_WITH_CUSTOM_TEMPLATE}
          providers={PROVIDERS}
          projectId={null}
          rootModelSelection={rootModelSelection}
          onChange={vi.fn()}
        />
      </ZhWrapper>,
    );

    await expect.element(trigger).toHaveTextContent("自动");
    await userEvent.click(page.getByTestId("coordinator-advanced-toggle"));
    await expect
      .element(page.getByTestId("coordinator-preview-source-L0"))
      .toHaveTextContent("跟随当前");
    await expect
      .element(page.getByTestId("coordinator-preview-source-L1"))
      .toHaveTextContent("跟随当前");
    const enabledPopoverText = popover.element().textContent ?? "";
    expect(enabledPopoverText).toContain("模板");
    expect(enabledPopoverText).toContain("代码");
  });

  it("lets L0 and L1 pick per-thread tier models inline, override pinned template tiers back to follow-current, preserve overrides on toggle, and reset to template", async () => {
    const onChange = vi.fn<(next: ThreadCoordinatorMode) => void>();
    const rootModelSelection = createModelSelection(ALPHA_INSTANCE_ID, "vendor-flagship-pro");

    await using screen = await render(
      <EnWrapper>
        <CoordinatorModeControl
          coordinatorMode={{ enabled: true, templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID }}
          settings={SETTINGS_WITH_CUSTOM_TEMPLATE}
          providers={PROVIDERS}
          projectId={null}
          rootModelSelection={rootModelSelection}
          onChange={onChange}
        />
      </EnWrapper>,
    );

    await userEvent.click(page.getByTestId("coordinator-mode-trigger"));
    await expect.element(page.getByTestId("coordinator-mode-popover")).toBeVisible();
    expect(document.querySelector('[data-testid="coordinator-reset-overrides"]')).toBeNull();

    // Pick a custom L2 model directly inside the bottom-bar popover.
    await userEvent.click(page.getByTestId("coordinator-preview-picker-L2"));
    await userEvent.click(
      page.getByTestId(`coordinator-preview-option-L2-${ALPHA_INSTANCE_ID}-vendor-fast-mini`),
    );
    const expectedWithL2Override: ThreadCoordinatorMode = {
      enabled: true,
      source: "user_menu",
      templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
      tierModelOverrides: {
        L2: createModelSelection(ALPHA_INSTANCE_ID, "vendor-fast-mini"),
      },
      preferredLocale: "en",
    };
    expect(onChange).toHaveBeenLastCalledWith(expectedWithL2Override);

    await screen.rerender(
      <EnWrapper>
        <CoordinatorModeControl
          coordinatorMode={expectedWithL2Override}
          settings={SETTINGS_WITH_CUSTOM_TEMPLATE}
          providers={PROVIDERS}
          projectId={null}
          rootModelSelection={rootModelSelection}
          onChange={onChange}
        />
      </EnWrapper>,
    );

    await expect
      .element(page.getByTestId("coordinator-preview-model-L2"))
      .toHaveTextContent("Vendor Fast Mini");
    await expect
      .element(page.getByTestId("coordinator-preview-source-L2"))
      .toHaveTextContent("This thread");
    await expect.element(page.getByTestId("coordinator-reset-overrides")).toBeVisible();

    // Toggling off preserves per-thread tierModelOverrides.
    await userEvent.click(page.getByTestId("coordinator-mode-toggle"));
    expect(onChange).toHaveBeenLastCalledWith({
      enabled: false,
      strategy: "off",
      source: "user_menu",
      templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
      tierModelOverrides: {
        L2: createModelSelection(ALPHA_INSTANCE_ID, "vendor-fast-mini"),
      },
      preferredLocale: "en",
    });

    // Resetting overrides clears tierModelOverrides cleanly.
    await userEvent.click(page.getByTestId("coordinator-reset-overrides"));
    expect(onChange).toHaveBeenLastCalledWith({
      enabled: true,
      source: "user_menu",
      templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
      tierModelOverrides: undefined,
      preferredLocale: "en",
    });

    // On a pinned template (L1 pinned), user can override L1 back to Follow current thread.
    await screen.rerender(
      <EnWrapper>
        <CoordinatorModeControl
          coordinatorMode={{ enabled: true, templateId: CUSTOM_TEMPLATE_ID }}
          settings={SETTINGS_WITH_CUSTOM_TEMPLATE}
          providers={PROVIDERS}
          projectId={null}
          rootModelSelection={rootModelSelection}
          onChange={onChange}
        />
      </EnWrapper>,
    );
    await userEvent.click(page.getByTestId("coordinator-preview-picker-L1"));
    await userEvent.click(page.getByTestId("coordinator-preview-option-L1-follow"));
    expect(onChange).toHaveBeenLastCalledWith({
      enabled: true,
      source: "user_menu",
      templateId: CUSTOM_TEMPLATE_ID,
      tierModelOverrides: {
        L1: null,
      },
      preferredLocale: "en",
    });

    // In L1 Sub-Coordinator mode, user can override L2 inline too.
    await screen.rerender(
      <ZhWrapper>
        <CoordinatorModeControl
          coordinatorMode={{
            enabled: true,
            templateId: GENERAL_BATCH_COORDINATOR_ROLE_TEMPLATE_ID,
          }}
          callerTier="L1"
          settings={SETTINGS_WITH_CUSTOM_TEMPLATE}
          providers={PROVIDERS}
          projectId={null}
          rootModelSelection={createModelSelection(ALPHA_INSTANCE_ID, "vendor-balanced-standard")}
          onChange={onChange}
        />
      </ZhWrapper>,
    );
    await userEvent.click(page.getByTestId("coordinator-mode-trigger"));
    await expect.element(page.getByTestId("coordinator-mode-popover")).toBeVisible();
    await userEvent.click(page.getByTestId("coordinator-preview-picker-L2"));
    await userEvent.click(
      page.getByTestId(`coordinator-preview-option-L2-${ALPHA_INSTANCE_ID}-vendor-flagship-pro`),
    );
    const expectedL1Override: ThreadCoordinatorMode = {
      enabled: true,
      source: "user_menu",
      templateId: GENERAL_BATCH_COORDINATOR_ROLE_TEMPLATE_ID,
      tierModelOverrides: {
        L2: createModelSelection(ALPHA_INSTANCE_ID, "vendor-flagship-pro"),
      },
      preferredLocale: "zh",
    };
    expect(onChange).toHaveBeenLastCalledWith(expectedL1Override);

    await screen.rerender(
      <ZhWrapper>
        <CoordinatorModeControl
          coordinatorMode={expectedL1Override}
          callerTier="L1"
          settings={SETTINGS_WITH_CUSTOM_TEMPLATE}
          providers={PROVIDERS}
          projectId={null}
          rootModelSelection={createModelSelection(ALPHA_INSTANCE_ID, "vendor-balanced-standard")}
          onChange={onChange}
        />
      </ZhWrapper>,
    );
    await expect
      .element(page.getByTestId("coordinator-preview-source-L2"))
      .toHaveTextContent("当前会话");
    await expect
      .element(page.getByTestId("coordinator-reset-overrides"))
      .toHaveTextContent("恢复模板默认");
  });

  it("guards duplicate strategy clicks, keeps legacy badge distinct from explicit strategies, and displays mid-run switch receipt + stage relay status", async () => {
    const onChange = vi.fn<(next: ThreadCoordinatorMode) => void>();
    const mainModel = createModelSelection(ALPHA_INSTANCE_ID, "vendor-flagship-pro");
    const stageModel = createModelSelection(ALPHA_INSTANCE_ID, "vendor-fast-mini");

    // 1) Legacy record (enabled: true, strategy omitted): shows Legacy badge, does not falsely check background_split.
    await using screen = await render(
      <EnWrapper>
        <CoordinatorModeControl
          coordinatorMode={{
            enabled: true,
            templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
          }}
          settings={SETTINGS_WITH_CUSTOM_TEMPLATE}
          providers={PROVIDERS}
          projectId={null}
          rootModelSelection={mainModel}
          onChange={onChange}
        />
      </EnWrapper>,
    );

    await userEvent.click(page.getByTestId("coordinator-mode-trigger"));
    await expect.element(page.getByTestId("coordinator-legacy-badge")).toBeVisible();
    await expect
      .element(page.getByTestId("coordinator-strategy-option-background_split"))
      .toHaveAttribute("aria-checked", "false");

    // Explicitly clicking background_split on a legacy thread opts into background_split.
    await userEvent.click(page.getByTestId("coordinator-strategy-option-background_split"));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ enabled: true, strategy: "background_split" }),
    );

    // 2) Active stage relay + mid-run switch receipt: shows distinct resident main vs stage executor and guards duplicate click.
    onChange.mockClear();
    await screen.rerender(
      <EnWrapper>
        <CoordinatorModeControl
          coordinatorMode={{
            enabled: true,
            strategy: "model_relay",
            activeRoute: "model_relay",
            templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
            residentMainModelSelection: mainModel,
            stageModelSelection: stageModel,
            switchReceipt: {
              policyVersion: 3,
              requestedStrategy: "model_relay",
              status: "delivered",
              deliveryKind: "safe_steer",
              boundTaskId: "task:1",
              boundRunId: "run:1",
              boundStageId: "stage-1",
              updatedAt: "2026-10-01T12:00:00.000Z" as never,
            },
          }}
          settings={SETTINGS_WITH_CUSTOM_TEMPLATE}
          providers={PROVIDERS}
          projectId={null}
          rootModelSelection={mainModel}
          isRunning={true}
          onChange={onChange}
        />
      </EnWrapper>,
    );

    await expect.element(page.getByTestId("coordinator-stage-relay-status")).toBeVisible();
    expect(page.getByTestId("coordinator-stage-relay-status").element().textContent).toContain(
      "Vendor Flagship Pro",
    );
    expect(page.getByTestId("coordinator-stage-relay-status").element().textContent).toContain(
      "Vendor Fast Mini",
    );
    await expect
      .element(page.getByTestId("coordinator-switch-receipt"))
      .toHaveAttribute("data-switch-status", "delivered");

    // Clicking the already-selected non-legacy strategy ("model_relay") is a no-op (no duplicate dispatch).
    await userEvent.click(page.getByTestId("coordinator-strategy-option-model_relay"));
    expect(onChange).not.toHaveBeenCalled();
  });

  it("updates L0 Plan & coordinate to follow rootModelSelection instead of staying stuck on a stale unavailable residentMainModelSelection", async () => {
    const betaInstanceId = ProviderInstanceId.make("inst-beta");
    const staleBrokenModel = createModelSelection(ALPHA_INSTANCE_ID, "vendor-flagship-pro");
    const healthyModel = createModelSelection(betaInstanceId, "vendor-balanced-standard");
    const providersWithBrokenAlpha: ReadonlyArray<ServerProvider> = [
      {
        ...PROVIDERS[0]!,
        status: "error",
        message:
          "Claude Agent CLI is installed but failed to run. Timed out while running command.",
      },
      makeProvider({
        instanceId: "inst-beta",
        displayName: "Beta Provider",
        models: [{ slug: "vendor-balanced-standard", name: "Vendor Balanced Standard" }],
      }),
    ];

    await using _screen = await render(
      <EnWrapper>
        <CoordinatorModeControl
          coordinatorMode={{
            enabled: true,
            strategy: "auto",
            templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
            residentMainModelSelection: staleBrokenModel,
          }}
          settings={SETTINGS_WITH_CUSTOM_TEMPLATE}
          providers={providersWithBrokenAlpha}
          projectId={null}
          rootModelSelection={healthyModel}
          onChange={vi.fn()}
        />
      </EnWrapper>,
    );

    await userEvent.click(page.getByTestId("coordinator-mode-trigger"));
    await userEvent.click(page.getByTestId("coordinator-advanced-toggle"));

    await expect
      .element(page.getByTestId("coordinator-preview-model-L0"))
      .toHaveTextContent("Vendor Balanced Standard");
    await expect
      .element(page.getByTestId("coordinator-preview-source-L0"))
      .toHaveTextContent("Follows current");
    expect(document.querySelector('[data-testid="coordinator-preview-fallback-L0"]')).toBeNull();
  });

  it("renders L0/L1/L2 effort selectors, preserves options across tier model switches, enforces parent runtimeMode ceiling on childRuntimeMode, and syncs root L0 model+options on 1-click template switch", async () => {
    const antigravityId = ProviderInstanceId.make("inst-antigravity");
    const claudeId = ProviderInstanceId.make("inst-claude");
    const carbonTemplateId = CoordinatorRoleTemplateId.make("carbon-resident");
    const fableTemplateId = CoordinatorRoleTemplateId.make("fable-resident");

    const carbonSelection = createModelSelection(antigravityId, "gemini-4-carbon", [
      { id: "thought_level", value: "high" },
    ]);
    const fableSelection = createModelSelection(claudeId, "claude-fable-5-2", [
      { id: "effort", value: "max" },
    ]);
    const neonDefaultSelection = createModelSelection(antigravityId, "gemini-4-neon");

    const richProviders: ReadonlyArray<ServerProvider> = [
      {
        ...makeProvider({
          instanceId: "inst-antigravity",
          displayName: "Antigravity",
          models: [],
        }),
        driver: ProviderDriverKind.make("antigravity"),
        models: [
          {
            slug: "gemini-4-carbon",
            name: "Gemini 4 Carbon",
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: "thought_level",
                  role: "reasoning",
                  label: "Thinking",
                  type: "select",
                  options: [
                    { id: "low", label: "Low" },
                    { id: "medium", label: "Medium", isDefault: true },
                    { id: "high", label: "High" },
                    { id: "xhigh", label: "Extra High" },
                  ],
                },
              ],
            },
          },
          {
            slug: "gemini-4-neon",
            name: "Gemini 4 Neon",
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: "thought_level",
                  role: "reasoning",
                  label: "Thinking",
                  type: "select",
                  options: [
                    { id: "low", label: "Low" },
                    { id: "medium", label: "Medium", isDefault: true },
                    { id: "high", label: "High" },
                    { id: "xhigh", label: "Extra High" },
                  ],
                },
              ],
            },
          },
        ],
      },
      {
        ...makeProvider({
          instanceId: "inst-claude",
          displayName: "Claude",
          models: [],
        }),
        driver: ProviderDriverKind.make("claudeAgent"),
        models: [
          {
            slug: "claude-fable-5-2",
            name: "Fable 5.2",
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: "effort",
                  role: "reasoning",
                  label: "Effort",
                  type: "select",
                  options: [
                    { id: "low", label: "Low" },
                    { id: "medium", label: "Medium", isDefault: true },
                    { id: "high", label: "High" },
                    { id: "max", label: "Max" },
                  ],
                },
              ],
            },
          },
        ],
      },
    ];

    const settingsWithResidentTemplates: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      coordinatorRoleTemplates: {
        [carbonTemplateId]: {
          name: "Gemini 4 Carbon Resident Auto-Coordinator",
          description: "",
          mode: "code",
          preferDelegation: true,
          delegationStrategy: "tiered",
          instructions: "",
          tierModels: {
            L0: carbonSelection,
            L1: createModelSelection(antigravityId, "gemini-4-neon", [
              { id: "thought_level", value: "medium" },
            ]),
            L2: neonDefaultSelection,
          },
        },
        [fableTemplateId]: {
          name: "Fable 5.2 Resident Auto-Coordinator",
          description: "",
          mode: "code",
          preferDelegation: true,
          delegationStrategy: "tiered",
          instructions: "",
          tierModels: {
            L0: fableSelection,
            L1: createModelSelection(antigravityId, "gemini-4-neon", [
              { id: "thought_level", value: "high" },
            ]),
            L2: null,
          },
        },
      },
    };

    const onChange = vi.fn<(next: ThreadCoordinatorMode) => void>();
    const onChangeRootModelSelection = vi.fn();

    await using screen = await render(
      <EnWrapper>
        <CoordinatorModeControl
          coordinatorMode={{
            enabled: true,
            strategy: "auto",
            templateId: carbonTemplateId,
            residentMainModelSelection: carbonSelection,
          }}
          settings={settingsWithResidentTemplates}
          providers={richProviders}
          projectId={null}
          rootModelSelection={carbonSelection}
          runtimeMode="auto-accept-edits"
          onChange={onChange}
          onChangeRootModelSelection={onChangeRootModelSelection}
        />
      </EnWrapper>,
    );

    await userEvent.click(page.getByTestId("coordinator-mode-trigger"));
    await expect.element(page.getByTestId("coordinator-mode-popover")).toBeVisible();

    // 1) Template selector & Subtask permission are surfaced directly in the main popover (Advanced still collapsed!).
    await expect.element(page.getByTestId("coordinator-template-select")).toBeVisible();
    await expect
      .element(page.getByTestId("coordinator-child-runtime-mode-select"))
      .toHaveTextContent("Same as parent (Auto-accept edits)");

    // 2) Subtask permission respects parent runtimeMode ceiling ("auto-accept-edits").
    await userEvent.click(page.getByTestId("coordinator-child-runtime-mode-select"));
    await expect
      .element(page.getByTestId("coordinator-child-runtime-mode-option-full-access"))
      .toHaveAttribute("data-disabled");
    await expect
      .element(page.getByTestId("coordinator-child-runtime-mode-option-auto"))
      .toHaveAttribute("data-disabled");
    await userEvent.click(
      page.getByTestId("coordinator-child-runtime-mode-option-approval-required"),
    );
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        enabled: true,
        strategy: "auto",
        templateId: carbonTemplateId,
        childRuntimeMode: "approval-required",
      }),
    );

    // 3) 1-click template switch syncs BOTH residentMainModelSelection AND root modelSelection (with options).
    onChange.mockClear();
    onChangeRootModelSelection.mockClear();
    await userEvent.click(page.getByTestId("coordinator-template-select"));
    await userEvent.click(page.getByTestId(`coordinator-template-option-${fableTemplateId}`));
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        enabled: true,
        strategy: "auto",
        templateId: fableTemplateId,
        tierModelOverrides: undefined,
        residentMainModelSelection: fableSelection,
      }),
    );
    expect(onChangeRootModelSelection).toHaveBeenCalledWith(fableSelection);

    // 4) Expand Advanced -> verify L0/L1/L2 effort selectors and updates.
    onChange.mockClear();
    onChangeRootModelSelection.mockClear();
    await userEvent.click(page.getByTestId("coordinator-advanced-toggle"));
    await expect
      .element(page.getByTestId("coordinator-preview-effort-L0"))
      .toHaveTextContent("High");
    await expect
      .element(page.getByTestId("coordinator-preview-effort-L1"))
      .toHaveTextContent("Medium");
    await expect
      .element(page.getByTestId("coordinator-preview-effort-L2"))
      .toHaveTextContent("Medium");

    // Changing L0 effort calls root model selection handler AND updates residentMainModelSelection.
    await userEvent.click(page.getByTestId("coordinator-preview-effort-L0"));
    await userEvent.click(page.getByTestId("coordinator-preview-effort-option-L0-xhigh"));
    const expectedCarbonXhigh = createModelSelection(antigravityId, "gemini-4-carbon", [
      { id: "thought_level", value: "xhigh" },
    ]);
    expect(onChangeRootModelSelection).toHaveBeenCalledWith(expectedCarbonXhigh);
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        residentMainModelSelection: expectedCarbonXhigh,
      }),
    );

    // Changing L1 effort stores tierModelOverrides.L1 with updated options.
    onChange.mockClear();
    await userEvent.click(page.getByTestId("coordinator-preview-effort-L1"));
    await userEvent.click(page.getByTestId("coordinator-preview-effort-option-L1-high"));
    const expectedL1High = createModelSelection(antigravityId, "gemini-4-neon", [
      { id: "thought_level", value: "high" },
    ]);
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        tierModelOverrides: {
          L1: expectedL1High,
        },
      }),
    );

    // Rerender with L1 override (thought_level: high) -> switching L1 to Claude Fable 5.2 preserves compatible effort ("high").
    await screen.rerender(
      <EnWrapper>
        <CoordinatorModeControl
          coordinatorMode={{
            enabled: true,
            strategy: "auto",
            templateId: carbonTemplateId,
            residentMainModelSelection: carbonSelection,
            tierModelOverrides: { L1: expectedL1High },
          }}
          settings={settingsWithResidentTemplates}
          providers={richProviders}
          projectId={null}
          rootModelSelection={carbonSelection}
          runtimeMode="full-access"
          onChange={onChange}
          onChangeRootModelSelection={onChangeRootModelSelection}
        />
      </EnWrapper>,
    );
    onChange.mockClear();
    await userEvent.click(page.getByTestId("coordinator-preview-picker-L1"));
    await userEvent.click(
      page.getByTestId(`coordinator-preview-option-L1-${claudeId}-claude-fable-5-2`),
    );
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        tierModelOverrides: {
          L1: createModelSelection(claudeId, "claude-fable-5-2", [{ id: "effort", value: "high" }]),
        },
      }),
    );
  });
});
