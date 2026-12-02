import type {
  CurrencyAmount,
  ExclusiveTokenBreakdown,
  TaskAccountingAttemptEntry,
  TaskAccountingLedger,
} from "@cobyte/contracts";
import {
  coordinatorRouteLabel,
  modelObservationSourceLabel,
  modelTargetOriginLabel,
} from "@cobyte/shared/coordinatorCopy";
import { useGT, useLocale, useMessages } from "gt-react";
import { AlertTriangleIcon, CheckCircle2Icon, ClockIcon, LayersIcon } from "lucide-react";

function formatDurationMs(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  const totalSeconds = Math.floor(safe / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  }
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

export function formatCurrencyAmount(entry: CurrencyAmount, locale: string): string {
  try {
    return new Intl.NumberFormat(locale, {
      style: "currency",
      currency: entry.currency,
      minimumFractionDigits: entry.amount > 0 && entry.amount < 0.01 ? 4 : 2,
      maximumFractionDigits: entry.amount > 0 && entry.amount < 1 ? 4 : 2,
    }).format(entry.amount);
  } catch {
    return `${entry.currency} ${entry.amount.toFixed(4)}`;
  }
}

export function formatCurrencyList(
  entries: ReadonlyArray<CurrencyAmount>,
  locale: string,
  emptyLabel: string,
): string {
  if (entries.length === 0) return emptyLabel;
  return entries.map((entry) => formatCurrencyAmount(entry, locale)).join(" + ");
}

function TokenChannelRows({ tokens }: { readonly tokens: ExclusiveTokenBreakdown }) {
  const gt = useGT();
  return (
    <dl className="grid grid-cols-2 gap-x-2 gap-y-0.5 text-2xs">
      <dt className="text-muted-foreground">{gt("Uncached input")}</dt>
      <dd className="text-right tabular-nums">{tokens.uncachedInputTokens.toLocaleString()}</dd>
      <dt className="text-muted-foreground">{gt("Cache read")}</dt>
      <dd className="text-right tabular-nums">{tokens.cachedInputTokens.toLocaleString()}</dd>
      <dt className="text-muted-foreground">{gt("Cache write")}</dt>
      <dd className="text-right tabular-nums">{tokens.cacheCreationTokens.toLocaleString()}</dd>
      <dt className="text-muted-foreground">{gt("Output")}</dt>
      <dd className="text-right tabular-nums">{tokens.outputTokens.toLocaleString()}</dd>
      {tokens.reasoningTokens > 0 ? (
        <>
          <dt className="text-muted-foreground">{gt("Reasoning (included in output)")}</dt>
          <dd className="text-right tabular-nums">{tokens.reasoningTokens.toLocaleString()}</dd>
        </>
      ) : null}
    </dl>
  );
}

function AttemptEvidenceRow({
  attempt,
  locale,
}: {
  readonly attempt: TaskAccountingAttemptEntry;
  readonly locale: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const evidence = attempt.evidence;
  const mismatch = evidence?.mismatchDetected === true;
  const observedDisplay =
    attempt.observedModel ?? evidence?.observedModel ?? gt("Unverified / unknown");
  const rawDiffers =
    attempt.observedRawModel !== null &&
    attempt.observedModel !== null &&
    attempt.observedRawModel !== attempt.observedModel;

  return (
    <div
      data-testid={`task-accounting-attempt-${attempt.attemptId}`}
      className={`space-y-1 rounded-md border px-2 py-1.5 text-2xs ${
        mismatch
          ? "border-warning/40 bg-warning/10"
          : attempt.status === "failed" || attempt.status === "interrupted"
            ? "border-destructive/30 bg-destructive/5"
            : "border-border/70 bg-background/60"
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex flex-wrap items-center gap-1">
          <span className="rounded bg-muted px-1 py-0.5 font-mono text-3xs text-foreground">
            {attempt.stepKind}
          </span>
          <span className="font-medium text-foreground">{attempt.status}</span>
          {attempt.tierClassAtInvocation !== "unknown" ? (
            <span className="rounded border border-border px-1 py-0.5 text-3xs text-muted-foreground">
              {attempt.tierClassAtInvocation}
            </span>
          ) : null}
          {mismatch ? (
            <span className="inline-flex items-center gap-0.5 rounded bg-warning/20 px-1 py-0.5 text-3xs font-medium text-warning-foreground">
              <AlertTriangleIcon className="size-2.5" aria-hidden />
              {gt("Model mismatch")}
            </span>
          ) : null}
          {evidence?.backfilled ? (
            <span className="rounded bg-primary/10 px-1 py-0.5 text-3xs text-primary">
              {gt("Backfilled")}
            </span>
          ) : null}
        </div>
        <span className="tabular-nums text-muted-foreground">
          {attempt.tokens.totalTokens.toLocaleString()} {gt("tokens")}
          {attempt.costAmount !== null
            ? ` · ${formatCurrencyAmount(attempt.costAmount, locale)}`
            : ""}
        </span>
      </div>

      <dl className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5 text-3xs">
        {evidence?.expectedTarget ? (
          <>
            <dt className="text-muted-foreground">{gt("Expected")}</dt>
            <dd className="break-all font-mono text-foreground">
              {evidence.expectedTarget.instanceId}/{evidence.expectedTarget.model}{" "}
              <span className="font-sans text-muted-foreground">
                ({modelTargetOriginLabel(evidence.expectedSource, m)})
              </span>
            </dd>
          </>
        ) : null}
        <dt className="text-muted-foreground">{gt("Dispatched")}</dt>
        <dd className="break-all font-mono text-foreground">
          {attempt.providerInstanceId}/{attempt.dispatchedModel}
        </dd>
        <dt className="text-muted-foreground">{gt("Observed")}</dt>
        <dd className="break-all font-mono text-foreground">
          {observedDisplay}
          {rawDiffers ? (
            <span className="font-sans text-muted-foreground">
              {" "}
              ({gt("raw: {raw}", { raw: attempt.observedRawModel ?? "" })})
            </span>
          ) : null}{" "}
          <span className="font-sans text-muted-foreground">
            · {modelObservationSourceLabel(attempt.observationSource, m)}
          </span>
        </dd>
      </dl>
    </div>
  );
}

export function TaskAccountingCard({ ledger }: { readonly ledger: TaskAccountingLedger }) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();

  const completenessLabel =
    ledger.completeness === "complete"
      ? gt("Complete")
      : ledger.completeness === "partial"
        ? gt("Partial")
        : gt("Unknown");

  const mismatchCount = ledger.attempts.filter(
    (attempt) => attempt.evidence?.mismatchDetected === true,
  ).length;
  const unattributedQuotas = ledger.cost.subscriptionAllocations.filter(
    (item) => item.status !== "attributed",
  );

  return (
    <div
      data-testid={`task-accounting-card-${ledger.taskId}`}
      className="space-y-2.5 rounded-lg border border-border/80 bg-card/60 p-2.5 text-xs"
    >
      {/* Header: title + route + coverage + completeness */}
      <div className="space-y-1">
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <span className="min-w-0 truncate font-medium text-foreground">
            {ledger.title ??
              (ledger.coverageScope === "thread_level"
                ? gt("Thread-level history")
                : ledger.taskId)}
          </span>
          <span
            className={`inline-flex shrink-0 items-center gap-1 rounded border px-1.5 py-0.5 text-3xs font-medium ${
              ledger.completeness === "complete"
                ? "border-success/30 bg-success/10 text-success-foreground"
                : "border-warning/35 bg-warning/10 text-warning-foreground"
            }`}
          >
            {ledger.completeness === "complete" ? (
              <CheckCircle2Icon className="size-2.5" aria-hidden />
            ) : (
              <AlertTriangleIcon className="size-2.5" aria-hidden />
            )}
            {completenessLabel}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1 text-3xs text-muted-foreground">
          <span className="rounded border border-border bg-muted/60 px-1.5 py-0.5">
            {ledger.coverageScope === "task" ? gt("Top-level task") : gt("Thread-level coverage")}
          </span>
          {ledger.routesUsed.map((route) => (
            <span
              key={route}
              className="inline-flex items-center gap-0.5 rounded border border-primary/25 bg-primary/5 px-1.5 py-0.5 text-primary"
            >
              <LayersIcon className="size-2.5" aria-hidden />
              {coordinatorRouteLabel(route, m)}
            </span>
          ))}
          {mismatchCount > 0 ? (
            <span className="inline-flex items-center gap-0.5 rounded border border-warning/40 bg-warning/15 px-1.5 py-0.5 font-medium text-warning-foreground">
              <AlertTriangleIcon className="size-2.5" aria-hidden />
              {gt("{count} model mismatch", { count: mismatchCount })}
            </span>
          ) : null}
        </div>
      </div>

      {/* Tokens by model tier */}
      <div className="space-y-1.5 border-t border-border/60 pt-2">
        <div className="flex items-center justify-between text-2xs font-medium text-foreground">
          <span>{gt("Premium model tokens")}</span>
          <span className="tabular-nums">{ledger.premiumTokens.totalTokens.toLocaleString()}</span>
        </div>
        {ledger.premiumTokens.totalTokens > 0 ? (
          <TokenChannelRows tokens={ledger.premiumTokens} />
        ) : null}

        <dl className="grid grid-cols-2 gap-x-2 gap-y-0.5 border-t border-border/40 pt-1 text-2xs">
          <dt className="text-muted-foreground">{gt("Standard model tokens")}</dt>
          <dd className="text-right tabular-nums">
            {ledger.standardTokens.totalTokens.toLocaleString()}
          </dd>
          <dt className="text-muted-foreground">{gt("Economy model tokens")}</dt>
          <dd className="text-right tabular-nums">
            {ledger.economyTokens.totalTokens.toLocaleString()}
          </dd>
          {ledger.unclassifiedTokens.totalTokens > 0 ? (
            <>
              <dt className="text-warning-foreground">{gt("Unverified model tokens")}</dt>
              <dd className="text-right tabular-nums text-warning-foreground">
                {ledger.unclassifiedTokens.totalTokens.toLocaleString()}
              </dd>
            </>
          ) : null}
          <dt className="font-medium text-foreground">{gt("Total exclusive tokens")}</dt>
          <dd className="text-right font-medium tabular-nums">
            {ledger.allTokens.totalTokens.toLocaleString()}
          </dd>
        </dl>

        {ledger.unreconciledOverlapTokens > 0 ? (
          <p className="text-3xs text-warning-foreground">
            {gt("Unreconciled overlapping tokens excluded from total: {count}", {
              count: ledger.unreconciledOverlapTokens.toLocaleString(),
            })}
          </p>
        ) : null}
      </div>

      {/* Ledger 1: Task Resource Cost vs Public API Equivalent */}
      <div className="space-y-1 border-t border-border/60 pt-2">
        <div className="text-2xs font-medium text-foreground">{gt("Task cost")}</div>
        <dl className="grid grid-cols-2 gap-x-2 gap-y-0.5 text-2xs">
          <dt className="text-muted-foreground">{gt("API / overage")}</dt>
          <dd data-testid="task-cost-api-overage" className="text-right tabular-nums">
            {formatCurrencyList(
              ledger.cost.apiAndOverageByCurrency,
              locale,
              ledger.cost.completeness === "complete" ? "$0.00" : gt("Unknown"),
            )}
          </dd>
          <dt className="text-muted-foreground">{gt("Subscription allocation")}</dt>
          <dd data-testid="task-cost-subscription-allocation" className="text-right tabular-nums">
            {formatCurrencyList(
              ledger.cost.subscriptionAllocationByCurrency,
              locale,
              unattributedQuotas.length > 0 ||
                ledger.cost.unknownReasons.includes("missing_subscription_bill_or_cycle_share")
                ? gt("Unknown")
                : "$0.00",
            )}
          </dd>
          <dt className="text-muted-foreground">{gt("Task resource cost")}</dt>
          <dd data-testid="task-cost-resource-total" className="text-right tabular-nums">
            {formatCurrencyList(
              ledger.cost.taskResourceCostByCurrency,
              locale,
              ledger.cost.completeness === "complete" ? "$0.00" : gt("Unknown"),
            )}
          </dd>
          <dt className="text-muted-foreground">{gt("Incremental cash")}</dt>
          <dd data-testid="task-cost-incremental-cash" className="text-right tabular-nums">
            {formatCurrencyList(ledger.cost.incrementalCashByCurrency, locale, "$0.00")}
          </dd>
          {ledger.cost.convertedTaskResourceCost ? (
            <>
              <dt className="text-muted-foreground">{gt("Converted total")}</dt>
              <dd className="text-right tabular-nums">
                {formatCurrencyAmount(ledger.cost.convertedTaskResourceCost, locale)}
              </dd>
            </>
          ) : null}
          <dt className="text-muted-foreground">{gt("Public API equivalent (reference)")}</dt>
          <dd className="text-right tabular-nums">
            {ledger.cost.publicApiEquivalentUsd !== null
              ? formatCurrencyAmount(
                  { currency: "USD", amount: ledger.cost.publicApiEquivalentUsd },
                  locale,
                )
              : gt("Not available")}
          </dd>
        </dl>
        {unattributedQuotas.length > 0 ? (
          <div className="space-y-0.5 text-3xs text-muted-foreground">
            <p>
              {gt(
                "Short-window or shared subscription quotas ({count}) are tracked separately and never multiplied by monthly fees.",
                { count: unattributedQuotas.length },
              )}
            </p>
            <ul className="space-y-0.5 pl-3 list-disc">
              {unattributedQuotas.map((quota) => (
                <li
                  key={`${quota.billingAccountId}:${quota.windowKind}:${quota.windowLabel ?? ""}:${quota.planRecordId ?? ""}`}
                >
                  {quota.windowLabel ?? quota.windowKind}
                  {quota.observedWindowDeltaPercent !== null
                    ? ` (${quota.observedWindowDeltaPercent}%)`
                    : ""}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>

      {/* Wall-clock End-to-End Duration */}
      <div className="space-y-1 border-t border-border/60 pt-2">
        <div className="flex items-center gap-1 text-2xs font-medium text-foreground">
          <ClockIcon className="size-3 text-muted-foreground" aria-hidden />
          <span>{gt("End-to-end delivery duration")}</span>
        </div>
        <dl className="grid grid-cols-2 gap-x-2 gap-y-0.5 text-2xs">
          <dt className="text-muted-foreground">{gt("Wall-clock total")}</dt>
          <dd className="text-right tabular-nums">
            {formatDurationMs(ledger.duration.endToEndMs)}
          </dd>
          <dt className="text-muted-foreground">{gt("Active model time")}</dt>
          <dd className="text-right tabular-nums">
            {formatDurationMs(ledger.duration.activeModelMs)}
          </dd>
          {ledger.duration.humanWaitMs > 0 ? (
            <>
              <dt className="text-muted-foreground">{gt("Human wait")}</dt>
              <dd className="text-right tabular-nums">
                {formatDurationMs(ledger.duration.humanWaitMs)}
              </dd>
            </>
          ) : null}
          <dt className="text-muted-foreground">{gt("Critical path")}</dt>
          <dd className="text-right tabular-nums">
            {formatDurationMs(ledger.duration.criticalPathMs)}
          </dd>
          {ledger.subtaskCount > 0 || ledger.duration.reworkCount > 0 ? (
            <>
              <dt className="text-muted-foreground">{gt("Subtasks / rework")}</dt>
              <dd className="text-right tabular-nums">
                {ledger.subtaskCount} / {ledger.duration.reworkCount}
              </dd>
            </>
          ) : null}
        </dl>
      </div>

      {/* Per-Attempt Model Evidence (includes retries & failures) */}
      {ledger.attempts.length > 0 ? (
        <details className="border-t border-border/60 pt-2">
          <summary className="cursor-pointer text-2xs font-medium text-foreground">
            {gt("Attempt model evidence ({count})", { count: ledger.attempts.length })}
          </summary>
          <div className="mt-1.5 space-y-1.5">
            {ledger.attempts.map((attempt) => (
              <AttemptEvidenceRow
                key={`${attempt.threadId}:${attempt.attemptId}:${attempt.nativeRequestId ?? attempt.observedModel ?? ""}`}
                attempt={attempt}
                locale={locale}
              />
            ))}
          </div>
        </details>
      ) : null}
    </div>
  );
}
