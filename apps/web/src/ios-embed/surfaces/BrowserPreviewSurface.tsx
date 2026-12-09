import { useState, type Dispatch, type MouseEvent, type SetStateAction } from "react";
import { Globe, Monitor, RefreshCw, Send, Smartphone } from "lucide-react";
import type { CobyteIosBridge } from "../bridge";
import type { WorkbenchPeekSummary } from "../components/PeekStrip";
import {
  l10nError,
  l10nText,
  resolveEmbedText,
  resolveIosEmbedLocale,
  tr,
  type IosEmbedLocale,
  type LocalizedEmbedText,
} from "../i18n";
import { decodeBase64ToUtf8, type WorkbenchContextState } from "../protocol";
import {
  EmptyState,
  ErrorBanner,
  PillBadge,
  SectionTitle,
  TouchButton,
} from "../components/UiPrimitives";

interface PreviewTabItem {
  readonly tabId: string;
  readonly url?: string | undefined;
  readonly title?: string | undefined;
  readonly runtime?: string | undefined;
}

type ViewportPreset = "mobile" | "desktop";

const VIEWPORT_DIMENSIONS: Readonly<
  Record<ViewportPreset, { readonly width: number; readonly height: number }>
> = {
  mobile: { width: 390, height: 844 },
  desktop: { width: 1280, height: 800 },
};

function getViewportLabel(preset: ViewportPreset, locale: IosEmbedLocale): string {
  return preset === "mobile"
    ? tr(locale, "Mobile 390px", "移动端 390px")
    : tr(locale, "Desktop 1280px", "桌面端 1280px");
}

const QUICK_PORTS = ["5733", "3000", "5173", "8080"] as const;

