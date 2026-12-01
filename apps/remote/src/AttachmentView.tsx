import { useEffect, useRef, useState } from "preact/hooks";
import type { Attachment, Action, Notice } from "./model";

const tickets = new Map<string, (notice: Extract<Notice, { type: "media" }>) => void>();
export function receivedMedia(notice: Extract<Notice, { type: "media" }>) {
  tickets.get(notice.ticket)?.(notice);
}

export function AttachmentView({
  attachment,
  request,
}: {
  attachment: Attachment;
  request: (action: Action) => void;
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
    <div>
      <button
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
          error || "Image preview"
        )}
      </button>
      {expanded && view && (
        <div class="shade">
          <section role="dialog" aria-label="Original image">
            <button onClick={() => setExpanded(false)}>Close image</button>
            <img class="original" src={view.url} alt={attachment.name ?? "Original image"} />
          </section>
        </div>
      )}
      {error && view && <small>{error}</small>}
    </div>
  );
}
