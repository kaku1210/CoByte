/* oxlint-disable cobyte/no-untranslated-copy -- Standalone iOS WebCore embed bundle ships self-contained English copy without mutating desktop GT catalogs. */
import { useEffect, useState, type Dispatch, type SetStateAction } from "react";
import { AlertTriangle, Check, ChevronLeft, MessageSquare, RefreshCw, Send, X } from "lucide-react";
import type { CobyteIosBridge } from "../bridge";
import type { WorkbenchPeekSummary } from "../components/PeekStrip";
import type { WorkbenchContextState } from "../protocol";
import {
  EmptyState,
  ErrorBanner,
  PillBadge,
  SectionTitle,
  SegmentedTabs,
  TouchButton,
  type BadgeTone,
} from "../components/UiPrimitives";

interface PrSummaryItem {
  readonly number: number;
  readonly title: string;
  readonly state: "open" | "closed" | "merged";
  readonly draft?: boolean | undefined;
  readonly repository?: string | undefined;
  readonly host?: string | undefined;
  readonly url?: string | undefined;
  readonly headRefName?: string | undefined;
  readonly baseRefName?: string | undefined;
  readonly headSha?: string | undefined;
  readonly checksState?: "passing" | "failing" | "pending" | undefined;
  readonly reviewDecision?: string | undefined;
  readonly author?: { readonly login: string } | null | undefined;
  readonly body?: string | undefined;
}

interface PrCheckItem {
  readonly name: string;
  readonly status: string;
  readonly description?: string | null | undefined;
  readonly url?: string | null | undefined;
  readonly required?: boolean | undefined;
}

interface IssueItem {
  readonly key: string;
  readonly displayKey?: string | undefined;
  readonly title: string;
  readonly tracker?: string | undefined;
  readonly scope?: string | undefined;
  readonly host?: string | undefined;
  readonly state?: { readonly category: string; readonly name: string } | undefined;
  readonly body?: string | undefined;
  readonly states?: ReadonlyArray<{ readonly name: string; readonly category: string }> | undefined;
  readonly commentCount?: number | undefined;
}

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

function checkStatusTone(status: string): BadgeTone {
  switch (status) {
    case "success":
    case "passing":
      return "success";
    case "failure":
    case "failing":
    case "action-required":
      return "error";
    case "pending":
      return "warning";
    default:
      return "neutral";
  }
}

