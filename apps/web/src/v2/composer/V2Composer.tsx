import { T, useGT } from "gt-react";
import {
  ArrowUpIcon,
  BookmarkIcon,
  CameraIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  Columns2Icon,
  CompassIcon,
  FilePenLineIcon,
  GitBranchIcon,
  LaptopIcon,
  LayersIcon,
  ListTodoIcon,
  MessageSquareIcon,
  PaperclipIcon,
  PlusIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  SquareIcon,
  UserIcon,
  UsersIcon,
  ZapIcon,
} from "lucide-react";
import { useState } from "react";

import type { V2ShowcaseThread } from "../data/showcaseData";
import { closeV2Popover, toggleV2Popover, useV2ActivePopover } from "../state/popoverStore";

type EffortLevel = "med" | "high" | "max";
type ModeKind = "default" | "plan";
type CollabKind = "off" | "auto" | "split";
type PermissionKind = "full" | "auto-edits" | "manual";

const PINNED_MODELS = [
  { id: "gemini-4-neon", name: "Gemini 4 Neon", family: "gemini", shortcut: "Ctrl+1" },
  { id: "claude-opus-5-5", name: "Claude Opus 5.5", family: "claude", shortcut: "Ctrl+2" },
  { id: "gpt-6-2-sol", name: "GPT 6.2 Sol", family: "gpt", shortcut: "Ctrl+3" },
] as const;

const EFFORT_FILL_PCT: Readonly<Record<EffortLevel, string>> = {
  med: "38%",
  high: "68%",
  max: "100%",
};

export interface V2ComposerProps {
  readonly thread: V2ShowcaseThread;
  readonly draftText: string;
  readonly onChangeDraft: (next: string) => void;
  readonly onPreviewSubmit: (text: string) => void;
}

