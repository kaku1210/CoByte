/**
 * CoByte V2 Block 6 — 34px trough-free auxiliary panel headers for Terminal, Diff, and Preview.
 * Parking keeps PTY processes and scrollback buffers alive.
 */
import { useGT } from "gt-react";
import React, { memo, useEffect, useRef, useState } from "react";

export interface V2AuxShellTab {
  readonly id: string;
  readonly label: string;
}

export interface V2AuxPanelHeaderProps {
  readonly kind: "terminal" | "diff" | "preview";
  readonly shellTabs?: ReadonlyArray<V2AuxShellTab> | undefined;
  readonly activeShellId?: string | undefined;
  readonly onSwitchShell?: ((id: string) => void) | undefined;
  readonly onNewShell?: (() => void) | undefined;
  readonly onClearTerminal?: (() => void) | undefined;
  readonly hasErrorSelection?: boolean | undefined;
  readonly selectedExcerpt?: string | undefined;
  readonly onSendToSession?: ((excerpt: string) => void) | undefined;
  readonly diffFiles?: number | undefined;
  readonly diffAdded?: number | undefined;
  readonly diffRemoved?: number | undefined;
  readonly diffFileList?:
    | ReadonlyArray<{ readonly name: string; readonly stat: string }>
    | undefined;
  readonly diffViewMode: "split" | "unified";
  readonly onToggleDiffViewMode: () => void;
  readonly onJumpToDiffFile?: ((name: string) => void) | undefined;
  readonly onAddDiffAnnotation?: ((line: number) => void) | undefined;
  readonly previewUrl?: string | undefined;
  readonly canBack?: boolean | undefined;
  readonly canForward?: boolean | undefined;
  readonly onPreviewBack?: (() => void) | undefined;
  readonly onPreviewForward?: (() => void) | undefined;
  readonly onPreviewReload?: (() => void) | undefined;
  readonly onOpenExternal?: ((url: string) => void) | undefined;
  readonly onPreviewAnnotate?: (() => void) | undefined;
  readonly viewportLabel?: string | undefined;
  readonly onOpenViewportMenu?: (() => void) | undefined;
  readonly isDocked?: boolean | undefined;
  readonly onToggleFloat?: (() => void) | undefined;
  readonly onPark: () => void;
}

