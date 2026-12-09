/* oxlint-disable cobyte/no-untranslated-copy -- Standalone iOS WebCore embed bundle ships self-contained English copy without mutating desktop GT catalogs. */
import { useEffect, useState, type Dispatch, type SetStateAction } from "react";
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  Check,
  ChevronLeft,
  GitBranch,
  GitCommitHorizontal,
  Minus,
  Plus,
  Quote,
  RefreshCw,
} from "lucide-react";
import type { CobyteIosBridge } from "../bridge";
import type { WorkbenchPeekSummary } from "../components/PeekStrip";
import {
  extractSnippetFromLines,
  parseUnifiedDiff,
  toggleLineSelection,
  type LineRangeSelection,
  type ParsedDiffFile,
} from "../diffParser";
import { formatCitationMention, type WorkbenchContextState } from "../protocol";
import {
  EmptyState,
  ErrorBanner,
  PillBadge,
  SectionTitle,
  TouchButton,
} from "../components/UiPrimitives";

interface GitFileStatus {
  readonly path: string;
  readonly status: string;
  readonly staged: boolean;
  readonly additions: number;
  readonly deletions: number;
}

interface GitStatusPayload {
  readonly branch: string;
  readonly ahead: number;
  readonly behind: number;
  readonly files: ReadonlyArray<GitFileStatus>;
  readonly diff?: string | undefined;
  readonly output?: string | undefined;
  readonly worktreePath?: string | undefined;
}

interface ProjectDetailPayload {
  readonly projectId: string;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly currentBranch: string | null;
  readonly branches: ReadonlyArray<string>;
  readonly worktrees: ReadonlyArray<{
    readonly path: string;
    readonly branch: string | null;
    readonly isMain: boolean;
  }>;
}

