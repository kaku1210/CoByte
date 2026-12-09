import { useEffect, useId, useState } from "react";
import { Lock, Unlock } from "lucide-react";
import { resolveIosEmbedLocale, tr } from "../i18n";
import type { WorkbenchContextState } from "../protocol";
import { EmptyState, PillBadge, TouchButton } from "../components/UiPrimitives";

const MIN_ARTIFACT_HEIGHT = 280;
const MAX_ARTIFACT_HEIGHT = 4000;
const ARTIFACT_SANDBOX_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:;";

function serializeInlineJson(value: string): string {
  return JSON.stringify(value).replace(
    /[<>&\u2028\u2029]/gu,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

function stripLeadingDoctype(rawHtml: string): string {
  // Only strip an optional UTF-8 BOM and leading <!doctype ...> at offset 0;
  // never regex-splice security guards into the untrusted document body.
  const withoutBom = rawHtml.startsWith("\uFEFF") ? rawHtml.slice(1) : rawHtml;
  return withoutBom.replace(/^\s*<!doctype\b[^>]*>/iu, "");
}

export function buildSandboxedHtml(rawHtml: string, nonce: string): string {
  const safeNonce = serializeInlineJson(nonce);
  // Omit `class` on the host `<html>` opening tag so HTML5 tree construction merges any author
  // `<html class="...">` attribute onto the root element intact, then append `dark` via classList.
  const hostPreamble =
    `<!doctype html><html data-cobyte-theme="dark"><head><meta charset="utf-8" />` +
    `<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_SANDBOX_CSP}" />` +
    `<meta name="viewport" content="width=device-width,initial-scale=1" />` +
    `<script>(function(){` +
    `try{delete window.webkit;}catch(_){}` +
    `try{Object.defineProperty(window,"webkit",{value:undefined,writable:false,configurable:false});}catch(_){` +
    `try{if(window.webkit&&window.webkit.messageHandlers){Object.defineProperty(window.webkit,"messageHandlers",{value:undefined,writable:false,configurable:false});}}catch(__){}}` +
    `var nonce=${safeNonce};` +
    `function syncRootTheme(){if(document.documentElement&&!document.documentElement.classList.contains("dark")){document.documentElement.classList.add("dark");}}` +
    `function report(){` +
    `syncRootTheme();` +
    `var root=document.documentElement;var body=document.body;` +
    `var h=Math.max(root?root.scrollHeight:0,body?body.scrollHeight:0);` +
    `if(h>0&&window.parent){window.parent.postMessage({type:"cobyte-ios-artifact-height",nonce:nonce,height:h},"*");}` +
    `}` +
    `window.addEventListener("DOMContentLoaded",report);` +
    `window.addEventListener("load",report);` +
    `window.addEventListener("resize",report);` +
    `if(typeof MutationObserver!=="undefined"&&document.documentElement){` +
    `new MutationObserver(report).observe(document.documentElement,{childList:true,subtree:true,attributes:true});` +
    `}` +
    `setTimeout(report,60);setTimeout(report,300);` +
    `})();</script>` +
    `<style>:where(html,body){color-scheme:dark;margin:0;padding:8px;background:#0b0c10;color:#f4f5f7;font-family:-apple-system,system-ui,sans-serif;overflow-x:auto;}</style>` +
    `</head>`;
  return `${hostPreamble}${stripLeadingDoctype(rawHtml)}`;
}

export function HtmlArtifactSurface({ context }: { readonly context: WorkbenchContextState }) {
  const locale = resolveIosEmbedLocale(context.locale);
  const nonce = useId();
  const [frameHeight, setFrameHeight] = useState(420);
  const [interactive, setInteractive] = useState(false);

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- Subscribes to window message events emitted by the sandboxed artifact iframe for auto-height sizing.
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const data = event.data as {
        readonly type?: unknown;
        readonly nonce?: unknown;
        readonly height?: unknown;
      } | null;
      if (
        !data ||
        data.type !== "cobyte-ios-artifact-height" ||
        data.nonce !== nonce ||
        typeof data.height !== "number" ||
        !Number.isFinite(data.height)
      ) {
        return;
      }
      const clamped = Math.max(
        MIN_ARTIFACT_HEIGHT,
        Math.min(MAX_ARTIFACT_HEIGHT, Math.ceil(data.height) + 16),
      );
      setFrameHeight(clamped);
    };
    window.addEventListener("message", onMessage);
    return () => {
      window.removeEventListener("message", onMessage);
    };
  }, [nonce]);

  const payload = context.initialHtmlPayload?.trim();
  if (!payload) {
    return (
      <div className="p-4">
        <EmptyState
          title={tr(locale, "No HTML artifact loaded", "未加载 HTML 产物")}
          detail={tr(
            locale,
            "Open an agent HTML render or diagram card to inspect it inside this sandboxed viewer.",
            "打开代理生成的 HTML 渲染或图表卡片，即可在此沙箱视图中查看。",
          )}
        />
      </div>
    );
  }

  const srcDoc = buildSandboxedHtml(payload, nonce);

  return (
    <div className="flex flex-col gap-3 p-3.5 pb-10">
      <div className="flex items-center justify-between gap-2 rounded-2xl border border-border bg-card px-3 py-2">
        <div className="flex items-center gap-2">
          <PillBadge tone="info">{tr(locale, "Sandboxed HTML", "沙箱 HTML")}</PillBadge>
          <span className="text-xs text-muted-foreground">
            {interactive
              ? tr(locale, "Touch forwarded to diagram", "触控事件已转发至图表")
              : tr(locale, "Scroll-safe mode", "安全滚动模式")}
          </span>
        </div>
        <TouchButton
          variant={interactive ? "primary" : "secondary"}
          compact
          onClick={() => setInteractive((prev) => !prev)}
        >
          {interactive ? <Unlock className="h-3.5 w-3.5" /> : <Lock className="h-3.5 w-3.5" />}
          {interactive
            ? tr(locale, "Interactive", "交互模式")
            : tr(locale, "Scroll Lock", "滚动锁定")}
        </TouchButton>
      </div>

      <div className="relative overflow-hidden rounded-2xl border border-border bg-code">
        <iframe
          sandbox="allow-scripts"
          srcDoc={srcDoc}
          height={frameHeight}
          className={`block w-full border-0 bg-background ${interactive ? "pointer-events-auto" : "pointer-events-none"}`}
        />
      </div>
    </div>
  );
}
