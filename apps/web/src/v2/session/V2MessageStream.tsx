import { T, useGT } from "gt-react";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  FileCode2Icon,
  GitBranchIcon,
  PencilIcon,
  PlayIcon,
  Undo2Icon,
} from "lucide-react";
import { useState } from "react";

import type { V2ShowcaseMessageItem } from "../data/showcaseData";

export interface V2MessageStreamProps {
  readonly items: ReadonlyArray<V2ShowcaseMessageItem>;
  readonly isDraft: boolean;
  readonly onPopulateComposer: (text: string) => void;
}

export function V2MessageStream({ items, isDraft, onPopulateComposer }: V2MessageStreamProps) {
  const gt = useGT();

  if (isDraft && items.length === 0) {
    return (
      <div className="v2-stream v2-scroll" data-v2-message-stream="true">
        {/* Block 3: 100% quiet pure paper center (zero logo walls, zero onboarding cards) */}
      </div>
    );
  }

  return (
    <div className="v2-stream v2-scroll" data-v2-message-stream="true">
      <div className="v2-lane">
        {items.map((item) => {
          switch (item.kind) {
            case "user":
              return (
                <UserPromptBlock
                  key={item.id}
                  text={item.text ?? ""}
                  onEdit={() => onPopulateComposer(item.text ?? "")}
                />
              );
            case "work-summary":
              return (
                <WorkSummaryBlock
                  key={item.id}
                  itemId={item.id}
                  summary={item.summary ?? ""}
                  steps={item.steps ?? []}
                />
              );
            case "edit-file":
              return (
                <EditFileRow
                  key={item.id}
                  filePath={item.filePath ?? ""}
                  added={item.added ?? 0}
                  removed={item.removed ?? 0}
                  diffPreview={item.diffPreview}
                />
              );
            case "assistant":
              return <AssistantProseBlock key={item.id} itemId={item.id} text={item.text ?? ""} />;
            case "code":
              return (
                <CodeBlock key={item.id} text={item.text ?? ""} runnable={item.runnable === true} />
              );
            case "subagent":
              return (
                <div key={item.id} className="v2-subagent-row">
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                    <span className="v2-dot" data-status="running" />
                    <GitBranchIcon size={12} strokeWidth={1.65} />
                    <span style={{ color: "var(--v2-ink)" }}>{item.subagentTitle}</span>
                    {item.subagentElapsed ? (
                      <span style={{ color: "var(--v2-ink-3)", fontSize: 11 }}>
                        ({item.subagentElapsed})
                      </span>
                    ) : null}
                  </span>
                  <span style={{ display: "inline-flex", gap: 4 }}>
                    <button type="button" className="v2-pill-btn">
                      <T>Open</T>
                    </button>
                  </span>
                </div>
              );
            case "plan":
              return (
                <PlanCard
                  key={item.id}
                  itemId={item.id}
                  title={item.planTitle ?? gt("Proposed plan")}
                  steps={item.planSteps ?? []}
                />
              );
          }
        })}
      </div>
    </div>
  );
}

function UserPromptBlock({ text, onEdit }: { readonly text: string; readonly onEdit: () => void }) {
  const gt = useGT();
  const canFold = text.split(/\r?\n/).length > 8;
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    });
  };

  return (
    <div className="v2-ask-wrap">
      <div className="v2-ask-block" data-folded={canFold && !expanded ? "true" : undefined}>
        {text}
        <div className="v2-ask-hover-pill">
          <button type="button" className="v2-ask-action" aria-label={gt("Edit")} onClick={onEdit}>
            <PencilIcon size={11.5} strokeWidth={1.65} />
          </button>
          <button type="button" className="v2-ask-action" aria-label={gt("Revert")}>
            <Undo2Icon size={11.5} strokeWidth={1.65} />
          </button>
          <button
            type="button"
            className="v2-ask-action"
            aria-label={gt("Copy")}
            onClick={handleCopy}
          >
            {copied ? (
              <CheckIcon size={11.5} strokeWidth={1.8} />
            ) : (
              <CopyIcon size={11.5} strokeWidth={1.65} />
            )}
          </button>
        </div>
      </div>

      {canFold ? (
        <button type="button" className="v2-fold-toggle" onClick={() => setExpanded((cur) => !cur)}>
          {expanded ? <T>Show less</T> : <T>Show more</T>}
        </button>
      ) : null}
    </div>
  );
}