export function GitDiffSurface({
  bridge,
  context,
  onUpdatePeek,
}: {
  readonly bridge: CobyteIosBridge;
  readonly context: WorkbenchContextState;
  readonly onUpdatePeek: Dispatch<SetStateAction<WorkbenchPeekSummary>>;
}) {
  const [status, setStatus] = useState<GitStatusPayload | null>(null);
  const [detail, setDetail] = useState<ProjectDetailPayload | null>(null);
  const [activeWorktree, setActiveWorktree] = useState<string | undefined>(context.worktreePath);
  const [loading, setLoading] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [commitMessage, setCommitMessage] = useState("");
  const [showBranchSheet, setShowBranchSheet] = useState(false);
  const [newWorktreeBranch, setNewWorktreeBranch] = useState("");

  const [selectedFile, setSelectedFile] = useState<{
    readonly path: string;
    readonly staged: boolean;
  } | null>(null);
  const [diffFiles, setDiffFiles] = useState<ReadonlyArray<ParsedDiffFile>>([]);
  const [diffLoading, setDiffLoading] = useState(false);
  const [lineRange, setLineRange] = useState<LineRangeSelection | null>(null);

  const projectId = context.projectId;
  const effectiveWorktree = activeWorktree ?? context.worktreePath;

  const syncMetrics = (next: GitStatusPayload) => {
    const additions = next.files.reduce((sum, file) => sum + file.additions, 0);
    const deletions = next.files.reduce((sum, file) => sum + file.deletions, 0);
    onUpdatePeek((prev) => ({
      ...prev,
      gitBranch: next.branch,
      gitDirtyCount: next.files.length,
      gitAdditions: additions,
      gitDeletions: deletions,
    }));
  };

  const refreshAll = async (overrideWorktree?: string) => {
    if (!projectId) return;
    const wt = overrideWorktree ?? effectiveWorktree;
    setLoading(true);
    setError(null);
    try {
      const [statusRes, detailRes] = await Promise.all([
        bridge.gatewayOp<GitStatusPayload>("git.ops", {
          projectId,
          ...(wt ? { worktreePath: wt } : {}),
          action: "status",
        }),
        bridge.gatewayOp<ProjectDetailPayload>("project.detail", { projectId }).catch(() => null),
      ]);
      setStatus(statusRes);
      syncMetrics(statusRes);
      if (detailRes) setDetail(detailRes);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- Fetches initial Git status and project branches/worktrees from host gateway when workspace context changes.
  useEffect(() => {
    if (!projectId || !context.isOnline) return;
    let cancelled = false;
    const wt = context.worktreePath;
    void (async () => {
      try {
        const [statusRes, detailRes] = await Promise.all([
          bridge.gatewayOp<GitStatusPayload>("git.ops", {
            projectId,
            ...(wt ? { worktreePath: wt } : {}),
            action: "status",
          }),
          bridge.gatewayOp<ProjectDetailPayload>("project.detail", { projectId }).catch(() => null),
        ]);
        if (cancelled) return;
        setActiveWorktree(wt);
        setStatus(statusRes);
        const additions = statusRes.files.reduce((sum, file) => sum + file.additions, 0);
        const deletions = statusRes.files.reduce((sum, file) => sum + file.deletions, 0);
        onUpdatePeek((prev) => ({
          ...prev,
          gitBranch: statusRes.branch,
          gitDirtyCount: statusRes.files.length,
          gitAdditions: additions,
          gitDeletions: deletions,
        }));
        if (detailRes) setDetail(detailRes);
        setError(null);
      } catch (err) {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [bridge, projectId, context.worktreePath, context.isOnline, onUpdatePeek]);

  const openFileDiff = async (path: string, staged: boolean) => {
    if (!projectId) return;
    setSelectedFile({ path, staged });
    setLineRange(null);
    setDiffLoading(true);
    setError(null);
    try {
      const res = await bridge.gatewayOp<GitStatusPayload>("git.ops", {
        projectId,
        ...(effectiveWorktree ? { worktreePath: effectiveWorktree } : {}),
        action: "fileDiff",
        path,
        staged,
      });
      setStatus(res);
      syncMetrics(res);
      setDiffFiles(parseUnifiedDiff(res.diff ?? "", path));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setDiffLoading(false);
    }
  };

  const runGitAction = async (
    label: string,
    payload: Record<string, unknown>,
    after?: (res: GitStatusPayload) => void,
  ) => {
    if (!projectId) return;
    setBusyAction(label);
    setError(null);
    setNotice(null);
    try {
      const res = await bridge.gatewayOp<GitStatusPayload>("git.ops", {
        projectId,
        ...(effectiveWorktree ? { worktreePath: effectiveWorktree } : {}),
        ...payload,
      });
      setStatus(res);
      syncMetrics(res);
      if (res.output) setNotice(res.output);
      after?.(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleCiteSelection = () => {
    if (!selectedFile || !lineRange) return;
    const activeDiff = diffFiles[0];
    const flatLines = activeDiff
      ? activeDiff.hunks.flatMap((hunk) =>
          hunk.lines.map((line) => ({
            lineNumber: line.newLine ?? line.oldLine,
            content: line.content,
          })),
        )
      : [];
    const snippet = extractSnippetFromLines(flatLines, lineRange);
    bridge.cite({
      filePath: selectedFile.path,
      startLine: lineRange.startLine,
      endLine: lineRange.endLine,
      ...(snippet ? { snippet } : {}),
    });
    setNotice(
      `Cited ${formatCitationMention(selectedFile.path, lineRange.startLine, lineRange.endLine)}`,
    );
    setLineRange(null);
  };

  if (!projectId) {
    return (
      <div className="p-4">
        <EmptyState
          title="No active project"
          detail="Open a project thread on your host to inspect Git status, stage changes, and cite diffs."
        />
      </div>
    );
  }

  if (selectedFile) {
    const activeDiff = diffFiles[0];
    return (
      <div className="flex h-full flex-col">
        <div className="sticky top-0 z-10 flex items-center justify-between gap-2 border-b border-border bg-card px-3 py-2">
          <TouchButton
            variant="ghost"
            compact
            onClick={() => {
              setSelectedFile(null);
              setLineRange(null);
            }}
          >
            <ChevronLeft className="h-4 w-4" />
            Files
          </TouchButton>
          <div className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">
            {selectedFile.path}
          </div>
          <TouchButton
            variant="secondary"
            compact
            onClick={() => void openFileDiff(selectedFile.path, !selectedFile.staged)}
          >
            {selectedFile.staged ? "Staged" : "Working"}
          </TouchButton>
        </div>

        <div className="flex-1 overflow-y-auto pb-24">
          {error ? (
            <div className="p-3">
              <ErrorBanner
                message={error}
                onRetry={() => void openFileDiff(selectedFile.path, selectedFile.staged)}
              />
            </div>
          ) : null}
          {notice ? (
            <div className="mx-3 mt-3 rounded-xl border border-success/30 bg-success/10 px-3 py-2 text-xs text-success">
              {notice}
            </div>
          ) : null}
          {diffLoading ? (
            <div className="p-6 text-center text-xs text-muted-foreground">Loading diff...</div>
          ) : !activeDiff || activeDiff.hunks.length === 0 ? (
            <div className="p-4">
              <EmptyState
                title={activeDiff?.isBinary ? "Binary file changed" : "No textual diff"}
                detail={
                  activeDiff?.isBinary
                    ? "Binary files cannot be displayed inline."
                    : "This file has no diff hunks in the selected view."
                }
              />
            </div>
          ) : (
            <div className="flex flex-col">
              <div className="flex items-center justify-between border-b border-border bg-muted/50 px-3 py-2 text-xs text-muted-foreground">
                <span>Tap a line number to select a line or range to cite.</span>
                <div className="flex items-center gap-1.5">
                  <span className="font-mono text-diff-addition-foreground">
                    +{activeDiff.additions}
                  </span>
                  <span className="font-mono text-diff-deletion-foreground">
                    -{activeDiff.deletions}
                  </span>
                </div>
              </div>
              <div className="overflow-x-auto touch-pan-x touch-pan-y bg-code">
                <div className="inline-block min-w-full font-mono text-xs leading-6">
                  {activeDiff.hunks.map((hunk) => (
                    <div key={hunk.key}>
                      <div className="border-y border-border bg-secondary/70 px-3 py-1 text-xs text-info">
                        {hunk.header}
                      </div>
                      {hunk.lines.map((line) => {
                        const targetLineNo = line.newLine ?? line.oldLine;
                        const isSelected =
                          targetLineNo !== null &&
                          lineRange !== null &&
                          targetLineNo >= lineRange.startLine &&
                          targetLineNo <= lineRange.endLine;
                        const rowBg = isSelected
                          ? "bg-primary/25"
                          : line.kind === "add"
                            ? "bg-diff-addition"
                            : line.kind === "del"
                              ? "bg-diff-deletion"
                              : "";
                        const textTone =
                          line.kind === "add"
                            ? "text-diff-addition-foreground"
                            : line.kind === "del"
                              ? "text-diff-deletion-foreground"
                              : line.kind === "meta"
                                ? "text-muted-foreground"
                                : "text-foreground";
                        const prefix = line.kind === "add" ? "+" : line.kind === "del" ? "-" : " ";
                        return (
                          <div key={line.key} className={`flex min-w-max items-stretch ${rowBg}`}>
                            <button
                              type="button"
                              disabled={targetLineNo === null}
                              onClick={() => {
                                if (targetLineNo !== null) {
                                  setLineRange((prev) => toggleLineSelection(prev, targetLineNo));
                                }
                              }}
                              className="flex w-14 shrink-0 select-none items-center justify-end border-r border-border/70 px-2 text-right text-xs text-muted-foreground active:bg-primary/30 disabled:opacity-40"
                            >
                              {targetLineNo ?? ""}
                            </button>
                            <span className={`w-5 shrink-0 select-none text-center ${textTone}`}>
                              {prefix}
                            </span>
                            <span className={`pr-4 whitespace-pre ${textTone}`}>
                              {line.content}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>

        {lineRange ? (
          <div className="fixed right-3 bottom-3 left-3 z-20 flex items-center justify-between gap-2 rounded-2xl border border-primary/40 bg-card p-2.5 shadow-lg">
            <div className="min-w-0 truncate font-mono text-xs text-primary">
              {formatCitationMention(selectedFile.path, lineRange.startLine, lineRange.endLine)}
            </div>
            <div className="flex items-center gap-1.5">
              <TouchButton variant="ghost" compact onClick={() => setLineRange(null)}>
                Clear
              </TouchButton>
              <TouchButton variant="primary" compact onClick={handleCiteSelection}>
                <Quote className="h-3.5 w-3.5" />
                Cite to Composer
              </TouchButton>
            </div>
          </div>
        ) : null}
      </div>
    );
  }

  const stagedFiles = (status?.files ?? []).filter((file) => file.staged);
  const unstagedFiles = (status?.files ?? []).filter((file) => !file.staged);

  return (
    <div className="flex flex-col gap-4 p-3.5 pb-10">
      {error ? <ErrorBanner message={error} onRetry={() => void refreshAll()} /> : null}
      {notice ? (
        <div className="rounded-xl border border-success/30 bg-success/10 px-3 py-2 text-xs text-success">
          {notice}
        </div>
      ) : null}

      <div className="flex flex-col gap-2.5 rounded-2xl border border-border bg-card p-3">
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => setShowBranchSheet((prev) => !prev)}
            className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-xl bg-secondary px-3 text-left active:bg-accent"
          >
            <GitBranch className="h-4 w-4 shrink-0 text-primary" />
            <span className="truncate font-mono text-sm font-medium text-foreground">
              {status?.branch ?? context.branch ?? "HEAD"}
            </span>
          </button>
          <TouchButton
            variant="secondary"
            ariaLabel="Refresh git status"
            disabled={loading || !context.isOnline}
            onClick={() => void refreshAll()}
          >
            <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
          </TouchButton>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <PillBadge tone={(status?.ahead ?? 0) > 0 ? "info" : "neutral"}>
              Ahead {status?.ahead ?? 0}
            </PillBadge>
            <PillBadge tone={(status?.behind ?? 0) > 0 ? "warning" : "neutral"}>
              Behind {status?.behind ?? 0}
            </PillBadge>
          </div>
          <div className="flex items-center gap-1.5">
            <TouchButton
              variant="secondary"
              compact
              disabled={busyAction !== null || !context.isOnline}
              onClick={() => void runGitAction("pull", { action: "pull" })}
            >
              <ArrowDownToLine className="h-3.5 w-3.5" />
              Pull
            </TouchButton>
            <TouchButton
              variant="secondary"
              compact
              disabled={busyAction !== null || !context.isOnline}
              onClick={() => void runGitAction("push", { action: "push" })}
            >
              <ArrowUpFromLine className="h-3.5 w-3.5" />
              Push
            </TouchButton>
          </div>
        </div>

        {showBranchSheet ? (
          <div className="mt-1 flex flex-col gap-3 border-t border-border pt-3">
            {detail && detail.branches.length > 0 ? (
              <div className="flex flex-col gap-1.5">
                <SectionTitle title="Switch Branch" />
                <div className="flex flex-wrap gap-1.5">
                  {detail.branches.slice(0, 12).map((branchName) => (
                    <TouchButton
                      key={branchName}
                      variant={branchName === status?.branch ? "primary" : "secondary"}
                      compact
                      disabled={busyAction !== null}
                      onClick={() =>
                        void runGitAction(
                          "checkout",
                          { action: "checkout", branch: branchName },
                          () => setShowBranchSheet(false),
                        )
                      }
                    >
                      {branchName}
                    </TouchButton>
                  ))}
                </div>
              </div>
            ) : null}

            {detail && detail.worktrees.length > 1 ? (
              <div className="flex flex-col gap-1.5">
                <SectionTitle title="Worktrees" />
                <div className="flex flex-col gap-1">
                  {detail.worktrees.map((wt) => (
                    <button
                      key={wt.path}
                      type="button"
                      onClick={() => {
                        setActiveWorktree(wt.path);
                        setShowBranchSheet(false);
                        void refreshAll(wt.path);
                      }}
                      className={`flex min-h-11 items-center justify-between rounded-xl border px-3 text-left text-xs ${
                        effectiveWorktree === wt.path
                          ? "border-primary bg-primary/15 text-foreground"
                          : "border-border bg-secondary/50 text-muted-foreground"
                      }`}
                    >
                      <span className="truncate font-mono">{wt.branch ?? wt.path}</span>
                      {wt.isMain ? <PillBadge tone="neutral">Main</PillBadge> : null}
                    </button>
                  ))}
                </div>
              </div>
            ) : null}

            <div className="flex flex-col gap-2">
              <SectionTitle title="Create Worktree" />
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={newWorktreeBranch}
                  onChange={(event) => setNewWorktreeBranch(event.target.value)}
                  placeholder="feat/mobile-fix"
                  className="min-h-11 min-w-0 flex-1 rounded-xl border border-input bg-background px-3 text-foreground placeholder:text-muted-foreground"
                />
                <TouchButton
                  variant="primary"
                  disabled={!newWorktreeBranch.trim() || busyAction !== null}
                  onClick={() =>
                    void runGitAction(
                      "createWorktree",
                      { action: "createWorktree", branch: newWorktreeBranch.trim() },
                      (res) => {
                        if (res.worktreePath) setActiveWorktree(res.worktreePath);
                        setNewWorktreeBranch("");
                        setShowBranchSheet(false);
                      },
                    )
                  }
                >
                  <Plus className="h-4 w-4" />
                  Create
                </TouchButton>
              </div>
            </div>
          </div>
        ) : null}
      </div>

      <div className="flex flex-col gap-2 rounded-2xl border border-border bg-card p-3">
        <SectionTitle title="Commit" />
        <textarea
          rows={2}
          value={commitMessage}
          onChange={(event) => setCommitMessage(event.target.value)}
          placeholder="Describe staged changes..."
          className="w-full resize-none rounded-xl border border-input bg-background p-3 text-foreground placeholder:text-muted-foreground"
        />
        <div className="flex items-center gap-2">
          <TouchButton
            variant="primary"
            disabled={!commitMessage.trim() || stagedFiles.length === 0 || busyAction !== null}
            onClick={() =>
              void runGitAction("commit", { action: "commit", message: commitMessage.trim() }, () =>
                setCommitMessage(""),
              )
            }
          >
            <GitCommitHorizontal className="h-4 w-4" />
            Commit ({stagedFiles.length})
          </TouchButton>
          <TouchButton
            variant="secondary"
            disabled={!commitMessage.trim() || stagedFiles.length === 0 || busyAction !== null}
            onClick={() =>
              void runGitAction(
                "commit-push",
                { action: "commit", message: commitMessage.trim() },
                () => {
                  setCommitMessage("");
                  void runGitAction("push", { action: "push" });
                },
              )
            }
          >
            <Check className="h-4 w-4" />
            Commit & Push
          </TouchButton>
        </div>
      </div>

      <div className="flex flex-col gap-2">
        <SectionTitle
          title={`Staged (${stagedFiles.length})`}
          right={
            stagedFiles.length > 0 ? (
              <TouchButton
                variant="ghost"
                compact
                disabled={busyAction !== null}
                onClick={() => void runGitAction("unstage-all", { action: "unstage" })}
              >
                Unstage All
              </TouchButton>
            ) : null
          }
        />
        {stagedFiles.length === 0 ? (
          <div className="rounded-xl border border-border bg-card px-3.5 py-3 text-xs text-muted-foreground">
            No staged files.
          </div>
        ) : (
          <div className="overflow-hidden rounded-2xl border border-border bg-card divide-y divide-border">
            {stagedFiles.map((file) => (
              <div key={`staged:${file.path}`} className="flex items-center gap-2 px-3 py-2">
                <button
                  type="button"
                  onClick={() => void openFileDiff(file.path, true)}
                  className="flex min-h-11 min-w-0 flex-1 flex-col justify-center text-left"
                >
                  <span className="truncate font-mono text-xs text-foreground">{file.path}</span>
                  <span className="text-xs text-muted-foreground">
                    {file.status} +{file.additions} -{file.deletions}
                  </span>
                </button>
                <TouchButton
                  variant="secondary"
                  compact
                  ariaLabel={`Unstage ${file.path}`}
                  disabled={busyAction !== null}
                  onClick={() =>
                    void runGitAction("unstage", { action: "unstage", path: file.path })
                  }
                >
                  <Minus className="h-3.5 w-3.5" />
                </TouchButton>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="flex flex-col gap-2">
        <SectionTitle
          title={`Changes (${unstagedFiles.length})`}
          right={
            unstagedFiles.length > 0 ? (
              <TouchButton
                variant="ghost"
                compact
                disabled={busyAction !== null}
                onClick={() => void runGitAction("stage-all", { action: "stage" })}
              >
                Stage All
              </TouchButton>
            ) : null
          }
        />
        {unstagedFiles.length === 0 ? (
          <EmptyState
            title="Working tree clean"
            detail="No unstaged modifications or untracked files in this workspace."
          />
        ) : (
          <div className="overflow-hidden rounded-2xl border border-border bg-card divide-y divide-border">
            {unstagedFiles.map((file) => (
              <div key={`unstaged:${file.path}`} className="flex items-center gap-2 px-3 py-2">
                <button
                  type="button"
                  onClick={() => void openFileDiff(file.path, false)}
                  className="flex min-h-11 min-w-0 flex-1 flex-col justify-center text-left"
                >
                  <span className="truncate font-mono text-xs text-foreground">{file.path}</span>
                  <span className="text-xs text-muted-foreground">
                    {file.status} +{file.additions} -{file.deletions}
                  </span>
                </button>
                <TouchButton
                  variant="secondary"
                  compact
                  ariaLabel={`Stage ${file.path}`}
                  disabled={busyAction !== null}
                  onClick={() => void runGitAction("stage", { action: "stage", path: file.path })}
                >
                  <Plus className="h-3.5 w-3.5" />
                </TouchButton>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
