import { memo } from "preact/compat";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import type { Block, Message, Action } from "./model";
import { AttachmentView } from "./AttachmentView";

const MarkdownBlock = memo(
  ({ block }: { block: Block }) =>
    block.kind === "code" ? (
      <pre>{block.text}</pre>
    ) : block.kind === "heading" ? (
      <h3>{block.text}</h3>
    ) : (
      <p>{block.text}</p>
    ),
  (prev, next) => prev.block.text === next.block.text && prev.block.kind === next.block.kind,
);
const estimate = 98;
export function Timeline({
  messages,
  older,
  drive,
}: {
  messages: Message[];
  older: (() => void) | null;
  drive: (action: Action) => void;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  const [heights, setHeights] = useState(new Map<string, number>());
  const pinnedRef = useRef(true);
  const anchorRef = useRef<{ id: string; offset: number } | null>(null);
  const [viewportHeight, setViewportHeight] = useState(560);
  const [scroll, setScroll] = useState(Number.MAX_SAFE_INTEGER);

  const [atEnd, setAtEnd] = useState(true);
  const offsets = [0];
  for (const m of messages)
    offsets.push(offsets[offsets.length - 1]! + (heights.get(m.id) ?? estimate));
  const total = offsets[messages.length]!;
  let low = 0,
    high = messages.length;
  const target = Math.min(scroll, Math.max(0, total - viewportHeight));
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (offsets[mid + 1]! < target) low = mid + 1;
    else high = mid;
  }
  const start = Math.max(0, low - 5),
    end = Math.min(messages.length, start + 32);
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
      el.scrollTo({ top: el.scrollHeight });
      setScroll(el.scrollTop);
    } else if (anchorRef.current) {
      const mark = anchorRef.current;
      const idx = messages.findIndex((m) => m.id === mark.id);
      if (idx >= 0) {
        const next = offsets[idx]! + mark.offset + (older ? 40 : 0);
        if (Math.abs(el.scrollTop - next) > 1) {
          el.scrollTo({ top: next });
          setScroll(next);
        }
      }
    }
  }, [messages, heights, older !== null]);
  return (
    <div class="timeline-wrap">
      <div
        class="timeline"
        ref={boxRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          const end = el.scrollHeight - el.clientHeight - el.scrollTop < 30;
          pinnedRef.current = end;
          setAtEnd(end);
          setScroll(el.scrollTop);
          const pos = el.scrollTop - (older ? 40 : 0);
          const idx = offsets.findIndex((value, i) => i > 0 && value > pos) - 1;
          anchorRef.current =
            !end && idx >= 0 ? { id: messages[idx]!.id, offset: pos - offsets[idx]! } : null;
        }}
      >
        {older && (
          <button class="history" onClick={older}>
            Earlier messages
          </button>
        )}
        <div style={{ height: offsets[start] }} />
        {messages.slice(start, end).map((m) => (
          <div class={"message " + (m.role === "user" ? "outgoing" : "")} key={m.id} data-id={m.id}>
            <article>
              <small>
                {m.role === "user" ? "You" : "CoByte"}
                {m.role === "user" && (m.pending ? " · 🕒" : " · ✓")}
              </small>
              {m.blocks?.length ? (
                m.blocks.map((b) => <MarkdownBlock key={b.offset} block={b} />)
              ) : (
                <p>{m.text}</p>
              )}
              {m.attachments
                ?.filter((a) => a.mimeType.startsWith("image/"))
                .map((a) => (
                  <AttachmentView key={a.id} attachment={a} request={drive} />
                ))}
            </article>
          </div>
        ))}
        <div style={{ height: total - offsets[end]! }} />
      </div>
      {!atEnd && (
        <button
          class="latest"
          onClick={() => {
            pinnedRef.current = true;
            boxRef.current?.scrollTo({ top: boxRef.current.scrollHeight });
          }}
        >
          ↓ Latest
        </button>
      )}
    </div>
  );
}
