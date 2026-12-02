import { useEffect, useRef, useState } from "preact/hooks";
import type { Attachment, Action, Notice } from "./model";

const tickets = new Map<string, (notice: Extract<Notice, { type: "media" }>) => void>();

export function receivedMedia(notice: Extract<Notice, { type: "media" }>) {
  tickets.get(notice.ticket)?.(notice);
}

/** Request an encrypted thumbnail or chunked full-resolution attachment from the Worker. */
export function requestMediaBlob(
  attachmentId: string,
  original: boolean,
  request: (action: Action) => void,
  scope?: { hostId?: string | undefined; threadId?: string | undefined },
): Promise<{ blob: Blob | null; error?: string }> {
  return new Promise((resolve) => {
    const id = crypto.randomUUID();
    const timer = window.setTimeout(() => {
      tickets.delete(id);
      resolve({ blob: null, error: "Media request timed out." });
    }, 20000);
    tickets.set(id, (notice) => {
      window.clearTimeout(timer);
      tickets.delete(id);
      resolve({ blob: notice.blob, ...(notice.error ? { error: notice.error } : {}) });
    });
    request({
      type: "media",
      attachmentId,
      original,
      ticket: id,
      ...(scope?.hostId ? { hostId: scope.hostId } : {}),
      ...(scope?.threadId ? { threadId: scope.threadId } : {}),
    });
  });
}

export function AttachmentView({
  attachment,
  request,
  onInspectInModule,
}: {
  attachment: Attachment;
  request: (action: Action) => void;
  onInspectInModule?: (() => void) | undefined;
}) {
  const [view, setView] = useState<{ url: string; original: boolean } | null>(null);
  const [error, setError] = useState("");
  const buttonRef = useRef<HTMLButtonElement>(null);
  const ticketRef = useRef<string | null>(null);
  const urlRef = useRef<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [loading, setLoading] = useState(false);

  function load(original: boolean) {
    if (ticketRef.current) return;
    const id = crypto.randomUUID();
    ticketRef.current = id;
    setLoading(true);
    setError("");
    tickets.set(id, (notice) => {
      tickets.delete(id);
      ticketRef.current = null;
      setLoading(false);
      if (!notice.blob) {
        setError(notice.error ?? "Image unavailable.");
        return;
      }
      if (urlRef.current) URL.revokeObjectURL(urlRef.current);
      urlRef.current = URL.createObjectURL(notice.blob);
      setView({ url: urlRef.current, original });
      if (original) setExpanded(true);
    });
    request({ type: "media", attachmentId: attachment.id, original, ticket: id });
  }

  useEffect(() => {
    const target = buttonRef.current;
    if (!target) return;
    const observe = new IntersectionObserver((entries) => {
      if (entries[0]?.isIntersecting) {
        observe.disconnect();
        load(false);
      }
    });
    observe.observe(target);
    return () => {
      observe.disconnect();
      if (ticketRef.current) tickets.delete(ticketRef.current);
      if (urlRef.current) URL.revokeObjectURL(urlRef.current);
    };
  }, [attachment.id]);

  return (
    <div class="attachment-wrap">
      <button
        type="button"
        class="attachment"
        ref={buttonRef}
        disabled={loading}
        onClick={() => (view?.original ? setExpanded(true) : load(Boolean(view)))}
        aria-label={view ? "Open original image" : "Load preview"}
      >
        {view ? (
          <img
            width="160"
            height="112"
            src={view.url}
            alt={attachment.name ?? "Image attachment"}
          />
        ) : (
          <span class="attachment-placeholder">
            {loading ? "Decrypting…" : error || "Encrypted preview"}
          </span>
        )}
      </button>
      {expanded && view && (
        <div class="shade">
          <section class="lightbox" role="dialog" aria-modal="true" aria-label="Original image">
            <div class="row">
              <span class="badge">
                {attachment.name ?? "Image"} · {view.original ? "Full-res AEAD" : "360px WebP"}
              </span>
              {onInspectInModule && (
                <button
                  type="button"
                  onClick={() => {
                    setExpanded(false);
                    onInspectInModule();
                  }}
                >
                  Open in Media Viewer
                </button>
              )}
              <button type="button" onClick={() => setExpanded(false)}>
                Close image
              </button>
            </div>
            <img class="original" src={view.url} alt={attachment.name ?? "Original image"} />
          </section>
        </div>
      )}
      {error && view && <small>{error}</small>}
    </div>
  );
}
