import type { ComposerContextId, ComposerContextKind } from "@cobyte/contracts";
import {
  createDockPanelDescriptor,
  createSessionDockPanel,
  V2_OBJECT_DRAG_MIME,
  type DockPanelDescriptor,
} from "@cobyte/client-runtime/state/workspace-layout";
import {
  collectComposerContextReferences,
  toComposerContextId,
  toKindScopedComposerContextId,
} from "@cobyte/shared/composerContextReferences";

import {
  formatInlineContextReference,
  removeInlineContextReference,
  type ComposerContextReference,
} from "./composerContextReferences";

export { V2_OBJECT_DRAG_MIME };

const V2_OBJECT_DRAG_KINDS = [
  "composer-source",
  "edit-file",
  "thread",
  "diff-range",
  "subagent",
  "preview-annotation",
] as const;

export type V2ObjectDragKind = (typeof V2_OBJECT_DRAG_KINDS)[number];

const V2_OBJECT_DRAG_KIND_SET = new Set<string>(V2_OBJECT_DRAG_KINDS);
const CONTEXT_KIND_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;

export interface V2ObjectDragPayload {
  readonly objectKind: V2ObjectDragKind;
  readonly contextId?: string | undefined;
  readonly inlineKind?: ComposerContextKind | undefined;
  readonly label: string;
  readonly filePath?: string | undefined;
  readonly threadId?: string | undefined;
  readonly environmentId?: string | undefined;
  readonly sourceDraftKey?: string | undefined;
  readonly sourceThreadId?: string | undefined;
  readonly sourceEnvironmentId?: string | undefined;
  readonly itemId?: string | undefined;
  readonly revision?: string | undefined;
}

let activeV2ObjectDragPayload: V2ObjectDragPayload | null = null;

/** Tracks the active in-app V2 drag payload while browsers mask `dataTransfer.getData()` during `dragover`. */
export function setActiveV2ObjectDragPayload(payload: V2ObjectDragPayload | null): void {
  activeV2ObjectDragPayload = payload;
}

export function getActiveV2ObjectDragPayload(): V2ObjectDragPayload | null {
  return activeV2ObjectDragPayload;
}

export function clearActiveV2ObjectDragPayload(): void {
  activeV2ObjectDragPayload = null;
}

/**
 * Maps draggable V2 objects that represent real workspace panes (`thread`, `edit-file`) to
 * concrete `DockPanelDescriptor`s; returns `null` for composer-only sources so spatial zones reject them.
 */
export function resolveSpatialPanelForV2ObjectDrag(
  payload: V2ObjectDragPayload | null | undefined,
): DockPanelDescriptor | null {
  if (!payload) return null;
  if (payload.objectKind === "thread") {
    const environmentId = payload.environmentId?.trim();
    const threadId = payload.threadId?.trim();
    if (!environmentId || !threadId) return null;
    return createSessionDockPanel({
      environmentId,
      threadId,
      title: payload.label,
    });
  }
  if (payload.objectKind === "edit-file") {
    const filePath = payload.filePath?.trim();
    if (!filePath) return null;
    const environmentId = payload.sourceEnvironmentId?.trim() || payload.environmentId?.trim();
    const threadId = payload.sourceThreadId?.trim() || payload.threadId?.trim();
    const diffItemId = payload.itemId?.trim();
    const diffRevision = payload.revision?.trim();
    return createDockPanelDescriptor({
      kind: "diff",
      targetId: filePath,
      ...(environmentId ? { environmentId } : {}),
      ...(threadId ? { threadId } : {}),
      ...(diffItemId ? { diffItemId } : {}),
      ...(diffRevision ? { diffRevision } : {}),
      title: payload.label,
    });
  }
  return null;
}

export interface V2Layer1SourceRefState {
  readonly contextId: string;
  readonly refCount: number;
  readonly hasInlineRef: boolean;
}

export interface V2StripInlineRefsResult {
  readonly prompt: string;
  readonly cursor: number;
  readonly removedCount: number;
}

/**
 * Counts every inline `cobyte-context://` occurrence per `contextId` without deduplication so
 * Layer-1 `↳` indicators remain lit until the final inline reference is deleted.
 */
