/**
 * CoByte V2 Block 5 — Layer-1 top compact source shelf, two-layer refCount badge,
 * non-destructive vector Markup Canvas, and inline note editor.
 */
import type { ComposerContextKind } from "@cobyte/contracts";
import { useGT } from "gt-react";
import React, { memo, useEffect, useRef, useState, type DragEvent, type PointerEvent } from "react";

import {
  clearActiveV2ObjectDragPayload,
  encodeV2ObjectDragPayload,
  setActiveV2ObjectDragPayload,
  V2_OBJECT_DRAG_MIME,
  type V2ObjectDragPayload,
} from "~/lib/v2ComposerTwoLayerRefs";

export type V2ComposerSourceKind = "image" | "file" | "preview" | "diff" | "quote" | "thread";

/** Layer-1 source resource as rendered on the top compact shelf. */
export interface V2ComposerSource {
  readonly contextId: string;
  readonly kind: V2ComposerSourceKind;
  readonly inlineKind?: ComposerContextKind | undefined;
  readonly label: string;
  /** 38×38 thumb (image) or pill glyph (annotation kinds). */
  readonly thumbUrl?: string | undefined;
  /** High-res crop shown in the hover preview card. */
  readonly previewUrl?: string | undefined;
  /** `countInlineRefs(contextId)` — the `↳` badge lights at >= 1. */
  readonly refCount: number;
  readonly note?: string | undefined;
}

/** Non-destructive vector markup ops, normalized to `[0, 1]`. */
export type V2MarkupOp =
  | {
      readonly kind: "box" | "arrow" | "mosaic";
      readonly x1: number;
      readonly y1: number;
      readonly x2: number;
      readonly y2: number;
      readonly color?: string | undefined;
    }
  | {
      readonly kind: "text";
      readonly x: number;
      readonly y: number;
      readonly text: string;
      readonly color?: string | undefined;
    };

type V2MarkupDraft = {
  readonly kind: "box" | "arrow" | "mosaic";
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly color?: string | undefined;
};

export interface V2ComposerTopShelfProps {
  readonly sources: ReadonlyArray<V2ComposerSource>;
  /** Identifies the originating composer draft so cross-composer drops can copy the real record. */
  readonly sourceDraftKey?: string | undefined;
  readonly sourceThreadId?: string | undefined;
  readonly sourceEnvironmentId?: string | undefined;
  /** Deletes the Layer-1 source and atomically strips all linked Layer-2 inline links. */
  readonly onRemoveSource: (contextId: string) => void;
  /** Inserts a Layer-2 `cobyte-context://` inline node at the composer caret. */
  readonly onInsertAtCaret: (contextId: string) => void;
  readonly onEditNote?: ((contextId: string) => void) | undefined;
  readonly onSaveNote: (contextId: string, note: string) => void;
  readonly onSaveMarkup?:
    | ((contextId: string, dataUrl: string, ops: ReadonlyArray<V2MarkupOp>) => void)
    | undefined;
}

const SOURCE_GLYPH: Record<V2ComposerSourceKind, string> = {
  image: "🖼",
  file: "📄",
  preview: "🧭",
  diff: "±",
  quote: "❝",
  thread: "💬",
};

function defaultInlineKindForSourceKind(kind: V2ComposerSourceKind): ComposerContextKind {
  switch (kind) {
    case "image":
      return "image";
    case "file":
      return "file";
    case "preview":
      return "preview-annotation";
    case "diff":
    case "quote":
      return "review-comment";
    case "thread":
      return "thread";
  }
}

