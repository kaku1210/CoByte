import { memo } from "preact/compat";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { Attachment, Block, Message, Action } from "./model";
import { AttachmentView } from "./AttachmentView";

const PDF_ATT = /\.pdf$/iu;
const OFFICE_ATT = /\.(?:docx|xlsx|pptx|csv|tsv)$/iu;
const OFFICE_MIME =
  /^(?:application\/vnd\.openxmlformats-officedocument\.(?:wordprocessingml\.document|spreadsheetml\.sheet|presentationml\.presentation)|text\/csv)$/iu;

function classifyDocAttachment(a: Attachment): "pdf" | "office" | null {
  const mime = a.mimeType.toLowerCase();
  if (mime === "application/pdf" || PDF_ATT.test(a.name ?? "")) return "pdf";
  if (OFFICE_MIME.test(mime) || OFFICE_ATT.test(a.name ?? "")) return "office";
  return null;
}

/** True when a touch target sits inside a horizontally scrollable code block or strip. */
export function isInsideHorizontalScroll(target: EventTarget | null): boolean {
  let node: HTMLElement | null =
    target instanceof HTMLElement ? target : target instanceof Node ? target.parentElement : null;
  while (node) {
    if (node.tagName === "PRE" || node.dataset.hscroll === "true") return true;
    if (
      node.classList.contains("timeline") ||
      node.classList.contains("detail-pane") ||
      node === document.body
    ) {
      return false;
    }
    if (node.scrollWidth > node.clientWidth + 2) {
      const overflowX = getComputedStyle(node).overflowX;
      if (overflowX === "auto" || overflowX === "scroll") return true;
    }
    node = node.parentElement;
  }
  return false;
}

const MarkdownBlock = memo(
  ({ block }: { block: Block }) =>
    block.kind === "code" ? (
      <pre data-hscroll="true">{block.text}</pre>
    ) : block.kind === "heading" ? (
      <h3>{block.text}</h3>
    ) : (
      <p>{block.text}</p>
    ),
  (prev, next) => prev.block.text === next.block.text && prev.block.kind === next.block.kind,
);

function deliveryLabel(m: Message): string {
  if (m.role !== "user") return "";
  if (m.pending) {
    if (m.outboxState === "stopped") return " · ⚠ Failed";
    if (m.outboxState === "retrying") {
      return ` · ↻ Retrying #${Math.max(1, m.attempts ?? 1)} (deduped)`;
    }
    if (m.outboxState === "sending") return " · 🕒 Sending";
    return " · 🕒 Queued";
  }
  return m.replied ? " · ✓✓" : " · ✓";
}

const estimate = 98;

