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
import {
  l10nError,
  l10nText,
  resolveEmbedText,
  resolveIosEmbedLocale,
  tr,
  type LocalizedEmbedText,
} from "../i18n";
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
  const locale = resolveIosEmbedLocale(context.locale);
  const [status, setStatus] = useState<GitStatusPayload | null>(null);
  const [detail, setDetail] = useState<ProjectDetailPayload | null>(null);
  const [activeWorktree, setActiveWorktree] = useState<string | undefined>(context.worktreePath);
  const [loading, setLoading] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [error, setError] = useState<LocalizedEmbedText | string | null>(null);
  const [notice, setNotice] = useState<LocalizedEmbedText | string | null>(null);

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
      setError(l10nError(err));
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
        setError(l10nError(err));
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
      setError(l10nError(err));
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
      setError(l10nError(err));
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
    const mention = formatCitationMention(
      selectedFile.path,
      lineRange.startLine,
      lineRange.endLine,
    );
    setNotice(l10nText(`Cited ${mention}`, `已引用 ${mention}`));
    setLineRange(null);
  };

  if (!projectId) {
    return (
      <div className="p-4">
        <EmptyState
          title={tr(locale, "No active project", "暂无活动项目")}
          detail={tr(
            locale,
            "Open a project thread on your host to inspect Git status, stage changes, and cite diffs.",
            "请在主机上打开项目会话，以查看 Git 状态、暂存变更并引用差异。",
          )}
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
            {tr(locale, "Files", "文件列表")}
          </TouchButton>
          <div className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">
            {selectedFile.path}
          </div>
          <TouchButton
            variant="secondary"
            compact
            onClick={() => void openFileDiff(selectedFile.path, !selectedFile.staged)}
          >
            {selectedFile.staged ? tr(locale, "Staged", "已暂存") : tr(locale, "Working", "工作区")}
          </TouchButton>
        </div>

        <div className="flex-1 overflow-y-auto pb-24">
          {error ? (
            <div className="p-3">
              <ErrorBanner
                locale={locale}
                message={error}
                onRetry={() => void openFileDiff(selectedFile.path, selectedFile.staged)}
              />
            </div>
          ) : null}
          {notice ? (
            <div className="mx-3 mt-3 rounded-xl border border-success/30 bg-success/10 px-3 py-2 text-xs text-success">
              {resolveEmbedText(locale, notice)}
            </div>
          ) : null}
          {diffLoading ? (
            <div className="p-6 text-center text-xs text-muted-foreground">
              {tr(locale, "Loading diff...", "正在加载差异...")}
            </div>
          ) : !activeDiff || activeDiff.hunks.length === 0 ? (
            <div className="p-4">
              <EmptyState
                title={
                  activeDiff?.isBinary
                    ? tr(locale, "Binary file changed", "二进制文件已变更")
                    : tr(locale, "No textual diff", "无文本差异")
                }
                detail={
                  activeDiff?.isBinary
                    ? tr(
                        locale,
                        "Binary files cannot be displayed inline.",
                        "无法内联显示二进制文件差异。",
                      )
                    : tr(
                        locale,
                        "This file has no diff hunks in the selected view.",
                        "当前视图下该文件没有差异块。",
                      )
                }
              />
            </div>
          ) : (
            <div className="flex flex-col">
              <div className="flex items-center justify-between border-b border-border bg-muted/50 px-3 py-2 text-xs text-muted-foreground">
                <span>
                  {tr(
                    locale,
                    "Tap a line number to select a line or range to cite.",
                    "点击行号可选择单行或区间进行引用。",
                  )}
                </span>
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
                {tr(locale, "Clear", "清除")}
              </TouchButton>
              <TouchButton variant="primary" compact onClick={handleCiteSelection}>
                <Quote className="h-3.5 w-3.5" />
                {tr(locale, "Cite to Composer", "引用到输入框")}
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
      {error ? (
        <ErrorBanner locale={locale} message={error} onRetry={() => void refreshAll()} />
      ) : null}
      {notice ? (
        <div className="rounded-xl border border-success/30 bg-success/10 px-3 py-2 text-xs text-success">
          {resolveEmbedText(locale, notice)}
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
            ariaLabel={tr(locale, "Refresh git status", "刷新 Git 状态")}
            disabled={loading || !context.isOnline}
            onClick={() => void refreshAll()}
          >
            <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
          </TouchButton>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <PillBadge tone={(status?.ahead ?? 0) > 0 ? "info" : "neutral"}>
              {tr(locale, `Ahead ${status?.ahead ?? 0}`, `领先 ${status?.ahead ?? 0}`)}
            </PillBadge>
            <PillBadge tone={(status?.behind ?? 0) > 0 ? "warning" : "neutral"}>
              {tr(locale, `Behind ${status?.behind ?? 0}`, `落后 ${status?.behind ?? 0}`)}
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
              {tr(locale, "Pull", "拉取")}
            </TouchButton>
            <TouchButton
              variant="secondary"
              compact
              disabled={busyAction !== null || !context.isOnline}
              onClick={() => void runGitAction("push", { action: "push" })}
            >
              <ArrowUpFromLine className="h-3.5 w-3.5" />
              {tr(locale, "Push", "推送")}
            </TouchButton>
          </div>
        </div>

        {showBranchSheet ? (
          <div className="mt-1 flex flex-col gap-3 border-t border-border pt-3">
            {detail && detail.branches.length > 0 ? (
              <div className="flex flex-col gap-1.5">
                <SectionTitle title={tr(locale, "Switch Branch", "切换分支")} />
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
                <SectionTitle title={tr(locale, "Worktrees", "工作树")} />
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
                      {wt.isMain ? (
                        <PillBadge tone="neutral">{tr(locale, "Main", "主工作树")}</PillBadge>
                      ) : null}
                    </button>
                  ))}
                </div>
              </div>
            ) : null}

            <div className="flex flex-col gap-2">
              <SectionTitle title={tr(locale, "Create Worktree", "创建工作树")} />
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
                  {tr(locale, "Create", "创建")}
                </TouchButton>
              </div>
            </div>
          </div>
        ) : null}
      </div>

      <div className="flex flex-col gap-2 rounded-2xl border border-border bg-card p-3">
        <SectionTitle title={tr(locale, "Commit", "提交")} />
        <textarea
          rows={2}
          value={commitMessage}
          onChange={(event) => setCommitMessage(event.target.value)}
          placeholder={tr(locale, "Describe staged changes...", "描述已暂存的变更...")}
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
            {tr(locale, `Commit (${stagedFiles.length})`, `提交 (${stagedFiles.length})`)}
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
            {tr(locale, "Commit & Push", "提交并推送")}
          </TouchButton>
        </div>
      </div>

      <div className="flex flex-col gap-2">
        <SectionTitle
          title={tr(locale, `Staged (${stagedFiles.length})`, `已暂存 (${stagedFiles.length})`)}
          right={
            stagedFiles.length > 0 ? (
              <TouchButton
                variant="ghost"
                compact
                disabled={busyAction !== null}
                onClick={() => void runGitAction("unstage-all", { action: "unstage" })}
              >
                {tr(locale, "Unstage All", "全部取消暂存")}
              </TouchButton>
            ) : null
          }
        />
        {stagedFiles.length === 0 ? (
          <div className="rounded-xl border border-border bg-card px-3.5 py-3 text-xs text-muted-foreground">
            {tr(locale, "No staged files.", "暂无已暂存文件。")}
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
                  ariaLabel={tr(locale, `Unstage ${file.path}`, `取消暂存 ${file.path}`)}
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
          title={tr(locale, `Changes (${unstagedFiles.length})`, `变更 (${unstagedFiles.length})`)}
          right={
            unstagedFiles.length > 0 ? (
              <TouchButton
                variant="ghost"
                compact
                disabled={busyAction !== null}
                onClick={() => void runGitAction("stage-all", { action: "stage" })}
              >
                {tr(locale, "Stage All", "全部暂存")}
              </TouchButton>
            ) : null
          }
        />
        {unstagedFiles.length === 0 ? (
          <EmptyState
            title={tr(locale, "Working tree clean", "工作区干净")}
            detail={tr(
              locale,
              "No unstaged modifications or untracked files in this workspace.",
              "当前工作区没有未暂存的修改或未跟踪文件。",
            )}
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
                  ariaLabel={tr(locale, `Stage ${file.path}`, `暂存 ${file.path}`)}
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
