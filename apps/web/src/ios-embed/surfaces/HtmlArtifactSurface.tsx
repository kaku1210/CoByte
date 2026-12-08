/* oxlint-disable cobyte/no-untranslated-copy -- Standalone iOS WebCore embed bundle ships self-contained English copy without mutating desktop GT catalogs. */
import { useEffect, useId, useState } from "react";
import { Lock, Unlock } from "lucide-react";
import type { WorkbenchContextState } from "../protocol";
import { EmptyState, PillBadge, TouchButton } from "../components/UiPrimitives";

const MIN_ARTIFACT_HEIGHT = 280;
const MAX_ARTIFACT_HEIGHT = 4000;
const ARTIFACT_SANDBOX_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:;";
const ARTIFACT_SANDBOX_HEAD_GUARD = `<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_SANDBOX_CSP}" /><script>(function(){try{delete window.webkit;}catch(_){}try{Object.defineProperty(window,"webkit",{value:undefined,writable:false,configurable:false});}catch(_){try{if(window.webkit&&window.webkit.messageHandlers){Object.defineProperty(window.webkit,"messageHandlers",{value:undefined,writable:false,configurable:false});}}catch(__){}}})();</script>`;

export function buildSandboxedHtml(rawHtml: string, nonce: string): string {
  const heightReporter = `<script>
(function() {
  var nonce = ${JSON.stringify(nonce)};
  function report() {
    var h = Math.max(document.documentElement.scrollHeight || 0, document.body ? document.body.scrollHeight : 0);
    if (h > 0 && window.parent) {
      window.parent.postMessage({ type: "cobyte-ios-artifact-height", nonce: nonce, height: h }, "*");
    }
  }
  window.addEventListener("load", report);
  window.addEventListener("resize", report);
  if (typeof MutationObserver !== "undefined") {
    new MutationObserver(report).observe(document.documentElement, { childList: true, subtree: true, attributes: true });
  }
  setTimeout(report, 60);
  setTimeout(report, 300);
})();
</script>`;
  if (/<\/body>/iu.test(rawHtml)) {
    let hardened = rawHtml;
    if (/<head\b[^>]*>/iu.test(hardened)) {
      hardened = hardened.replace(
        /<head\b[^>]*>/iu,
        (match) => `${match}${ARTIFACT_SANDBOX_HEAD_GUARD}`,
      );
    } else if (/<html\b[^>]*>/iu.test(hardened)) {
      hardened = hardened.replace(
        /<html\b[^>]*>/iu,
        (match) => `${match}<head>${ARTIFACT_SANDBOX_HEAD_GUARD}</head>`,
      );
    } else {
      hardened = `${ARTIFACT_SANDBOX_HEAD_GUARD}${hardened}`;
    }
    return hardened.replace(/<\/body>/iu, (match) => `${heightReporter}${match}`);
  }
  return `<!doctype html><html class="dark"><head><meta charset="utf-8" />${ARTIFACT_SANDBOX_HEAD_GUARD}<meta name="viewport" content="width=device-width,initial-scale=1" /><style>html,body{margin:0;padding:8px;background:#0b0c10;color:#f4f5f7;font-family:-apple-system,system-ui,sans-serif;overflow-x:auto;}</style></head><body>${rawHtml}${heightReporter}</body></html>`;
}

export function HtmlArtifactSurface({ context }: { readonly context: WorkbenchContextState }) {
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
          title="No HTML artifact loaded"
          detail="Open an agent HTML render or diagram card to inspect it inside this sandboxed viewer."
        />
      </div>
    );
  }

  const srcDoc = buildSandboxedHtml(payload, nonce);

  return (
    <div className="flex flex-col gap-3 p-3.5 pb-10">
      <div className="flex items-center justify-between gap-2 rounded-2xl border border-border bg-card px-3 py-2">
        <div className="flex items-center gap-2">
          <PillBadge tone="info">Sandboxed HTML</PillBadge>
          <span className="text-xs text-muted-foreground">
            {interactive ? "Touch forwarded to diagram" : "Scroll-safe mode"}
          </span>
        </div>
        <TouchButton
          variant={interactive ? "primary" : "secondary"}
          compact
          onClick={() => setInteractive((prev) => !prev)}
        >
          {interactive ? <Unlock className="h-3.5 w-3.5" /> : <Lock className="h-3.5 w-3.5" />}
          {interactive ? "Interactive" : "Scroll Lock"}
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
