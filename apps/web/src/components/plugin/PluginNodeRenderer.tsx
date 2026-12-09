import type { CSSProperties, ReactNode } from "react";
import { useSyncExternalStore } from "react";
import type {
  CardKpiItem,
  JsonNode,
  SemanticSize,
  SemanticTone,
} from "@cobyte/plugin-ui-renderer/protocol";

import type { StreamLogHost, StreamLogSnapshot } from "./StreamLogHost";

export interface PluginActionEvent {
  readonly action: string;
  readonly ns?: string | undefined;
  readonly value?: string | number | boolean | undefined;
}

export interface PluginNodeRendererProps {
  readonly node: JsonNode;
  readonly translate?: ((key: string, args?: ReadonlyArray<unknown>) => string) | undefined;
  readonly onAction?: ((event: PluginActionEvent) => void) | undefined;
  readonly resolveStreamHost?: ((sinkId: string) => StreamLogHost | undefined) | undefined;
  readonly renderTerminal?: ((threadId: string, openOnMount: boolean) => ReactNode) | undefined;
}

const GAP_CLASSES: Readonly<Record<SemanticSize, string>> = {
  sm: "gap-1.5",
  md: "gap-3",
  lg: "gap-5",
};

const JUSTIFY_CLASSES = {
  start: "justify-start",
  between: "justify-between",
  center: "justify-center",
} as const;

const TEXT_SIZE_CLASSES: Readonly<Record<SemanticSize, string>> = {
  sm: "text-xs",
  md: "text-sm",
  lg: "text-base font-medium",
};

const TEXT_TONE_STYLES: Readonly<Record<SemanticTone, CSSProperties>> = {
  neutral: { color: "var(--ink, var(--foreground))" },
  info: { color: "var(--think, var(--info))" },
  success: { color: "var(--ok, var(--success))" },
  warning: { color: "var(--warn, var(--warning))" },
  error: { color: "var(--danger, var(--error))" },
};

const BADGE_TONE_STYLES: Readonly<Record<SemanticTone, CSSProperties>> = {
  neutral: {
    backgroundColor: "var(--tab-strip-bg, var(--muted))",
    color: "var(--ink-2, var(--muted-foreground))",
    boxShadow: "var(--aux-line)",
  },
  info: {
    backgroundColor:
      "var(--accent-soft, color-mix(in srgb, var(--think, var(--info)) 14%, transparent))",
    color: "var(--think, var(--info))",
  },
  success: {
    backgroundColor: "color-mix(in srgb, var(--ok, var(--success)) 14%, transparent)",
    color: "var(--ok, var(--success))",
  },
  warning: {
    backgroundColor: "color-mix(in srgb, var(--warn, var(--warning)) 15%, transparent)",
    color: "var(--warn, var(--warning))",
  },
  error: {
    backgroundColor: "color-mix(in srgb, var(--danger, var(--error)) 15%, transparent)",
    color: "var(--danger, var(--error))",
  },
};

const PROGRESS_TONE_COLORS: Readonly<Record<SemanticTone, string>> = {
  neutral: "var(--ink-2, var(--foreground))",
  info: "var(--think, var(--info))",
  success: "var(--ok, var(--success))",
  warning: "var(--warn, var(--warning))",
  error: "var(--danger, var(--error))",
};

const CARD_SURFACE_STYLE: CSSProperties = {
  backgroundColor: "var(--v2-pg-bg, var(--card))",
  color: "var(--ink, var(--card-foreground))",
  boxShadow: "var(--aux-line)",
  borderRadius: "12px",
};

const CARD_TITLE_STYLE: CSSProperties = {
  color: "var(--ink, var(--card-foreground))",
};

const KPI_CELL_STYLE: CSSProperties = {
  backgroundColor: "var(--code-bg, var(--muted))",
  boxShadow: "var(--aux-line)",
  borderRadius: "9px",
};

const INK_PRIMARY_STYLE: CSSProperties = {
  color: "var(--ink, var(--foreground))",
};

const INK_SECONDARY_STYLE: CSSProperties = {
  color: "var(--ink-2, var(--muted-foreground))",
};

const INK_TERTIARY_STYLE: CSSProperties = {
  color: "var(--ink-3, var(--muted-foreground))",
};

const PROGRESS_TRACK_STYLE: CSSProperties = {
  backgroundColor: "var(--tab-strip-bg, var(--muted))",
};