export const V2ComposerTopShelf = memo(function V2ComposerTopShelf({
  sources,
  sourceDraftKey,
  sourceThreadId,
  sourceEnvironmentId,
  onRemoveSource,
  onInsertAtCaret,
  onEditNote,
  onSaveNote,
  onSaveMarkup,
}: V2ComposerTopShelfProps) {
  const gt = useGT();
  const [noteFor, setNoteFor] = useState<string | null>(null);
  const [markupFor, setMarkupFor] = useState<V2ComposerSource | null>(null);

  const startStructuredDrag = (event: DragEvent, source: V2ComposerSource) => {
    const dataTransfer = event.dataTransfer;
    if (!dataTransfer) return;
    const dragPayload: V2ObjectDragPayload = {
      objectKind: "composer-source",
      contextId: source.contextId,
      inlineKind: source.inlineKind ?? defaultInlineKindForSourceKind(source.kind),
      label: source.label,
      ...(sourceDraftKey ? { sourceDraftKey } : {}),
      ...(sourceThreadId ? { sourceThreadId } : {}),
      ...(sourceEnvironmentId ? { sourceEnvironmentId } : {}),
    };
    setActiveV2ObjectDragPayload(dragPayload);
    dataTransfer.setData(V2_OBJECT_DRAG_MIME, encodeV2ObjectDragPayload(dragPayload));
    dataTransfer.effectAllowed = "copy";
  };

  const endStructuredDrag = () => {
    clearActiveV2ObjectDragPayload();
  };

  if (sources.length === 0) return null;
  const noteSource = noteFor !== null ? sources.find((s) => s.contextId === noteFor) : null;

  return (
    <>
      <div
        className="v2-source-shelf"
        data-v2-source-shelf="true"
        role="list"
        aria-label={gt("Attached sources")}
      >
        {sources.map((source) => {
          const isImage = source.kind === "image" && source.thumbUrl !== undefined;
          return (
            <div
              key={source.contextId}
              className="v2-source-item"
              role="listitem"
              data-kind={source.kind}
              data-context-id={source.contextId}
            >
              {isImage ? (
                <button
                  type="button"
                  className="v2-source-thumb"
                  draggable
                  onDragStart={(event) => startStructuredDrag(event, source)}
                  onDragEnd={endStructuredDrag}
                  onClick={() => setMarkupFor(source)}
                  aria-label={gt("Open markup canvas for {label}", { label: source.label })}
                >
                  <img src={source.thumbUrl} alt={source.label} />
                </button>
              ) : (
                <button
                  type="button"
                  className="v2-source-pill"
                  draggable
                  onDragStart={(event) => startStructuredDrag(event, source)}
                  onDragEnd={endStructuredDrag}
                  onClick={() => setNoteFor(source.contextId)}
                  aria-label={gt("Edit note for {label}", { label: source.label })}
                >
                  <span aria-hidden>{SOURCE_GLYPH[source.kind]}</span>
                  <span>{source.label}</span>
                </button>
              )}
              <span
                className="v2-source-ref-badge"
                data-count={source.refCount}
                aria-label={gt("{count} inline references", { count: source.refCount })}
              >
                ↳
              </span>
              <button
                type="button"
                className="v2-source-remove"
                onClick={(event) => {
                  event.stopPropagation();
                  onRemoveSource(source.contextId);
                }}
                aria-label={gt("Remove source and all its inline references")}
              >
                ×
              </button>

              <div className="v2-source-hover-card">
                {source.previewUrl ? (
                  <img className="v2-source-hover-card__preview" src={source.previewUrl} alt="" />
                ) : null}
                {source.note ? <p className="v2-source-hover-card__note">{source.note}</p> : null}
                <div className="v2-source-hover-card__actions">
                  <button type="button" onClick={() => onInsertAtCaret(source.contextId)}>
                    ↳ {gt("Insert at caret")}
                  </button>
                  <button
                    type="button"
                    onClick={() => (isImage ? setMarkupFor(source) : setNoteFor(source.contextId))}
                  >
                    ✎ {gt("Edit")}
                  </button>
                </div>
              </div>

              {noteFor === source.contextId && noteSource ? (
                <V2NoteEditor
                  initialNote={source.note ?? ""}
                  onCancel={() => setNoteFor(null)}
                  onSave={(note) => {
                    onSaveNote(source.contextId, note);
                    onEditNote?.(source.contextId);
                    setNoteFor(null);
                  }}
                />
              ) : null}
            </div>
          );
        })}
      </div>

      {markupFor ? (
        <V2MarkupCanvasModal
          source={markupFor}
          onClose={() => setMarkupFor(null)}
          onSave={(dataUrl, ops) => {
            onSaveMarkup?.(markupFor.contextId, dataUrl, ops);
            setMarkupFor(null);
          }}
        />
      ) : null}
    </>
  );
});

function V2NoteEditor({
  initialNote,
  onSave,
  onCancel,
}: {
  readonly initialNote: string;
  readonly onSave: (note: string) => void;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  const [value, setValue] = useState(initialNote);
  const ref = useRef<HTMLTextAreaElement>(null);
  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- focuses the inline note textarea on mount
  useEffect(() => {
    ref.current?.focus();
  }, []);
  return (
    <div className="v2-note-editor">
      <textarea
        ref={ref}
        value={value}
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.shiftKey) {
            event.preventDefault();
            onSave(value.trim());
          }
          if (event.key === "Escape") onCancel();
        }}
        aria-label={gt("Annotation note")}
      />
      <p className="v2-note-editor__hint">{gt("Enter saves · Esc cancels")}</p>
    </div>
  );
}

type MarkupTool = "select" | "box" | "arrow" | "text" | "mosaic";

const SWATCHES = ["#2563eb", "#f7a23b", "#f45b5b", "#16a34a", "#161b26"] as const;

