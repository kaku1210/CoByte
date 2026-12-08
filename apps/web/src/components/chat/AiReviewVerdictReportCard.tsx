import type { CoordinatorReviewFinding, CoordinatorReviewVerdict } from "@cobyte/contracts";
import {
  parseStandaloneStructuredReviewVerdict,
  type ParsedStructuredReviewVerdict,
} from "@cobyte/shared/aiReview";
import { msg, useGT, useMessages } from "gt-react";
import { AlertTriangleIcon, CheckCircle2Icon, ChevronDownIcon, HelpCircleIcon } from "lucide-react";
import { Fragment, use, useState } from "react";
import { cn } from "~/lib/utils";
import { Badge } from "../ui/badge";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { MessageCopyButton } from "./MessageCopyButton";
import { findRevealRef, MarkdownFindContext } from "./markdownFindContext";

const SEVERITY_ORDER = ["blocking", "major", "minor", "info"] as const;

const SEVERITY_LABELS: Record<CoordinatorReviewFinding["severity"], string> = {
  blocking: msg("blocking"),
  major: msg("major"),
  minor: msg("minor"),
  info: msg("info"),
};

const VERDICT_TONE: Record<CoordinatorReviewVerdict, string> = {
  pass: "border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
  changes_required: "border-warning/40 bg-warning/15 text-warning-foreground",
  needs_evidence: "border-info/40 bg-info/10 text-info",
};

const SEVERITY_COUNT_TONE: Record<CoordinatorReviewFinding["severity"], string> = {
  blocking: "border-destructive/35 bg-destructive/10",
  major: "border-warning/40 bg-warning/15",
  minor: "border-info/40 bg-info/10",
  info: "border-border bg-muted/70",
};

const SEVERITY_FINDING_TONE: Record<CoordinatorReviewFinding["severity"], string> = {
  blocking: "border-destructive/35 bg-destructive/10 text-destructive",
  major: "border-warning/40 bg-warning/15 text-warning-foreground",
  minor: "border-info/40 bg-info/10 text-info",
  info: "border-border bg-muted/70 text-muted-foreground",
};

function VerdictIcon({ verdict }: { readonly verdict: CoordinatorReviewVerdict }) {
  if (verdict === "pass") {
    return <CheckCircle2Icon className="size-3 shrink-0" aria-hidden />;
  }
  if (verdict === "changes_required") {
    return <AlertTriangleIcon className="size-3 shrink-0" aria-hidden />;
  }
  return <HelpCircleIcon className="size-3 shrink-0" aria-hidden />;
}

function formatSeverityCountLabel(
  gt: ReturnType<typeof useGT>,
  severity: CoordinatorReviewFinding["severity"],
  count: number,
): string {
  switch (severity) {
    case "blocking":
      return gt("{count} blocking", { count });
    case "major":
      return gt("{count} major", { count });
    case "minor":
      return gt("{count} minor", { count });
    case "info":
      return gt("{count} info", { count });
  }
}

function countFindingsBySeverity(
  findings: ReadonlyArray<CoordinatorReviewFinding>,
): Record<CoordinatorReviewFinding["severity"], number> {
  const counts = { blocking: 0, major: 0, minor: 0, info: 0 };
  for (const finding of findings) {
    counts[finding.severity] += 1;
  }
  return counts;
}

function keyedItems<T>(
  items: ReadonlyArray<T>,
  baseKey: (item: T) => string,
): ReadonlyArray<{ readonly key: string; readonly item: T }> {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const raw = baseKey(item);
    const count = seen.get(raw) ?? 0;
    seen.set(raw, count + 1);
    return { key: count === 0 ? raw : `${raw}#${count}`, item };
  });
}

function resolveRawJsonText(
  verdict: ParsedStructuredReviewVerdict,
  rawJsonText?: string,
  rawText?: string,
): string {
  if (rawJsonText !== undefined && rawJsonText.trim().length > 0) {
    return rawJsonText;
  }
  if (rawText !== undefined && rawText.trim().length > 0) {
    const parsed = parseStandaloneStructuredReviewVerdict(rawText);
    return parsed.ok ? parsed.rawJson : rawText.trim();
  }
  return JSON.stringify(verdict, null, 2);
}