export function countInlineRefsByContextId(prompt: string): Readonly<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const occurrence of collectComposerContextReferences(prompt)) {
    const id = occurrence.contextId;
    const previous = Object.hasOwn(counts, id) ? (counts[id] ?? 0) : 0;
    if (id === "__proto__") {
      Object.defineProperty(counts, id, {
        value: previous + 1,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    } else {
      counts[id] = previous + 1;
    }
  }
  return counts;
}

export function getInlineRefCount(prompt: string, contextId: string): number {
  if (!contextId) return 0;
  const counts = countInlineRefsByContextId(prompt);
  return Object.hasOwn(counts, contextId) ? (counts[contextId] ?? 0) : 0;
}

export function getLayer1SourceRefState(prompt: string, contextId: string): V2Layer1SourceRefState {
  const refCount = getInlineRefCount(prompt, contextId);
  return {
    contextId,
    refCount,
    hasInlineRef: refCount > 0,
  };
}

export function deriveLayer1SourceRefStates(
  prompt: string,
  contextIds: ReadonlyArray<string>,
): ReadonlyArray<V2Layer1SourceRefState> {
  const counts = countInlineRefsByContextId(prompt);
  return contextIds.map((contextId) => {
    const refCount = Object.hasOwn(counts, contextId) ? (counts[contextId] ?? 0) : 0;
    return {
      contextId,
      refCount,
      hasInlineRef: refCount > 0,
    };
  });
}

/**
 * Atomically strips every `cobyte-context://` link referencing `contextId` when a Layer-1 source
 * chip is dismissed via `×`, leaving zero dangling wire links.
 */
export function removeSourceAndStripAllInlineRefs(prompt: string, contextId: string): string {
  if (!contextId) return prompt;
  return removeInlineContextReference(prompt, contextId).prompt;
}

export function removeSourceAndStripAllInlineRefsWithCursor(
  prompt: string,
  contextId: string,
): V2StripInlineRefsResult {
  if (!contextId) {
    return { prompt, cursor: prompt.length, removedCount: 0 };
  }
  const removedCount = getInlineRefCount(prompt, contextId);
  const next = removeInlineContextReference(prompt, contextId);
  return {
    prompt: next.prompt,
    cursor: next.cursor,
    removedCount,
  };
}

function readOptionalTrimmedString(
  record: Readonly<Record<string, unknown>>,
  key: string,
): { readonly ok: true; readonly value: string | undefined } | { readonly ok: false } {
  const raw = record[key];
  if (raw === undefined) {
    return { ok: true, value: undefined };
  }
  if (typeof raw !== "string") {
    return { ok: false };
  }
  const trimmed = raw.trim();
  return { ok: true, value: trimmed.length > 0 ? trimmed : undefined };
}

export function encodeV2ObjectDragPayload(payload: V2ObjectDragPayload): string {
  const label = payload.label.trim();
  if (!label) {
    throw new Error("V2 object drag payload requires a non-empty label.");
  }
  if (!V2_OBJECT_DRAG_KIND_SET.has(payload.objectKind)) {
    throw new Error(`Unsupported V2 object drag kind: ${String(payload.objectKind)}`);
  }
  if (payload.inlineKind !== undefined && !CONTEXT_KIND_PATTERN.test(payload.inlineKind)) {
    throw new Error(`Invalid ComposerContextKind in V2 drag payload: ${payload.inlineKind}`);
  }

  const normalized: V2ObjectDragPayload = {
    objectKind: payload.objectKind,
    label,
    ...(payload.contextId?.trim() ? { contextId: payload.contextId.trim() } : {}),
    ...(payload.inlineKind ? { inlineKind: payload.inlineKind } : {}),
    ...(payload.filePath?.trim() ? { filePath: payload.filePath.trim() } : {}),
    ...(payload.threadId?.trim() ? { threadId: payload.threadId.trim() } : {}),
    ...(payload.environmentId?.trim() ? { environmentId: payload.environmentId.trim() } : {}),
    ...(payload.sourceDraftKey?.trim() ? { sourceDraftKey: payload.sourceDraftKey.trim() } : {}),
    ...(payload.sourceThreadId?.trim() ? { sourceThreadId: payload.sourceThreadId.trim() } : {}),
    ...(payload.sourceEnvironmentId?.trim()
      ? { sourceEnvironmentId: payload.sourceEnvironmentId.trim() }
      : {}),
    ...(payload.itemId?.trim() ? { itemId: payload.itemId.trim() } : {}),
    ...(payload.revision?.trim() ? { revision: payload.revision.trim() } : {}),
  };
  return JSON.stringify(normalized);
}

export function decodeV2ObjectDragPayload(
  raw: string | null | undefined,
): V2ObjectDragPayload | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }

  const record = parsed as Record<string, unknown>;
  const objectKind = record.objectKind;
  if (typeof objectKind !== "string" || !V2_OBJECT_DRAG_KIND_SET.has(objectKind)) {
    return null;
  }

  const label = typeof record.label === "string" ? record.label.trim() : "";
  if (!label) return null;

  const contextId = readOptionalTrimmedString(record, "contextId");
  const inlineKind = readOptionalTrimmedString(record, "inlineKind");
  const filePath = readOptionalTrimmedString(record, "filePath");
  const threadId = readOptionalTrimmedString(record, "threadId");
  const environmentId = readOptionalTrimmedString(record, "environmentId");
  const sourceDraftKey = readOptionalTrimmedString(record, "sourceDraftKey");
  const sourceThreadId = readOptionalTrimmedString(record, "sourceThreadId");
  const sourceEnvironmentId = readOptionalTrimmedString(record, "sourceEnvironmentId");
  const itemId = readOptionalTrimmedString(record, "itemId");
  const revision = readOptionalTrimmedString(record, "revision");

  if (
    !contextId.ok ||
    !inlineKind.ok ||
    !filePath.ok ||
    !threadId.ok ||
    !environmentId.ok ||
    !sourceDraftKey.ok ||
    !sourceThreadId.ok ||
    !sourceEnvironmentId.ok ||
    !itemId.ok ||
    !revision.ok
  ) {
    return null;
  }
  if (inlineKind.value !== undefined && !CONTEXT_KIND_PATTERN.test(inlineKind.value)) {
    return null;
  }

  return {
    objectKind: objectKind as V2ObjectDragKind,
    label,
    ...(contextId.value ? { contextId: contextId.value } : {}),
    ...(inlineKind.value ? { inlineKind: inlineKind.value as ComposerContextKind } : {}),
    ...(filePath.value ? { filePath: filePath.value } : {}),
    ...(threadId.value ? { threadId: threadId.value } : {}),
    ...(environmentId.value ? { environmentId: environmentId.value } : {}),
    ...(sourceDraftKey.value ? { sourceDraftKey: sourceDraftKey.value } : {}),
    ...(sourceThreadId.value ? { sourceThreadId: sourceThreadId.value } : {}),
    ...(sourceEnvironmentId.value ? { sourceEnvironmentId: sourceEnvironmentId.value } : {}),
    ...(itemId.value ? { itemId: itemId.value } : {}),
    ...(revision.value ? { revision: revision.value } : {}),
  };
}

