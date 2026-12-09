/**
 * CoByte V2 Block 2 — 36px trough-free session header and pruned micro-menus.
 * Right hover cluster stays blank at rest and fades in on hover/focus.
 */
import { ChevronDownIcon, SearchIcon, SquareArrowOutUpRightIcon, XIcon } from "lucide-react";
import { useGT } from "gt-react";
import React, { memo, useEffect, useRef, useState } from "react";

export type V2SessionStatus = "idle" | "running" | "thinking" | "approval" | "error" | "unread";

export interface V2LiveBadge {
  readonly kind: "subagents" | "processes" | "sidechats";
  readonly count: number;
  /** Frosted hover preview card lines (3-line tail / status / preview). */
  readonly previewLines: ReadonlyArray<string>;
  readonly onOpen: () => void;
}

export interface V2BranchMenuState {
  readonly mode: "worktree" | "local";
  readonly path?: string | undefined;
  readonly onCopyPath: () => void;
  readonly dirty: { readonly files: number; readonly added: number; readonly removed: number };
  readonly onOpenDiff: () => void;
  readonly branches: ReadonlyArray<string>;
  readonly onSwitchBranch: (branch: string) => void;
  readonly onMoveToWorktree?: (() => void) | undefined;
  readonly canCommit: boolean;
  readonly onCommit: () => void;
  readonly pushCount: number;
  readonly onPush: () => void;
  readonly pr?:
    | { readonly number: number; readonly ciState: "passing" | "failing" | "pending" }
    | undefined;
  readonly onOpenPr?: (() => void) | undefined;
}

export interface V2SessionHeaderSlots {
  /** Row 1 of the `⋯` menu: Open in Editor (V1 `OpenInPicker` submenu). */
  readonly openInEditor: {
    readonly label?: string | undefined;
    readonly onOpen: () => void;
    readonly menuSlot?: React.ReactNode;
  };
  /** Row 2 of the `⋯` menu: project scripts (`ProjectScriptsControl`). */
  readonly projectScripts: {
    readonly summary?: string | undefined;
    readonly onOpen: () => void;
    readonly menuSlot?: React.ReactNode;
  };
  /** Row 3 secondary flyout: Note · Servers · Automations (`ThreadDetailsPanel`). */
  readonly threadUtilities: {
    readonly onOpen: () => void;
    readonly flyoutSlot?: React.ReactNode;
  };
  /** Muted bottom footnote of the `⋯` menu (`TaskAccountingCard`). */
  readonly usageFootnote: { readonly text: string; readonly onOpen: () => void };
}

export interface V2SessionHeaderProps {
  readonly status: V2SessionStatus;
  readonly title: string;
  /** Unsent draft (Block 3): header shows `New Session · project ▾`, no branch trigger. */
  readonly isDraft: boolean;
  readonly draftProjectName?: string | undefined;
  readonly onSwitchDraftProject?: (() => void) | undefined;
  readonly onRenameTitle?: ((title: string) => void) | undefined;
  readonly isSideChat: boolean;
  readonly parentTitle?: string | undefined;
  readonly onNavigateToParent?: (() => void) | undefined;
  /** Side Chat only: `[↩ Merge back]` pill. */
  readonly onMergeBack?: (() => void) | undefined;
  readonly branch?: string | undefined;
  readonly prNumber?: number | undefined;
  /** Absent or null hides the `⑂ branch` trigger (drafts, deleted state). */
  readonly branchMenu: V2BranchMenuState | null;
  readonly slots: V2SessionHeaderSlots;
  readonly badges: ReadonlyArray<V2LiveBadge>;
  /** `↗ / ↙` float/dock toggle; the `⌘F` find pill is a host shortcut. */
  readonly showFloatToggle: boolean;
  readonly isDocked: boolean;
  readonly onToggleFloat: () => void;
  readonly canClose: boolean;
  readonly onPark: () => void;
  readonly onFind?: (() => void) | undefined;
}

type MenuState =
  | { readonly kind: "branch"; readonly sub: boolean }
  | { readonly kind: "more"; readonly sub: "openIn" | "scripts" | "utilities" | "usage" | null }
  | null;

const BADGE_GLYPH: Record<V2LiveBadge["kind"], string> = {
  subagents: "↳",
  processes: ">_",
  sidechats: "💬",
};

