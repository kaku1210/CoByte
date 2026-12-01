import type { BillingPeriodActualItem, CurrencyAmount, CurrencyCode } from "@cobyte/contracts";
import { useGT, useLocale } from "gt-react";
import { formatCurrencyAmount, formatCurrencyList } from "./TaskAccountingCard";
import type { EnvironmentUsageStatus } from "../../state/usage";

function mergeBillingActualItems(environments: readonly EnvironmentUsageStatus[]): {
  readonly items: ReadonlyArray<BillingPeriodActualItem>;
  readonly totalsByCurrency: ReadonlyArray<CurrencyAmount>;
  readonly publicApiEquivalentUsd: number | null;
  readonly status: "verified" | "estimated" | "unknown";
} {
  const seenKeys = new Set<string>();
  const items: Array<BillingPeriodActualItem> = [];
  const totalsMap = new Map<CurrencyCode, number>();
  let publicApiTotal = 0;
  let hasPublicApi = false;
  let hasEstimated = false;

  for (const env of environments) {
    const ledger = env.summary?.taskAccounting?.billingPeriodActuals;
    if (!ledger) continue;
    if (ledger.publicApiEquivalentUsd !== null) {
      publicApiTotal += ledger.publicApiEquivalentUsd;
      hasPublicApi = true;
    }
    if (ledger.status === "estimated") {
      hasEstimated = true;
    }
    for (const item of ledger.items) {
      const key = `${item.billingAccountId}\0${item.planRecordId ?? ""}\0${item.periodStart ?? ""}\0${item.periodEnd ?? ""}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      items.push(item);
      if (item.status !== "verified") {
        hasEstimated = true;
      }
      for (const amount of item.totalActualByCurrency) {
        totalsMap.set(amount.currency, (totalsMap.get(amount.currency) ?? 0) + amount.amount);
      }
    }
  }

  const totalsByCurrency: Array<CurrencyAmount> = [...totalsMap.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([currency, amount]) => ({
      currency,
      amount: Math.round(amount * 1_000_000) / 1_000_000,
    }));

  const status: "verified" | "estimated" | "unknown" =
    items.length === 0 ? "unknown" : hasEstimated ? "estimated" : "verified";

  return {
    items,
    totalsByCurrency,
    publicApiEquivalentUsd: hasPublicApi
      ? Math.round(publicApiTotal * 1_000_000) / 1_000_000
      : null,
    status,
  };
}

export function BillingActualsSection({
  selectedEnvironments,
}: {
  readonly selectedEnvironments: readonly EnvironmentUsageStatus[];
}) {
  const gt = useGT();
  const locale = useLocale();
  const merged = mergeBillingActualItems(selectedEnvironments);

  const statusLabel =
    merged.status === "verified"
      ? gt("Verified")
      : merged.status === "estimated"
        ? gt("Estimated")
        : gt("Not configured");

  return (
    <section
      data-testid="usage-billing-actuals-section"
      className="flex flex-col gap-3 rounded-lg border border-border/80 bg-card/50 p-4"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="space-y-0.5">
          <h2 className="text-sm font-medium text-foreground">
            {gt("Billing-period actual spend")}
          </h2>
          <p className="text-xs text-muted-foreground">
            {gt(
              "Counts each subscription plan once per billing cycle plus pay-as-you-go API/overage spend. Kept strictly separate from public API-equivalent estimates.",
            )}
          </p>
        </div>
        <span className="rounded border border-border bg-muted/60 px-2 py-0.5 text-xs text-muted-foreground">
          {statusLabel}
        </span>
      </div>

      {merged.items.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          {gt(
            "No billing-cycle subscription records configured yet. Add billing plans in settings to compare real cash spend against public API-equivalent usage.",
          )}
        </p>
      ) : (
        <>
          <dl className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="flex flex-col gap-0.5">
              <dt className="text-xs text-muted-foreground">{gt("Actual period spend")}</dt>
              <dd className="text-base font-medium text-foreground tabular-nums">
                {formatCurrencyList(merged.totalsByCurrency, locale, gt("Unknown"))}
              </dd>
            </div>
            <div className="flex flex-col gap-0.5">
              <dt className="text-xs text-muted-foreground">
                {gt("Public API equivalent (reference only)")}
              </dt>
              <dd className="text-base font-medium text-muted-foreground tabular-nums">
                {merged.publicApiEquivalentUsd !== null
                  ? formatCurrencyAmount(
                      { currency: "USD", amount: merged.publicApiEquivalentUsd },
                      locale,
                    )
                  : gt("Not available")}
              </dd>
            </div>
          </dl>

          <div className="divide-y divide-border/60 border-t border-border/60">
            {merged.items.map((item) => (
              <div
                key={`${item.billingAccountId}:${item.planRecordId ?? "api"}:${item.periodStart ?? ""}`}
                className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs"
              >
                <div className="min-w-0 space-y-0.5">
                  <div className="truncate font-medium text-foreground">{item.label}</div>
                  <div className="text-2xs text-muted-foreground">
                    {item.periodStart && item.periodEnd
                      ? `${item.periodStart.slice(0, 10)} – ${item.periodEnd.slice(0, 10)}`
                      : item.billingAccountId}
                  </div>
                </div>
                <div className="text-right tabular-nums">
                  <div className="font-medium text-foreground">
                    {formatCurrencyList(item.totalActualByCurrency, locale, gt("Unknown"))}
                  </div>
                  <div className="text-2xs text-muted-foreground">
                    {item.subscriptionPaid
                      ? gt("Plan: {amount}", {
                          amount: formatCurrencyAmount(item.subscriptionPaid, locale),
                        })
                      : null}
                    {item.subscriptionPaid && item.additionalApiAndOverage ? " · " : null}
                    {item.additionalApiAndOverage
                      ? gt("API/overage: {amount}", {
                          amount: formatCurrencyAmount(item.additionalApiAndOverage, locale),
                        })
                      : null}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </>
      )}
    </section>
  );
}
