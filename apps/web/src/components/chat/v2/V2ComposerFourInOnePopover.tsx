/**
 * CoByte V2 Block 5 — 4-in-1 single-column composer popover (~264px, 8 rows)
 * and separated running-state queue / stop controls.
 */
import { useGT } from "gt-react";
import React, { memo, useEffect, useRef, useState } from "react";

export type V2ReasoningEffort = "low" | "med" | "high" | "max";
export type V2ComposerMode = "default" | "plan";
export type V2CollabMode = "off" | "auto" | "split";
export type V2PermissionTier = "full" | "auto" | "manual" | "locked";

export interface V2PopoverModel {
  readonly id: string;
  readonly label: string;
  readonly shortLabel: string;
  readonly starred: boolean;
  /** `⌘1..⌘4` hotkey slot for favorite rows. */
  readonly hotkey?: string | undefined;
  readonly supportsFastMode?: boolean | undefined;
  readonly supportsEffort: boolean;
  readonly traits?: ReadonlyArray<{ readonly label: string; readonly on: boolean }> | undefined;
}

export interface V2CollabTemplate {
  readonly id: string;
  readonly label: string;
}

export interface V2FourInOneState {
  readonly selectedModelId: string;
  readonly effort: V2ReasoningEffort;
  readonly fastMode: boolean;
  readonly mode: V2ComposerMode;
  readonly collab: V2CollabMode;
  readonly collabTemplateId?: string | undefined;
  readonly aiReviewDeep: boolean;
  readonly permission: V2PermissionTier;
}

export interface V2FourInOneProps {
  readonly open: boolean;
  readonly state: V2FourInOneState;
  readonly models: ReadonlyArray<V2PopoverModel>;
  readonly collabTemplates: ReadonlyArray<V2CollabTemplate>;
  readonly onClose: () => void;
  readonly onSelectModel: (modelId: string) => void;
  readonly onSetEffort: (effort: V2ReasoningEffort) => void;
  readonly onToggleFastMode: () => void;
  readonly onSetMode: (mode: V2ComposerMode) => void;
  readonly onSetCollab: (collab: V2CollabMode) => void;
  readonly onSetCollabTemplate: (templateId: string) => void;
  readonly onToggleAiReviewDeep: () => void;
  readonly onSetPermission: (tier: V2PermissionTier) => void;
  readonly onChangeParallelModels?: ((modelIds: ReadonlyArray<string>) => void) | undefined;
}

const EFFORTS: ReadonlyArray<V2ReasoningEffort> = ["med", "high", "max"];
const PERMISSION_TIERS: ReadonlyArray<V2PermissionTier> = ["full", "auto", "manual", "locked"];