function defaultInlineKindForObjectKind(objectKind: V2ObjectDragKind): ComposerContextKind {
  switch (objectKind) {
    case "composer-source":
    case "edit-file":
      return "file";
    case "thread":
    case "subagent":
      return "thread";
    case "diff-range":
      return "review-comment";
    case "preview-annotation":
      return "preview-annotation";
  }
}

function defaultSeedForObjectDrop(payload: V2ObjectDragPayload): string {
  switch (payload.objectKind) {
    case "thread":
    case "subagent":
      return payload.threadId ?? payload.label;
    case "edit-file":
    case "diff-range":
      return payload.filePath ?? payload.label;
    case "composer-source":
    case "preview-annotation":
      return payload.filePath ?? payload.threadId ?? payload.label;
  }
}

export function resolveInlineReferenceForObjectDrop(
  payload: V2ObjectDragPayload,
  overrides?: {
    readonly contextId?: ComposerContextId | string | undefined;
    readonly inlineKind?: ComposerContextKind | undefined;
    readonly label?: string | undefined;
  },
): ComposerContextReference {
  const kind =
    overrides?.inlineKind ??
    payload.inlineKind ??
    defaultInlineKindForObjectKind(payload.objectKind);
  const rawContextId = overrides?.contextId?.trim() || payload.contextId?.trim();
  const contextId = rawContextId
    ? toComposerContextId(rawContextId)
    : toKindScopedComposerContextId(kind, defaultSeedForObjectDrop(payload));
  const label = overrides?.label?.trim() || payload.label;
  return {
    kind,
    contextId,
    label,
  };
}

export function buildInlineReferenceMarkdownForObjectDrop(
  payload: V2ObjectDragPayload,
  overrides?: {
    readonly contextId?: ComposerContextId | string | undefined;
    readonly inlineKind?: ComposerContextKind | undefined;
    readonly label?: string | undefined;
  },
): string {
  return formatInlineContextReference(resolveInlineReferenceForObjectDrop(payload, overrides));
}
