import {
  CoordinatorRoleTemplateId,
  DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type CoordinatorReviewRecord,
  type ServerProvider,
  type ServerSettings,
  type ServerSettingsPatch,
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

import { AiReviewReceiptCard, CoordinatorModeControl } from "./CoordinatorModeControl";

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
  it("lists only 3 strategies (off/auto/background_split), omits Scene footer, always shows template bar, and navigates to settings", async () => {
    routerMocks.navigate.mockReset();
    const onChange = vi.fn<(next: ThreadCoordinatorMode) => void>();
    const rootModelSelection = createModelSelection(ALPHA_INSTANCE_ID, "vendor-flagship-pro");

    await using screen = await render(
      <EnWrapper>
        <CoordinatorModeControl
          coordinatorMode={{ enabled: false, templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID }}
          settings={DEFAULT_SERVER_SETTINGS}
          providers={PROVIDERS}
          projectId={null}
          rootModelSelection={rootModelSelection}
          onChange={onChange}
        />
      </EnWrapper>,
    );

    const trigger = page.getByTestId("coordinator-mode-trigger");
    await expect.element(trigger).toHaveAttribute("data-coordinator-enabled", "false");
    await expect.element(trigger).toHaveTextContent("Normal");
    expect(trigger.element().textContent).toBe("Normal");
    await expect.element(trigger).toHaveAttribute("aria-label", "Collaboration: Normal chat");
    await userEvent.click(trigger);

    await expect.element(page.getByTestId("coordinator-mode-popover")).toBeVisible();
    await expect.element(page.getByTestId("coordinator-strategy-list")).toBeVisible();
    await expect.element(page.getByTestId("coordinator-strategy-option-off")).toBeVisible();
    await expect.element(page.getByTestId("coordinator-strategy-option-auto")).toBeVisible();
    await expect
      .element(page.getByTestId("coordinator-strategy-option-background_split"))
      .toBeVisible();
    expect(
      document.querySelector('[data-testid="coordinator-strategy-option-model_relay"]'),
    ).toBeNull();
    expect(
      document.querySelector('[data-testid="coordinator-strategy-option-split_and_relay"]'),
    ).toBeNull();
    await expect.element(page.getByTestId("coordinator-mode-disabled-summary")).toBeVisible();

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

    // Re-render as enabled with ONLY the single built-in "default" template -> template bar still visible, no Scene badge, no L2 follow hint.
    await screen.rerender(
      <EnWrapper>
        <CoordinatorModeControl
          coordinatorMode={{
            enabled: true,
            strategy: "auto",
            templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
          }}
          settings={DEFAULT_SERVER_SETTINGS}
          providers={PROVIDERS}
          projectId={null}
          rootModelSelection={rootModelSelection}
          onChange={onChange}
        />
      </EnWrapper>,
    );

    await expect.element(trigger).toHaveTextContent("Auto · Default");
    expect(trigger.element().textContent).toBe("Auto · Default");
    await expect
      .element(trigger)
      .toHaveAttribute("data-coordinator-template", DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID);
    await expect
      .element(trigger)
      .toHaveAttribute("aria-label", "Collaboration: Auto · Default Coordinator");
    await expect.element(page.getByTestId("coordinator-template-select")).toBeVisible();
    await expect.element(page.getByTestId("coordinator-preview-picker-L0")).toBeVisible();
    await expect.element(page.getByTestId("coordinator-preview-picker-L1")).toBeVisible();
    await expect.element(page.getByTestId("coordinator-preview-picker-L2")).toBeVisible();
    expect(document.querySelector('[data-testid="coordinator-scene-badge"]')).toBeNull();
    expect(document.querySelector('[data-testid="coordinator-l2-follow-hint"]')).toBeNull();

    // Click Manage templates -> navigates to /settings/threads
    await userEvent.click(page.getByTestId("coordinator-manage-templates"));
    expect(routerMocks.navigate).toHaveBeenCalledWith({ to: "/settings/threads" });
  });

  it("renders natural Chinese copy in zh-CN mode without legacy model_relay copy", async () => {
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
    await expect.element(trigger).toHaveTextContent("普通");
    expect(trigger.element().textContent).toBe("普通");
    await userEvent.click(trigger);

    const popover = page.getByTestId("coordinator-mode-popover");
    await expect.element(popover).toBeVisible();
    const disabledPopoverText = popover.element().textContent ?? "";
    expect(disabledPopoverText).toContain("普通对话");
    expect(disabledPopoverText).toContain("自动");
    expect(disabledPopoverText).toContain("后台拆分");
    expect(disabledPopoverText).not.toContain("模型接力");
    expect(disabledPopoverText).toContain("管理模板");

    await screen.rerender(
      <ZhWrapper>
        <CoordinatorModeControl
          coordinatorMode={{
            enabled: true,
            strategy: "auto",
            templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
            tierModelOverrides: {
              L2: createModelSelection(ALPHA_INSTANCE_ID, "vendor-fast-mini"),
            },
          }}
          settings={SETTINGS_WITH_CUSTOM_TEMPLATE}
          providers={PROVIDERS}
          projectId={null}
          rootModelSelection={rootModelSelection}
          onChange={vi.fn()}
        />
      </ZhWrapper>,
    );

    await expect.element(trigger).toHaveTextContent("自动 · 默认");
    expect(trigger.element().textContent).toBe("自动 · 默认");
    await expect
      .element(trigger)
      .toHaveAttribute("data-coordinator-template", DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID);
    expect(trigger.element().getAttribute("aria-label")).toBe("协作：自动 · 默认协作");
    await expect
      .element(page.getByTestId("coordinator-session-only-badge"))
      .toHaveTextContent("仅当前会话生效");
    const enabledPopoverText = popover.element().textContent ?? "";
    expect(enabledPopoverText).toContain("条件专长路由");
    expect(enabledPopoverText).toContain("审查模型");
    expect(enabledPopoverText).toContain("限额/故障替补");
  });

  it("enforces session-only draft semantics, editable L0, Follow L0 on L1/L2, inline Save/Save-As/Reset/Default/Delete", async () => {
    const onChange = vi.fn<(next: ThreadCoordinatorMode) => void>();
    const onChangeRootModelSelection = vi.fn();
    const onUpdateSettings = vi.fn<(patch: ServerSettingsPatch) => void>();
    const rootModelSelection = createModelSelection(ALPHA_INSTANCE_ID, "vendor-flagship-pro");

    await using screen = await render(
      <EnWrapper>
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
          onChangeRootModelSelection={onChangeRootModelSelection}
          onUpdateSettings={onUpdateSettings}
        />
      </EnWrapper>,
    );

    await userEvent.click(page.getByTestId("coordinator-mode-trigger"));
    expect(document.querySelector('[data-testid="coordinator-session-only-badge"]')).toBeNull();

    // Edit L0 model directly inside the panel -> updates tierModelOverrides.L0 AND rootModelSelection, NEVER mutates ServerSettings!
    await userEvent.click(page.getByTestId("coordinator-preview-picker-L0"));
    await userEvent.click(
      page.getByTestId(
        `coordinator-preview-option-L0-${ALPHA_INSTANCE_ID}-vendor-balanced-standard`,
      ),
    );
    const expectedL0 = createModelSelection(ALPHA_INSTANCE_ID, "vendor-balanced-standard");
    expect(onUpdateSettings).not.toHaveBeenCalled();
    expect(onChangeRootModelSelection).toHaveBeenCalledWith(expectedL0);
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        tierModelOverrides: { L0: expectedL0 },
        residentMainModelSelection: expectedL0,
      }),
    );

    // Check L1 dropdown shows "Follow L0".
    await userEvent.click(page.getByTestId("coordinator-preview-picker-L1"));
    await expect
      .element(page.getByTestId("coordinator-preview-option-L1-follow"))
      .toHaveTextContent("Follow L0");
    await userEvent.click(
      page.getByTestId(`coordinator-preview-option-L1-${ALPHA_INSTANCE_ID}-vendor-fast-mini`),
    );
    expect(onUpdateSettings).not.toHaveBeenCalled();

    // Re-render with session override on built-in template -> shows Session only badge; Save opens Save-As form.
    const modifiedBuiltInMode: ThreadCoordinatorMode = {
      enabled: true,
      strategy: "auto",
      templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
      tierModelOverrides: { L0: expectedL0 },
      residentMainModelSelection: expectedL0,
    };
    await screen.rerender(
      <EnWrapper>
        <CoordinatorModeControl
          coordinatorMode={modifiedBuiltInMode}
          settings={SETTINGS_WITH_CUSTOM_TEMPLATE}
          providers={PROVIDERS}
          projectId={null}
          rootModelSelection={expectedL0}
          onChange={onChange}
          onChangeRootModelSelection={onChangeRootModelSelection}
          onUpdateSettings={onUpdateSettings}
        />
      </EnWrapper>,
    );

    await expect
      .element(page.getByTestId("coordinator-session-only-badge"))
      .toHaveTextContent("Session only");
    await userEvent.click(page.getByTestId("coordinator-template-save"));
    await expect.element(page.getByTestId("coordinator-template-save-as-form")).toBeVisible();
    await userEvent.fill(page.getByTestId("coordinator-template-save-as-input"), "My Fast Team");
    await userEvent.click(page.getByTestId("coordinator-template-save-as-default-checkbox"));
    await userEvent.click(page.getByTestId("coordinator-template-save-as-confirm"));

    expect(onUpdateSettings).toHaveBeenCalledWith({
      coordinatorRoleTemplates: {
        "my-fast-team": expect.objectContaining({
          name: "My Fast Team",
          tierModels: expect.objectContaining({ L0: expectedL0 }),
        }),
      },
      defaultCoordinatorRoleTemplateId: "my-fast-team",
    });
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        templateId: "my-fast-team",
        tierModelOverrides: undefined,
      }),
    );

    // On a custom template, Save updates the custom template directly, Set Default and Delete work inline.
    onUpdateSettings.mockClear();
    onChange.mockClear();
    await screen.rerender(
      <EnWrapper>
        <CoordinatorModeControl
          coordinatorMode={{
            enabled: true,
            strategy: "auto",
            templateId: CUSTOM_TEMPLATE_ID,
            fallbackModelSelection: createModelSelection(ALPHA_INSTANCE_ID, "vendor-fast-mini"),
          }}
          settings={SETTINGS_WITH_CUSTOM_TEMPLATE}
          providers={PROVIDERS}
          projectId={null}
          rootModelSelection={rootModelSelection}
          onChange={onChange}
          onUpdateSettings={onUpdateSettings}
        />
      </EnWrapper>,
    );

    await userEvent.click(page.getByTestId("coordinator-template-save"));
    expect(onUpdateSettings).toHaveBeenCalledWith({
      coordinatorRoleTemplates: {
        [CUSTOM_TEMPLATE_ID]: expect.objectContaining({
          name: "Architect Review",
          fallbackModelSelection: createModelSelection(ALPHA_INSTANCE_ID, "vendor-fast-mini"),
        }),
      },
    });

    await userEvent.click(page.getByTestId("coordinator-template-set-default"));
    expect(onUpdateSettings).toHaveBeenLastCalledWith({
      defaultCoordinatorRoleTemplateId: CUSTOM_TEMPLATE_ID,
    });

    await userEvent.click(page.getByTestId("coordinator-template-delete"));
    expect(onUpdateSettings).toHaveBeenLastCalledWith({
      coordinatorRoleTemplates: { [CUSTOM_TEMPLATE_ID]: null },
    });
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
      }),
    );
  });

  it("supports conditional specialist routes, unified reviewer model, fallback model, and review receipt failover notice", async () => {
    const onChange = vi.fn<(next: ThreadCoordinatorMode) => void>();
    const onUpdateSettings = vi.fn<(patch: ServerSettingsPatch) => void>();
    const rootModelSelection = createModelSelection(ALPHA_INSTANCE_ID, "vendor-flagship-pro");
    const reviewReceipt: CoordinatorReviewRecord = {
      reviewId: "rev-failover",
      kind: "delivery",
      mode: "single_turn",
      artifactVersion: "v2",
      status: "passed",
      verdictSummary: "Looks good",
      observedModel: "vendor-fast-mini",
      fallbackUsed: true,
      fallbackReason:
        "Primary reviewer hit quota; switched to fallback inst-alpha/vendor-fast-mini",
      createdAt: "2026-10-01T12:00:00.000Z" as never,
    };

    await using _screen = await render(
      <EnWrapper>
        <CoordinatorModeControl
          coordinatorMode={{
            enabled: true,
            strategy: "auto",
            templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
            latestReview: reviewReceipt,
          }}
          settings={DEFAULT_SERVER_SETTINGS}
          providers={PROVIDERS}
          projectId={null}
          rootModelSelection={rootModelSelection}
          onChange={onChange}
          onUpdateSettings={onUpdateSettings}
        />
      </EnWrapper>,
    );

    await userEvent.click(page.getByTestId("coordinator-mode-trigger"));

    // 1) Conditional specialist route: add rule, type condition -> persists in session ThreadCoordinatorMode only.
    await userEvent.click(page.getByTestId("coordinator-add-conditional-route"));
    const conditionInput = page.getByTestId("coordinator-conditional-route-condition-0");
    await expect.element(conditionInput).toBeVisible();
    await userEvent.fill(conditionInput, "UI aesthetics");
    expect(onUpdateSettings).not.toHaveBeenCalled();
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        conditionalRoutes: [
          expect.objectContaining({
            enabled: true,
            condition: "UI aesthetics",
          }),
        ],
      }),
    );

    // 2) Unified Reviewer model selector updates reviewModelSelection + singleTurnModelSelection + deepReviewModelSelection.
    await userEvent.click(page.getByTestId("coordinator-reviewer-model-select"));
    await userEvent.click(
      page.getByTestId(
        `coordinator-reviewer-model-option-${ALPHA_INSTANCE_ID}-vendor-balanced-standard`,
      ),
    );
    const expectedReviewer = createModelSelection(ALPHA_INSTANCE_ID, "vendor-balanced-standard");
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        reviewSettings: expect.objectContaining({
          reviewModelSelection: expectedReviewer,
          singleTurnModelSelection: expectedReviewer,
          deepReviewModelSelection: expectedReviewer,
        }),
      }),
    );

    // 3) Quota / outage fallback selector sets session fallbackModelSelection.
    await userEvent.click(page.getByTestId("coordinator-fallback-model-select"));
    await userEvent.click(
      page.getByTestId(`coordinator-fallback-model-option-${ALPHA_INSTANCE_ID}-vendor-fast-mini`),
    );
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        fallbackModelSelection: createModelSelection(ALPHA_INSTANCE_ID, "vendor-fast-mini"),
      }),
    );

    // 4) Review receipt renders inside the Collaboration panel with failover notice visible.
    await expect.element(page.getByTestId("ai-review-receipt-card")).toBeVisible();
    await expect.element(page.getByTestId("ai-review-receipt-fallback")).toBeVisible();
    expect(page.getByTestId("ai-review-receipt-fallback").element().textContent).toContain(
      "Primary reviewer hit quota",
    );
  });

  it("renders L1 Sub-Coordinator view with only L2 row and renders AiReviewReceiptCard standalone", async () => {
    const onChange = vi.fn<(next: ThreadCoordinatorMode) => void>();
    const bModelSelection = createModelSelection(ALPHA_INSTANCE_ID, "vendor-balanced-standard");

    await using screen = await render(
      <ZhWrapper>
        <CoordinatorModeControl
          coordinatorMode={{
            enabled: true,
            strategy: "auto",
            templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
          }}
          callerTier="L1"
          settings={DEFAULT_SERVER_SETTINGS}
          providers={PROVIDERS}
          projectId={null}
          rootModelSelection={bModelSelection}
          onChange={onChange}
        />
      </ZhWrapper>,
    );

    await userEvent.click(page.getByTestId("coordinator-mode-trigger"));
    expect(document.querySelector('[data-testid="coordinator-preview-tier-L0"]')).toBeNull();
    expect(document.querySelector('[data-testid="coordinator-preview-tier-L1"]')).toBeNull();
    await expect
      .element(page.getByTestId("coordinator-preview-model-L2"))
      .toHaveTextContent("Vendor Balanced Standard");
    expect(
      document.querySelector('[data-testid="coordinator-conditional-routes-section"]'),
    ).toBeNull();
    expect(document.querySelector('[data-testid="coordinator-review-section"]')).toBeNull();
    expect(document.querySelector('[data-testid="coordinator-fallback-section"]')).toBeNull();

    // Standalone AiReviewReceiptCard coverage
    await screen.rerender(
      <EnWrapper>
        <AiReviewReceiptCard
          record={{
            reviewId: "rev-1",
            kind: "plan",
            mode: "deep",
            artifactVersion: "v1",
            status: "changes_requested",
            blockingFindings: ["Missing migration test"],
            createdAt: "2026-10-01T12:00:00.000Z" as never,
          }}
        />
      </EnWrapper>,
    );
    await expect.element(page.getByTestId("ai-review-receipt-findings")).toBeVisible();
    expect(page.getByTestId("ai-review-receipt-findings").element().textContent).toContain(
      "Missing migration test",
    );
  });

  it("keeps session overrides intact when onUpdateSettings rejects during Save or Save-As", async () => {
    const onChange = vi.fn<(next: ThreadCoordinatorMode) => void>();
    const onUpdateSettings = vi
      .fn<(patch: ServerSettingsPatch) => Promise<void>>()
      .mockRejectedValue(new Error("save rejected"));
    const rootModelSelection = createModelSelection(ALPHA_INSTANCE_ID, "vendor-flagship-pro");

    await using screen = await render(
      <EnWrapper>
        <CoordinatorModeControl
          coordinatorMode={{
            enabled: true,
            strategy: "auto",
            templateId: CUSTOM_TEMPLATE_ID,
            fallbackModelSelection: createModelSelection(ALPHA_INSTANCE_ID, "vendor-fast-mini"),
          }}
          settings={SETTINGS_WITH_CUSTOM_TEMPLATE}
          providers={PROVIDERS}
          projectId={null}
          rootModelSelection={rootModelSelection}
          onChange={onChange}
          onUpdateSettings={onUpdateSettings}
        />
      </EnWrapper>,
    );

    await userEvent.click(page.getByTestId("coordinator-mode-trigger"));
    await userEvent.click(page.getByTestId("coordinator-template-save"));
    expect(onUpdateSettings).toHaveBeenCalledTimes(1);
    expect(onChange).not.toHaveBeenCalled();

    // Save-As rejection keeps Save-As form open and does not clear session overrides.
    await userEvent.click(page.getByTestId("coordinator-template-save-as"));
    await userEvent.fill(page.getByTestId("coordinator-template-save-as-input"), "Failing Team");
    await userEvent.click(page.getByTestId("coordinator-template-save-as-confirm"));
    expect(onUpdateSettings).toHaveBeenCalledTimes(2);
    expect(onChange).not.toHaveBeenCalled();
    await expect.element(page.getByTestId("coordinator-template-save-as-form")).toBeVisible();
    await screen.unmount();
  });

  it("auto-syncs root model to pinned L0 on enable/strategy/delete, skips on off/L1/stage-relay", async () => {
    const onChange = vi.fn<(next: ThreadCoordinatorMode) => void>();
    const onChangeRootModelSelection = vi.fn();
    const onUpdateSettings = vi.fn<(patch: ServerSettingsPatch) => void>();
    const staleModel = createModelSelection(ALPHA_INSTANCE_ID, "vendor-fast-mini");
    const pinnedL0 = createModelSelection(ALPHA_INSTANCE_ID, "vendor-flagship-pro");
    const defaultPinnedL0 = createModelSelection(ALPHA_INSTANCE_ID, "vendor-balanced-standard");
    const pinnedTemplateId = CoordinatorRoleTemplateId.make("pinned-l0");
    const settingsWithPinnedTemplates: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      defaultCoordinatorRoleTemplateId: pinnedTemplateId,
      coordinatorRoleTemplates: {
        [DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID]: {
          name: "Default Coordinator",
          description: "",
          mode: "code",
          preferDelegation: true,
          delegationStrategy: "tiered",
          tierModels: { L0: defaultPinnedL0, L1: null, L2: null },
          instructions: "",
        },
        [pinnedTemplateId]: {
          name: "Pinned L0 Team",
          description: "",
          mode: "code",
          preferDelegation: true,
          delegationStrategy: "tiered",
          tierModels: { L0: pinnedL0, L1: null, L2: null },
          instructions: "",
        },
      },
    };

    await using screen = await render(
      <EnWrapper>
        <CoordinatorModeControl
          coordinatorMode={{ enabled: false, strategy: "off", templateId: pinnedTemplateId }}
          settings={settingsWithPinnedTemplates}
          providers={PROVIDERS}
          projectId={null}
          rootModelSelection={staleModel}
          onChange={onChange}
          onChangeRootModelSelection={onChangeRootModelSelection}
          onUpdateSettings={onUpdateSettings}
        />
      </EnWrapper>,
    );

    await userEvent.click(page.getByTestId("coordinator-mode-trigger"));

    // 1) Toggle ON -> writes pinned L0 to residentMainModelSelection and notifies root model change.
    await userEvent.click(page.getByTestId("coordinator-mode-toggle"));
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        enabled: true,
        strategy: "auto",
        residentMainModelSelection: pinnedL0,
      }),
    );
    expect(onChangeRootModelSelection).toHaveBeenCalledTimes(1);
    expect(onChangeRootModelSelection).toHaveBeenLastCalledWith(pinnedL0);

    // 2) Switching strategy off -> Auto -> writes pinned L0 and notifies root model change.
    onChange.mockClear();
    onChangeRootModelSelection.mockClear();
    await userEvent.click(page.getByTestId("coordinator-strategy-option-auto"));
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        enabled: true,
        strategy: "auto",
        residentMainModelSelection: pinnedL0,
      }),
    );
    expect(onChangeRootModelSelection).toHaveBeenCalledTimes(1);
    expect(onChangeRootModelSelection).toHaveBeenLastCalledWith(pinnedL0);

    // 3) Switching strategy back to Normal chat (off) does NOT revert root model.
    onChange.mockClear();
    onChangeRootModelSelection.mockClear();
    await screen.rerender(
      <EnWrapper>
        <CoordinatorModeControl
          coordinatorMode={{
            enabled: true,
            strategy: "auto",
            templateId: pinnedTemplateId,
            residentMainModelSelection: pinnedL0,
          }}
          settings={settingsWithPinnedTemplates}
          providers={PROVIDERS}
          projectId={null}
          rootModelSelection={pinnedL0}
          onChange={onChange}
          onChangeRootModelSelection={onChangeRootModelSelection}
          onUpdateSettings={onUpdateSettings}
        />
      </EnWrapper>,
    );
    await userEvent.click(page.getByTestId("coordinator-strategy-option-off"));
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ enabled: false, strategy: "off" }),
    );
    expect(onChangeRootModelSelection).not.toHaveBeenCalled();

    // 4) Deleting current custom template while enabled syncs root model to fallback default template's pinned L0.
    onChange.mockClear();
    onChangeRootModelSelection.mockClear();
    await userEvent.click(page.getByTestId("coordinator-template-delete"));
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
        residentMainModelSelection: defaultPinnedL0,
      }),
    );
    expect(onChangeRootModelSelection).toHaveBeenCalledTimes(1);
    expect(onChangeRootModelSelection).toHaveBeenLastCalledWith(defaultPinnedL0);

    // 5) Stage relay active -> strategy change preserves residentMainModelSelection and skips root model sync.
    onChange.mockClear();
    onChangeRootModelSelection.mockClear();
    await screen.rerender(
      <EnWrapper>
        <CoordinatorModeControl
          coordinatorMode={{
            enabled: true,
            strategy: "auto",
            templateId: pinnedTemplateId,
            residentMainModelSelection: defaultPinnedL0,
            stageModelSelection: staleModel,
          }}
          settings={settingsWithPinnedTemplates}
          providers={PROVIDERS}
          projectId={null}
          rootModelSelection={staleModel}
          onChange={onChange}
          onChangeRootModelSelection={onChangeRootModelSelection}
          onUpdateSettings={onUpdateSettings}
        />
      </EnWrapper>,
    );
    await userEvent.click(page.getByTestId("coordinator-strategy-option-background_split"));
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        strategy: "background_split",
        residentMainModelSelection: defaultPinnedL0,
      }),
    );
    expect(onChangeRootModelSelection).not.toHaveBeenCalled();

    // 6) L1 sub-coordinator toggle never syncs L0 root model.
    onChange.mockClear();
    onChangeRootModelSelection.mockClear();
    await screen.rerender(
      <EnWrapper>
        <CoordinatorModeControl
          coordinatorMode={{ enabled: false, strategy: "off", templateId: pinnedTemplateId }}
          callerTier="L1"
          settings={settingsWithPinnedTemplates}
          providers={PROVIDERS}
          projectId={null}
          rootModelSelection={staleModel}
          onChange={onChange}
          onChangeRootModelSelection={onChangeRootModelSelection}
          onUpdateSettings={onUpdateSettings}
        />
      </EnWrapper>,
    );
    await userEvent.click(page.getByTestId("coordinator-mode-toggle"));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChangeRootModelSelection).not.toHaveBeenCalled();
  });

  it("renders all 5 compact trigger states and full aria-labels in English and zh-CN", async () => {
    const rootModelSelection = createModelSelection(ALPHA_INSTANCE_ID, "vendor-flagship-pro");
    const geminiTemplateId = CoordinatorRoleTemplateId.make("gemini-fable-gpt");
    const settingsWithTemplates: ServerSettings = {
      ...SETTINGS_WITH_CUSTOM_TEMPLATE,
      coordinatorRoleTemplates: {
        ...SETTINGS_WITH_CUSTOM_TEMPLATE.coordinatorRoleTemplates,
        [geminiTemplateId]: {
          name: "Gemini-Fable-GPT",
          description: "Multi-vendor custom template",
          mode: "code",
          preferDelegation: true,
          delegationStrategy: "tiered",
          tierModels: { L0: null, L1: null, L2: null },
          instructions: "",
        },
      },
    };

    // 1) off (English) -> "Normal", no template suffix.
    await using screen = await render(
      <EnWrapper>
        <CoordinatorModeControl
          coordinatorMode={{ enabled: false, strategy: "off", templateId: CUSTOM_TEMPLATE_ID }}
          settings={settingsWithTemplates}
          providers={PROVIDERS}
          projectId={null}
          rootModelSelection={rootModelSelection}
          onChange={vi.fn()}
        />
      </EnWrapper>,
    );

    const trigger = page.getByTestId("coordinator-mode-trigger");
    await expect.element(trigger).toHaveTextContent("Normal");
    expect(trigger.element().textContent).toBe("Normal");
    await expect.element(trigger).toHaveAttribute("data-coordinator-template", CUSTOM_TEMPLATE_ID);
    await expect.element(trigger).toHaveAttribute("aria-label", "Collaboration: Normal chat");

    // 2) auto (no activeRoute, English custom template).
    await screen.rerender(
      <EnWrapper>
        <CoordinatorModeControl
          coordinatorMode={{ enabled: true, strategy: "auto", templateId: CUSTOM_TEMPLATE_ID }}
          settings={settingsWithTemplates}
          providers={PROVIDERS}
          projectId={null}
          rootModelSelection={rootModelSelection}
          onChange={vi.fn()}
        />
      </EnWrapper>,
    );

    await expect.element(trigger).toHaveTextContent("Auto · Architect Review");
    expect(trigger.element().textContent).toBe("Auto · Architect Review");
    await expect.element(trigger).toHaveAttribute("data-coordinator-template", CUSTOM_TEMPLATE_ID);
    await expect
      .element(trigger)
      .toHaveAttribute("aria-label", "Collaboration: Auto · Architect Review");

    // 3) auto + direct (English).
    await screen.rerender(
      <EnWrapper>
        <CoordinatorModeControl
          coordinatorMode={{
            enabled: true,
            strategy: "auto",
            activeRoute: "direct",
            templateId: CUSTOM_TEMPLATE_ID,
          }}
          settings={settingsWithTemplates}
          providers={PROVIDERS}
          projectId={null}
          rootModelSelection={rootModelSelection}
          onChange={vi.fn()}
        />
      </EnWrapper>,
    );

    await expect.element(trigger).toHaveTextContent("Auto/Main · Architect Review");
    expect(trigger.element().textContent).toBe("Auto/Main · Architect Review");
    await expect
      .element(trigger)
      .toHaveAttribute("aria-label", "Collaboration: Auto · Main session · Architect Review");

    // 4) auto + background_split (English).
    await screen.rerender(
      <EnWrapper>
        <CoordinatorModeControl
          coordinatorMode={{
            enabled: true,
            strategy: "auto",
            activeRoute: "background_split",
            templateId: CUSTOM_TEMPLATE_ID,
          }}
          settings={settingsWithTemplates}
          providers={PROVIDERS}
          projectId={null}
          rootModelSelection={rootModelSelection}
          onChange={vi.fn()}
        />
      </EnWrapper>,
    );

    await expect.element(trigger).toHaveTextContent("Auto/Split · Architect Review");
    expect(trigger.element().textContent).toBe("Auto/Split · Architect Review");
    await expect
      .element(trigger)
      .toHaveAttribute("aria-label", "Collaboration: Auto · Background split · Architect Review");

    // 5) fixed background_split (English).
    await screen.rerender(
      <EnWrapper>
        <CoordinatorModeControl
          coordinatorMode={{
            enabled: true,
            strategy: "background_split",
            templateId: CUSTOM_TEMPLATE_ID,
          }}
          settings={settingsWithTemplates}
          providers={PROVIDERS}
          projectId={null}
          rootModelSelection={rootModelSelection}
          onChange={vi.fn()}
        />
      </EnWrapper>,
    );

    await expect.element(trigger).toHaveTextContent("Split · Architect Review");
    expect(trigger.element().textContent).toBe("Split · Architect Review");
    await expect
      .element(trigger)
      .toHaveAttribute("aria-label", "Collaboration: Background split · Architect Review");

    // 1-zh) off (zh-CN) -> "普通", no template suffix.
    await screen.rerender(
      <ZhWrapper>
        <CoordinatorModeControl
          coordinatorMode={{ enabled: false, strategy: "off", templateId: geminiTemplateId }}
          settings={settingsWithTemplates}
          providers={PROVIDERS}
          projectId={null}
          rootModelSelection={rootModelSelection}
          onChange={vi.fn()}
        />
      </ZhWrapper>,
    );

    await expect.element(trigger).toHaveTextContent("普通");
    expect(trigger.element().textContent).toBe("普通");
    await expect.element(trigger).toHaveAttribute("data-coordinator-template", geminiTemplateId);
    expect(trigger.element().getAttribute("aria-label")).not.toContain("Gemini-Fable-GPT");

    // 2-zh) auto (no activeRoute, zh-CN custom template).
    await screen.rerender(
      <ZhWrapper>
        <CoordinatorModeControl
          coordinatorMode={{ enabled: true, strategy: "auto", templateId: geminiTemplateId }}
          settings={settingsWithTemplates}
          providers={PROVIDERS}
          projectId={null}
          rootModelSelection={rootModelSelection}
          onChange={vi.fn()}
        />
      </ZhWrapper>,
    );

    await expect.element(trigger).toHaveTextContent("自动 · Gemini-Fable-GPT");
    expect(trigger.element().textContent).toBe("自动 · Gemini-Fable-GPT");
    await expect.element(trigger).toHaveAttribute("data-coordinator-template", geminiTemplateId);
    await expect.element(trigger).toHaveAttribute("aria-label", "协作：自动 · Gemini-Fable-GPT");

    // 3-zh) auto + direct (zh-CN).
    await screen.rerender(
      <ZhWrapper>
        <CoordinatorModeControl
          coordinatorMode={{
            enabled: true,
            strategy: "auto",
            activeRoute: "direct",
            templateId: geminiTemplateId,
          }}
          settings={settingsWithTemplates}
          providers={PROVIDERS}
          projectId={null}
          rootModelSelection={rootModelSelection}
          onChange={vi.fn()}
        />
      </ZhWrapper>,
    );

    await expect.element(trigger).toHaveTextContent("自动/主 · Gemini-Fable-GPT");
    expect(trigger.element().textContent).toBe("自动/主 · Gemini-Fable-GPT");
    await expect
      .element(trigger)
      .toHaveAttribute("aria-label", "协作：自动 · 主会话 · Gemini-Fable-GPT");

    // 4-zh) auto + background_split (zh-CN).
    await screen.rerender(
      <ZhWrapper>
        <CoordinatorModeControl
          coordinatorMode={{
            enabled: true,
            strategy: "auto",
            activeRoute: "background_split",
            templateId: geminiTemplateId,
          }}
          settings={settingsWithTemplates}
          providers={PROVIDERS}
          projectId={null}
          rootModelSelection={rootModelSelection}
          onChange={vi.fn()}
        />
      </ZhWrapper>,
    );

    await expect.element(trigger).toHaveTextContent("自动/拆 · Gemini-Fable-GPT");
    expect(trigger.element().textContent).toBe("自动/拆 · Gemini-Fable-GPT");
    await expect
      .element(trigger)
      .toHaveAttribute("aria-label", "协作：自动 · 后台拆分 · Gemini-Fable-GPT");

    // 5-zh) fixed background_split (zh-CN).
    await screen.rerender(
      <ZhWrapper>
        <CoordinatorModeControl
          coordinatorMode={{
            enabled: true,
            strategy: "background_split",
            templateId: geminiTemplateId,
          }}
          settings={settingsWithTemplates}
          providers={PROVIDERS}
          projectId={null}
          rootModelSelection={rootModelSelection}
          onChange={vi.fn()}
        />
      </ZhWrapper>,
    );

    await expect.element(trigger).toHaveTextContent("拆分 · Gemini-Fable-GPT");
    expect(trigger.element().textContent).toBe("拆分 · Gemini-Fable-GPT");
    await expect.element(trigger).toHaveAttribute("data-coordinator-template", geminiTemplateId);
    await expect
      .element(trigger)
      .toHaveAttribute("aria-label", "协作：后台拆分 · Gemini-Fable-GPT");
  });
});
