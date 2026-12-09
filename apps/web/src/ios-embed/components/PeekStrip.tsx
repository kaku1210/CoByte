/* oxlint-disable cobyte/no-untranslated-copy -- Standalone iOS WebCore embed bundle ships self-contained English copy without mutating desktop GT catalogs. */
import {
  ChevronUp,
  Code2,
  Folder,
  GitBranch,
  Globe,
  Settings,
  Shield,
  Sliders,
  Terminal,
  WifiOff,
} from "lucide-react";
import {
  WORKBENCH_TAB_TITLES,
  type SheetDetentLevel,
  type WorkbenchContextState,
} from "../protocol";
import { PillBadge, TouchButton } from "./UiPrimitives";

export interface WorkbenchPeekSummary {
  readonly gitBranch?: string | undefined;
  readonly gitDirtyCount?: number | undefined;
  readonly gitAdditions?: number | undefined;
  readonly gitDeletions?: number | undefined;
  readonly activePluginsCount?: number | undefined;
  readonly pendingApprovalsCount?: number | undefined;
  readonly previewTarget?: string | undefined;
  readonly currentFilePath?: string | undefined;
  readonly openPrCount?: number | undefined;
}

export function PeekStrip({
  context,
  summary,
  onExpand,
}: {
  readonly context: WorkbenchContextState;
  readonly summary: WorkbenchPeekSummary;
  readonly onExpand: (target: SheetDetentLevel) => void;
}) {
  const tabTitle = WORKBENCH_TAB_TITLES[context.activeTab];

  const renderIcon = () => {
    switch (context.activeTab) {
      case "gitDiff":
        return <GitBranch className="h-4 w-4 text-primary" />;
      case "files":
        return <Folder className="h-4 w-4 text-primary" />;
      case "browserPreview":
        return <Globe className="h-4 w-4 text-primary" />;
      case "controlCenter":
        return <Sliders className="h-4 w-4 text-primary" />;
      case "serverSettings":
        return <Settings className="h-4 w-4 text-primary" />;
      case "htmlArtifact":
        return <Code2 className="h-4 w-4 text-primary" />;
      case "terminal":
        return <Terminal className="h-4 w-4 text-primary" />;
      case "pullRequests":
        return <Shield className="h-4 w-4 text-primary" />;
    }
  };

  const renderChips = () => {
    if (!context.isOnline) {
      return (
        <PillBadge tone="warning">
          <WifiOff className="h-3 w-3" />
          Offline
        </PillBadge>
      );
    }

    switch (context.activeTab) {
      case "gitDiff": {
        const branch = summary.gitBranch ?? context.branch ?? "HEAD";
        const dirty = summary.gitDirtyCount ?? 0;
        return (
          <div className="flex items-center gap-1.5 overflow-x-auto">
            <PillBadge tone="info">{branch}</PillBadge>
            <PillBadge tone={dirty > 0 ? "warning" : "success"}>
              {dirty > 0 ? `${dirty} changed` : "Clean"}
            </PillBadge>
            {(summary.gitAdditions ?? 0) > 0 ? (
              <PillBadge tone="success">+{summary.gitAdditions}</PillBadge>
            ) : null}
            {(summary.gitDeletions ?? 0) > 0 ? (
              <PillBadge tone="error">-{summary.gitDeletions}</PillBadge>
            ) : null}
          </div>
        );
      }
      case "controlCenter": {
        const activeCount = summary.activePluginsCount ?? 0;
        const approvals = summary.pendingApprovalsCount ?? 0;
        return (
          <div className="flex items-center gap-1.5 overflow-x-auto">
            <PillBadge tone="info">{activeCount} plugins active</PillBadge>
            {approvals > 0 ? (
              <PillBadge tone="warning">{approvals} pending</PillBadge>
            ) : (
              <PillBadge tone="success">0 approvals</PillBadge>
            )}
          </div>
        );
      }
      case "browserPreview": {
        return (
          <div className="flex items-center gap-1.5 overflow-x-auto">
            <PillBadge tone="info">{summary.previewTarget ?? "http://localhost:5733"}</PillBadge>
          </div>
        );
      }
      case "files": {
        const targetPath = summary.currentFilePath ?? context.initialFilePath ?? "/";
        return (
          <div className="flex items-center gap-1.5 overflow-x-auto">
            <PillBadge tone="neutral">{targetPath}</PillBadge>
          </div>
        );
      }
      case "pullRequests": {
        return (
          <div className="flex items-center gap-1.5 overflow-x-auto">
            <PillBadge tone="info">
              {summary.openPrCount !== undefined ? `${summary.openPrCount} open PRs` : "Repository"}
            </PillBadge>
          </div>
        );
      }
      case "serverSettings": {
        return (
          <div className="flex items-center gap-1.5 overflow-x-auto">
            <PillBadge tone="neutral">{context.connectionLabel ?? "Host Settings"}</PillBadge>
          </div>
        );
      }
      case "htmlArtifact": {
        return (
          <div className="flex items-center gap-1.5 overflow-x-auto">
            <PillBadge tone="info">
              {context.initialHtmlPayload ? "Interactive HTML" : "No Artifact"}
            </PillBadge>
          </div>
        );
      }
      case "terminal": {
        return (
          <div className="flex items-center gap-1.5 overflow-x-auto">
            <PillBadge tone="neutral">
              {context.branch ?? context.projectTitle ?? "Shell"}
            </PillBadge>
          </div>
        );
      }
    }
  };

  return (
    <div
      data-workbench-peek="true"
      className="flex h-full min-h-24 w-full flex-col justify-center gap-2 bg-background px-3.5 py-2.5"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-card border border-border">
            {renderIcon()}
          </span>
          <div className="min-w-0">
            <div className="truncate text-sm font-semibold text-foreground">{tabTitle}</div>
            {context.projectTitle ? (
              <div className="truncate text-xs text-muted-foreground">{context.projectTitle}</div>
            ) : null}
          </div>
        </div>
        <TouchButton
          variant="primary"
          compact
          ariaLabel="Expand workbench"
          onClick={() => onExpand("half")}
        >
          <ChevronUp className="h-4 w-4" />
          Expand
        </TouchButton>
      </div>
      <div className="flex items-center justify-between gap-2">{renderChips()}</div>
    </div>
  );
}