export function PullRequestsSurface({
  bridge,
  context,
  onUpdatePeek,
}: {
  readonly bridge: CobyteIosBridge;
  readonly context: WorkbenchContextState;
  readonly onUpdatePeek: Dispatch<SetStateAction<WorkbenchPeekSummary>>;
}) {
  const [section, setSection] = useState<"prs" | "issues">("prs");
  const [prStateFilter, setPrStateFilter] = useState<"open" | "merged" | "closed">("open");
  const [prs, setPrs] = useState<ReadonlyArray<PrSummaryItem>>([]);
  const [issues, setIssues] = useState<ReadonlyArray<IssueItem>>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [selectedPr, setSelectedPr] = useState<PrSummaryItem | null>(null);
  const [prChecks, setPrChecks] = useState<ReadonlyArray<PrCheckItem>>([]);
  const [prLogText, setPrLogText] = useState<string | null>(null);
  const [commentDraft, setCommentDraft] = useState("");
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const [selectedIssue, setSelectedIssue] = useState<IssueItem | null>(null);

  const projectId = context.projectId;

  const loadPullRequests = async (stateFilter = prStateFilter) => {
    if (!projectId) return;
    setLoading(true);
    setError(null);
    try {
      const res = await bridge.rpcCall<{
        readonly pullRequests?: ReadonlyArray<PrSummaryItem>;
        readonly items?: ReadonlyArray<PrSummaryItem>;
      }>("pullRequests.list", {
        projectId,
        state: stateFilter,
        limit: 30,
      });
      const list = asArray<PrSummaryItem>(res?.pullRequests ?? res?.items ?? res);
      setPrs(list);
      if (stateFilter === "open") {
        onUpdatePeek((prev) =>
          prev.openPrCount === list.length ? prev : { ...prev, openPrCount: list.length },
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const loadIssues = async () => {
    if (!projectId) return;
    setLoading(true);
    setError(null);
    try {
      const res = await bridge.rpcCall<{
        readonly issues?: ReadonlyArray<IssueItem>;
        readonly items?: ReadonlyArray<IssueItem>;
      }>("issues.list", {
        projectId,
        state: "open",
        limit: 30,
      });
      setIssues(asArray<IssueItem>(res?.issues ?? res?.items ?? res));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- Loads pull requests or issues from host gateway when active section or filter changes.
  useEffect(() => {
    if (!projectId || !context.isOnline) return;
    let cancelled = false;
    void (async () => {
      try {
        if (section === "prs") {
          const res = await bridge.rpcCall<{
            readonly pullRequests?: ReadonlyArray<PrSummaryItem>;
            readonly items?: ReadonlyArray<PrSummaryItem>;
          }>("pullRequests.list", {
            projectId,
            state: prStateFilter,
            limit: 30,
          });
          if (cancelled) return;
          const list = asArray<PrSummaryItem>(res?.pullRequests ?? res?.items ?? res);
          setPrs(list);
          if (prStateFilter === "open") {
            onUpdatePeek((prev) =>
              prev.openPrCount === list.length ? prev : { ...prev, openPrCount: list.length },
            );
          }
          setError(null);
        } else {
          const res = await bridge.rpcCall<{
            readonly issues?: ReadonlyArray<IssueItem>;
            readonly items?: ReadonlyArray<IssueItem>;
          }>("issues.list", {
            projectId,
            state: "open",
            limit: 30,
          });
          if (cancelled) return;
          setIssues(asArray<IssueItem>(res?.issues ?? res?.items ?? res));
          setError(null);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [bridge, projectId, section, prStateFilter, context.isOnline, onUpdatePeek]);

  const openPrDetail = async (pr: PrSummaryItem) => {
    setSelectedPr(pr);
    setPrChecks([]);
    setPrLogText(null);
    setCommentDraft("");
    setNotice(null);
    if (!projectId) return;
    const ref = {
      projectId,
      number: pr.number,
      ...(pr.repository ? { repository: pr.repository } : {}),
      ...(pr.host ? { host: pr.host } : {}),
    };
    try {
      const [detailRes, checksRes] = await Promise.all([
        bridge.rpcCall<PrSummaryItem>("pullRequests.detail", ref).catch(() => null),
        bridge
          .rpcCall<{ readonly checks?: ReadonlyArray<PrCheckItem> }>("pullRequests.checks", ref)
          .catch(() => null),
      ]);
      if (detailRes) {
        setSelectedPr({ ...pr, ...detailRes });
      }
      if (checksRes) {
        setPrChecks(asArray<PrCheckItem>(checksRes.checks ?? checksRes));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const inspectFailingLog = async (check: PrCheckItem) => {
    if (!selectedPr || !projectId) return;
    setBusyAction(`log:${check.name}`);
    setError(null);
    try {
      const res = await bridge.rpcCall<{ readonly logs?: string; readonly text?: string }>(
        "pullRequests.ciLogs",
        {
          projectId,
          number: selectedPr.number,
          check: check.name,
          tailLines: 120,
        },
      );
      setPrLogText(res?.logs ?? res?.text ?? JSON.stringify(res, null, 2));
    } catch (err) {
      setPrLogText(
        `Check: ${check.name}\nStatus: ${check.status}\n${check.description ?? ""}\n${err instanceof Error ? err.message : String(err)}`.trim(),
      );
    } finally {
      setBusyAction(null);
    }
  };

  const runPrAction = async (action: "merge" | "ready" | "close" | "reopen") => {
    if (!selectedPr || !projectId) return;
    setBusyAction(action);
    setError(null);
    setNotice(null);
    try {
      await bridge.rpcCall("pullRequests.runAction", {
        projectId,
        number: selectedPr.number,
        action,
        ...(selectedPr.headSha ? { expectedHeadSha: selectedPr.headSha } : {}),
      });
      setNotice(`Pull request #${selectedPr.number}: ${action} requested.`);
      await loadPullRequests();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const submitPrReview = async (verdict: "approve" | "comment" | "request-changes") => {
    if (!selectedPr || !projectId) return;
    setBusyAction(verdict);
    setError(null);
    setNotice(null);
    try {
      if (verdict === "comment" && commentDraft.trim()) {
        await bridge.rpcCall("pullRequests.comment", {
          projectId,
          number: selectedPr.number,
          body: commentDraft.trim(),
        });
      } else {
        await bridge.rpcCall("pullRequests.submitReview", {
          projectId,
          number: selectedPr.number,
          verdict,
          ...(commentDraft.trim() ? { body: commentDraft.trim() } : {}),
          ...(selectedPr.headSha ? { expectedHeadSha: selectedPr.headSha } : {}),
        });
      }
      setCommentDraft("");
      setNotice(`Submitted ${verdict} on PR #${selectedPr.number}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const openIssueDetail = async (issue: IssueItem) => {
    setSelectedIssue(issue);
    setCommentDraft("");
    setNotice(null);
    if (!projectId) return;
    try {
      const detail = await bridge.rpcCall<IssueItem>("issues.detail", {
        projectId,
        key: issue.key,
        ...(issue.tracker ? { tracker: issue.tracker } : {}),
        ...(issue.scope ? { scope: issue.scope } : {}),
      });
      if (detail) setSelectedIssue({ ...issue, ...detail });
    } catch {
      // Keep summary card when detail RPC is not supported by the host bridge.
    }
  };

  const submitIssueComment = async () => {
    if (!selectedIssue || !projectId || !commentDraft.trim()) return;
    setBusyAction("issue-comment");
    setError(null);
    try {
      await bridge.rpcCall("issues.comment", {
        projectId,
        key: selectedIssue.key,
        ...(selectedIssue.tracker ? { tracker: selectedIssue.tracker } : {}),
        ...(selectedIssue.scope ? { scope: selectedIssue.scope } : {}),
        body: commentDraft.trim(),
      });
      setCommentDraft("");
      setNotice(`Posted comment on ${selectedIssue.displayKey ?? selectedIssue.key}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const updateIssueState = async (stateName: string) => {
    if (!selectedIssue || !projectId) return;
    setBusyAction(`state:${stateName}`);
    setError(null);
    try {
      await bridge.rpcCall("issues.setState", {
        projectId,
        key: selectedIssue.key,
        ...(selectedIssue.tracker ? { tracker: selectedIssue.tracker } : {}),
        ...(selectedIssue.scope ? { scope: selectedIssue.scope } : {}),
        state: stateName,
      });
      setNotice(`Moved ${selectedIssue.displayKey ?? selectedIssue.key} to ${stateName}.`);
      await loadIssues();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  if (!projectId) {
    return (
      <div className="p-4">
        <EmptyState
          title="No active project"
          detail="Open a repository project thread to review pull requests, CI checks, and issues."
        />
      </div>
    );
  }

  if (selectedPr) {
    return (
      <div className="flex flex-col gap-3 p-3.5 pb-10">
        <div className="flex items-center justify-between gap-2">
          <TouchButton variant="ghost" compact onClick={() => setSelectedPr(null)}>
            <ChevronLeft className="h-4 w-4" />
            Pull Requests
          </TouchButton>
          <PillBadge tone={selectedPr.state === "open" ? "success" : "neutral"}>
            #{selectedPr.number} {selectedPr.state}
          </PillBadge>
        </div>

        {error ? <ErrorBanner message={error} /> : null}
        {notice ? (
          <div className="rounded-xl border border-success/30 bg-success/10 px-3 py-2 text-xs text-success">
            {notice}
          </div>
        ) : null}

        <div className="flex flex-col gap-2 rounded-2xl border border-border bg-card p-3.5">
          <div className="text-base font-semibold text-foreground">{selectedPr.title}</div>
          <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            {selectedPr.headRefName ? (
              <span className="font-mono">{selectedPr.headRefName}</span>
            ) : null}
            {selectedPr.baseRefName ? (
              <span className="font-mono">into {selectedPr.baseRefName}</span>
            ) : null}
            {selectedPr.author?.login ? <span>by @{selectedPr.author.login}</span> : null}
          </div>
          {selectedPr.body ? (
            <div className="mt-1 whitespace-pre-wrap rounded-xl bg-background p-3 text-xs text-secondary-foreground">
              {selectedPr.body.slice(0, 1200)}
            </div>
          ) : null}
        </div>

        <div className="flex flex-col gap-2">
          <SectionTitle title={`CI Checks (${prChecks.length})`} />
          {prChecks.length === 0 ? (
            <div className="rounded-xl border border-border bg-card px-3.5 py-3 text-xs text-muted-foreground">
              No CI checks reported for this pull request.
            </div>
          ) : (
            <div className="overflow-hidden rounded-2xl border border-border bg-card divide-y divide-border">
              {prChecks.map((check) => (
                <div
                  key={check.name}
                  className="flex min-h-12 items-center justify-between gap-2 px-3.5 py-2"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-xs font-medium text-foreground">{check.name}</div>
                    {check.description ? (
                      <div className="truncate text-xs text-muted-foreground">
                        {check.description}
                      </div>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <PillBadge tone={checkStatusTone(check.status)}>{check.status}</PillBadge>
                    {check.status === "failure" || check.status === "action-required" ? (
                      <TouchButton
                        variant="secondary"
                        compact
                        disabled={busyAction !== null}
                        onClick={() => void inspectFailingLog(check)}
                      >
                        Logs
                      </TouchButton>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {prLogText ? (
          <div className="flex flex-col gap-1.5">
            <SectionTitle
              title="Failure Tail"
              right={
                <TouchButton variant="ghost" compact onClick={() => setPrLogText(null)}>
                  <X className="h-3.5 w-3.5" />
                </TouchButton>
              }
            />
            <pre className="max-h-64 overflow-auto touch-pan-x touch-pan-y rounded-xl border border-border bg-code p-3 font-mono text-xs text-error">
              {prLogText}
            </pre>
          </div>
        ) : null}

        <div className="flex flex-col gap-2.5 rounded-2xl border border-border bg-card p-3.5">
          <SectionTitle title="Review & Actions" />
          <textarea
            rows={2}
            value={commentDraft}
            onChange={(event) => setCommentDraft(event.target.value)}
            placeholder="Optional review note or comment..."
            className="w-full resize-none rounded-xl border border-input bg-background p-3 text-foreground placeholder:text-muted-foreground"
          />
          <div className="flex flex-wrap gap-2">
            <TouchButton
              variant="primary"
              disabled={busyAction !== null}
              onClick={() => void submitPrReview("approve")}
            >
              <Check className="h-4 w-4" />
              Approve
            </TouchButton>
            <TouchButton
              variant="secondary"
              disabled={busyAction !== null || !commentDraft.trim()}
              onClick={() => void submitPrReview("comment")}
            >
              <MessageSquare className="h-4 w-4" />
              Comment
            </TouchButton>
            <TouchButton
              variant="secondary"
              disabled={busyAction !== null}
              onClick={() => void submitPrReview("request-changes")}
            >
              <AlertTriangle className="h-4 w-4" />
              Request Changes
            </TouchButton>
            {selectedPr.state === "open" ? (
              <TouchButton
                variant="secondary"
                disabled={busyAction !== null}
                onClick={() => void runPrAction("merge")}
              >
                Merge PR
              </TouchButton>
            ) : null}
          </div>
        </div>
      </div>
    );
  }

  if (selectedIssue) {
    const candidateStates = selectedIssue.states ?? [
      { name: "open", category: "open" },
      { name: "closed", category: "closed" },
    ];
    return (
      <div className="flex flex-col gap-3 p-3.5 pb-10">
        <div className="flex items-center justify-between gap-2">
          <TouchButton variant="ghost" compact onClick={() => setSelectedIssue(null)}>
            <ChevronLeft className="h-4 w-4" />
            Issues
          </TouchButton>
          <PillBadge tone={selectedIssue.state?.category === "closed" ? "neutral" : "success"}>
            {selectedIssue.displayKey ?? selectedIssue.key}
          </PillBadge>
        </div>

        {error ? <ErrorBanner message={error} /> : null}
        {notice ? (
          <div className="rounded-xl border border-success/30 bg-success/10 px-3 py-2 text-xs text-success">
            {notice}
          </div>
        ) : null}

        <div className="flex flex-col gap-2 rounded-2xl border border-border bg-card p-3.5">
          <div className="text-base font-semibold text-foreground">{selectedIssue.title}</div>
          {selectedIssue.body ? (
            <div className="whitespace-pre-wrap rounded-xl bg-background p-3 text-xs text-secondary-foreground">
              {selectedIssue.body.slice(0, 1400)}
            </div>
          ) : null}
          <div className="flex flex-wrap gap-1.5 pt-1">
            {candidateStates.slice(0, 6).map((st) => (
              <TouchButton
                key={st.name}
                variant={selectedIssue.state?.name === st.name ? "primary" : "secondary"}
                compact
                disabled={busyAction !== null}
                onClick={() => void updateIssueState(st.name)}
              >
                {st.name}
              </TouchButton>
            ))}
          </div>
        </div>

        <div className="flex flex-col gap-2 rounded-2xl border border-border bg-card p-3.5">
          <SectionTitle title="Post Comment" />
          <textarea
            rows={2}
            value={commentDraft}
            onChange={(event) => setCommentDraft(event.target.value)}
            placeholder="Write a comment..."
            className="w-full resize-none rounded-xl border border-input bg-background p-3 text-foreground placeholder:text-muted-foreground"
          />
          <TouchButton
            variant="primary"
            disabled={!commentDraft.trim() || busyAction !== null}
            onClick={() => void submitIssueComment()}
          >
            <Send className="h-4 w-4" />
            Send Comment
          </TouchButton>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3 p-3.5 pb-10">
      <div className="flex items-center justify-between gap-2">
        <SegmentedTabs
          items={[
            { id: "prs", label: "Pull Requests", badge: prs.length },
            { id: "issues", label: "Issues", badge: issues.length },
          ]}
          active={section}
          onChange={setSection}
        />
        <TouchButton
          variant="secondary"
          ariaLabel="Refresh"
          disabled={loading || !context.isOnline}
          onClick={() => void (section === "prs" ? loadPullRequests() : loadIssues())}
        >
          <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
        </TouchButton>
      </div>

      {section === "prs" ? (
        <div className="flex items-center gap-1.5">
          {(["open", "merged", "closed"] as const).map((stateKey) => (
            <TouchButton
              key={stateKey}
              variant={prStateFilter === stateKey ? "primary" : "secondary"}
              compact
              onClick={() => setPrStateFilter(stateKey)}
            >
              {stateKey}
            </TouchButton>
          ))}
        </div>
      ) : null}

      {error ? (
        <ErrorBanner
          message={error}
          onRetry={() => void (section === "prs" ? loadPullRequests() : loadIssues())}
        />
      ) : null}

      {section === "prs" ? (
        prs.length === 0 && !loading ? (
          <EmptyState
            title={`No ${prStateFilter} pull requests`}
            detail="Connect GitHub or GitLab on your host PC to review PRs and CI logs from iOS."
          />
        ) : (
          <div className="overflow-hidden rounded-2xl border border-border bg-card divide-y divide-border">
            {prs.map((pr) => (
              <button
                key={`${pr.repository ?? "repo"}#${pr.number}`}
                type="button"
                onClick={() => void openPrDetail(pr)}
                className="flex min-h-14 w-full flex-col gap-1 px-3.5 py-3 text-left active:bg-secondary"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-sm font-medium text-foreground">
                    #{pr.number} {pr.title}
                  </span>
                  {pr.checksState ? (
                    <PillBadge tone={checkStatusTone(pr.checksState)}>{pr.checksState}</PillBadge>
                  ) : null}
                </div>
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  {pr.headRefName ? (
                    <span className="truncate font-mono">{pr.headRefName}</span>
                  ) : null}
                  {pr.draft ? <PillBadge tone="neutral">Draft</PillBadge> : null}
                </div>
              </button>
            ))}
          </div>
        )
      ) : issues.length === 0 && !loading ? (
        <EmptyState
          title="No open issues"
          detail="Configure an issue tracker on your host project to browse and update issues here."
        />
      ) : (
        <div className="overflow-hidden rounded-2xl border border-border bg-card divide-y divide-border">
          {issues.map((issue) => (
            <button
              key={`${issue.scope ?? "scope"}:${issue.key}`}
              type="button"
              onClick={() => void openIssueDetail(issue)}
              className="flex min-h-14 w-full flex-col gap-1 px-3.5 py-3 text-left active:bg-secondary"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="truncate text-sm font-medium text-foreground">{issue.title}</span>
                <PillBadge tone={issue.state?.category === "closed" ? "neutral" : "info"}>
                  {issue.displayKey ?? issue.key}
                </PillBadge>
              </div>
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <span>{issue.state?.name ?? "open"}</span>
                {issue.commentCount !== undefined ? (
                  <span>{issue.commentCount} comments</span>
                ) : null}
              </div>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