export const V2SessionHeader = memo(function V2SessionHeader({
  status,
  title,
  isDraft,
  draftProjectName,
  onSwitchDraftProject,
  onRenameTitle,
  isSideChat,
  parentTitle,
  onNavigateToParent,
  onMergeBack,
  branch,
  prNumber,
  branchMenu,
  slots,
  badges,
  showFloatToggle,
  isDocked,
  onToggleFloat,
  canClose,
  onPark,
  onFind,
}: V2SessionHeaderProps) {
  const gt = useGT();
  const [menu, setMenu] = useState<MenuState>(null);
  const [renaming, setRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState(title);
  const headerRef = useRef<HTMLDivElement>(null);
  const renameRef = useRef<HTMLInputElement>(null);

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- focuses and selects the DOM input when inline rename mode opens
  useEffect(() => {
    if (!renaming) return;
    renameRef.current?.focus();
    renameRef.current?.select();
  }, [renaming]);

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- attaches outside-click and Escape listeners while a header micro-menu is open
  useEffect(() => {
    if (!menu) return;
    const onPointerDown = (event: PointerEvent) => {
      if (headerRef.current && !headerRef.current.contains(event.target as Node)) {
        setMenu(null);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenu(null);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [menu]);

  const commitRename = () => {
    setRenaming(false);
    const next = renameValue.trim();
    if (next && next !== title) onRenameTitle?.(next);
  };

  const visibleBadges = badges.filter((badge) => badge.count > 0);

  return (
    <div
      ref={headerRef}
      className="v2-session-header"
      data-v2-session-header="true"
      data-side-chat={isSideChat || undefined}
    >
      <span
        className="v2-status-dot"
        data-status={status}
        aria-label={gt("Session status: {status}", { status })}
        role="status"
      />
      {parentTitle ? (
        <button
          type="button"
          className="v2-breadcrumb"
          onClick={() => onNavigateToParent?.()}
          aria-label={gt("Navigate to parent session {parentTitle}", { parentTitle })}
        >
          ← {parentTitle} ⁄
        </button>
      ) : null}
      {isSideChat ? <span className="v2-sidechat-mark">● {gt("Side Chat")} ·</span> : null}

      {isDraft ? (
        <>
          <span className="v2-session-title">{gt("New Session")}</span>
          {draftProjectName ? (
            <button
              type="button"
              className="v2-draft-project"
              onClick={() => onSwitchDraftProject?.()}
              aria-label={gt("Switch target project")}
            >
              · {draftProjectName} ▾
            </button>
          ) : null}
        </>
      ) : renaming ? (
        <input
          ref={renameRef}
          className="v2-title-rename"
          value={renameValue}
          onChange={(event) => setRenameValue(event.target.value)}
          onBlur={commitRename}
          onKeyDown={(event) => {
            if (event.key === "Enter") commitRename();
            if (event.key === "Escape") setRenaming(false);
          }}
          aria-label={gt("Rename session")}
        />
      ) : (
        <button
          type="button"
          className="v2-session-title"
          onDoubleClick={() => {
            if (!onRenameTitle) return;
            setRenameValue(title);
            setRenaming(true);
          }}
        >
          {title}
        </button>
      )}

      {isDraft ? null : branchMenu && branch ? (
        <button
          type="button"
          className="v2-mono-trigger"
          data-v2-branch-trigger="true"
          aria-expanded={menu?.kind === "branch"}
          onClick={() => setMenu(menu?.kind === "branch" ? null : { kind: "branch", sub: false })}
        >
          <span aria-hidden>⑂</span> {branch}
          {prNumber ? <span className="v2-mono-trigger__pr">· #{prNumber} ✓</span> : null}
          <ChevronDownIcon size={11} aria-hidden />
        </button>
      ) : null}

      <div className="v2-header-hover">
        {visibleBadges.map((badge) => (
          <button
            key={badge.kind}
            type="button"
            className="v2-header-badge"
            data-badge={badge.kind}
            onClick={badge.onOpen}
            aria-label={gt("{glyph} {count} live badge", {
              glyph: BADGE_GLYPH[badge.kind],
              count: badge.count,
            })}
          >
            <span aria-hidden>{BADGE_GLYPH[badge.kind]}</span> {badge.count}
            <span className="v2-badge-preview" role="tooltip">
              <span className="v2-badge-preview__lines">
                {badge.previewLines.slice(0, 3).join("\n") || "…"}
              </span>
              <span className="v2-badge-preview__hint">
                {badge.kind === "processes"
                  ? gt("Click to open Terminal")
                  : badge.kind === "sidechats"
                    ? gt("Click to restore Side Chat")
                    : gt("Click to open Subagents")}
              </span>
            </span>
          </button>
        ))}
        {isSideChat && onMergeBack ? (
          <button type="button" className="v2-merge-back" onClick={() => onMergeBack()}>
            <span aria-hidden>↩</span> {gt("Merge back")}
          </button>
        ) : null}
        {onFind ? (
          <button
            type="button"
            className="v2-header-ghost"
            onClick={() => onFind()}
            aria-label={gt("Find in session (Command-F)")}
          >
            <SearchIcon size={14} aria-hidden />
          </button>
        ) : null}
        <button
          type="button"
          className="v2-header-ghost"
          data-v2-more-trigger="true"
          aria-expanded={menu?.kind === "more"}
          onClick={() => setMenu(menu?.kind === "more" ? null : { kind: "more", sub: null })}
          aria-label={gt("Session menu")}
        >
          <span aria-hidden>⋯</span>
        </button>
        {showFloatToggle ? (
          <button
            type="button"
            className="v2-header-ghost"
            onClick={() => onToggleFloat()}
            aria-label={isDocked ? gt("Float column") : gt("Dock column")}
          >
            {isDocked ? <SquareArrowOutUpRightIcon size={14} aria-hidden /> : "↙"}
          </button>
        ) : null}
        {canClose ? (
          <button
            type="button"
            className="v2-header-ghost"
            onClick={() => onPark()}
            aria-label={gt("Park column (reversible)")}
          >
            <XIcon size={14} aria-hidden />
          </button>
        ) : null}
      </div>

      {menu?.kind === "branch" && branchMenu ? (
        <div
          className="v2-micro-menu"
          data-v2-branch-menu="true"
          role="menu"
          style={{ right: 8 }}
          data-sub={menu.sub || undefined}
        >
          <button
            type="button"
            className="v2-micro-menu__row"
            onClick={() => {
              branchMenu.onCopyPath();
              setMenu(null);
            }}
          >
            <span className="v2-micro-menu__glyph" aria-hidden>
              {branchMenu.mode === "worktree" ? "⑂" : "🖥"}
            </span>
            <span className="v2-micro-menu__row-label">
              {branchMenu.mode === "worktree" ? gt("Worktree") : gt("Local")}
            </span>
            <span aria-hidden>·</span>
            {gt("Copy path")}
          </button>
          <button
            type="button"
            className="v2-micro-menu__row"
            onClick={() => {
              branchMenu.onOpenDiff();
              setMenu(null);
            }}
          >
            <span className="v2-micro-menu__row-label">
              {gt("{count} files", { count: branchMenu.dirty.files })}{" "}
              <span style={{ color: "var(--code-ok)", fontFamily: "var(--font-mono, monospace)" }}>
                +{branchMenu.dirty.added}
              </span>{" "}
              <span style={{ color: "var(--code-bad)", fontFamily: "var(--font-mono, monospace)" }}>
                -{branchMenu.dirty.removed}
              </span>{" "}
              · {gt("Open Diff")}
            </span>
          </button>
          <div className="v2-micro-menu__row" role="none">
            <button
              type="button"
              className="flex min-w-0 flex-1 items-center justify-between bg-transparent p-0 text-left text-inherit"
              onClick={() =>
                setMenu(menu.sub ? { kind: "branch", sub: false } : { kind: "branch", sub: true })
              }
            >
              <span className="v2-micro-menu__row-label">{gt("Switch branch")}</span>
              <span aria-hidden>▸</span>
            </button>
            {menu.sub ? (
              <span className="v2-micro-menu__sub" role="menu">
                {branchMenu.branches.map((name) => (
                  <button
                    key={name}
                    type="button"
                    className="v2-micro-menu__row"
                    onClick={(event) => {
                      event.stopPropagation();
                      branchMenu.onSwitchBranch(name);
                      setMenu(null);
                    }}
                  >
                    <span className="v2-micro-menu__row-label">{name}</span>
                  </button>
                ))}
                {branchMenu.mode === "local" && branchMenu.onMoveToWorktree ? (
                  <button
                    type="button"
                    className="v2-micro-menu__row"
                    onClick={(event) => {
                      event.stopPropagation();
                      branchMenu.onMoveToWorktree?.();
                      setMenu(null);
                    }}
                  >
                    <span className="v2-micro-menu__row-label">{gt("Move to Worktree")}</span>
                  </button>
                ) : null}
              </span>
            ) : null}
          </div>
          <div className="v2-micro-menu__duo">
            <button
              type="button"
              disabled={!branchMenu.canCommit}
              onClick={() => {
                branchMenu.onCommit();
                setMenu(null);
              }}
            >
              {gt("Commit")}
            </button>
            <button
              type="button"
              disabled={branchMenu.pushCount === 0}
              onClick={() => {
                branchMenu.onPush();
                setMenu(null);
              }}
            >
              {gt("Push")} {branchMenu.pushCount > 0 ? `↑${branchMenu.pushCount}` : ""}
            </button>
          </div>
          {branchMenu.pr ? (
            <button
              type="button"
              className="v2-micro-menu__row"
              onClick={() => {
                branchMenu.onOpenPr?.();
                setMenu(null);
              }}
            >
              <span
                aria-hidden
                style={{
                  color:
                    branchMenu.pr.ciState === "passing"
                      ? "var(--ok)"
                      : branchMenu.pr.ciState === "failing"
                        ? "var(--danger)"
                        : "var(--warn)",
                }}
              >
                ●
              </span>
              <span className="v2-micro-menu__row-label">
                {gt("PR #{number}", { number: branchMenu.pr.number })} · {branchMenu.pr.ciState}
              </span>
            </button>
          ) : null}
        </div>
      ) : null}

      {menu?.kind === "more" ? (
        <div
          className="v2-micro-menu"
          data-v2-more-menu="true"
          role="menu"
          style={{ right: 8 }}
          data-sub={menu.sub || undefined}
        >
          <div className="v2-micro-menu__row" role="none">
            <button
              type="button"
              className="flex min-w-0 flex-1 items-center justify-between bg-transparent p-0 text-left text-inherit"
              onClick={() => {
                setMenu({ kind: "more", sub: menu.sub === "openIn" ? null : "openIn" });
                slots.openInEditor.onOpen();
              }}
            >
              <span className="v2-micro-menu__row-label">
                {gt("Open in {editor}", { editor: slots.openInEditor.label ?? gt("Editor") })}
              </span>
              <span aria-hidden>▸</span>
            </button>
            {menu.sub === "openIn" ? (
              <span
                className="v2-micro-menu__sub"
                role="menu"
                onClick={(event) => event.stopPropagation()}
              >
                {slots.openInEditor.menuSlot ?? (
                  <span
                    className="v2-micro-menu__row v2-micro-menu__row--footnote"
                    style={{ cursor: "default" }}
                  >
                    <span className="v2-micro-menu__row-label">
                      {gt("No editors available on this machine")}
                    </span>
                  </span>
                )}
              </span>
            ) : null}
          </div>
          <div className="v2-micro-menu__row" role="none">
            <button
              type="button"
              className="flex min-w-0 flex-1 items-center gap-1.5 bg-transparent p-0 text-left text-inherit"
              onClick={() => {
                setMenu({ kind: "more", sub: menu.sub === "scripts" ? null : "scripts" });
                slots.projectScripts.onOpen();
              }}
            >
              <span className="v2-micro-menu__glyph" aria-hidden>
                ●
              </span>
              <span className="v2-micro-menu__row-label">
                {slots.projectScripts.summary ?? gt("Project scripts")}
              </span>
              <span aria-hidden>▸</span>
            </button>
            {menu.sub === "scripts" ? (
              <span
                className="v2-micro-menu__sub"
                role="menu"
                onClick={(event) => event.stopPropagation()}
              >
                {slots.projectScripts.menuSlot ?? (
                  <span
                    className="v2-micro-menu__row v2-micro-menu__row--footnote"
                    style={{ cursor: "default" }}
                  >
                    <span className="v2-micro-menu__row-label">{gt("No project scripts yet")}</span>
                  </span>
                )}
              </span>
            ) : null}
          </div>
          <div className="v2-micro-menu__row" role="none">
            <button
              type="button"
              className="flex min-w-0 flex-1 items-center justify-between bg-transparent p-0 text-left text-inherit"
              onClick={() => {
                setMenu({ kind: "more", sub: menu.sub === "utilities" ? null : "utilities" });
                slots.threadUtilities.onOpen();
              }}
            >
              <span className="v2-micro-menu__row-label">{gt("Note · Servers · Automations")}</span>
              <span aria-hidden>▸</span>
            </button>
            {menu.sub === "utilities" ? (
              <span
                className="v2-micro-menu__sub"
                data-v2-utilities-flyout="true"
                role="menu"
                onClick={(event) => event.stopPropagation()}
              >
                {slots.threadUtilities.flyoutSlot ?? (
                  <span
                    className="v2-micro-menu__row v2-micro-menu__row--footnote"
                    style={{ cursor: "default" }}
                  >
                    <span className="v2-micro-menu__row-label">
                      {gt("Nothing pinned to this session yet")}
                    </span>
                  </span>
                )}
              </span>
            ) : null}
          </div>
          <button
            type="button"
            className="v2-micro-menu__row v2-micro-menu__row--footnote"
            onClick={() => {
              slots.usageFootnote.onOpen();
              setMenu(null);
            }}
          >
            <span className="v2-micro-menu__row-label">
              {slots.usageFootnote.text} {gt("Usage details")}
            </span>
          </button>
        </div>
      ) : null}
    </div>
  );
});
