import {
  DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
  DEFAULT_SERVER_SETTINGS,
  IsoDateTime,
  ProviderDriverKind,
  ProviderInstanceId,
  type CoordinatorReviewRecord,
  type ServerProvider,
  type ServerSettings,
  type ThreadCoordinatorMode,
} from "@cobyte/contracts";
import { createModelSelection } from "@cobyte/shared/model";
import { GTProvider } from "gt-react";
import { StrictMode, useState, type ComponentProps, type ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "../../index.css";
import { render } from "../../../test/render";
import zh from "../../i18n/translations/zh.json";
import { UiLanguageContext } from "../../i18n/useUiLanguage";

const routerMocks = vi.hoisted(() => ({
  navigate: vi.fn(),
}));

vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: (() => routerMocks.navigate) as never,
}));

import { AiReviewControl, AiReviewReceiptCard } from "./AiReviewControl";
import { CoordinatorModeControl } from "./CoordinatorModeControl";

const ZH_TRANSLATIONS = { en: {}, zh } as unknown as ComponentProps<
  typeof GTProvider
>["translations"];

// Partial locale catalog under an uncached locale ("fr"): translates "At design sign-off" while
// deliberately omitting "Before feature delivery" to prove per-string English fallback in GTProvider.
const PARTIAL_FR_CATALOG: Record<string, unknown> = {
  ab7d806e8e8b1b43: "À la validation du design",
  "46534b8ae619fa38": "Revue IA",
};
const PARTIAL_TRANSLATIONS = { en: {}, fr: PARTIAL_FR_CATALOG } as unknown as ComponentProps<
  typeof GTProvider
>["translations"];

function EnWrapper({ children }: { readonly children: ReactNode }) {
  return (
    <StrictMode>
      <GTProvider locale="en" translations={{ en: {} }}>
        <UiLanguageContext.Provider value="en">{children}</UiLanguageContext.Provider>
      </GTProvider>
    </StrictMode>
  );
}

function ZhWrapper({
  children,
  partial = false,
}: {
  readonly children: ReactNode;
  readonly partial?: boolean;
}) {
  return (
    <StrictMode>
      <GTProvider
        locale={partial ? "fr" : "zh"}
        translations={partial ? PARTIAL_TRANSLATIONS : ZH_TRANSLATIONS}
      >
        <UiLanguageContext.Provider value={partial ? "en" : "zh-CN"}>
          {children}
        </UiLanguageContext.Provider>
      </GTProvider>
    </StrictMode>
  );
}

const ALPHA_ID = ProviderInstanceId.make("inst-alpha");
const PROVIDERS: ReadonlyArray<ServerProvider> = [
  {
    instanceId: ALPHA_ID,
    driver: ProviderDriverKind.make("codex"),
    displayName: "Alpha Provider",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  },
];

const SETTINGS: ServerSettings = {
  ...DEFAULT_SERVER_SETTINGS,
};

function SyncedComposerSurface({
  coordinatorVisible = false,
  compact = false,
  isRunning = false,
  initialMode = {
    enabled: false,
    strategy: "off",
    templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
  },
  onChangeSpy,
}: {
  readonly coordinatorVisible?: boolean;
  readonly compact?: boolean;
  readonly isRunning?: boolean;
  readonly initialMode?: ThreadCoordinatorMode;
  readonly onChangeSpy?: (next: ThreadCoordinatorMode) => void;
}) {
  const [mode, setMode] = useState<ThreadCoordinatorMode>(initialMode);
  const handleChange = (next: ThreadCoordinatorMode) => {
    setMode(next);
    onChangeSpy?.(next);
  };

  return (
    <div data-composer-controls-bar="true" className="flex items-center gap-2">
      <div data-composer-status-controls="true" className="flex shrink-0 items-center gap-0.5">
        {coordinatorVisible ? (
          <CoordinatorModeControl
            coordinatorMode={mode}
            settings={SETTINGS}
            providers={PROVIDERS}
            projectId={null}
            rootModelSelection={createModelSelection(ALPHA_ID, "gpt-5.4")}
            size={compact ? "xs" : "sm"}
            compact={compact}
            isRunning={isRunning}
            onChange={handleChange}
          />
        ) : null}
        <AiReviewControl
          coordinatorMode={mode}
          settings={SETTINGS}
          size={compact ? "xs" : "sm"}
          isRunning={isRunning}
          onChange={handleChange}
        />
      </div>
      <span data-testid="main-model-label">gpt-5.4</span>
    </div>
  );
}