export function Timeline({
  messages,
  older,
  drive,
  onQuote,
  onInspectMedia,
  onInspectPdf,
  onInspectOffice,
}: {
  messages: Message[];
  older: (() => void) | null;
  drive: (action: Action) => void;
  onQuote?: (message: Message) => void;
  onInspectMedia?: () => void;
  onInspectPdf?: () => void;
  onInspectOffice?: () => void;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  const [heights, setHeights] = useState(new Map<string, number>());
  const pinnedRef = useRef(true);
  const programmaticRef = useRef(false);
  const lastScrollTopRef = useRef(0);
  const touchYRef = useRef<number | null>(null);
  const prevLenRef = useRef(messages.length);
  const anchorRef = useRef<{ id: string; offset: number } | null>(null);
  const swipeRef = useRef<{ id: string; startX: number; startY: number } | null>(null);
  const [swiping, setSwiping] = useState<{ id: string; dx: number } | null>(null);
  const [viewportHeight, setViewportHeight] = useState(560);
  const [scroll, setScroll] = useState(Number.MAX_SAFE_INTEGER);
  const [atEnd, setAtEnd] = useState(true);
  const [unreadCount, setUnreadCount] = useState(0);

  useEffect(() => {
    const delta = messages.length - prevLenRef.current;
    prevLenRef.current = messages.length;
    if (delta > 0 && !pinnedRef.current) {
      setUnreadCount((count) => count + delta);
    }
  }, [messages.length]);

  const offsets = [0];
  for (const m of messages)
    offsets.push(offsets[offsets.length - 1]! + (heights.get(m.id) ?? estimate));
  const total = offsets[messages.length]!;
  let low = 0;
  let high = messages.length;
  const target = Math.min(scroll, Math.max(0, total - viewportHeight));
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (offsets[mid + 1]! < target) low = mid + 1;
    else high = mid;
  }
  const start = Math.max(0, low - 5);
  const end = Math.min(messages.length, start + 32);

  useLayoutEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const observer = new ResizeObserver((entries) => {
      const changes = new Map<string, number>();
      for (const entry of entries) {
        if (entry.target === el) {
          setViewportHeight(el.clientHeight);
          continue;
        }
        const id = (entry.target as HTMLElement).dataset.id!;
        const size = entry.target.getBoundingClientRect().height;
        changes.set(id, size);
      }
      setHeights((current) => {
        const updates = [...changes].filter(([id, height]) => current.get(id) !== height);
        return updates.length ? new Map([...current, ...updates]) : current;
      });
    });
    observer.observe(el);
    for (const node of el.querySelectorAll("[data-id]")) observer.observe(node);
    return () => observer.disconnect();
  }, [messages, start, end]);

  useLayoutEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    if (pinnedRef.current) {
      programmaticRef.current = true;
      el.scrollTo({ top: el.scrollHeight });
      lastScrollTopRef.current = el.scrollTop;
      setScroll(el.scrollTop);
      queueMicrotask(() => {
        programmaticRef.current = false;
      });
    } else if (anchorRef.current) {
      const mark = anchorRef.current;
      const idx = messages.findIndex((m) => m.id === mark.id);
      if (idx >= 0) {
        const next = offsets[idx]! + mark.offset + (older ? 40 : 0);
        if (Math.abs(el.scrollTop - next) > 1) {
          programmaticRef.current = true;
          el.scrollTo({ top: next });
          lastScrollTopRef.current = next;
          setScroll(next);
          queueMicrotask(() => {
            programmaticRef.current = false;
          });
        }
      }
    }
  }, [messages, heights, older !== null]);

  function unpinForHistoryRead(el: HTMLDivElement) {
    if (!pinnedRef.current) return;
    pinnedRef.current = false;
    setAtEnd(false);
    const pos = el.scrollTop - (older ? 40 : 0);
    const idx = offsets.findIndex((value, i) => i > 0 && value > pos) - 1;
    anchorRef.current = idx >= 0 ? { id: messages[idx]!.id, offset: pos - offsets[idx]! } : null;
  }

  return (
    <div class="timeline-wrap">
      <div
        class="timeline"
        ref={boxRef}
        onTouchStart={(e) => {
          if (e.touches.length === 1) touchYRef.current = e.touches[0]!.clientY;
        }}
        onTouchMove={(e) => {
          const el = boxRef.current;
          if (!el || touchYRef.current === null || e.touches.length !== 1) return;
          // Dragging finger downward scrolls upward into history: unpin immediately so streaming never snaps back.
          if (e.touches[0]!.clientY - touchYRef.current > 8) {
            unpinForHistoryRead(el);
          }
        }}
        onTouchEnd={() => {
          touchYRef.current = null;
        }}
        onWheel={(e) => {
          if (e.deltaY < 0 && boxRef.current) unpinForHistoryRead(boxRef.current);
        }}
        onScroll={(e) => {
          const el = e.currentTarget;
          if (programmaticRef.current) {
            lastScrollTopRef.current = el.scrollTop;
            return;
          }
          const scrolledUp = el.scrollTop < lastScrollTopRef.current - 2;
          lastScrollTopRef.current = el.scrollTop;
          const isEnd = !scrolledUp && el.scrollHeight - el.clientHeight - el.scrollTop < 30;
          pinnedRef.current = isEnd;
          setAtEnd(isEnd);
          if (isEnd) setUnreadCount(0);
          setScroll(el.scrollTop);
          const pos = el.scrollTop - (older ? 40 : 0);
          const idx = offsets.findIndex((value, i) => i > 0 && value > pos) - 1;
          anchorRef.current =
            !isEnd && idx >= 0 ? { id: messages[idx]!.id, offset: pos - offsets[idx]! } : null;
        }}
      >
        {older && (
          <button type="button" class="history" onClick={older}>
            Earlier messages
          </button>
        )}
        <div style={{ height: offsets[start] }} />
        {messages.slice(start, end).map((m) => {
          const dx = swiping?.id === m.id ? swiping.dx : 0;
          return (
            <div
              class={"message " + (m.role === "user" ? "outgoing" : "incoming")}
              key={m.id}
              data-id={m.id}
              onTouchStart={(e) => {
                if (!onQuote || e.touches.length !== 1 || isInsideHorizontalScroll(e.target)) {
                  return;
                }
                const touch = e.touches[0]!;
                swipeRef.current = { id: m.id, startX: touch.clientX, startY: touch.clientY };
              }}
              onTouchMove={(e) => {
                const startPos = swipeRef.current;
                if (!startPos || startPos.id !== m.id || e.touches.length !== 1) return;
                const touch = e.touches[0]!;
                const deltaX = touch.clientX - startPos.startX;
                const deltaY = Math.abs(touch.clientY - startPos.startY);
                if (deltaY > 24 && Math.abs(deltaX) < 18) {
                  swipeRef.current = null;
                  setSwiping(null);
                  return;
                }
                if (deltaX < -10) {
                  setSwiping({ id: m.id, dx: Math.max(-56, deltaX) });
                }
              }}
              onTouchEnd={() => {
                if (swiping?.id === m.id && swiping.dx <= -42) onQuote?.(m);
                swipeRef.current = null;
                setSwiping(null);
              }}
              onTouchCancel={() => {
                swipeRef.current = null;
                setSwiping(null);
              }}
            >
              <article style={dx ? { transform: `translate3d(${dx}px, 0, 0)` } : undefined}>
                <div class="message-head">
                  <small class={m.outboxState === "stopped" ? "status-warn" : undefined}>
                    {m.role === "user" ? "You" : "CoByte"}
                    {deliveryLabel(m)}
                  </small>
                  {onQuote && m.text.trim() && (
                    <button
                      type="button"
                      class="quote-btn"
                      aria-label="Quote message"
                      onClick={() => onQuote(m)}
                    >
                      Quote
                    </button>
                  )}
                </div>
                {m.blocks?.length ? (
                  m.blocks.map((b) => <MarkdownBlock key={b.offset} block={b} />)
                ) : (
                  <p>{m.text}</p>
                )}
                {m.attachments
                  ?.filter((a) => a.mimeType.startsWith("image/"))
                  .map((a) => (
                    <AttachmentView
                      key={a.id}
                      attachment={a}
                      request={drive}
                      onInspectInModule={onInspectMedia}
                    />
                  ))}
                {m.attachments
                  ?.map((a) => ({ a, kind: classifyDocAttachment(a) }))
                  .filter(
                    (entry): entry is { a: Attachment; kind: "pdf" | "office" } =>
                      entry.kind !== null,
                  )
                  .map(({ a, kind }) => (
                    <button
                      type="button"
                      key={a.id}
                      class="doc-chip"
                      onClick={() => (kind === "pdf" ? onInspectPdf?.() : onInspectOffice?.())}
                    >
                      {kind === "pdf" ? "PDF" : "Office"} · {a.name ?? a.id}
                    </button>
                  ))}
              </article>
            </div>
          );
        })}
        <div style={{ height: total - offsets[end]! }} />
      </div>
      {!atEnd && (
        <button
          type="button"
          class="latest"
          onClick={() => {
            pinnedRef.current = true;
            setAtEnd(true);
            setUnreadCount(0);
            boxRef.current?.scrollTo({ top: boxRef.current.scrollHeight });
          }}
        >
          {unreadCount > 0 ? `↓ Latest (${unreadCount})` : "↓ Latest"}
        </button>
      )}
    </div>
  );
}