export const V2ComposerFourInOnePopover = memo(function V2ComposerFourInOnePopover({
  open,
  state,
  models,
  collabTemplates,
  onClose,
  onSelectModel,
  onSetEffort,
  onToggleFastMode,
  onSetMode,
  onSetCollab,
  onSetCollabTemplate,
  onToggleAiReviewDeep,
  onSetPermission,
  onChangeParallelModels,
}: V2FourInOneProps) {
  const gt = useGT();
  const rootRef = useRef<HTMLDivElement>(null);
  const [flyout, setFlyout] = useState<null | "allModels" | "collab" | "perm">(null);
  const [search, setSearch] = useState("");
  const [draftParallel, setDraftParallel] = useState<ReadonlySet<string>>(new Set());
  const [wasOpen, setWasOpen] = useState(open);

  if (open !== wasOpen) {
    setWasOpen(open);
    if (!open) {
      setFlyout(null);
      setSearch("");
      setDraftParallel(new Set());
    }
  }

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- registers Escape and outside-click handlers while the popover is open
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    const onPointer = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) onClose();
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointer);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointer);
    };
  }, [open, onClose]);

  if (!open) return null;

  const permissionLabel = (tier: V2PermissionTier): string => {
    switch (tier) {
      case "full":
        return gt("Full Access");
      case "auto":
        return gt("Auto (approve safe)");
      case "manual":
        return gt("Ask on every action");
      case "locked":
        return gt("Locked (read-only)");
    }
  };

  const favorites = models.filter((m) => m.starred).slice(0, 4);
  const selected = models.find((m) => m.id === state.selectedModelId) ?? null;
  const filtered =
    search === ""
      ? models
      : models.filter(
          (m) =>
            m.label.toLowerCase().includes(search.toLowerCase()) ||
            m.id.toLowerCase().includes(search.toLowerCase()),
        );

  const segmented = (
    options: ReadonlyArray<{ readonly id: string; readonly label: string }>,
    active: string,
    onPick: (id: string) => void,
  ) => (
    <span className="v2-fio-segmented" role="radiogroup">
      {options.map((o) => (
        <button
          key={o.id}
          type="button"
          role="radio"
          aria-checked={active === o.id}
          data-active={active === o.id || undefined}
          onClick={(event) => {
            event.stopPropagation();
            onPick(o.id);
          }}
        >
          {o.label}
        </button>
      ))}
    </span>
  );

  return (
    <div
      ref={rootRef}
      className="v2-four-in-one-popover"
      data-v2-four-in-one-popover="true"
      role="menu"
      aria-label={gt("Model and session options")}
    >
      {favorites.map((model) => {
        const isSelected = model.id === state.selectedModelId;
        return (
          <div
            key={model.id}
            className="v2-fio-row"
            data-selected={isSelected || undefined}
            role="none"
          >
            <button
              type="button"
              className="flex min-w-0 flex-1 items-center gap-1.5 bg-transparent p-0 text-left text-inherit"
              onClick={(event) => {
                event.stopPropagation();
                onSelectModel(model.id);
              }}
            >
              <span className="v2-fio-row__check" aria-hidden>
                {isSelected ? "✓" : ""}
              </span>
              <span className="v2-fio-row__label" style={{ minWidth: 0 }}>
                {model.shortLabel}
              </span>
            </button>
            {isSelected && model.supportsEffort ? (
              <span className="v2-fio-effort" onClick={(e) => e.stopPropagation()} role="group">
                {EFFORTS.map((effort) => (
                  <button
                    key={effort}
                    type="button"
                    data-active={state.effort === effort || undefined}
                    onClick={() => onSetEffort(effort)}
                  >
                    {effort.toUpperCase()}
                  </button>
                ))}
              </span>
            ) : null}
            {isSelected && model.supportsFastMode ? (
              <button
                type="button"
                className="v2-fio-fast"
                data-active={state.fastMode || undefined}
                onClick={(event) => {
                  event.stopPropagation();
                  onToggleFastMode();
                }}
                aria-pressed={state.fastMode}
                aria-label={gt("Toggle fast mode")}
              >
                ⚡
              </button>
            ) : null}
            {model.hotkey ? <span className="v2-fio-row__hotkey">{model.hotkey}</span> : null}
          </div>
        );
      })}

      <div className="v2-fio-row" role="none">
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center justify-between bg-transparent p-0 text-left text-inherit"
          data-v2-all-models-trigger="true"
          onClick={() => setFlyout(flyout === "allModels" ? null : "allModels")}
          aria-expanded={flyout === "allModels"}
        >
          <span className="v2-fio-row__label">{gt("All Models / Model Traits & Parallel")}</span>
          <span aria-hidden>▸</span>
        </button>
        {flyout === "allModels" ? (
          <div
            className="v2-fio-flyout"
            data-v2-all-models-flyout="true"
            role="menu"
            onClick={(e) => e.stopPropagation()}
          >
            <input
              className="v2-fio-flyout__search"
              placeholder={gt("Fuzzy search models")}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
            {filtered.map((model) => (
              <div key={model.id}>
                <button
                  type="button"
                  className="v2-fio-model-row"
                  data-draft={draftParallel.has(model.id) || undefined}
                  onClick={(event) => {
                    if (event.shiftKey) {
                      setDraftParallel((prev) => {
                        const next = new Set(prev);
                        if (next.has(model.id)) next.delete(model.id);
                        else next.add(model.id);
                        onChangeParallelModels?.([...next]);
                        return next;
                      });
                      return;
                    }
                    onSelectModel(model.id);
                    setFlyout(null);
                  }}
                >
                  <span className="v2-fio-row__check" aria-hidden>
                    {model.id === state.selectedModelId ? "✓" : ""}
                  </span>
                  <span className="v2-fio-row__label" style={{ minWidth: 0, flex: 1 }}>
                    {model.label}
                  </span>
                </button>
                {model.traits && model.traits.length > 0 ? (
                  <div className="v2-fio-traits">
                    {model.traits.map((trait) => (
                      <span
                        key={trait.label}
                        className="v2-fio-trait"
                        data-on={trait.on || undefined}
                      >
                        {trait.label}
                      </span>
                    ))}
                  </div>
                ) : null}
              </div>
            ))}
            {draftParallel.size > 0 ? (
              <div className="v2-fio-traits">
                <span className="v2-fio-trait" data-on="true">
                  ⇄ {gt("Parallel")} · {draftParallel.size}
                </span>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="v2-fio-separator" aria-hidden />

      <div className="v2-fio-row" role="none">
        <span className="v2-fio-row__label">
          {gt("Mode")}
          <span className="v2-fio-row__hotkey" aria-hidden>
            {gt("⇧Tab")}
          </span>
        </span>
        {segmented(
          [
            { id: "default", label: gt("Default") },
            { id: "plan", label: gt("Plan") },
          ],
          state.mode,
          (id) => onSetMode(id as V2ComposerMode),
        )}
      </div>

      <div className="v2-fio-row" role="none">
        <span className="v2-fio-row__label">{gt("Collab")}</span>
        {segmented(
          [
            { id: "off", label: gt("Off") },
            { id: "auto", label: gt("Auto") },
            { id: "split", label: gt("Split") },
          ],
          state.collab,
          (id) => onSetCollab(id as V2CollabMode),
        )}
        <button
          type="button"
          className="v2-fio-fast"
          onClick={() => setFlyout(flyout === "collab" ? null : "collab")}
          aria-label={gt("Collab options")}
          aria-expanded={flyout === "collab"}
        >
          ⚙▸
        </button>
        {flyout === "collab" ? (
          <div className="v2-fio-flyout" role="menu" onClick={(e) => e.stopPropagation()}>
            {collabTemplates.map((template) => (
              <button
                key={template.id}
                type="button"
                className="v2-fio-model-row"
                onClick={() => {
                  onSetCollabTemplate(template.id);
                  setFlyout(null);
                }}
              >
                <span className="v2-fio-row__check" aria-hidden>
                  {state.collabTemplateId === template.id ? "✓" : ""}
                </span>
                <span className="v2-fio-row__label">{template.label}</span>
              </button>
            ))}
            <div className="v2-fio-toggle-row">
              <span>{gt("AI Review (deep)")}</span>
              <button
                type="button"
                className="v2-fio-toggle"
                data-on={state.aiReviewDeep || undefined}
                role="switch"
                aria-checked={state.aiReviewDeep}
                aria-label={gt("AI Review (deep)")}
                onClick={() => onToggleAiReviewDeep()}
              />
            </div>
          </div>
        ) : null}
      </div>

      <div className="v2-fio-row" role="none">
        <span className="v2-fio-row__label">{gt("Permissions")}</span>
        <span className="v2-fio-row__label" style={{ flex: 1, fontWeight: 400 }}>
          {permissionLabel(state.permission)}
        </span>
        <button
          type="button"
          className="v2-fio-fast"
          onClick={() => setFlyout(flyout === "perm" ? null : "perm")}
          aria-label={gt("Permission tiers")}
          aria-expanded={flyout === "perm"}
        >
          ▸
        </button>
        {flyout === "perm" ? (
          <div className="v2-fio-flyout" role="menu" onClick={(e) => e.stopPropagation()}>
            {PERMISSION_TIERS.map((tier) => (
              <button
                key={tier}
                type="button"
                className="v2-fio-model-row"
                onClick={() => {
                  onSetPermission(tier);
                  setFlyout(null);
                }}
              >
                <span className="v2-fio-row__check" aria-hidden>
                  {state.permission === tier ? "✓" : ""}
                </span>
                <span className="v2-fio-row__label">{permissionLabel(tier)}</span>
              </button>
            ))}
          </div>
        ) : null}
      </div>

      {selected?.traits && selected.traits.length > 0 ? (
        <div className="v2-fio-traits" onClick={(e) => e.stopPropagation()}>
          {selected.traits.map((trait) => (
            <span key={trait.label} className="v2-fio-trait" data-on={trait.on || undefined}>
              {trait.label}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
});

export interface V2QueuedMessage {
  readonly id: string;
  readonly preview: string;
}

function lastElementOrUndefined<T>(items: ReadonlyArray<T>): T | undefined {
  return items.length > 0 ? items[items.length - 1] : undefined;
}

export interface V2ComposerRunningStateProps {
  readonly isRunning: boolean;
  readonly queued: ReadonlyArray<V2QueuedMessage>;
  readonly isSteering: boolean;
  readonly onQueueNext: () => void;
  readonly onPopLatest: (queuedId: string) => void;
  readonly onSteer: () => void;
  readonly onStop: () => void;
  readonly canSend: boolean;
  readonly onSend: () => void;
}

const V2ComposerRunningState = memo(function V2ComposerRunningState({
  isRunning,
  queued,
  isSteering,
  onQueueNext,
  onPopLatest,
  onSteer,
  onStop,
  canSend,
  onSend,
}: V2ComposerRunningStateProps) {
  const gt = useGT();
  if (!isRunning && queued.length === 0) return null;
  return (
    <div
      className="v2-composer-rail"
      data-v2-running-controls="true"
      data-running={isRunning || undefined}
    >
      <span className="v2-composer-rail__spacer" />
      {!isRunning ? (
        <button
          type="button"
          className="v2-model-trigger"
          disabled={!canSend}
          onClick={() => onSend()}
        >
          ↑ {gt("Send")}
        </button>
      ) : null}
      {queued.length > 0 ? (
        <span className="v2-queued-pill" data-v2-queued-pill="true">
          <button
            type="button"
            className="bg-transparent p-0 text-inherit"
            onClick={() => {
              const latest = lastElementOrUndefined(queued);
              if (latest !== undefined) onPopLatest(latest.id);
            }}
            aria-label={gt("{count} prompts queued", { count: queued.length })}
          >
            {gt("Queued")} · {queued.length}
          </button>
          <span className="v2-queued-list" role="menu">
            {queued.map((item) => (
              <button
                key={item.id}
                type="button"
                className="v2-queued-list__item"
                onClick={(event) => {
                  event.stopPropagation();
                  onPopLatest(item.id);
                }}
              >
                {item.preview}
              </button>
            ))}
            <button
              type="button"
              className="v2-queued-list__steer"
              onClick={(event) => {
                event.stopPropagation();
                onSteer();
              }}
            >
              ⚡ {gt("Steer")}
            </button>
          </span>
        </span>
      ) : null}
      {isRunning ? (
        <>
          <button
            type="button"
            className="v2-steer-btn"
            data-queued={queued.length > 0 || undefined}
            onClick={() => onQueueNext()}
            aria-label={gt("Queue next message")}
          >
            ↵
          </button>
          <button
            type="button"
            className="v2-steer-btn"
            data-active={isSteering || undefined}
            onClick={() => onSteer()}
            aria-label={gt("Steer running session")}
          >
            ⚡
          </button>
          <button
            type="button"
            className="v2-stop-btn"
            data-v2-stop-button="true"
            onClick={() => onStop()}
            aria-label={gt("Stop")}
          >
            ■
          </button>
        </>
      ) : null}
    </div>
  );
});

export const V2RunningQueueAndStopControls = V2ComposerRunningState;