function V2MarkupCanvasModal({
  source,
  onSave,
  onClose,
}: {
  readonly source: V2ComposerSource;
  readonly onSave: (dataUrl: string, ops: ReadonlyArray<V2MarkupOp>) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const [tool, setTool] = useState<MarkupTool>("box");
  const [color, setColor] = useState<string>(SWATCHES[0]);
  const [ops, setOps] = useState<ReadonlyArray<V2MarkupOp>>([]);
  const [draft, setDraft] = useState<V2MarkupDraft | null>(null);
  const [textPos, setTextPos] = useState<{ readonly x: number; readonly y: number } | null>(null);
  const [textValue, setTextValue] = useState("");
  const canvasRef = useRef<HTMLDivElement>(null);
  const drawingRef = useRef(false);

  const toNorm = (event: PointerEvent) => {
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0 || rect.height === 0) return { x: 0, y: 0 };
    return {
      x: Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)),
      y: Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height)),
    };
  };

  const onPointerDown = (event: PointerEvent) => {
    if (tool === "select") return;
    const p = toNorm(event);
    drawingRef.current = true;
    if (tool === "text") {
      setTextPos(p);
      setTextValue("");
      return;
    }
    setDraft({ kind: tool, x1: p.x, y1: p.y, x2: p.x, y2: p.y, color });
    event.currentTarget?.setPointerCapture(event.pointerId);
  };

  const onPointerMove = (event: PointerEvent) => {
    if (!drawingRef.current || !draft) return;
    const p = toNorm(event);
    setDraft({ ...draft, x2: p.x, y2: p.y });
  };

  const onPointerUp = () => {
    if (!drawingRef.current) return;
    drawingRef.current = false;
    if (draft && Math.abs(draft.x2 - draft.x1) + Math.abs(draft.y2 - draft.y1) > 0.005) {
      setOps((prev) => [...prev, draft]);
    }
    setDraft(null);
  };

  const commitText = () => {
    if (textPos && textValue.trim() !== "") {
      setOps((prev) => [
        ...prev,
        { kind: "text", x: textPos.x, y: textPos.y, text: textValue.trim(), color },
      ]);
    }
    setTextPos(null);
    setTextValue("");
  };

  const undo = () => setOps((prev) => prev.slice(0, -1));

  const save = async () => {
    const url = source.previewUrl ?? source.thumbUrl;
    if (!url) {
      onSave("", ops);
      return;
    }
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = reject;
      img.crossOrigin = "anonymous";
      img.src = url;
    });
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      onSave(url, ops);
      return;
    }
    ctx.drawImage(image, 0, 0);
    for (const op of ops) {
      if (op.kind === "text") {
        ctx.font = `${Math.round(canvas.height * 0.03)}px sans-serif`;
        ctx.fillStyle = op.color ?? "#2563eb";
        ctx.fillText(op.text, op.x * canvas.width, op.y * canvas.height);
      } else if (op.kind === "mosaic") {
        ctx.fillStyle = "rgba(22, 27, 38, 0.78)";
        ctx.fillRect(
          Math.min(op.x1, op.x2) * canvas.width,
          Math.min(op.y1, op.y2) * canvas.height,
          Math.abs(op.x2 - op.x1) * canvas.width,
          Math.abs(op.y2 - op.y1) * canvas.height,
        );
      } else {
        ctx.strokeStyle = op.color ?? "#2563eb";
        ctx.lineWidth = Math.max(2, canvas.height * 0.004);
        const x1 = op.x1 * canvas.width;
        const y1 = op.y1 * canvas.height;
        const x2 = op.x2 * canvas.width;
        const y2 = op.y2 * canvas.height;
        if (op.kind === "box") {
          ctx.strokeRect(Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1));
        } else {
          ctx.beginPath();
          ctx.moveTo(x1, y1);
          ctx.lineTo(x2, y2);
          ctx.stroke();
          const angle = Math.atan2(y2 - y1, x2 - x1);
          const head = Math.max(8, canvas.height * 0.016);
          ctx.beginPath();
          ctx.moveTo(x2, y2);
          ctx.lineTo(x2 - head * Math.cos(angle - 0.5), y2 - head * Math.sin(angle - 0.5));
          ctx.moveTo(x2, y2);
          ctx.lineTo(x2 - head * Math.cos(angle + 0.5), y2 - head * Math.sin(angle + 0.5));
          ctx.stroke();
        }
      }
    }
    onSave(canvas.toDataURL("image/png"), ops);
  };

  const renderOp = (op: V2MarkupOp, key: number) => {
    const stroke = {
      stroke: op.color ?? "var(--accent)",
      strokeWidth: 1,
      fill: "none",
      vectorEffect: "non-scaling-stroke" as const,
    };
    if (op.kind === "box") {
      return (
        <rect
          key={key}
          x={Math.min(op.x1, op.x2) * 100}
          y={Math.min(op.y1, op.y2) * 100}
          width={Math.abs(op.x2 - op.x1) * 100}
          height={Math.abs(op.y2 - op.y1) * 100}
          {...stroke}
        />
      );
    }
    if (op.kind === "arrow") {
      const angle = Math.atan2((op.y2 - op.y1) * 100, (op.x2 - op.x1) * 100);
      const head = 4;
      return (
        <g key={key}>
          <line x1={op.x1 * 100} y1={op.y1 * 100} x2={op.x2 * 100} y2={op.y2 * 100} {...stroke} />
          <path
            d={`M ${op.x2 * 100} ${op.y2 * 100} L ${op.x2 * 100 - head * Math.cos(angle - 0.5)} ${
              op.y2 * 100 - head * Math.sin(angle - 0.5)
            } M ${op.x2 * 100} ${op.y2 * 100} L ${op.x2 * 100 - head * Math.cos(angle + 0.5)} ${
              op.y2 * 100 - head * Math.sin(angle + 0.5)
            }`}
            {...stroke}
          />
        </g>
      );
    }
    if (op.kind === "mosaic") {
      return (
        <rect
          key={key}
          x={Math.min(op.x1, op.x2) * 100}
          y={Math.min(op.y1, op.y2) * 100}
          width={Math.abs(op.x2 - op.x1) * 100}
          height={Math.abs(op.y2 - op.y1) * 100}
          fill="var(--ink)"
          fillOpacity={0.78}
          stroke="none"
        />
      );
    }
    if (op.kind === "text") {
      return (
        <text
          key={key}
          x={op.x * 100}
          y={op.y * 100}
          fill={op.color ?? "var(--accent)"}
          fontSize={3.2}
          fontFamily="sans-serif"
        >
          {op.text}
        </text>
      );
    }
    return null;
  };

  const visibleOps = draft ? [...ops, draft] : ops;

  return (
    <div className="v2-markup-modal" role="dialog" aria-label={gt("Markup canvas")}>
      <div className="v2-markup-modal__card">
        <div className="v2-markup-modal__tools">
          {(["select", "box", "arrow", "text", "mosaic"] as const).map((t) => (
            <button
              key={t}
              type="button"
              className="v2-markup-modal__tool"
              data-active={tool === t}
              onClick={() => setTool(t)}
              aria-label={gt("{tool} tool", { tool: t })}
            >
              {t === "select"
                ? "⇱"
                : t === "box"
                  ? "▭"
                  : t === "arrow"
                    ? "→"
                    : t === "text"
                      ? "T"
                      : "▦"}
            </button>
          ))}
          <span style={{ width: 8 }} aria-hidden />
          {SWATCHES.map((swatch) => (
            <button
              key={swatch}
              type="button"
              className="v2-markup-modal__swatch"
              data-active={color === swatch}
              style={{ background: swatch }}
              onClick={() => setColor(swatch)}
              aria-label={gt("Color {swatch}", { swatch })}
            />
          ))}
          <button
            type="button"
            className="v2-markup-modal__tool"
            onClick={undo}
            disabled={ops.length === 0}
            aria-label={gt("Undo last mark")}
          >
            ↶
          </button>
        </div>
        <div className="v2-markup-canvas" ref={canvasRef}>
          {(source.previewUrl ?? source.thumbUrl) ? (
            <img src={source.previewUrl ?? source.thumbUrl} alt={source.label} />
          ) : null}
          <svg
            viewBox="0 0 100 100"
            preserveAspectRatio="none"
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            style={{ cursor: tool === "select" ? "default" : "crosshair" }}
          >
            {visibleOps.map(renderOp)}
          </svg>
          {textPos ? (
            <input
              className="v2-markup-text-edit"
              style={{ left: `${textPos.x * 100}%`, top: `${textPos.y * 100}%` }}
              value={textValue}
              autoFocus
              onChange={(event) => setTextValue(event.target.value)}
              onBlur={commitText}
              onKeyDown={(event) => {
                if (event.key === "Enter") commitText();
                if (event.key === "Escape") {
                  setTextPos(null);
                  setTextValue("");
                }
              }}
              aria-label={gt("Markup text")}
            />
          ) : null}
        </div>
        <div className="v2-markup-modal__footer">
          <span className="spacer" />
          <button type="button" className="secondary" onClick={onClose}>
            {gt("Cancel")}
          </button>
          <button type="button" onClick={() => void save()}>
            {gt("Save markup")}
          </button>
        </div>
      </div>
    </div>
  );
}
