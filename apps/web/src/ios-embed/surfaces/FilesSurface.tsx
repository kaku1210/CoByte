import { useEffect, useState, type Dispatch, type SetStateAction } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Copy,
  ExternalLink,
  FileCode,
  FileText,
  Folder,
  Quote,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import type { CobyteIosBridge } from "../bridge";
import type { WorkbenchPeekSummary } from "../components/PeekStrip";
import {
  extractSnippetFromLines,
  toggleLineSelection,
  type LineRangeSelection,
} from "../diffParser";
import { resolveIosEmbedLocale, tr, type IosEmbedLocale } from "../i18n";
import {
  detectQuickLookFile,
  formatBytes,
  formatCitationMention,
  type QuickLookDescriptor,
  type WorkbenchContextState,
} from "../protocol";
import { EmptyState, ErrorBanner, PillBadge, TouchButton } from "../components/UiPrimitives";

function formatQuickLookCategory(
  category: QuickLookDescriptor["category"],
  locale: IosEmbedLocale,
): string {
  switch (category) {
    case "document":
      return tr(locale, "document", "文档");
    case "spreadsheet":
      return tr(locale, "spreadsheet", "表格");
    case "presentation":
      return tr(locale, "presentation", "演示文稿");
    case "archive":
      return tr(locale, "archive", "压缩包");
    case "media":
      return tr(locale, "media", "媒体");
    case "binary":
      return tr(locale, "binary", "二进制");
  }
}

interface FsEntry {
  readonly name: string;
  readonly path: string;
  readonly kind: "file" | "directory" | "symlink";
  readonly sizeBytes: number;
  readonly mtimeMs: number;
}

interface FsListPayload {
  readonly path: string;
  readonly entries: ReadonlyArray<FsEntry>;
  readonly truncated: boolean;
}

interface FsReadPayload {
  readonly path: string;
  readonly sizeBytes: number;
  readonly truncated: boolean;
  readonly encoding: "utf8" | "base64";
  readonly content: string;
}

interface FsSearchResult {
  readonly path: string;
  readonly kind: "file" | "content";
  readonly line?: number | undefined;
  readonly preview?: string | undefined;
}

interface FsSearchPayload {
  readonly query: string;
  readonly results: ReadonlyArray<FsSearchResult>;
  readonly truncated: boolean;
}

