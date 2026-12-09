import { useEffect, useState, useSyncExternalStore } from "react";
import { ChevronDown, Maximize2, Minimize2, Wifi, WifiOff, X } from "lucide-react";
import { sharedIosBridge, type CobyteIosBridge } from "./bridge";
import { PeekStrip, type WorkbenchPeekSummary } from "./components/PeekStrip";
import { EmptyState, PillBadge, TouchButton } from "./components/UiPrimitives";
import { getWorkbenchTabTitle, resolveIosEmbedLocale, tr } from "./i18n";
import { BrowserPreviewSurface } from "./surfaces/BrowserPreviewSurface";
import { ControlCenterSurface } from "./surfaces/ControlCenterSurface";
import { FilesSurface } from "./surfaces/FilesSurface";
import { GitDiffSurface } from "./surfaces/GitDiffSurface";
import { HtmlArtifactSurface } from "./surfaces/HtmlArtifactSurface";
import { PullRequestsSurface } from "./surfaces/PullRequestsSurface";
import { ServerSettingsSurface } from "./surfaces/ServerSettingsSurface";

export function App({ bridge = sharedIosBridge }: { readonly bridge?: CobyteIosBridge }) {
  const context = useSyncExternalStore(
    (listener) => bridge.subscribe(listener),
    () => bridge.getContext(),
    () => bridge.getContext(),
  );
  const locale = resolveIosEmbedLocale(context.locale);

  const [peekSummary, setPeekSummary] = useState<WorkbenchPeekSummary>({});

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- Registers window.__COBYTE_IOS_RECEIVE__ native bridge callback and notifies Swift once mounted.
  useEffect(() => {
    const detach = bridge.attachToWindow();
    bridge.notifyReady();
    return () => {
      detach();
    };
  }, [bridge]);

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- Syncs document.documentElement.lang with the live iOS bridge locale for WebKit accessibility and CJK glyph rendering.
  useEffect(() => {
    if (typeof document !== "undefined") {
      document.documentElement.lang = locale;
    }
  }, [locale]);

  const isPeek = context.detentLevel === "peek";
  const isLarge = context.detentLevel === "large";

  const renderActiveSurface = () => {
    switch (context.activeTab) {
      case "gitDiff":
        return <GitDiffSurface bridge={bridge} context={context} onUpdatePeek={setPeekSummary} />;
      case "files":
        return <FilesSurface bridge={bridge} context={context} onUpdatePeek={setPeekSummary} />;
      case "pullRequests":
        return (
          <PullRequestsSurface bridge={bridge} context={context} onUpdatePeek={setPeekSummary} />
        );
      case "browserPreview":
        return (
          <BrowserPreviewSurface bridge={bridge} context={context} onUpdatePeek={setPeekSummary} />
        );
      case "controlCenter":
        return (
          <ControlCenterSurface bridge={bridge} context={context} onUpdatePeek={setPeekSummary} />
        );
      case "serverSettings":
        return <ServerSettingsSurface bridge={bridge} context={context} />;
      case "htmlArtifact":
        return <HtmlArtifactSurface context={context} />;
      case "terminal":
        return (
          <div className="p-4">
            <EmptyState
              title={tr(locale, "Native iOS Terminal Active", "iOS 原生终端已启用")}
              detail={tr(
                locale,
                "Interactive PTY terminal sessions render in SwiftUI native view for hardware keyboard and ANSI performance.",
                "交互式 PTY 终端会话使用 SwiftUI 原生视图渲染，以提供完整的硬件键盘与 ANSI 性能体验。",
              )}
            />
          </div>
        );
    }
  };

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-background text-foreground">
      {isPeek ? (
        <PeekStrip
          context={context}
          summary={peekSummary}
          onExpand={(target) => bridge.setDetent(target)}
        />
      ) : null}

      <div className={isPeek ? "hidden" : "flex min-h-0 flex-1 flex-col"}>
        <header className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-card px-3.5 py-2">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <h1 className="truncate text-sm font-semibold text-foreground">
                {getWorkbenchTabTitle(context.activeTab, locale)}
              </h1>
              <PillBadge tone={context.isOnline ? "success" : "warning"}>
                {context.isOnline ? <Wifi className="h-3 w-3" /> : <WifiOff className="h-3 w-3" />}
                {context.isOnline
                  ? (context.connectionLabel ?? tr(locale, "Connected", "已连接"))
                  : tr(locale, "Offline", "离线")}
              </PillBadge>
            </div>
            {context.projectTitle || context.branch ? (
              <div className="truncate font-mono text-xs text-muted-foreground">
                {[context.projectTitle, context.branch].filter(Boolean).join(" / ")}
              </div>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <TouchButton
              variant="ghost"
              compact
              ariaLabel={tr(locale, "Collapse to peek", "收起为迷你条")}
              onClick={() => bridge.setDetent("peek")}
            >
              <ChevronDown className="h-4 w-4" />
            </TouchButton>
            <TouchButton
              variant="ghost"
              compact
              ariaLabel={
                isLarge
                  ? tr(locale, "Switch to half sheet", "切换为半屏面板")
                  : tr(locale, "Expand to full sheet", "展开为全屏面板")
              }
              onClick={() => bridge.setDetent(isLarge ? "half" : "large")}
            >
              {isLarge ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
            </TouchButton>
            <TouchButton
              variant="ghost"
              compact
              ariaLabel={tr(locale, "Close workbench", "关闭工作台")}
              onClick={() => bridge.close()}
            >
              <X className="h-4 w-4" />
            </TouchButton>
          </div>
        </header>

        <main className="min-h-0 flex-1 overflow-y-auto">{renderActiveSurface()}</main>
      </div>
    </div>
  );
}