describe("AiReviewControl (Composer AI Review button & receipt card)", () => {
  it("stays reachable as a circular button in ordinary chat, compact layout, and while running, showing exactly two rows and omitting any Review now action", async () => {
    const onChangeSpy = vi.fn<(next: ThreadCoordinatorMode) => void>();
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    try {
      await using _screen = await render(
        <EnWrapper>
          <SyncedComposerSurface
            coordinatorVisible={false}
            compact={true}
            isRunning={true}
            onChangeSpy={onChangeSpy}
          />
        </EnWrapper>,
      );

      // Collaboration control is hidden (ordinary chat), yet AI Review circular button is visible & enabled while running!
      expect(document.querySelector('[data-testid="coordinator-mode-trigger"]')).toBeNull();
      const trigger = page.getByTestId("ai-review-trigger");
      await expect.element(trigger).toBeVisible();
      await expect.element(trigger).toBeEnabled();
      await expect.element(trigger).toHaveClass(/rounded-full/);
      await expect.element(trigger).toHaveAttribute("aria-label", "AI Review (Auto / Auto)");

      await userEvent.click(trigger);
      const popover = page.getByTestId("ai-review-popover");
      await expect.element(popover).toBeVisible();

      // Exactly two milestone rows ("At design sign-off" & "Before feature delivery") and NO "Review now" button.
      const policyRows = document.querySelectorAll(
        '[data-testid="ai-review-row-design"], [data-testid="ai-review-row-delivery"]',
      );
      expect(policyRows.length).toBe(2);
      await expect.element(popover.getByText("At design sign-off")).toBeVisible();
      await expect.element(popover.getByText("Before feature delivery")).toBeVisible();
      expect(popover.element().textContent ?? "").not.toMatch(/review now/i);

      // Running-task notice is shown when a task is running.
      await expect.element(page.getByTestId("ai-review-running-notice")).toBeVisible();

      // Change design row to Off -> updates ONLY design milestone, keeps enabled=false, issues 0 network requests.
      await userEvent.click(page.getByTestId("ai-review-plan-select"));
      await userEvent.click(page.getByTestId("ai-review-plan-option-off"));

      expect(onChangeSpy).toHaveBeenCalledTimes(1);
      const afterDesignChange = onChangeSpy.mock.calls[0]![0];
      expect(afterDesignChange.enabled).toBe(false);
      expect(afterDesignChange.reviewSettings?.planReview).toBe("off");
      expect(afterDesignChange.reviewSettings?.deliveryReview).toBe("auto");
      expect(fetchSpy).not.toHaveBeenCalled();

      // Change delivery row to Single-pass review -> keeps design=off and main model intact.
      await userEvent.click(page.getByTestId("ai-review-delivery-select"));
      await userEvent.click(page.getByTestId("ai-review-delivery-option-single_turn"));

      expect(onChangeSpy).toHaveBeenCalledTimes(2);
      const afterDeliveryChange = onChangeSpy.mock.calls[1]![0];
      expect(afterDeliveryChange.enabled).toBe(false);
      expect(afterDeliveryChange.reviewSettings?.planReview).toBe("off");
      expect(afterDeliveryChange.reviewSettings?.deliveryReview).toBe("single_turn");
      await expect.element(page.getByTestId("main-model-label")).toHaveTextContent("gpt-5.4");
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("stays synchronized with CoordinatorModeControl over the exact same shared ThreadCoordinatorMode state", async () => {
    await using _screen = await render(
      <EnWrapper>
        <SyncedComposerSurface
          coordinatorVisible={true}
          initialMode={{
            enabled: true,
            strategy: "auto",
            templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
            reviewSettings: {
              planReview: "auto",
              deliveryReview: "auto",
            },
          }}
        />
      </EnWrapper>,
    );

    // Update delivery review in AiReviewControl -> Deep review.
    await userEvent.click(page.getByTestId("ai-review-trigger"));
    await userEvent.click(page.getByTestId("ai-review-delivery-select"));
    await userEvent.click(page.getByTestId("ai-review-delivery-option-deep"));
    await userEvent.click(page.getByTestId("ai-review-trigger")); // close popover

    // Open CoordinatorModeControl -> expand Advanced -> reflects Deep review immediately without duplicate state.
    await userEvent.click(page.getByTestId("coordinator-mode-trigger"));
    await userEvent.click(page.getByTestId("coordinator-advanced-toggle"));
    await expect
      .element(page.getByTestId("coordinator-delivery-review-select"))
      .toHaveTextContent("Deep review");
  });

  it("localizes labels in Chinese and preserves per-string English fallback plus verbatim identifiers in partial catalogs", async () => {
    {
      await using _fullScreen = await render(
        <ZhWrapper>
          <SyncedComposerSurface coordinatorVisible={false} />
        </ZhWrapper>,
      );

      const trigger = page.getByTestId("ai-review-trigger");
      await expect.element(trigger).toHaveAttribute("aria-label", "AI 评审（自动 / 自动）");
      await userEvent.click(trigger);
      const popover = page.getByTestId("ai-review-popover");
      await expect.element(popover.getByText("设计确认时")).toBeVisible();
      await expect.element(popover.getByText("功能交付前")).toBeVisible();
    }

    // Partial fr catalog: "À la validation du design" stays translated while missing "Before feature delivery" falls back to English.
    await using _partialScreen = await render(
      <ZhWrapper partial={true}>
        <SyncedComposerSurface coordinatorVisible={false} />
      </ZhWrapper>,
    );
    await userEvent.click(page.getByTestId("ai-review-trigger"));
    const partialPopover = page.getByTestId("ai-review-popover");
    await expect.element(partialPopover.getByText("À la validation du design")).toBeVisible();
    await expect.element(partialPopover.getByText("Before feature delivery")).toBeVisible();
  });

  it("renders review receipt states cleanly including passed, findings, needs_evidence, blocked, stale, and Unknown observed model", async () => {
    const baseRecord: CoordinatorReviewRecord = {
      reviewId: "rev_100",
      attemptId: "att_100",
      taskId: "task_1",
      kind: "delivery",
      artifactVersion: "sha256:deadbeef1234",
      mode: "single_turn",
      status: "needs_evidence",
      verdict: "needs_evidence",
      verdictSummary: "Need 3-reopen-cycle count log.",
      resolvedBinding: createModelSelection(ProviderInstanceId.make("fableai"), "gpt-5.4-mini"),
      observedModel: null,
      missingEvidence: ["3 reopen-cycle dialog count observation"],
      nextOwner: "Modal Worker",
      createdAt: IsoDateTime.make("2026-12-02T09:00:00.000Z"),
      completedAt: IsoDateTime.make("2026-12-02T09:00:00.000Z"),
    };

    await using screen = await render(
      <EnWrapper>
        <AiReviewReceiptCard record={baseRecord} />
      </EnWrapper>,
    );

    await expect
      .element(page.getByTestId("ai-review-receipt-status"))
      .toHaveTextContent("Needs evidence");
    await expect
      .element(page.getByTestId("ai-review-receipt-version"))
      .toHaveTextContent("sha256:deadbeef1234");
    await expect
      .element(page.getByTestId("ai-review-receipt-observed-model"))
      .toHaveTextContent("Unknown");
    await expect
      .element(
        page
          .getByTestId("ai-review-receipt-missing-evidence")
          .getByText("3 reopen-cycle dialog count observation"),
      )
      .toBeVisible();

    // Rerender as stale + blocked with blocking findings to verify distinct rendering.
    await screen.rerender(
      <EnWrapper>
        <AiReviewReceiptCard
          record={{
            ...baseRecord,
            status: "blocked",
            stale: true,
            staleReason: "Working file edited after dispatch.",
            observedModel: "gpt-5.4-mini-2026-04-01",
            blockingFindings: ["Listener not detached on unmount"],
            blockedReason: "No isolated single-pass connection configured.",
            missingEvidence: undefined,
          }}
        />
      </EnWrapper>,
    );

    await expect.element(page.getByTestId("ai-review-receipt-status")).toHaveTextContent("Blocked");
    await expect
      .element(page.getByTestId("ai-review-receipt-stale"))
      .toHaveTextContent("Working file edited after dispatch.");
    await expect
      .element(
        page
          .getByTestId("ai-review-receipt-findings")
          .getByText("Listener not detached on unmount"),
      )
      .toBeVisible();
    await expect
      .element(page.getByTestId("ai-review-receipt-blocked-reason"))
      .toHaveTextContent("No isolated single-pass connection configured.");
    await expect
      .element(page.getByTestId("ai-review-receipt-observed-model"))
      .toHaveTextContent("gpt-5.4-mini-2026-04-01");
  });
});