export function BrowserPreviewSurface({
  bridge,
  context,
  onUpdatePeek,
}: {
  readonly bridge: CobyteIosBridge;
  readonly context: WorkbenchContextState;
  readonly onUpdatePeek: Dispatch<SetStateAction<WorkbenchPeekSummary>>;
}) {
  const locale = resolveIosEmbedLocale(context.locale);
  const [port, setPort] = useState("5733");
  const [pathInput, setPathInput] = useState("/");
  const [viewport, setViewport] = useState<ViewportPreset>("mobile");
  const [tabs, setTabs] = useState<ReadonlyArray<PreviewTabItem>>([]);
  const [activeTabId, setActiveTabId] = useState<string | undefined>(undefined);
  const [snapshotUrl, setSnapshotUrl] = useState<string | null>(null);
  const [htmlPreviewText, setHtmlPreviewText] = useState<LocalizedEmbedText | string | null>(null);
  const [lastTap, setLastTap] = useState<{ readonly x: number; readonly y: number } | null>(null);
  const [inputDraft, setInputDraft] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<LocalizedEmbedText | string | null>(null);
  const [notice, setNotice] = useState<LocalizedEmbedText | string | null>(null);

  const targetUrl = `http://localhost:${port.trim() || "5733"}${pathInput.startsWith("/") ? pathInput : `/${pathInput}`}`;

  const captureSnapshot = async (tabId?: string, nextViewport = viewport) => {
    setLoading(true);
    setError(null);
    setNotice(null);
    onUpdatePeek((prev) =>
      prev.previewTarget === targetUrl ? prev : { ...prev, previewTarget: targetUrl },
    );
    const dims = VIEWPORT_DIMENSIONS[nextViewport];
    try {
      const listRes = await bridge
        .rpcCall<{ readonly tabs?: ReadonlyArray<PreviewTabItem> }>(
          "preview.list",
          context.threadId ? { threadId: context.threadId } : {},
        )
        .catch(() => null);
      const discovered = Array.isArray(listRes?.tabs) ? listRes.tabs : [];
      setTabs(discovered);

      let resolvedTabId = tabId ?? activeTabId ?? discovered[0]?.tabId;
      if (!resolvedTabId) {
        const numericPort = Number.parseInt(port, 10);
        const opened = await bridge
          .rpcCall<{ readonly tabId?: string }>("preview.open", {
            ...(context.threadId ? { threadId: context.threadId } : {}),
            ...(Number.isInteger(numericPort) && numericPort > 0
              ? {
                  target: {
                    kind: "environment-port",
                    port: numericPort,
                    protocol: "http",
                    path: pathInput || "/",
                  },
                }
              : { url: targetUrl }),
          })
          .catch(() => null);
        resolvedTabId = opened?.tabId;
      }

      if (resolvedTabId) {
        setActiveTabId(resolvedTabId);
        await bridge
          .rpcCall("preview.resize", {
            tabId: resolvedTabId,
            mode: "freeform",
            width: dims.width,
            height: dims.height,
          })
          .catch(() => null);

        const snap = await bridge
          .rpcCall<{
            readonly imageBase64?: string;
            readonly screenshotBase64?: string;
            readonly mimeType?: string;
            readonly title?: string;
          }>("preview.snapshot", {
            tabId: resolvedTabId,
            includeImage: true,
          })
          .catch(() => null);

        const img = snap?.imageBase64 ?? snap?.screenshotBase64;
        if (img) {
          const mime = snap?.mimeType ?? "image/png";
          setSnapshotUrl(img.startsWith("data:") ? img : `data:${mime};base64,${img}`);
          setHtmlPreviewText(null);
          return;
        }
      }

      const httpProbe = await bridge.rpcHttp({
        method: "GET",
        path: "/api/environment",
      });
      if (httpProbe.status >= 200 && httpProbe.status < 400) {
        const bodyPreview = decodeBase64ToUtf8(httpProbe.bodyBase64).slice(0, 600);
        setHtmlPreviewText(
          l10nText(
            `Connected to host loopback bridge (HTTP ${httpProbe.status}).\nTarget: ${targetUrl}\nViewport: ${dims.width}x${dims.height}\n\n${bodyPreview}`,
            `已连接主机本地回环桥接（HTTP ${httpProbe.status}）。\n目标地址：${targetUrl}\n视口尺寸：${dims.width}x${dims.height}\n\n${bodyPreview}`,
          ),
        );
        setSnapshotUrl(null);
      } else {
        setError(
          l10nText(
            `Host preview returned HTTP ${httpProbe.status}.`,
            `主机预览返回 HTTP ${httpProbe.status}。`,
          ),
        );
      }
    } catch (err) {
      setError(l10nError(err));
    } finally {
      setLoading(false);
    }
  };

  const handleViewportToggle = (next: ViewportPreset) => {
    setViewport(next);
    void captureSnapshot(activeTabId, next);
  };

  const handleCanvasTap = async (event: MouseEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const dims = VIEWPORT_DIMENSIONS[viewport];
    const viewportLabelEn = getViewportLabel(viewport, "en");
    const viewportLabelZh = getViewportLabel(viewport, "zh-Hans");
    const x = Math.round(((event.clientX - rect.left) / rect.width) * dims.width);
    const y = Math.round(((event.clientY - rect.top) / rect.height) * dims.height);
    setLastTap({ x, y });
    setNotice(
      l10nText(
        `Forwarded tap (${x}, ${y}) to ${viewportLabelEn}`,
        `已向 ${viewportLabelZh} 转发点击（${x}, ${y}）`,
      ),
    );
    if (!activeTabId) return;
    try {
      await bridge.rpcCall("preview.input", {
        tabId: activeTabId,
        kind: "tap",
        x,
        y,
      });
    } catch {
      // Host may not expose remote input RPC on older servers; keep tap telemetry visible.
    }
  };

  const handleSendText = async () => {
    const text = inputDraft;
    if (!text) return;
    setInputDraft("");
    setNotice(
      l10nText(
        `Forwarded text input (${text.length} chars)`,
        `已转发文本输入（${text.length} 个字符）`,
      ),
    );
    if (!activeTabId) return;
    try {
      await bridge.rpcCall("preview.input", {
        tabId: activeTabId,
        kind: "type",
        text,
      });
    } catch (err) {
      setError(l10nError(err));
    }
  };

  const dims = VIEWPORT_DIMENSIONS[viewport];
  const viewportLabel = getViewportLabel(viewport, locale);

  return (
    <div className="flex flex-col gap-3 p-3.5 pb-10">
      <div className="flex flex-col gap-2.5 rounded-2xl border border-border bg-card p-3">
        <div className="flex items-center gap-2">
          <div className="flex min-h-11 items-center rounded-xl border border-input bg-background px-2.5 font-mono text-xs text-muted-foreground">
            localhost:
          </div>
          <input
            type="text"
            inputMode="numeric"
            aria-label={tr(locale, "Port", "端口")}
            value={port}
            onChange={(event) => setPort(event.target.value.replace(/[^0-9]/gu, ""))}
            placeholder="5733"
            className="min-h-11 w-20 rounded-xl border border-input bg-background px-2.5 font-mono text-foreground"
          />
          <input
            type="text"
            aria-label={tr(locale, "Path", "路径")}
            value={pathInput}
            onChange={(event) => setPathInput(event.target.value)}
            placeholder="/"
            className="min-h-11 min-w-0 flex-1 rounded-xl border border-input bg-background px-3 font-mono text-foreground"
          />
          <TouchButton
            variant="primary"
            ariaLabel={tr(locale, "Load preview snapshot", "加载预览快照")}
            disabled={loading || !context.isOnline}
            onClick={() => void captureSnapshot()}
          >
            <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
          </TouchButton>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            {QUICK_PORTS.map((presetPort) => (
              <TouchButton
                key={presetPort}
                variant={port === presetPort ? "primary" : "secondary"}
                compact
                onClick={() => setPort(presetPort)}
              >
                :{presetPort}
              </TouchButton>
            ))}
          </div>

          <div className="flex items-center gap-1.5">
            <TouchButton
              variant={viewport === "mobile" ? "primary" : "secondary"}
              compact
              onClick={() => handleViewportToggle("mobile")}
            >
              <Smartphone className="h-3.5 w-3.5" />
              390px
            </TouchButton>
            <TouchButton
              variant={viewport === "desktop" ? "primary" : "secondary"}
              compact
              onClick={() => handleViewportToggle("desktop")}
            >
              <Monitor className="h-3.5 w-3.5" />
              1280px
            </TouchButton>
          </div>
        </div>
      </div>

      {error ? (
        <ErrorBanner locale={locale} message={error} onRetry={() => void captureSnapshot()} />
      ) : null}
      {notice ? (
        <div className="rounded-xl border border-info/30 bg-info/15 px-3 py-2 text-xs text-info">
          {resolveEmbedText(locale, notice)}
        </div>
      ) : null}

      {tabs.length > 0 ? (
        <div className="flex items-center gap-1.5 overflow-x-auto">
          {tabs.map((tab) => (
            <TouchButton
              key={tab.tabId}
              variant={tab.tabId === activeTabId ? "primary" : "secondary"}
              compact
              onClick={() => {
                setActiveTabId(tab.tabId);
                void captureSnapshot(tab.tabId);
              }}
            >
              <Globe className="h-3.5 w-3.5" />
              {tab.title || tab.url || tab.tabId}
            </TouchButton>
          ))}
        </div>
      ) : null}

      <div className="flex flex-col gap-2">
        <SectionTitle
          title={tr(
            locale,
            `Viewport (${dims.width} x ${dims.height})`,
            `视口（${dims.width} × ${dims.height}）`,
          )}
          right={
            lastTap ? (
              <PillBadge tone="info">
                {tr(locale, `Tap ${lastTap.x},${lastTap.y}`, `点击 ${lastTap.x},${lastTap.y}`)}
              </PillBadge>
            ) : null
          }
        />

        {snapshotUrl ? (
          <div
            role="presentation"
            onClick={(event) => void handleCanvasTap(event)}
            className="relative overflow-hidden rounded-2xl border border-border bg-code touch-pan-x touch-pan-y"
          >
            <img
              src={snapshotUrl}
              alt={tr(locale, "Remote localhost browser preview", "远程 localhost 浏览器预览")}
              className="block h-auto w-full select-none"
            />
          </div>
        ) : htmlPreviewText ? (
          <div
            role="presentation"
            onClick={(event) => void handleCanvasTap(event)}
            className="rounded-2xl border border-border bg-code p-3.5"
          >
            <pre className="overflow-x-auto whitespace-pre-wrap font-mono text-xs text-secondary-foreground">
              {resolveEmbedText(locale, htmlPreviewText)}
            </pre>
          </div>
        ) : (
          <EmptyState
            title={tr(locale, "Ready to preview localhost", "就绪，可预览 localhost")}
            detail={tr(
              locale,
              `Tap Refresh to capture ${targetUrl} at ${viewportLabel} from your host PC.`,
              `点击刷新以从主机电脑按 ${viewportLabel} 抓取 ${targetUrl}。`,
            )}
            action={
              <TouchButton
                variant="primary"
                disabled={loading || !context.isOnline}
                onClick={() => void captureSnapshot()}
              >
                <RefreshCw className="h-4 w-4" />
                {tr(locale, "Load Snapshot", "加载快照")}
              </TouchButton>
            }
          />
        )}
      </div>

      <div className="flex items-center gap-2 rounded-2xl border border-border bg-card p-2.5">
        <input
          type="text"
          value={inputDraft}
          onChange={(event) => setInputDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") void handleSendText();
          }}
          placeholder={tr(locale, "Forward text input to preview...", "向预览页面转发文本输入...")}
          className="min-h-11 min-w-0 flex-1 rounded-xl border border-input bg-background px-3 text-foreground placeholder:text-muted-foreground"
        />
        <TouchButton
          variant="primary"
          disabled={!inputDraft || !context.isOnline}
          onClick={() => void handleSendText()}
        >
          <Send className="h-4 w-4" />
          {tr(locale, "Send", "发送")}
        </TouchButton>
      </div>
    </div>
  );
}