export function FilesSurface({
  bridge,
  context,
  onUpdatePeek,
}: {
  readonly bridge: CobyteIosBridge;
  readonly context: WorkbenchContextState;
  readonly onUpdatePeek: Dispatch<SetStateAction<WorkbenchPeekSummary>>;
}) {
  const locale = resolveIosEmbedLocale(context.locale);
  const [currentDir, setCurrentDir] = useState("");
  const [entries, setEntries] = useState<ReadonlyArray<FsEntry>>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<ReadonlyArray<FsSearchResult> | null>(null);
  const [searching, setSearching] = useState(false);

  const [openFile, setOpenFile] = useState<{
    readonly path: string;
    readonly data: FsReadPayload | null;
    readonly quickLookOnly: boolean;
  } | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [lineRange, setLineRange] = useState<LineRangeSelection | null>(null);

  const projectId = context.projectId;
  const worktreePath = context.worktreePath;

  const listDirectory = async (dirPath: string) => {
    if (!projectId) return;
    setLoading(true);
    setError(null);
    try {
      const res = await bridge.gatewayOp<FsListPayload>("fs.ops", {
        projectId,
        ...(worktreePath ? { worktreePath } : {}),
        action: "list",
        path: dirPath,
      });
      setCurrentDir(res.path);
      setEntries(res.entries);
      const nextPath = res.path || "/";
      onUpdatePeek((prev) =>
        prev.currentFilePath === nextPath ? prev : { ...prev, currentFilePath: nextPath },
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const openFilePath = async (filePath: string, highlightLine?: number) => {
    if (!projectId) return;
    const ql = detectQuickLookFile(filePath);
    setLineRange(
      highlightLine && highlightLine > 0
        ? { startLine: highlightLine, endLine: highlightLine }
        : null,
    );
    setNotice(null);
    onUpdatePeek((prev) =>
      prev.currentFilePath === filePath ? prev : { ...prev, currentFilePath: filePath },
    );

    if (ql.shouldUseQuickLook) {
      setOpenFile({ path: filePath, data: null, quickLookOnly: true });
      return;
    }

    setOpenFile({ path: filePath, data: null, quickLookOnly: false });
    setFileLoading(true);
    setError(null);
    try {
      const res = await bridge.gatewayOp<FsReadPayload>("fs.ops", {
        projectId,
        ...(worktreePath ? { worktreePath } : {}),
        action: "read",
        path: filePath,
      });
      setOpenFile({
        path: res.path,
        data: res,
        quickLookOnly: res.encoding === "base64",
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setFileLoading(false);
    }
  };

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- Loads initial directory listing and optional initialFilePath from host gateway over the iOS bridge.
  useEffect(() => {
    if (!projectId || !context.isOnline) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await bridge.gatewayOp<FsListPayload>("fs.ops", {
          projectId,
          ...(worktreePath ? { worktreePath } : {}),
          action: "list",
          path: "",
        });
        if (cancelled) return;
        setCurrentDir(res.path);
        setEntries(res.entries);
        const nextPath = context.initialFilePath ?? (res.path || "/");
        onUpdatePeek((prev) =>
          prev.currentFilePath === nextPath ? prev : { ...prev, currentFilePath: nextPath },
        );
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      }
      if (!cancelled && context.initialFilePath) {
        const target = context.initialFilePath;
        const ql = detectQuickLookFile(target);
        if (ql.shouldUseQuickLook) {
          setOpenFile({ path: target, data: null, quickLookOnly: true });
        } else {
          try {
            const readRes = await bridge.gatewayOp<FsReadPayload>("fs.ops", {
              projectId,
              ...(worktreePath ? { worktreePath } : {}),
              action: "read",
              path: target,
            });
            if (!cancelled) {
              setOpenFile({
                path: readRes.path,
                data: readRes,
                quickLookOnly: readRes.encoding === "base64",
              });
            }
          } catch (err) {
            if (!cancelled) {
              setError(err instanceof Error ? err.message : String(err));
            }
          }
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [bridge, projectId, worktreePath, context.initialFilePath, context.isOnline, onUpdatePeek]);

  const runSearch = async () => {
    const query = searchQuery.trim();
    if (!projectId || !query) {
      setSearchResults(null);
      return;
    }
    setSearching(true);
    setError(null);
    try {
      const res = await bridge.gatewayOp<FsSearchPayload>("fs.ops", {
        projectId,
        ...(worktreePath ? { worktreePath } : {}),
        action: "search",
        query,
        limit: 60,
      });
      setSearchResults(res.results);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSearching(false);
    }
  };

  if (!projectId) {
    return (
      <div className="p-4">
        <EmptyState
          title={tr(locale, "No active project", "暂无活动项目")}
          detail={tr(
            locale,
            "Select a project thread to browse files, read source code, and preview documents.",
            "请选择一个项目会话以浏览文件、阅读源码和预览文档。",
          )}
        />
      </div>
    );
  }

  if (openFile) {
    const ql = detectQuickLookFile(openFile.path);
    const lines =
      openFile.data && openFile.data.encoding === "utf8"
        ? openFile.data.content.split(/\r?\n/u)
        : [];

    const handleCopy = async () => {
      if (!openFile.data || openFile.data.encoding !== "utf8") return;
      try {
        await navigator.clipboard.writeText(openFile.data.content);
        setNotice(tr(locale, "Copied file content to clipboard.", "已复制文件内容到剪贴板。"));
      } catch {
        setNotice(
          tr(
            locale,
            "Clipboard write is unavailable in this webview.",
            "当前 WebView 不支持写入剪贴板。",
          ),
        );
      }
    };

    const handleCite = () => {
      if (!lineRange) {
        bridge.cite({ filePath: openFile.path });
        setNotice(tr(locale, `Cited @${openFile.path}`, `已引用 @${openFile.path}`));
        return;
      }
      const snippet = extractSnippetFromLines(
        lines.map((content, index) => ({ lineNumber: index + 1, content })),
        lineRange,
      );
      bridge.cite({
        filePath: openFile.path,
        startLine: lineRange.startLine,
        endLine: lineRange.endLine,
        ...(snippet ? { snippet } : {}),
      });
      const mention = formatCitationMention(openFile.path, lineRange.startLine, lineRange.endLine);
      setNotice(tr(locale, `Cited ${mention}`, `已引用 ${mention}`));
      setLineRange(null);
    };

    const triggerQuickLook = () => {
      bridge.quickLook({
        projectId,
        ...(worktreePath ? { worktreePath } : {}),
        filePath: openFile.path,
        fileName: ql.fileName,
        mimeType: ql.mimeType,
      });
    };

    return (
      <div className="flex h-full flex-col">
        <div className="sticky top-0 z-10 flex items-center justify-between gap-2 border-b border-border bg-card px-3 py-2">
          <TouchButton
            variant="ghost"
            compact
            onClick={() => {
              setOpenFile(null);
              setLineRange(null);
              const nextPath = currentDir || "/";
              onUpdatePeek((prev) =>
                prev.currentFilePath === nextPath ? prev : { ...prev, currentFilePath: nextPath },
              );
            }}
          >
            <ChevronLeft className="h-4 w-4" />
            {tr(locale, "Back", "返回")}
          </TouchButton>
          <div className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">
            {openFile.path}
          </div>
          {!openFile.quickLookOnly ? (
            <TouchButton variant="secondary" compact onClick={() => void handleCopy()}>
              <Copy className="h-3.5 w-3.5" />
              {tr(locale, "Copy", "复制")}
            </TouchButton>
          ) : null}
        </div>

        <div className="flex-1 overflow-y-auto pb-24">
          {error ? (
            <div className="p-3">
              <ErrorBanner
                locale={locale}
                message={error}
                onRetry={() => void openFilePath(openFile.path)}
              />
            </div>
          ) : null}
          {notice ? (
            <div className="mx-3 mt-3 rounded-xl border border-success/30 bg-success/10 px-3 py-2 text-xs text-success">
              {notice}
            </div>
          ) : null}

          {openFile.quickLookOnly ? (
            <div className="p-4">
              <EmptyState
                title={ql.fileName}
                detail={tr(
                  locale,
                  `Native iOS Quick Look renders ${ql.category} files (${ql.mimeType}) with zero WASM overhead.`,
                  `使用 iOS 原生快速查看渲染${formatQuickLookCategory(ql.category, locale)}文件（${ql.mimeType}），无需 WASM 开销。`,
                )}
                action={
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    <TouchButton variant="primary" onClick={triggerQuickLook}>
                      <ExternalLink className="h-4 w-4" />
                      {tr(locale, "Open in Native Quick Look", "使用原生快速查看打开")}
                    </TouchButton>
                    <TouchButton variant="secondary" onClick={handleCite}>
                      <Quote className="h-4 w-4" />
                      {tr(locale, "Cite File", "引用文件")}
                    </TouchButton>
                  </div>
                }
              />
            </div>
          ) : fileLoading ? (
            <div className="p-6 text-center text-xs text-muted-foreground">
              {tr(locale, "Loading file...", "正在加载文件...")}
            </div>
          ) : (
            <div className="flex flex-col">
              <div className="flex items-center justify-between border-b border-border bg-muted/50 px-3 py-2 text-xs text-muted-foreground">
                <span>
                  {tr(locale, `${lines.length} lines`, `${lines.length} 行`)}
                  {openFile.data ? ` | ${formatBytes(openFile.data.sizeBytes)}` : ""}
                  {openFile.data?.truncated ? tr(locale, " (truncated)", "（已截断）") : ""}
                </span>
                <TouchButton variant="ghost" compact onClick={handleCite}>
                  <Quote className="h-3.5 w-3.5" />
                  {tr(locale, "Cite File", "引用文件")}
                </TouchButton>
              </div>
              <div className="overflow-x-auto touch-pan-x touch-pan-y bg-code">
                <div className="inline-block min-w-full font-mono text-xs leading-6">
                  {lines.map((lineText, idx) => {
                    const lineNumber = idx + 1;
                    const isSelected =
                      lineRange !== null &&
                      lineNumber >= lineRange.startLine &&
                      lineNumber <= lineRange.endLine;
                    return (
                      <div
                        key={`code-line-${lineNumber}`}
                        className={`flex min-w-max items-stretch ${isSelected ? "bg-primary/25" : ""}`}
                      >
                        <button
                          type="button"
                          onClick={() =>
                            setLineRange((prev) => toggleLineSelection(prev, lineNumber))
                          }
                          className="w-12 shrink-0 select-none border-r border-border/70 px-2 text-right text-xs text-muted-foreground active:bg-primary/30"
                        >
                          {lineNumber}
                        </button>
                        <span className="px-3 whitespace-pre text-foreground">{lineText}</span>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          )}
        </div>

        {lineRange ? (
          <div className="fixed right-3 bottom-3 left-3 z-20 flex items-center justify-between gap-2 rounded-2xl border border-primary/40 bg-card p-2.5 shadow-lg">
            <div className="min-w-0 truncate font-mono text-xs text-primary">
              {formatCitationMention(openFile.path, lineRange.startLine, lineRange.endLine)}
            </div>
            <div className="flex items-center gap-1.5">
              <TouchButton variant="ghost" compact onClick={() => setLineRange(null)}>
                {tr(locale, "Clear", "清除")}
              </TouchButton>
              <TouchButton variant="primary" compact onClick={handleCite}>
                <Quote className="h-3.5 w-3.5" />
                {tr(locale, "Cite to Composer", "引用到输入框")}
              </TouchButton>
            </div>
          </div>
        ) : null}
      </div>
    );
  }

  const breadcrumbs = currentDir ? currentDir.split("/").filter(Boolean) : [];

  return (
    <div className="flex flex-col gap-3 p-3.5 pb-10">
      <div className="flex items-center gap-2">
        <div className="relative flex flex-1 items-center">
          <Search className="pointer-events-none absolute left-3 h-4 w-4 text-muted-foreground" />
          <input
            type="search"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") void runSearch();
            }}
            placeholder={tr(locale, "Search files or text...", "搜索文件名或内容...")}
            className="min-h-11 w-full rounded-xl border border-input bg-card pr-9 pl-9 text-foreground placeholder:text-muted-foreground"
          />
          {searchQuery ? (
            <button
              type="button"
              aria-label={tr(locale, "Clear search", "清除搜索")}
              onClick={() => {
                setSearchQuery("");
                setSearchResults(null);
              }}
              className="absolute right-2 flex h-8 w-8 items-center justify-center rounded-lg text-muted-foreground"
            >
              <X className="h-4 w-4" />
            </button>
          ) : null}
        </div>
        <TouchButton variant="primary" disabled={searching} onClick={() => void runSearch()}>
          {tr(locale, "Go", "搜索")}
        </TouchButton>
        <TouchButton
          variant="secondary"
          ariaLabel={tr(locale, "Refresh folder", "刷新目录")}
          disabled={loading}
          onClick={() => void listDirectory(currentDir)}
        >
          <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
        </TouchButton>
      </div>

      {error ? (
        <ErrorBanner
          locale={locale}
          message={error}
          onRetry={() => void listDirectory(currentDir)}
        />
      ) : null}

      {searchResults ? (
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between px-1 text-xs text-muted-foreground">
            <span>
              {tr(locale, `${searchResults.length} matches`, `共 ${searchResults.length} 条匹配`)}
            </span>
            <TouchButton variant="ghost" compact onClick={() => setSearchResults(null)}>
              {tr(locale, "Close Search", "关闭搜索")}
            </TouchButton>
          </div>
          {searchResults.length === 0 ? (
            <EmptyState
              title={tr(locale, "No matches", "无匹配结果")}
              detail={tr(
                locale,
                "Try a shorter filename or symbol query.",
                "请尝试更短的文件名或符号关键词。",
              )}
            />
          ) : (
            <div className="overflow-hidden rounded-2xl border border-border bg-card divide-y divide-border">
              {searchResults.map((hit) => (
                <button
                  key={`${hit.kind}:${hit.path}:${hit.line ?? 0}`}
                  type="button"
                  onClick={() => void openFilePath(hit.path, hit.line)}
                  className="flex min-h-11 w-full flex-col justify-center gap-0.5 px-3.5 py-2.5 text-left active:bg-secondary"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-mono text-xs text-foreground">{hit.path}</span>
                    {hit.line ? <PillBadge tone="info">L{hit.line}</PillBadge> : null}
                  </div>
                  {hit.preview ? (
                    <span className="truncate font-mono text-xs text-muted-foreground">
                      {hit.preview}
                    </span>
                  ) : null}
                </button>
              ))}
            </div>
          )}
        </div>
      ) : (
        <>
          <div className="flex items-center gap-1 overflow-x-auto rounded-xl border border-border bg-card px-2 py-1.5">
            <button
              type="button"
              onClick={() => void listDirectory("")}
              className="min-h-8 shrink-0 rounded-lg px-2 text-xs font-medium text-primary active:bg-secondary"
            >
              {tr(locale, "Root", "根目录")}
            </button>
            {breadcrumbs.map((segment, index) => {
              const pathSoFar = breadcrumbs.slice(0, index + 1).join("/");
              return (
                <div key={pathSoFar} className="flex shrink-0 items-center gap-1">
                  <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />
                  <button
                    type="button"
                    onClick={() => void listDirectory(pathSoFar)}
                    className="min-h-8 rounded-lg px-2 text-xs text-foreground active:bg-secondary"
                  >
                    {segment}
                  </button>
                </div>
              );
            })}
          </div>

          {entries.length === 0 && !loading ? (
            <EmptyState
              title={tr(locale, "Empty directory", "空目录")}
              detail={tr(locale, "This folder has no visible entries.", "该文件夹下没有可见条目。")}
            />
          ) : (
            <div className="overflow-hidden rounded-2xl border border-border bg-card divide-y divide-border">
              {entries.map((entry) => {
                const ql = entry.kind === "file" ? detectQuickLookFile(entry.path) : null;
                return (
                  <button
                    key={entry.path}
                    type="button"
                    onClick={() => {
                      if (entry.kind === "directory") {
                        void listDirectory(entry.path);
                      } else {
                        void openFilePath(entry.path);
                      }
                    }}
                    className="flex min-h-12 w-full items-center justify-between gap-3 px-3.5 py-2 text-left active:bg-secondary"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      {entry.kind === "directory" ? (
                        <Folder className="h-4 w-4 shrink-0 text-primary" />
                      ) : ql?.shouldUseQuickLook ? (
                        <FileText className="h-4 w-4 shrink-0 text-warning" />
                      ) : (
                        <FileCode className="h-4 w-4 shrink-0 text-muted-foreground" />
                      )}
                      <span className="truncate font-mono text-xs text-foreground">
                        {entry.name}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      {ql?.shouldUseQuickLook ? (
                        <PillBadge tone="warning">{tr(locale, "Quick Look", "快速查看")}</PillBadge>
                      ) : entry.kind === "file" ? (
                        <span className="text-xs text-muted-foreground">
                          {formatBytes(entry.sizeBytes)}
                        </span>
                      ) : (
                        <ChevronRight className="h-4 w-4 text-muted-foreground" />
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </>
      )}
    </div>
  );
}