const TAB_STRIP_STYLE: CSSProperties = {
  backgroundColor: "var(--tab-strip-bg, var(--muted))",
  boxShadow: "var(--aux-line)",
  borderRadius: "9px",
};

const TAB_ACTIVE_STYLE: CSSProperties = {
  backgroundColor: "var(--pill-on, var(--background))",
  color: "var(--pill-on-ink, var(--foreground))",
  boxShadow: "var(--pill-on-glow)",
  borderRadius: "7px",
};

const TAB_INACTIVE_STYLE: CSSProperties = {
  color: "var(--tab-off, var(--muted-foreground))",
  borderRadius: "7px",
};

const BUTTON_SURFACE_STYLE: CSSProperties = {
  backgroundColor: "var(--pill-glass, var(--secondary))",
  color: "var(--ink, var(--secondary-foreground))",
  boxShadow: "var(--aux-line)",
  borderRadius: "8px",
};

const TOGGLE_INPUT_STYLE: CSSProperties = {
  accentColor: "var(--accent, var(--primary))",
};

const SELECT_SURFACE_STYLE: CSSProperties = {
  backgroundColor: "var(--code-bg, var(--background))",
  color: "var(--ink, var(--foreground))",
  boxShadow: "var(--aux-line)",
  borderRadius: "8px",
};

const CODE_SURFACE_STYLE: CSSProperties = {
  backgroundColor: "var(--code-bg, var(--muted))",
  color: "var(--ink, var(--foreground))",
  boxShadow: "var(--aux-line)",
  borderRadius: "9px",
};

const STREAM_SENTINEL_STYLE: CSSProperties = {
  backgroundColor: "color-mix(in srgb, var(--warn, var(--warning)) 15%, transparent)",
  color: "var(--warn, var(--warning))",
  borderRadius: "6px",
};

const KPI_GRID_CLASSES = {
  1: "grid-cols-1",
  2: "grid-cols-1 sm:grid-cols-2",
  4: "grid-cols-1 sm:grid-cols-2 lg:grid-cols-4",
} as const;

const EMPTY_SUBSCRIBE = () => () => {};

function defaultTranslate(key: string, args?: ReadonlyArray<unknown>): string {
  if (!args || args.length === 0) return key;
  return args.reduce<string>((acc, val, idx) => acc.replaceAll(`{${idx}}`, String(val)), key);
}

function StreamLogPrimitive({
  sinkId,
  host,
  translate,
}: {
  readonly sinkId: string;
  readonly host: StreamLogHost | undefined;
  readonly translate: (key: string, args?: ReadonlyArray<unknown>) => string;
}) {
  const emptySnapshot: StreamLogSnapshot = {
    sinkId,
    items: [],
    droppedOldest: 0,
    lastSeq: 0,
  };
  const snapshot = useSyncExternalStore(
    host ? host.subscribe : EMPTY_SUBSCRIBE,
    host ? host.getSnapshot : () => emptySnapshot,
    host ? host.getSnapshot : () => emptySnapshot,
  );

  return (
    <div
      data-plugin-primitive="StreamLog"
      data-sink-id={sinkId}
      style={CODE_SURFACE_STYLE}
      className="flex max-h-64 flex-col gap-1 overflow-auto p-2 font-mono text-xs"
    >
      {snapshot.droppedOldest > 0 ? (
        <div
          data-plugin-stream-sentinel="dropped"
          style={STREAM_SENTINEL_STYLE}
          className="px-2 py-0.5"
        >
          {translate("… {0} earlier entries truncated (ring capacity 4096)", [
            snapshot.droppedOldest,
          ])}
        </div>
      ) : null}
      {snapshot.items.map((entry) => (
        <div key={entry.id} className="whitespace-pre-wrap break-all">
          {entry.text ?? JSON.stringify(entry.record ?? {})}
        </div>
      ))}
    </div>
  );
}