function WorkSummaryBlock({
  itemId,
  summary,
  steps,
}: {
  readonly itemId: string;
  readonly summary: string;
  readonly steps: ReadonlyArray<string>;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="v2-work-summary">
      <button
        type="button"
        className="v2-work-trigger"
        aria-expanded={open}
        onClick={() => setOpen((cur) => !cur)}
      >
        {open ? (
          <ChevronDownIcon size={12} strokeWidth={1.65} />
        ) : (
          <ChevronRightIcon size={12} strokeWidth={1.65} />
        )}
        <CheckIcon size={11.5} strokeWidth={1.8} style={{ color: "var(--v2-ok)" }} />
        <span>{summary}</span>
      </button>
      {open && steps.length > 0 ? (
        <div className="v2-work-steps">
          {steps.map((step) => (
            <div key={`${itemId}-${step}`}>{step}</div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function splitDisplayFilePath(rawPath: string): {
  readonly normalized: string;
  readonly fileName: string;
  readonly dirTail: string;
} {
  const normalized = rawPath.replace(/\\/g, "/").replace(/^\/([A-Za-z]:\/)/, "$1");
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0) {
    return { normalized, fileName: rawPath, dirTail: "" };
  }
  const fileName = segments[segments.length - 1] ?? rawPath;
  const dirSegments = segments.slice(Math.max(0, segments.length - 3), -1);
  const dirTail = dirSegments.length > 0 ? `${dirSegments.join("/")}/` : "";
  return { normalized, fileName, dirTail };
}

function EditFileRow({
  filePath,
  added,
  removed,
  diffPreview,
}: {
  readonly filePath: string;
  readonly added: number;
  readonly removed: number;
  readonly diffPreview: string | undefined;
}) {
  const { normalized, fileName, dirTail } = splitDisplayFilePath(filePath);
  const hasStats = added > 0 || removed > 0;
  const showHoverCard = Boolean(diffPreview) || normalized !== fileName;

  return (
    <div className="v2-edit-row-wrap">
      <button type="button" className="v2-edit-row">
        <FileCode2Icon
          size={12.5}
          strokeWidth={1.65}
          style={{ color: "var(--v2-ink-3)", flexShrink: 0 }}
        />
        <span className="v2-edit-badge">
          <T>Edit</T>
        </span>
        <span className="v2-edit-path">
          <span className="v2-edit-name">{fileName}</span>
          {dirTail ? <span className="v2-edit-dir">{dirTail}</span> : null}
        </span>
        {hasStats ? (
          <span className="v2-edit-stats">
            {added > 0 ? <span className="v2-diff-add">+{added}</span> : null}
            {removed > 0 ? <span className="v2-diff-del">-{removed}</span> : null}
          </span>
        ) : null}
      </button>
      {showHoverCard ? (
        <div className="v2-diff-hover-card">
          <div className="v2-diff-hover-path">{normalized}</div>
          {diffPreview ? <div>{diffPreview}</div> : null}
        </div>
      ) : null}
    </div>
  );
}

function AssistantProseBlock({ itemId, text }: { readonly itemId: string; readonly text: string }) {
  const seenParagraphs = new Map<string, number>();
  const paragraphs = text.split(/\n{2,}/).map((paragraph) => {
    const count = (seenParagraphs.get(paragraph) ?? 0) + 1;
    seenParagraphs.set(paragraph, count);
    return { key: `${itemId}-p-${count}-${paragraph.slice(0, 24)}`, paragraph };
  });
  return (
    <div className="v2-ai-prose">
      {paragraphs.map(({ key, paragraph }) => (
        <p key={key} style={{ margin: 0 }}>
          {renderInlineFormatting(key, paragraph)}
        </p>
      ))}
    </div>
  );
}

function renderInlineFormatting(prefix: string, text: string) {
  const seenTokens = new Map<string, number>();
  return text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g).map((token) => {
    const count = (seenTokens.get(token) ?? 0) + 1;
    seenTokens.set(token, count);
    const key = `${prefix}-t-${count}-${token.slice(0, 12)}`;
    if (token.startsWith("`") && token.endsWith("`") && token.length > 2) {
      return <code key={key}>{token.slice(1, -1)}</code>;
    }
    if (token.startsWith("**") && token.endsWith("**") && token.length > 4) {
      return <strong key={key}>{token.slice(2, -2)}</strong>;
    }
    return <span key={key}>{token}</span>;
  });
}

function CodeBlock({ text, runnable }: { readonly text: string; readonly runnable: boolean }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="v2-code-block">
      <div className="v2-code-actions">
        <button
          type="button"
          className="v2-code-chip"
          onClick={() => {
            void navigator.clipboard?.writeText(text).then(() => {
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1200);
            });
          }}
        >
          {copied ? (
            <CheckIcon size={11} strokeWidth={1.7} />
          ) : (
            <CopyIcon size={11} strokeWidth={1.7} />
          )}
          <span>{copied ? <T>Copied</T> : <T>Copy</T>}</span>
        </button>
        {runnable ? (
          <button type="button" className="v2-code-chip">
            <PlayIcon size={10.5} strokeWidth={1.7} />
            <span>
              <T>Run</T>
            </span>
          </button>
        ) : null}
      </div>
      {text}
    </div>
  );
}

function PlanCard({
  itemId,
  title,
  steps,
}: {
  readonly itemId: string;
  readonly title: string;
  readonly steps: ReadonlyArray<string>;
}) {
  const [expanded, setExpanded] = useState(true);
  const [approved, setApproved] = useState(false);
  return (
    <div className="v2-plan-card" data-v2-plan-card="true">
      <div
        style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}
      >
        <button
          type="button"
          className="v2-plan-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((cur) => !cur)}
        >
          {expanded ? (
            <ChevronDownIcon size={13} strokeWidth={1.7} />
          ) : (
            <ChevronRightIcon size={13} strokeWidth={1.7} />
          )}
          <span style={{ fontSize: 12.5, fontWeight: 640, color: "var(--v2-ink)" }}>{title}</span>
          <span className="v2-plan-count">{steps.length}</span>
        </button>
        <button
          type="button"
          className="v2-pill-btn"
          data-tone={approved ? undefined : "primary"}
          onClick={() => setApproved(true)}
        >
          <CheckIcon size={11} strokeWidth={1.8} />
          <span>{approved ? <T>Approved</T> : <T>Approve</T>}</span>
        </button>
      </div>
      {expanded ? (
        <ol
          style={{
            margin: 0,
            paddingLeft: 18,
            display: "flex",
            flexDirection: "column",
            gap: 3,
            fontSize: 12,
            color: "var(--v2-ink-2)",
          }}
        >
          {steps.map((step) => (
            <li key={`${itemId}-${step}`}>{step}</li>
          ))}
        </ol>
      ) : null}
    </div>
  );
}