export function AiReviewVerdictReportCard({
  verdict,
  rawJsonText,
  rawText,
}: {
  readonly verdict: ParsedStructuredReviewVerdict;
  readonly rawJsonText?: string | undefined;
  readonly rawText?: string | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const searching = use(MarkdownFindContext);
  const [covOpen, setCovOpen] = useState(false);
  const [techOpen, setTechOpen] = useState(false);
  const covRevealRef = findRevealRef(() => setCovOpen(true));
  const techRevealRef = findRevealRef(() => setTechOpen(true));

  const counts = countFindingsBySeverity(verdict.findings);
  const nonZeroSeverities = SEVERITY_ORDER.filter((severity) => counts[severity] > 0);
  const keyedFindings = keyedItems(
    verdict.findings,
    (finding) => `${finding.severity}:${finding.affectedCriterion ?? ""}:${finding.evidence}`,
  );
  const keyedMissingEvidence = keyedItems(verdict.missingEvidence, (item) => item);
  const keyedCoveredCriteria = keyedItems(verdict.coveredCriteria, (item) => item);
  const keyedDependencies = keyedItems(
    verdict.inspectedDependencies,
    (dependency) => `${dependency.reference}:${dependency.observedVersion}`,
  );
  const headerMeta = [verdict.echoedStage, verdict.echoedMethod].filter(Boolean).join(" · ");
  const techIdParts = [
    verdict.echoedReviewId ? `review ${verdict.echoedReviewId}` : null,
    verdict.echoedAttemptId ? `attempt ${verdict.echoedAttemptId}` : null,
    verdict.echoedContentFingerprint ? `fp ${verdict.echoedContentFingerprint}` : null,
  ].filter((part): part is string => part !== null);
  const resolvedRawJson = resolveRawJsonText(verdict, rawJsonText, rawText);
  const hasTech =
    verdict.inspectedDependencies.length > 0 ||
    techIdParts.length > 0 ||
    resolvedRawJson.length > 0;

  const verdictLabel =
    verdict.verdict === "pass"
      ? gt("Pass")
      : verdict.verdict === "changes_required"
        ? gt("Changes required")
        : gt("Needs evidence");

  return (
    <div
      data-testid="ai-review-verdict-card"
      className="space-y-2 rounded-xl border border-border/80 bg-card/70 p-2.5 text-2xs"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge variant="secondary">{gt("Review")}</Badge>
        <span
          data-testid="ai-review-verdict-status"
          className={cn(
            "inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-3xs font-medium",
            VERDICT_TONE[verdict.verdict],
          )}
        >
          <VerdictIcon verdict={verdict.verdict} />
          <span>{verdictLabel}</span>
        </span>
        {headerMeta ? <span className="text-3xs text-muted-foreground">{headerMeta}</span> : null}
        {verdict.echoedArtifact ? (
          <div className="w-full truncate text-3xs text-muted-foreground">
            {verdict.echoedArtifact}
          </div>
        ) : null}
      </div>

      <div data-testid="ai-review-verdict-counts" className="flex flex-wrap gap-1.5">
        {nonZeroSeverities.length > 0 ? (
          nonZeroSeverities.map((severity) => (
            <span
              key={severity}
              className={cn(
                "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-3xs font-medium text-foreground",
                SEVERITY_COUNT_TONE[severity],
              )}
            >
              {formatSeverityCountLabel(gt, severity, counts[severity])}
            </span>
          ))
        ) : (
          <span className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/70 px-1.5 py-0.5 text-3xs">
            <b className="font-semibold text-foreground">0</b>
            <span className="text-muted-foreground">{gt("findings")}</span>
          </span>
        )}
      </div>

      <div className="border-t border-border/60 pt-2">
        <div className="text-3xs font-medium text-muted-foreground">{gt("Summary")}</div>
        <p className="leading-relaxed break-words">{verdict.summary}</p>
      </div>

      {keyedFindings.length > 0 ? (
        <div data-testid="ai-review-verdict-findings" className="border-t border-border/60 pt-2">
          <div className="text-3xs font-medium text-muted-foreground">{gt("Findings")}</div>
          <div className="divide-y divide-border/60">
            {keyedFindings.map(({ key, item: finding }) => (
              <div key={key} className="flex gap-1.5 py-1.5">
                <span
                  className={cn(
                    "mt-0.5 inline-flex h-[18px] w-fit shrink-0 items-center rounded border px-1.5 text-3xs font-semibold uppercase tracking-wide",
                    SEVERITY_FINDING_TONE[finding.severity],
                  )}
                >
                  {m(SEVERITY_LABELS[finding.severity])}
                </span>
                <div className="min-w-0 flex-1">
                  {finding.affectedCriterion ? (
                    <div className="text-3xs font-medium uppercase tracking-wide text-muted-foreground">
                      {finding.affectedCriterion}
                    </div>
                  ) : null}
                  <p className="leading-relaxed break-words">{finding.evidence}</p>
                  {finding.effect || finding.correctiveAction || finding.verificationCriterion ? (
                    <dl className="mt-1 grid grid-cols-[auto_1fr] gap-0.5 gap-x-2 text-3xs">
                      {finding.effect ? (
                        <>
                          <dt className="text-muted-foreground">{gt("Effect")}</dt>
                          <dd className="text-foreground break-words">{finding.effect}</dd>
                        </>
                      ) : null}
                      {finding.correctiveAction ? (
                        <>
                          <dt className="text-muted-foreground">{gt("Fix")}</dt>
                          <dd className="text-foreground break-words">
                            {finding.correctiveAction}
                          </dd>
                        </>
                      ) : null}
                      {finding.verificationCriterion ? (
                        <>
                          <dt className="text-muted-foreground">{gt("Verify")}</dt>
                          <dd className="text-foreground break-words">
                            {finding.verificationCriterion}
                          </dd>
                        </>
                      ) : null}
                    </dl>
                  ) : null}
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {keyedMissingEvidence.length > 0 ? (
        <div
          data-testid="ai-review-verdict-missing-evidence"
          className="flex items-start gap-1.5 rounded-md border border-info/40 bg-info/10 p-1.5 text-3xs text-info"
        >
          <HelpCircleIcon className="mt-0.5 size-3 shrink-0" aria-hidden />
          <div className="min-w-0">
            <span className="font-medium">{gt("Missing evidence")}</span>
            <ul className="mt-0.5 list-disc space-y-0.5 ps-3.5">
              {keyedMissingEvidence.map(({ key, item }) => (
                <li key={key} className="break-words">
                  {item}
                </li>
              ))}
            </ul>
          </div>
        </div>
      ) : null}

      {keyedCoveredCriteria.length > 0 ? (
        <div
          data-testid="ai-review-verdict-covered-criteria"
          className="border-t border-border/60 pt-2"
        >
          <Collapsible open={covOpen} onOpenChange={setCovOpen}>
            <CollapsibleTrigger>
              <span className="flex items-center gap-1 text-3xs font-medium text-muted-foreground">
                <ChevronDownIcon
                  className={cn(
                    "size-3 text-muted-foreground transition-transform",
                    !covOpen && "-rotate-90",
                  )}
                  aria-hidden
                />
                <span>{gt("Covered criteria")}</span>
                <span className="font-normal">· {keyedCoveredCriteria.length}</span>
              </span>
            </CollapsibleTrigger>
            <CollapsiblePanel ref={covRevealRef} hiddenUntilFound={searching}>
              <div className="mt-1">
                <ul className="list-disc space-y-0.5 ps-3.5 text-3xs">
                  {keyedCoveredCriteria.map(({ key, item }) => (
                    <li key={key} className="break-words">
                      {item}
                    </li>
                  ))}
                </ul>
              </div>
            </CollapsiblePanel>
          </Collapsible>
        </div>
      ) : null}

      {hasTech ? (
        <div
          data-testid="ai-review-verdict-technical-details"
          className="border-t border-border/60 pt-2"
        >
          <Collapsible open={techOpen} onOpenChange={setTechOpen}>
            <CollapsibleTrigger>
              <span className="flex items-center gap-1 text-3xs font-medium text-muted-foreground">
                <ChevronDownIcon
                  className={cn(
                    "size-3 text-muted-foreground transition-transform",
                    !techOpen && "-rotate-90",
                  )}
                  aria-hidden
                />
                <span>{gt("Technical details")}</span>
              </span>
            </CollapsibleTrigger>
            <CollapsiblePanel ref={techRevealRef} hiddenUntilFound={searching}>
              <div className="mt-1">
                <div className="rounded-md border border-border/60 bg-muted/25 p-1.5">
                  {keyedDependencies.length > 0 ? (
                    <dl className="grid grid-cols-[auto_1fr] gap-0.5 gap-x-2 text-3xs">
                      {keyedDependencies.map(({ key, item: dependency }) => (
                        <Fragment key={key}>
                          <dt className="text-muted-foreground">{gt("Inspecting")}</dt>
                          <dd className="truncate font-mono">
                            {dependency.reference} · {dependency.observedVersion}
                          </dd>
                        </Fragment>
                      ))}
                    </dl>
                  ) : null}
                  {techIdParts.length > 0 ? (
                    <div className="mt-1 truncate font-mono text-3xs text-muted-foreground">
                      {techIdParts.join(" · ")}
                    </div>
                  ) : null}
                  {resolvedRawJson.length > 0 ? (
                    <div className="relative mt-1.5">
                      <pre className="max-h-32 overflow-auto rounded-md bg-muted p-2 pr-8 font-mono text-3xs leading-relaxed">
                        {resolvedRawJson}
                      </pre>
                      <div className="absolute top-1.5 right-1.5">
                        <MessageCopyButton
                          text={resolvedRawJson}
                          label={gt("Copy raw JSON")}
                          size="icon-xs"
                          variant="outline"
                        />
                      </div>
                    </div>
                  ) : null}
                </div>
              </div>
            </CollapsiblePanel>
          </Collapsible>
        </div>
      ) : null}
    </div>
  );
}