function CardKpiGrid({
  items,
  columns,
  t,
}: {
  readonly items: ReadonlyArray<CardKpiItem>;
  readonly columns: 1 | 2 | 4;
  readonly t: (key: string, args?: ReadonlyArray<unknown>) => string;
}) {
  return (
    <div data-plugin-card-kpi="true" className={`grid gap-2.5 ${KPI_GRID_CLASSES[columns]}`}>
      {items.map((item) => {
        const tone = item.tone ?? "neutral";
        const pct =
          item.progressPct !== undefined ? Math.max(0, Math.min(100, item.progressPct)) : undefined;
        return (
          <div
            key={`${item.labelI18n}:${item.detailI18n ?? ""}`}
            data-plugin-kpi-item="true"
            style={KPI_CELL_STYLE}
            className="flex flex-col gap-1.5 p-2.5"
          >
            <span style={INK_SECONDARY_STYLE} className="text-xs">
              {t(item.labelI18n)}
            </span>
            {item.value !== undefined ? (
              <span style={TEXT_TONE_STYLES[tone]} className="text-lg font-semibold tabular-nums">
                {String(item.value)}
              </span>
            ) : null}
            {pct !== undefined ? (
              <div
                role="progressbar"
                aria-valuenow={pct}
                aria-valuemin={0}
                aria-valuemax={100}
                style={PROGRESS_TRACK_STYLE}
                className="h-1.5 w-full overflow-hidden rounded-full"
              >
                <div
                  className="h-full rounded-full transition-all"
                  style={{ width: `${pct}%`, backgroundColor: PROGRESS_TONE_COLORS[tone] }}
                />
              </div>
            ) : null}
            {item.detailI18n ? (
              <span style={INK_TERTIARY_STYLE} className="text-xs">
                {t(item.detailI18n)}
              </span>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function childNodeKey(child: JsonNode): string {
  if (child.k) return child.k;
  const discriminator =
    child.p.i18n ??
    child.p.labelI18n ??
    child.p.titleI18n ??
    child.p.sinkId ??
    child.p.terminalThreadId ??
    (child.p.on ? `${child.p.on.ns ?? ""}:${child.p.on.action}` : "");
  return `${child.t}:${discriminator}`;
}

/**
 * Host-owned declarative UI renderer for CoByte plugins (ADR-09).
 * Closed 12-branch switch with static V2 optical material tokens and zero className passthrough.
 */
export function PluginNodeRenderer({
  node,
  translate = defaultTranslate,
  onAction,
  resolveStreamHost,
  renderTerminal,
}: PluginNodeRendererProps): ReactNode {
  const renderChildren = () =>
    node.c?.map((child) => (
      <PluginNodeRenderer
        key={childNodeKey(child)}
        node={child}
        translate={translate}
        onAction={onAction}
        resolveStreamHost={resolveStreamHost}
        renderTerminal={renderTerminal}
      />
    ));

  switch (node.t) {
    case "Stack": {
      const gap = GAP_CLASSES[node.p.gap ?? "md"];
      return (
        <div data-plugin-primitive="Stack" className={`flex flex-col ${gap}`}>
          {renderChildren()}
        </div>
      );
    }

    case "Row": {
      const gap = GAP_CLASSES[node.p.gap ?? "sm"];
      const justify = JUSTIFY_CLASSES[node.p.justify ?? "start"];
      return (
        <div data-plugin-primitive="Row" className={`flex flex-row items-center ${gap} ${justify}`}>
          {renderChildren()}
        </div>
      );
    }

    case "Card": {
      const cols = node.p.kpiColumns ?? 2;
      return (
        <section
          data-plugin-primitive="Card"
          style={CARD_SURFACE_STYLE}
          className="flex flex-col gap-3 p-3"
        >
          {node.p.titleI18n ? (
            <h3 style={CARD_TITLE_STYLE} className="text-sm font-semibold tracking-tight">
              {translate(node.p.titleI18n, node.p.i18nArgs)}
            </h3>
          ) : null}
          {node.p.kpi && node.p.kpi.length > 0 ? (
            <CardKpiGrid items={node.p.kpi} columns={cols} t={translate} />
          ) : null}
          {renderChildren()}
        </section>
      );
    }

    case "Text": {
      const size = TEXT_SIZE_CLASSES[node.p.size ?? "md"];
      const toneStyle = TEXT_TONE_STYLES[node.p.tone ?? "neutral"];
      const label = node.p.i18n ? translate(node.p.i18n, node.p.i18nArgs) : "";
      return (
        <span data-plugin-primitive="Text" style={toneStyle} className={size}>
          {label}
        </span>
      );
    }

    case "Badge": {
      const toneStyle = BADGE_TONE_STYLES[node.p.tone ?? "neutral"];
      const label = node.p.i18n ? translate(node.p.i18n, node.p.i18nArgs) : "";
      return (
        <span
          data-plugin-primitive="Badge"
          style={toneStyle}
          className="inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium"
        >
          {label}
        </span>
      );
    }

    case "Tabs": {
      const activeValue = typeof node.p.value === "string" ? node.p.value : "";
      const options = node.p.options ?? [];
      return (
        <div data-plugin-primitive="Tabs" className="flex flex-col gap-2">
          <div role="tablist" style={TAB_STRIP_STYLE} className="inline-flex gap-1 p-0.5">
            {options.map((opt) => {
              const selected = opt.value === activeValue;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  onClick={() =>
                    node.p.on &&
                    onAction?.({ action: node.p.on.action, ns: node.p.on.ns, value: opt.value })
                  }
                  style={selected ? TAB_ACTIVE_STYLE : TAB_INACTIVE_STYLE}
                  className="px-2.5 py-1 text-xs font-medium transition-colors hover:opacity-90"
                >
                  {translate(opt.labelI18n)}
                </button>
              );
            })}
          </div>
          {renderChildren()}
        </div>
      );
    }

    case "Button": {
      const label = node.p.labelI18n
        ? translate(node.p.labelI18n, node.p.i18nArgs)
        : node.p.i18n
          ? translate(node.p.i18n, node.p.i18nArgs)
          : "";
      return (
        <button
          type="button"
          data-plugin-primitive="Button"
          onClick={() => node.p.on && onAction?.({ action: node.p.on.action, ns: node.p.on.ns })}
          style={BUTTON_SURFACE_STYLE}
          className="inline-flex items-center justify-center px-3 py-1.5 text-xs font-medium transition-opacity hover:opacity-85"
        >
          {label}
        </button>
      );
    }

    case "Toggle": {
      const checked = Boolean(node.p.value);
      const label = node.p.labelI18n ? translate(node.p.labelI18n, node.p.i18nArgs) : "";
      return (
        <label
          data-plugin-primitive="Toggle"
          style={INK_PRIMARY_STYLE}
          className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium"
        >
          <input
            type="checkbox"
            checked={checked}
            onChange={(e) =>
              node.p.on &&
              onAction?.({
                action: node.p.on.action,
                ns: node.p.on.ns,
                value: e.target.checked,
              })
            }
            style={TOGGLE_INPUT_STYLE}
            className="h-4 w-4 rounded-sm"
          />
          <span>{label}</span>
        </label>
      );
    }

    case "Select": {
      const value = typeof node.p.value === "string" ? node.p.value : "";
      const options = node.p.options ?? [];
      return (
        <select
          data-plugin-primitive="Select"
          value={value}
          onChange={(e) =>
            node.p.on &&
            onAction?.({
              action: node.p.on.action,
              ns: node.p.on.ns,
              value: e.target.value,
            })
          }
          style={SELECT_SURFACE_STYLE}
          className="px-2.5 py-1 text-xs focus:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
        >
          {options.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {translate(opt.labelI18n)}
            </option>
          ))}
        </select>
      );
    }

    case "Progress": {
      const pct = Math.max(0, Math.min(100, Number(node.p.value ?? 0)));
      const toneColor = PROGRESS_TONE_COLORS[node.p.tone ?? "info"];
      return (
        <div
          data-plugin-primitive="Progress"
          role="progressbar"
          aria-valuenow={pct}
          aria-valuemin={0}
          aria-valuemax={100}
          style={PROGRESS_TRACK_STYLE}
          className="h-2 w-full overflow-hidden rounded-full"
        >
          <div
            className="h-full rounded-full transition-all"
            style={{ width: `${pct}%`, backgroundColor: toneColor }}
          />
        </div>
      );
    }

    case "StreamLog": {
      const sinkId = node.p.sinkId ?? "default";
      return (
        <StreamLogPrimitive
          sinkId={sinkId}
          host={resolveStreamHost?.(sinkId)}
          translate={translate}
        />
      );
    }

    case "TerminalView": {
      const threadId = node.p.terminalThreadId ?? "";
      const openOnMount = node.p.openOnMount ?? false;
      return (
        <div
          data-plugin-primitive="TerminalView"
          data-terminal-thread-id={threadId}
          style={CODE_SURFACE_STYLE}
          className="overflow-hidden"
        >
          {renderTerminal ? (
            renderTerminal(threadId, openOnMount)
          ) : (
            <div style={INK_SECONDARY_STYLE} className="p-2 font-mono text-xs">
              {translate("TerminalView({0})", [threadId])}
            </div>
          )}
        </div>
      );
    }
  }
}
