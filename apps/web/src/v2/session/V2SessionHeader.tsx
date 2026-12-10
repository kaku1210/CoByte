import { T, useGT } from "gt-react";
import {
  ChevronDownIcon,
  Code2Icon,
  CopyIcon,
  FileDiffIcon,
  GitBranchIcon,
  LaptopIcon,
  MoreHorizontalIcon,
  PanelLeftOpenIcon,
  PlayIcon,
  SearchIcon,
  TerminalIcon,
} from "lucide-react";
import { useState } from "react";

import { PullRequestGlyph } from "~/components/pullRequest/pullRequestIcons";
import type { V2ShowcaseThread } from "../data/showcaseData";

export interface V2SessionHeaderProps {
  readonly thread: V2ShowcaseThread;
  readonly directoryCollapsed: boolean;
  readonly onExpandDirectory: () => void;
}

export function V2SessionHeader({
  thread,
  directoryCollapsed,
  onExpandDirectory,
}: V2SessionHeaderProps) {
  const gt = useGT();
  const [openMenu, setOpenMenu] = useState<"branch" | "more" | null>(null);

  return (
    <header
      className="v2-session-header v2-drag"
      data-v2-session-header="true"
      data-collapsed-dir={directoryCollapsed ? "true" : undefined}
    >
      <div className="v2-header-left">
        {directoryCollapsed ? (
          <button
            type="button"
            className="v2-icon-btn"
            aria-label={gt("Expand sidebar")}
            onClick={onExpandDirectory}
          >
            <PanelLeftOpenIcon size={13.5} strokeWidth={1.65} />
          </button>
        ) : null}

        {thread.isSideChat && thread.parentTitle ? (
          <span className="v2-header-breadcrumb">{thread.parentTitle} /</span>
        ) : null}

        <span className="v2-dot" data-status={thread.status} />
        <span className="v2-header-title">{thread.title}</span>

        {!thread.isDraft ? (
          <button
            type="button"
            className="v2-branch-trigger"
            aria-expanded={openMenu === "branch"}
            onClick={() => setOpenMenu((cur) => (cur === "branch" ? null : "branch"))}
          >
            <GitBranchIcon size={11} strokeWidth={1.65} />
            <span>{thread.branch}</span>
            {thread.prNumber ? (
              <span style={{ color: "var(--v2-ok)" }}>#{thread.prNumber}</span>
            ) : null}
            <ChevronDownIcon size={11} strokeWidth={1.65} />
          </button>
        ) : null}
      </div>

      {/* Right side: 100% quiet at rest, hover reveals monochrome icons (with 138px WCO safe margin) */}
      <div className="v2-header-right">
        <div
          className="v2-header-hover-actions"
          data-pinned={openMenu === "more" ? "true" : undefined}
        >
          <button type="button" className="v2-icon-btn" aria-label={gt("Find")}>
            <SearchIcon size={13} strokeWidth={1.65} />
          </button>
          <button
            type="button"
            className="v2-icon-btn"
            aria-expanded={openMenu === "more"}
            aria-label={gt("More actions")}
            onClick={() => setOpenMenu((cur) => (cur === "more" ? null : "more"))}
          >
            <MoreHorizontalIcon size={14} strokeWidth={1.65} />
          </button>
        </div>
      </div>

      {/* Left micro-menu: pure Git workbench (4 compact rows, zero headings) */}
      {openMenu === "branch" ? (
        <div
          className="v2-popover v2-no-drag"
          role="menu"
          style={{ left: 16, top: 38, width: 268 }}
        >
          <button type="button" className="v2-popover-row" onClick={() => setOpenMenu(null)}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
              {thread.worktree ? (
                <GitBranchIcon size={13} strokeWidth={1.65} />
              ) : (
                <LaptopIcon size={13} strokeWidth={1.65} />
              )}
              <span>
                {thread.worktree ? gt("Worktree") : gt("Local")} · {gt("Copy path")}
              </span>
            </span>
            <CopyIcon size={12} strokeWidth={1.65} />
          </button>

          <button type="button" className="v2-popover-row" onClick={() => setOpenMenu(null)}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
              <FileDiffIcon size={13} strokeWidth={1.65} />
              <span>
                {gt("{count} files", { count: thread.dirtyFiles })}{" "}
                <span className="v2-diff-add">+{thread.dirtyAdded}</span>{" "}
                <span className="v2-diff-del">-{thread.dirtyRemoved}</span>
              </span>
            </span>
            <span style={{ color: "var(--v2-accent)", fontSize: 11 }}>
              <T>Diff</T>
            </span>
          </button>

          <button type="button" className="v2-popover-row" onClick={() => setOpenMenu(null)}>
            <span>
              <T>Switch branch</T>
            </span>
            <span style={{ fontFamily: "var(--v2-font-mono)", fontSize: 11 }}>{thread.branch}</span>
          </button>

          <div style={{ display: "flex", gap: 6, padding: "4px 6px 2px" }}>
            <button
              type="button"
              className="v2-pill-btn"
              style={{ flex: 1, justifyContent: "center" }}
              onClick={() => setOpenMenu(null)}
            >
              <T>Commit</T>
            </button>
            <button
              type="button"
              className="v2-pill-btn"
              data-tone="primary"
              style={{ flex: 1, justifyContent: "center" }}
              onClick={() => setOpenMenu(null)}
            >
              <T>Push</T>
            </button>
          </div>

          {thread.prNumber ? (
            <>
              <div className="v2-popover-divider" />
              <button type="button" className="v2-popover-row" onClick={() => setOpenMenu(null)}>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                  <PullRequestGlyph.pullRequest size={13} strokeWidth={1.65} />
                  <span>#{thread.prNumber}</span>
                </span>
                <span style={{ color: "var(--v2-ok)", fontSize: 11 }}>
                  <T>Passed</T>
                </span>
              </button>
            </>
          ) : null}
        </div>
      ) : null}

      {/* Right micro-menu: Editor, project scripts, usage footnote */}
      {openMenu === "more" ? (
        <div
          className="v2-popover v2-no-drag"
          role="menu"
          style={{ right: "calc(12px + var(--v2-wco-right))", top: 38, width: 256 }}
        >
          <button type="button" className="v2-popover-row" onClick={() => setOpenMenu(null)}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
              <Code2Icon size={13} strokeWidth={1.65} />
              <span>
                <T>Open in editor</T>
              </span>
            </span>
            <span style={{ color: "var(--v2-ink-3)", fontSize: 11 }}>Ctrl+O</span>
          </button>

          <button type="button" className="v2-popover-row" onClick={() => setOpenMenu(null)}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
              <TerminalIcon size={13} strokeWidth={1.65} />
              <span>dev</span>
            </span>
            <span style={{ color: "var(--v2-ok)", fontSize: 11 }}>
              <T>Running</T>
            </span>
          </button>

          <button type="button" className="v2-popover-row" onClick={() => setOpenMenu(null)}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
              <PlayIcon size={13} strokeWidth={1.65} />
              <span>
                <T>Run script</T>
              </span>
            </span>
          </button>

          <div className="v2-popover-divider" />
          <div
            style={{
              padding: "4px 8px",
              display: "flex",
              justifyContent: "space-between",
              fontSize: 11,
              color: "var(--v2-ink-3)",
            }}
          >
            <span>{gt("Context {pct}%", { pct: thread.contextPct ?? 32 })}</span>
            <span>$0.18</span>
          </div>
        </div>
      ) : null}
    </header>
  );
}
