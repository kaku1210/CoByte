import {
  IsoDateTime,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type BillingCyclePlanRecord,
  type CurrencyCode,
} from "@cobyte/contracts";
import { buildTaskAccountingLedger } from "@cobyte/shared/coordinatorAccounting";
import { GTProvider } from "gt-react";
import { StrictMode, type ReactNode } from "react";
import { describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "../../index.css";
import { render } from "../../../test/render";
import { UiLanguageContext } from "../../i18n/useUiLanguage";
import { TaskAccountingCard } from "./TaskAccountingCard";

function EnWrapper({ children }: { readonly children: ReactNode }) {
  return (
    <StrictMode>
      <GTProvider locale="en" translations={{ en: {} }}>
        <UiLanguageContext.Provider value="en">{children}</UiLanguageContext.Provider>
      </GTProvider>
    </StrictMode>
  );
}

describe("TaskAccountingCard", () => {
  it("renders separate API/overage, subscription allocation, task resource cost, incremental cash, 12:00 duration, and 5h unattributable window details", async () => {
    const CNY = "CNY" as CurrencyCode;
    const threadId = ThreadId.make("thread:card-fixture");
    const runId = RunId.make("run:card-fixture");
    const instPrimary = ProviderInstanceId.make("inst-primary");
    const instEcon = ProviderInstanceId.make("inst-econ");
    const t0 = Date.parse("2026-10-10T09:00:00.000Z");
    const min = 60_000;

    const plan: BillingCyclePlanRecord = {
      planRecordId: "plan-oct",
      billingAccountId: "acct-sub",
      providerInstanceIds: [instPrimary],
      planLabel: "Monthly Pro",
      periodStart: IsoDateTime.make("2026-10-01T00:00:00.000Z"),
      periodEnd: IsoDateTime.make("2026-10-31T23:59:59.000Z"),
      currency: CNY,
      paidAmount: 200,
      status: "verified",
    };

    const ledger = buildTaskAccountingLedger({
      taskId: "task:fixture-ui",
      rootThreadId: threadId,
      title: "Design fixture verification",
      routesUsed: ["split_and_relay"],
      coverageScope: "task",
      observations: [
        {
          id: "obs-1",
          taskId: "task:fixture-ui",
          threadId,
          runId,
          attemptId: "att-1",
          stepKind: "plan",
          providerInstanceId: instPrimary,
          dispatchedModel: "gpt-5",
          observedModel: "gpt-5",
          observationSource: "provider_usage_record",
          billingMode: "subscription",
          billingAccountId: "acct-sub",
          tokens: {
            totalInputTokens: 1_000,
            cachedInputTokens: 200,
            outputTokens: 100,
            inputIncludesCacheRead: true,
          },
          status: "completed",
        },
        {
          id: "obs-2",
          taskId: "task:fixture-ui",
          threadId,
          runId,
          attemptId: "att-2",
          stepKind: "rework",
          providerInstanceId: instPrimary,
          dispatchedModel: "gpt-5",
          observedModel: "gpt-5",
          observationSource: "provider_usage_record",
          billingMode: "subscription",
          billingAccountId: "acct-sub",
          tokens: { uncachedInputTokens: 70, outputTokens: 30 },
          status: "completed",
        },
        {
          id: "obs-3",
          taskId: "task:fixture-ui",
          threadId,
          runId,
          attemptId: "att-3",
          stepKind: "delegate",
          providerInstanceId: instEcon,
          dispatchedModel: "gpt-5-mini",
          observedModel: "gpt-5-mini",
          observationSource: "provider_usage_record",
          billingMode: "pay_as_you_go",
          billingAccountId: "acct-api",
          tokens: { uncachedInputTokens: 500, outputTokens: 200 },
          reportedCost: { currency: CNY, amount: 0.3 },
          status: "completed",
        },
      ],
      billingPlans: [plan],
      subscriptionShares: [
        {
          billingAccountId: "acct-sub",
          planRecordId: "plan-oct",
          windowKind: "billing_cycle",
          attributableCycleShare: 0.004,
        },
      ],
      receivedAtMs: t0,
      finalAcceptedAtMs: t0 + 12 * min,
      endedAtMs: t0 + 12 * min,
      nowMs: t0 + 12 * min,
      terminalState: "accepted",
      reworkCount: 1,
      firstPassAccepted: false,
      subtaskCount: 2,
    });

    await using screen = await render(
      <EnWrapper>
        <TaskAccountingCard ledger={ledger} />
      </EnWrapper>,
    );

    const card = page.getByTestId("task-accounting-card-task:fixture-ui");
    await expect.element(card).toBeVisible();
    expect(page.getByTestId("task-cost-api-overage").element().textContent).toContain("0.30");
    expect(page.getByTestId("task-cost-subscription-allocation").element().textContent).toContain(
      "0.80",
    );
    expect(page.getByTestId("task-cost-resource-total").element().textContent).toContain("1.10");
    expect(page.getByTestId("task-cost-incremental-cash").element().textContent).toContain("0.30");
    expect(card.element().textContent).toContain("1,200");
    expect(card.element().textContent).toContain("12:00");

    // Re-render with 5-hour unattributable window (-10%) -> subscription allocation displays Unknown & lists window detail.
    const shortWindowLedger = buildTaskAccountingLedger({
      taskId: "task:fixture-5h",
      rootThreadId: threadId,
      title: "5h window case",
      coverageScope: "task",
      observations: [
        {
          id: "obs-api",
          taskId: "task:fixture-5h",
          threadId,
          runId,
          attemptId: "att-api",
          stepKind: "delegate",
          providerInstanceId: instEcon,
          dispatchedModel: "gpt-5-mini",
          observedModel: "gpt-5-mini",
          observationSource: "provider_usage_record",
          billingMode: "pay_as_you_go",
          billingAccountId: "acct-api",
          tokens: { uncachedInputTokens: 500, outputTokens: 200 },
          reportedCost: { currency: CNY, amount: 0.3 },
          status: "completed",
        },
      ],
      billingPlans: [plan],
      subscriptionShares: [
        {
          billingAccountId: "acct-sub",
          planRecordId: "plan-oct",
          windowKind: "five_hour",
          windowLabel: "5h rolling window",
          observedWindowDeltaPercent: 10,
        },
      ],
      receivedAtMs: t0,
      endedAtMs: t0 + 12 * min,
      nowMs: t0 + 12 * min,
      terminalState: "accepted",
    });

    await screen.rerender(
      <EnWrapper>
        <TaskAccountingCard ledger={shortWindowLedger} />
      </EnWrapper>,
    );

    await expect
      .element(page.getByTestId("task-cost-subscription-allocation"))
      .toHaveTextContent("Unknown");
    expect(
      page.getByTestId("task-accounting-card-task:fixture-5h").element().textContent,
    ).toContain("5h rolling window (10%)");
  });
});