export function V2Composer({ thread, draftText, onChangeDraft, onPreviewSubmit }: V2ComposerProps) {
  const gt = useGT();
  const activePopover = useV2ActivePopover();
  const [selectedModelId, setSelectedModelId] = useState<string>(PINNED_MODELS[0].id);
  const [effort, setEffort] = useState<EffortLevel>("high");
  const [mode, setMode] = useState<ModeKind>("default");
  const [collab, setCollab] = useState<CollabKind>("auto");
  const [permission, setPermission] = useState<PermissionKind>("full");
  const [draftMode, setDraftMode] = useState<"local" | "worktree">("worktree");
  const [draftCollapsed, setDraftCollapsed] = useState(false);
  const [approvalResolved, setApprovalResolved] = useState(false);
  const [cooldownDismissed, setCooldownDismissed] = useState(false);
  const [taskExpanded, setTaskExpanded] = useState(false);

  const selectedModel = PINNED_MODELS.find((m) => m.id === selectedModelId) ?? PINNED_MODELS[0];
  const effortLabel = effort === "med" ? gt("Medium") : effort === "high" ? gt("High") : gt("Max");
  const modeLabel = mode === "plan" ? gt("Plan") : gt("Default");
  const collabLabel = collab === "off" ? gt("Off") : collab === "auto" ? gt("Auto") : gt("Split");
  const permissionLabel =
    permission === "full" ? gt("Full") : permission === "auto-edits" ? gt("Edits") : gt("Ask");
  const canSend = draftText.trim().length > 0;
  const queuedCount = thread.queuedPrompts?.length ?? 0;

  const cycleMode = () => setMode((cur) => (cur === "default" ? "plan" : "default"));
  const cycleCollab = () =>
    setCollab((cur) => (cur === "off" ? "auto" : cur === "auto" ? "split" : "off"));
  const cyclePermission = () =>
    setPermission((cur) =>
      cur === "full" ? "auto-edits" : cur === "auto-edits" ? "manual" : "full",
    );

  const handleSubmit = () => {
    const trimmed = draftText.trim();
    if (!trimmed) return;
    if (thread.isDraft) setDraftCollapsed(true);
    onPreviewSubmit(trimmed);
    onChangeDraft("");
  };

  return (
    <div className="v2-composer-dock" data-v2-composer-dock="true">
      <div className="v2-composer-lane">
        {/* 25px Task Progress Micro-Bar (expandable checklist) */}
        {thread.taskProgress ? (
          <div className="v2-task-wrap">
            {taskExpanded && thread.taskProgress.steps && thread.taskProgress.steps.length > 0 ? (
              <div className="v2-task-list" data-v2-task-list="true">
                {thread.taskProgress.steps.map((step) => (
                  <div
                    key={step.label}
                    className="v2-task-item"
                    data-done={step.done ? "true" : undefined}
                  >
                    <span className="v2-task-check" aria-hidden>
                      {step.done ? <CheckIcon size={10.5} strokeWidth={2.2} /> : null}
                    </span>
                    <span>{step.label}</span>
                  </div>
                ))}
              </div>
            ) : null}
            <div className="v2-task-bar">
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                <CheckIcon size={12} strokeWidth={1.8} style={{ color: "var(--v2-ok)" }} />
                <span style={{ fontWeight: 600, color: "var(--v2-ink)" }}>
                  {thread.taskProgress.done}/{thread.taskProgress.total}
                </span>
                <span
                  style={{
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                >
                  {thread.taskProgress.currentStep}
                </span>
              </span>
              <button
                type="button"
                className="v2-pill-btn"
                aria-expanded={taskExpanded}
                onClick={() => setTaskExpanded((cur) => !cur)}
              >
                {taskExpanded ? <T>Collapse</T> : <T>Expand</T>}
              </button>
            </div>
          </div>
        ) : null}

        {/* 30px Amber Approval Ribbon (strictly separates control-plane one-shot vs provider tool) */}
        {thread.pendingApproval && !approvalResolved ? (
          <div className="v2-approval-bar" role="region" aria-label={gt("Approval")}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 7, minWidth: 0 }}>
              <ShieldAlertIcon size={13.5} strokeWidth={1.7} />
              <span
                style={{
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
              >
                {thread.pendingApproval.summary}
              </span>
            </span>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 5, flexShrink: 0 }}>
              <button
                type="button"
                className="v2-pill-btn"
                data-tone="warn"
                onClick={() => setApprovalResolved(true)}
              >
                <T>Approve</T>
              </button>
              {thread.pendingApproval.kind === "provider-tool" &&
              thread.pendingApproval.supportsAlwaysAllow ? (
                <button
                  type="button"
                  className="v2-pill-btn"
                  onClick={() => setApprovalResolved(true)}
                >
                  <T>Always allow</T>
                </button>
              ) : null}
              <button
                type="button"
                className="v2-pill-btn"
                onClick={() => setApprovalResolved(true)}
              >
                <T>Decline</T>
              </button>
            </span>
          </div>
        ) : null}

        {/* Ice-blue Rate-Limit Cooldown Bar */}
        {thread.rateLimitCooldown && !cooldownDismissed ? (
          <div className="v2-cooldown-bar">
            <span>{thread.rateLimitCooldown.label}</span>
            <span style={{ display: "inline-flex", gap: 5 }}>
              <button
                type="button"
                className="v2-pill-btn"
                data-tone="primary"
                onClick={() => setCooldownDismissed(true)}
              >
                {thread.rateLimitCooldown.fallbackModel}
              </button>
              <button
                type="button"
                className="v2-pill-btn"
                onClick={() => setCooldownDismissed(true)}
              >
                <T>Dismiss</T>
              </button>
            </span>
          </div>
        ) : null}

        {/* Block 3 · Draft isolation pill strip (8px above composer, collapses to 0px in 160ms) */}
        {thread.isDraft ? (
          <div className="v2-draft-strip" data-collapsed={draftCollapsed ? "true" : undefined}>
            <button
              type="button"
              className="v2-draft-chip"
              data-active={draftMode === "local" ? "true" : undefined}
              onClick={() => setDraftMode("local")}
            >
              <LaptopIcon size={11.5} strokeWidth={1.65} />
              <span>{gt("Local")}</span>
              <span>·</span>
              <span>{thread.branch}</span>
            </button>
            <button
              type="button"
              className="v2-draft-chip"
              data-active={draftMode === "worktree" ? "true" : undefined}
              onClick={() => setDraftMode("worktree")}
            >
              <GitBranchIcon size={11.5} strokeWidth={1.65} />
              <span>
                <T>Worktree</T>
              </span>
            </button>
            {draftMode === "worktree" ? (
              <button type="button" className="v2-draft-chip">
                <span>origin/develop</span>
                <ChevronDownIcon size={11} strokeWidth={1.65} />
              </button>
            ) : null}
          </div>
        ) : null}

        {/* Pure 3-Element Slim Composer (ZERO V1 controls, ZERO colored emojis) */}
        <div className="v2-composer" data-v2-composer="true" data-v2-popover-root="true">
          <textarea
            className="v2-composer-textarea"
            rows={1}
            value={draftText}
            onChange={(event) => onChangeDraft(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                handleSubmit();
              }
            }}
            placeholder={gt("Ask anything...")}
          />

          <div className="v2-composer-rail">
            {/* Left: +, Model energy-fill pill, and 3 compact icon-only status indicators */}
            <div className="v2-composer-left">
              <button
                type="button"
                className="v2-icon-btn"
                aria-expanded={activePopover === "composer-plus"}
                aria-label={gt("Add")}
                onClick={() => toggleV2Popover("composer-plus")}
              >
                <PlusIcon size={14.5} strokeWidth={1.7} />
              </button>

              <button
                type="button"
                className="v2-model-btn"
                data-model-family={selectedModel.family}
                data-effort={effort}
                aria-expanded={activePopover === "composer-model"}
                aria-label={`${selectedModel.name} · ${effortLabel}`}
                onClick={() => toggleV2Popover("composer-model")}
              >
                <span
                  className="v2-model-effort-fill"
                  style={{ width: EFFORT_FILL_PCT[effort] }}
                  aria-hidden
                />
                <span className="v2-model-btn-content">
                  <span>{selectedModel.name}</span>
                  <ChevronDownIcon size={12} strokeWidth={1.65} />
                </span>
              </button>

              <div className="v2-model-modes" data-v2-model-modes="true">
                <button
                  type="button"
                  className="v2-mode-glyph"
                  data-tone={mode === "plan" ? "accent" : "muted"}
                  aria-label={`${gt("Mode")} · ${modeLabel}`}
                  onClick={cycleMode}
                >
                  {mode === "plan" ? (
                    <ListTodoIcon size={12.5} strokeWidth={1.8} />
                  ) : (
                    <CompassIcon size={12.5} strokeWidth={1.65} />
                  )}
                  <span className="v2-mode-tip" aria-hidden>
                    {gt("Mode")} · {modeLabel}
                  </span>
                </button>

                <button
                  type="button"
                  className="v2-mode-glyph"
                  data-tone={collab === "split" ? "violet" : collab === "auto" ? "accent" : "muted"}
                  aria-label={`${gt("Collaboration")} · ${collabLabel}`}
                  onClick={cycleCollab}
                >
                  {collab === "split" ? (
                    <Columns2Icon size={12.5} strokeWidth={1.8} />
                  ) : collab === "auto" ? (
                    <UsersIcon size={12.5} strokeWidth={1.75} />
                  ) : (
                    <UserIcon size={12.5} strokeWidth={1.65} />
                  )}
                  <span className="v2-mode-tip" aria-hidden>
                    {gt("Collaboration")} · {collabLabel}
                  </span>
                </button>

                <button
                  type="button"
                  className="v2-mode-glyph"
                  data-tone={
                    permission === "full" ? "ok" : permission === "auto-edits" ? "accent" : "warn"
                  }
                  aria-label={`${gt("Permissions")} · ${permissionLabel}`}
                  onClick={cyclePermission}
                >
                  {permission === "full" ? (
                    <ShieldCheckIcon size={12.5} strokeWidth={1.75} />
                  ) : permission === "auto-edits" ? (
                    <FilePenLineIcon size={12.5} strokeWidth={1.75} />
                  ) : (
                    <ShieldAlertIcon size={12.5} strokeWidth={1.8} />
                  )}
                  <span className="v2-mode-tip" aria-hidden>
                    {gt("Permissions")} · {permissionLabel}
                  </span>
                </button>
              </div>
            </div>

            {/* Right: optional >=75% context badge + monochrome Side Chat ghost + Send / Running controls */}
            <div className="v2-composer-right">
              {(thread.contextPct ?? 0) >= 75 ? (
                <button type="button" className="v2-context-badge">
                  {thread.contextPct}% · {gt("Compact")}
                </button>
              ) : null}

              {thread.isRunning && queuedCount > 0 ? (
                <button
                  type="button"
                  className="v2-queue-pill"
                  aria-expanded={activePopover === "composer-queue"}
                  onClick={() => toggleV2Popover("composer-queue")}
                >
                  <LayersIcon size={11} strokeWidth={1.7} />
                  <span>
                    {gt("Queued")} · {queuedCount}
                  </span>
                </button>
              ) : null}

              <button
                type="button"
                className="v2-icon-btn v2-sidechat-btn"
                aria-label={gt("Side chat")}
              >
                <MessageSquareIcon size={13.5} strokeWidth={1.65} />
              </button>

              {thread.isRunning && !canSend ? (
                <button
                  type="button"
                  className="v2-send-btn"
                  data-stop="true"
                  aria-label={gt("Stop")}
                >
                  <SquareIcon size={10} fill="currentColor" strokeWidth={1.6} />
                </button>
              ) : (
                <button
                  type="button"
                  className="v2-send-btn"
                  disabled={!canSend}
                  aria-label={gt("Send")}
                  onClick={handleSubmit}
                >
                  <ArrowUpIcon size={14} strokeWidth={2} />
                </button>
              )}
            </div>
          </div>

          {/* + Quick Attach Popover */}
          {activePopover === "composer-plus" ? (
            <div
              className="v2-popover"
              role="menu"
              style={{ left: 6, bottom: "calc(100% + 8px)", width: 210 }}
            >
              <button type="button" className="v2-popover-row" onClick={closeV2Popover}>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                  <PaperclipIcon size={13} strokeWidth={1.65} />
                  <span>
                    <T>Attach files</T>
                  </span>
                </span>
              </button>
              <button type="button" className="v2-popover-row" onClick={closeV2Popover}>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                  <CameraIcon size={13} strokeWidth={1.65} />
                  <span>
                    <T>Capture screenshot</T>
                  </span>
                </span>
              </button>
              <button type="button" className="v2-popover-row" onClick={closeV2Popover}>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                  <BookmarkIcon size={13} strokeWidth={1.65} />
                  <span>
                    <T>Stash draft</T>
                  </span>
                </span>
              </button>
            </div>
          ) : null}

          {/* 8-Row Single-Column 4-in-1 Frosted Popover (~272px) */}
          {activePopover === "composer-model" ? (
            <div
              className="v2-popover"
              role="menu"
              style={{ left: 36, bottom: "calc(100% + 8px)", width: 272 }}
            >
              {PINNED_MODELS.map((model) => {
                const active = model.id === selectedModelId;
                return (
                  <div
                    key={model.id}
                    className="v2-popover-row"
                    data-selected={active ? "true" : undefined}
                    onClick={() => setSelectedModelId(model.id)}
                  >
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                      {model.name}
                    </span>
                    {active ? (
                      <div className="v2-seg" onClick={(event) => event.stopPropagation()}>
                        {(["med", "high", "max"] as const).map((tier) => (
                          <button
                            key={tier}
                            type="button"
                            className="v2-seg-item"
                            data-active={effort === tier ? "true" : undefined}
                            onClick={() => setEffort(tier)}
                          >
                            {tier === "med"
                              ? gt("Medium")
                              : tier === "high"
                                ? gt("High")
                                : gt("Max")}
                          </button>
                        ))}
                      </div>
                    ) : (
                      <span style={{ fontSize: 10.5, color: "var(--v2-ink-3)" }}>
                        {model.shortcut}
                      </span>
                    )}
                  </div>
                );
              })}

              <button type="button" className="v2-popover-row" onClick={closeV2Popover}>
                <span>
                  <T>All models</T>
                </span>
                <ChevronRightIcon size={12.5} strokeWidth={1.65} />
              </button>

              <div className="v2-popover-divider" />

              <div className="v2-popover-row" style={{ cursor: "default" }}>
                <span>
                  <T>Mode</T>
                </span>
                <div className="v2-seg">
                  {(["default", "plan"] as const).map((m) => (
                    <button
                      key={m}
                      type="button"
                      className="v2-seg-item"
                      data-active={mode === m ? "true" : undefined}
                      onClick={() => setMode(m)}
                    >
                      {m === "default" ? gt("Default") : gt("Plan")}
                    </button>
                  ))}
                </div>
              </div>

              <div className="v2-popover-row" style={{ cursor: "default" }}>
                <span>
                  <T>Collaboration</T>
                </span>
                <div className="v2-seg">
                  {(["off", "auto", "split"] as const).map((c) => (
                    <button
                      key={c}
                      type="button"
                      className="v2-seg-item"
                      data-active={collab === c ? "true" : undefined}
                      onClick={() => setCollab(c)}
                    >
                      {c === "off" ? gt("Off") : c === "auto" ? gt("Auto") : gt("Split")}
                    </button>
                  ))}
                </div>
              </div>

              <div className="v2-popover-row" style={{ cursor: "default" }}>
                <span>
                  <T>Permissions</T>
                </span>
                <div className="v2-seg">
                  {(
                    [
                      { id: "full", label: gt("Full") },
                      { id: "auto-edits", label: gt("Edits") },
                      { id: "manual", label: gt("Ask") },
                    ] as const
                  ).map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      className="v2-seg-item"
                      data-active={permission === p.id ? "true" : undefined}
                      onClick={() => setPermission(p.id)}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          ) : null}

          {/* Queued Messages Preview & Steer Popover */}
          {activePopover === "composer-queue" &&
          thread.queuedPrompts &&
          thread.queuedPrompts.length > 0 ? (
            <div
              className="v2-popover"
              role="menu"
              style={{ right: 8, bottom: "calc(100% + 8px)", width: 292 }}
            >
              {thread.queuedPrompts.map((prompt) => (
                <div key={prompt} className="v2-popover-row" style={{ cursor: "default" }}>
                  <span
                    style={{
                      flex: 1,
                      minWidth: 0,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {prompt}
                  </span>
                  <button type="button" className="v2-pill-btn" onClick={closeV2Popover}>
                    <ZapIcon size={10} strokeWidth={1.8} />
                    <span>
                      <T>Steer</T>
                    </span>
                  </button>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