export const V2AuxPanelHeader = memo(function V2AuxPanelHeader({
  kind,
  shellTabs,
  activeShellId,
  onSwitchShell,
  onNewShell,
  onClearTerminal,
  hasErrorSelection,
  selectedExcerpt,
  onSendToSession,
  diffFiles,
  diffAdded,
  diffRemoved,
  diffFileList,
  diffViewMode,
  onToggleDiffViewMode,
  onJumpToDiffFile,
  onAddDiffAnnotation,
  previewUrl,
  canBack,
  canForward,
  onPreviewBack,
  onPreviewForward,
  onPreviewReload,
  onOpenExternal,
  onPreviewAnnotate,
  viewportLabel,
  onOpenViewportMenu,
  isDocked = true,
  onToggleFloat,
  onPark,
}: V2AuxPanelHeaderProps) {
  const gt = useGT();
  const [viewportOpen, setViewportOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- dismisses viewport menu when pointer clicks outside the header
  useEffect(() => {
    if (!viewportOpen) return;
    const onPointer = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setViewportOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointer);
    return () => document.removeEventListener("pointerdown", onPointer);
  }, [viewportOpen]);

  const viewportPresets = [gt("Desktop 1280"), gt("Tablet 820"), gt("Mobile 390")] as const;

  const hoverCluster = (
    <span className="v2-aux-hover">
      {kind === "terminal" ? (
        <button
          type="button"
          className="v2-aux-ghost"
          onClick={() => onClearTerminal?.()}
          aria-label={gt("Clear terminal")}
        >
          ⌫ {gt("Clear")}
        </button>
      ) : null}
      {kind === "diff" ? (
        <button
          type="button"
          className="v2-aux-toggle"
          data-active={diffViewMode === "split"}
          onClick={() => onToggleDiffViewMode()}
          aria-label={gt("Toggle split / unified diff view")}
        >
          {diffViewMode === "split" ? gt("Split") : gt("Unified")} ⇄
        </button>
      ) : null}
      {kind === "preview" ? (
        <>
          <button
            type="button"
            className="v2-aux-ghost"
            disabled={!canBack}
            onClick={() => onPreviewBack?.()}
            aria-label={gt("Back")}
          >
            ←
          </button>
          <button
            type="button"
            className="v2-aux-ghost"
            disabled={!canForward}
            onClick={() => onPreviewForward?.()}
            aria-label={gt("Forward")}
          >
            →
          </button>
          <button
            type="button"
            className="v2-aux-ghost"
            onClick={() => onPreviewReload?.()}
            aria-label={gt("Reload preview")}
          >
            ↻
          </button>
          {onPreviewAnnotate ? (
            <button
              type="button"
              className="v2-aux-toggle"
              onClick={() => onPreviewAnnotate()}
              aria-label={gt("Annotate preview")}
            >
              ✎ {gt("Annotate")}
            </button>
          ) : null}
          {viewportLabel || onOpenViewportMenu ? (
            <span style={{ position: "relative" }}>
              <button
                type="button"
                className="v2-aux-toggle"
                data-active={viewportOpen || undefined}
                onClick={() => {
                  onOpenViewportMenu?.();
                  setViewportOpen((open) => !open);
                }}
                aria-expanded={viewportOpen}
                aria-label={gt("Select viewport")}
              >
                {viewportLabel ?? gt("Viewport")} ▾
              </button>
              {viewportOpen ? (
                <div className="v2-aux-viewport-menu" data-open="true" role="menu">
                  {viewportPresets.map((entry) => (
                    <button
                      key={entry}
                      type="button"
                      data-active={entry === viewportLabel || undefined}
                      onClick={() => {
                        onOpenViewportMenu?.();
                        setViewportOpen(false);
                      }}
                    >
                      {entry}
                    </button>
                  ))}
                </div>
              ) : null}
            </span>
          ) : null}
        </>
      ) : null}
      {onToggleFloat ? (
        <button
          type="button"
          className="v2-aux-ghost"
          onClick={() => onToggleFloat()}
          aria-label={isDocked ? gt("Float panel") : gt("Dock panel")}
        >
          {isDocked ? "↗" : "↙"}
        </button>
      ) : null}
      <button
        type="button"
        className="v2-aux-ghost"
        onClick={() => onPark()}
        aria-label={gt("Park panel (keeps process and scrollback alive)")}
      >
        ×
      </button>
    </span>
  );

  return (
    <div ref={rootRef} className="v2-aux-header" data-kind={kind}>
      {kind === "terminal" ? (
        <>
          {shellTabs && shellTabs.length > 0 ? (
            <div className="v2-aux-tabs" role="tablist">
              {shellTabs.map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={tab.id === activeShellId}
                  className="v2-aux-tab"
                  data-active={tab.id === activeShellId || undefined}
                  onClick={() => onSwitchShell?.(tab.id)}
                >
                  <span aria-hidden>{">_"}</span> {tab.label}
                  {shellTabs.length > 1 ? (
                    <span
                      className="v2-aux-tab__close"
                      role="button"
                      tabIndex={0}
                      aria-label={gt("Close shell {label}", { label: tab.label })}
                      onClick={(event) => {
                        event.stopPropagation();
                        onSwitchShell?.(tab.id);
                      }}
                    >
                      ×
                    </span>
                  ) : null}
                </button>
              ))}
            </div>
          ) : null}
          {onNewShell ? (
            <button
              type="button"
              className="v2-aux-ghost"
              onClick={() => onNewShell()}
              aria-label={gt("New shell")}
            >
              +
            </button>
          ) : null}
          {hasErrorSelection && selectedExcerpt && onSendToSession ? (
            <button
              type="button"
              className="v2-aux-selection-pill"
              onClick={() => onSendToSession(selectedExcerpt)}
              aria-label={gt("Send selection to session")}
            >
              ↳ {gt("Send to session")}
            </button>
          ) : null}
        </>
      ) : null}

      {kind === "diff" ? (
        <div className="v2-aux-scope-trigger" style={{ position: "relative" }}>
          <span>
            {gt("Uncommitted")} · {diffFiles ?? 0}{" "}
            <span className="v2-aux-scope-trigger__stat">
              <span className="plus">+{diffAdded ?? 0}</span>{" "}
              <span className="minus">-{diffRemoved ?? 0}</span>
            </span>{" "}
            ▾
          </span>
          {diffFileList && diffFileList.length > 0 ? (
            <div className="v2-aux-preview-card" role="menu">
              {diffFileList.map((file) => (
                <button
                  key={file.name}
                  type="button"
                  className="v2-aux-preview-card__line"
                  onClick={() => onJumpToDiffFile?.(file.name)}
                >
                  {file.name} <span className="v2-edit-file-row__stat">{file.stat}</span>
                </button>
              ))}
              {onAddDiffAnnotation ? (
                <button
                  type="button"
                  className="v2-aux-preview-card__line"
                  onClick={() => onAddDiffAnnotation(0)}
                >
                  + {gt("Annotate line")}
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {kind === "preview" && previewUrl ? (
        <button
          type="button"
          className="v2-aux-url-pill"
          onClick={() => onOpenExternal?.(previewUrl)}
          aria-label={gt("Open {url} externally", { url: previewUrl })}
        >
          <span>{previewUrl}</span> ↗
        </button>
      ) : null}

      {hoverCluster}
    </div>
  );
});
