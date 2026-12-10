import { T, useGT } from "gt-react";
import {
  ChevronDownIcon,
  Code2Icon,
  CopyIcon,
  FileDiffIcon,
  GitBranchIcon,
  LaptopIcon,
  Maximize2Icon,
  MinusIcon,
  MoreHorizontalIcon,
  PlayIcon,
  SearchIcon,
  TerminalIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { PullRequestGlyph } from "~/components/pullRequest/pullRequestIcons";
import { isElectron } from "~/env";
import { isMacPlatform } from "~/lib/utils";
import type { V2ShowcaseThread } from "../data/showcaseData";

export interface V2SessionHeaderProps {
  readonly thread: V2ShowcaseThread;
}

export function V2SessionHeader({ thread }: V2SessionHeaderProps) {
  const gt = useGT();
  const [openMenu, setOpenMenu] = useState<"branch" | "more" | null>(null);
  const windowControl = window.desktopBridge?.windowControl;
  const showCustomWindowControls =
    isElectron && !isMacPlatform(navigator.platform) && typeof windowControl === "function";

  return (
    <header className="v2-session-header v2-drag" data-v2-session-header="true">
      <div className="v2-header-left">
        {thread.parentTitle ? (
          <span className="v2-header-breadcrumb">{thread.parentTitle} /</span>
        ) : null}

        <span className="v2-dot" data-status={thread.status} />
        <span className="v2-header-title">{thread.title}</span>

        {!thread.isDraft ? (
          <div className="v2-anchor v2-no-drag">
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

            {/* Left micro-menu anchored directly below the branch trigger */}
            {openMenu === "branch" ? (
              <div
                className="v2-popover v2-no-drag"
                role="menu"
                style={{ left: 0, top: "calc(100% + 6px)", width: 268 }}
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
                  <span style={{ fontFamily: "var(--v2-font-mono)", fontSize: 11 }}>
                    {thread.branch}
                  </span>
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
                    <button
                      type="button"
                      className="v2-popover-row"
                      onClick={() => setOpenMenu(null)}
                    >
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
          </div>
        ) : null}
      </div>

      {/* Right side: auto-hides until hovering the 36px header + Liquid Glass Windows capsule */}
      <div className="v2-header-right">
        <div
          className="v2-header-hover-actions"
          data-pinned={openMenu === "more" ? "true" : undefined}
        >
          <button type="button" className="v2-icon-btn" aria-label={gt("Find")}>
            <SearchIcon size={13} strokeWidth={1.65} />
          </button>
          <div className="v2-anchor v2-no-drag">
            <button
              type="button"
              className="v2-icon-btn"
              aria-expanded={openMenu === "more"}
              aria-label={gt("More actions")}
              onClick={() => setOpenMenu((cur) => (cur === "more" ? null : "more"))}
            >
              <MoreHorizontalIcon size={14} strokeWidth={1.65} />
            </button>

            {openMenu === "more" ? (
              <div
                className="v2-popover v2-no-drag"
                role="menu"
                style={{ right: 0, top: "calc(100% + 6px)", width: 256 }}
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
          </div>
        </div>

        {showCustomWindowControls ? (
          <div className="v2-win-controls v2-no-drag" data-v2-win-controls="true">
            <button
              type="button"
              className="v2-win-btn"
              data-action="minimize"
              aria-label={gt("Minimize")}
              onClick={() => void windowControl("minimize")}
            >
              <MinusIcon size={10.5} strokeWidth={2} />
            </button>
            <button
              type="button"
              className="v2-win-btn"
              data-action="maximize"
              aria-label={gt("Maximize")}
              onClick={() => void windowControl("toggle-maximize")}
            >
              <Maximize2Icon size={9.5} strokeWidth={2} />
            </button>
            <button
              type="button"
              className="v2-win-btn"
              data-action="close"
              aria-label={gt("Close")}
              onClick={() => void windowControl("close")}
            >
              <XIcon size={10.5} strokeWidth={2} />
            </button>
          </div>
        ) : null}
      </div>
    </header>
  );
}
