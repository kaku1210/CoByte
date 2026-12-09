import { scopeThreadRef } from "@cobyte/client-runtime/environment";
import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@cobyte/contracts";
import {
  threadContextRecord,
  toKindScopedComposerContextId,
} from "@cobyte/shared/composerContextReferences";

import { composerImageDedupKey } from "~/components/chat/composerAttachmentFiles";
import {
  composerFileDedupKey,
  useComposerDraftStore,
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type ComposerThreadDraftState,
  type ComposerThreadTarget,
} from "~/composerDraftStore";
import {
  environmentContextReference,
  fileContextReference,
  imageContextReference,
  previewAnnotationContextId,
  previewAnnotationContextReference,
  reviewCommentContextId,
  reviewCommentContextReference,
  terminalContextReference,
  threadContextReference,
} from "~/lib/composerContextRecords";
import {
  formatInlineContextReference,
  type ComposerContextReference,
} from "~/lib/composerContextReferences";
import { inferReviewCommentFenceLanguage, type ReviewCommentContext } from "~/reviewCommentContext";
import type { V2ObjectDragPayload } from "./v2ComposerTwoLayerRefs";

export interface RegisterV2ObjectDropInput {
  readonly payload: V2ObjectDragPayload;
  readonly targetEnvironmentId: EnvironmentId;
  readonly targetThreadId: ThreadId | null;
  readonly composerDraftTarget: ComposerThreadTarget;
  readonly attachmentDraftTarget: ComposerThreadTarget;
  readonly targetDraftKey: string;
  readonly resolveThreadTitle?: ((ref: ScopedThreadRef) => string | undefined) | undefined;
}

export type V2ObjectDropRejectionReason =
  | "missing-thread-identity"
  | "missing-file-path"
  | "missing-source-record"
  | "attachment-rejected";

export type RegisterV2ObjectDropResult =
  | {
      readonly ok: true;
      readonly reference: ComposerContextReference;
      readonly markdown: string;
    }
  | {
      readonly ok: false;
      readonly reason: V2ObjectDropRejectionReason;
    };

type DraftSourceMatch =
  | { readonly kind: "image"; readonly item: ComposerImageAttachment }
  | { readonly kind: "file"; readonly item: ComposerFileAttachment }
  | {
      readonly kind: "preview-annotation";
      readonly item: ComposerThreadDraftState["previewAnnotations"][number];
      readonly screenshot?: ComposerImageAttachment | undefined;
    }
  | {
      readonly kind: "review-comment";
      readonly item: ComposerThreadDraftState["reviewComments"][number];
    }
  | {
      readonly kind: "terminal";
      readonly item: ComposerThreadDraftState["terminalContexts"][number];
    }
  | {
      readonly kind: "thread";
      readonly item: ComposerThreadDraftState["threadContexts"][number];
    }
  | {
      readonly kind: "environment";
      readonly item: ComposerThreadDraftState["environmentContexts"][number];
    };

function succeedWithReference(reference: ComposerContextReference): RegisterV2ObjectDropResult {
  return {
    ok: true,
    reference,
    markdown: formatInlineContextReference(reference),
  };
}

function findSourceInDraft(
  draft: ComposerThreadDraftState | null | undefined,
  contextId: string,
): DraftSourceMatch | null {
  if (!draft) return null;
  const image = draft.images.find(
    (entry) => toKindScopedComposerContextId("image", entry.id) === contextId,
  );
  if (image) return { kind: "image", item: image };

  const file = draft.files.find(
    (entry) => toKindScopedComposerContextId("file", entry.id) === contextId,
  );
  if (file) return { kind: "file", item: file };

  const annotation = draft.previewAnnotations.find(
    (entry) => previewAnnotationContextId(entry.id) === contextId,
  );
  if (annotation) {
    const screenshot = draft.images.find((entry) => entry.id === annotation.id);
    return { kind: "preview-annotation", item: annotation, screenshot };
  }

  const reviewComment = draft.reviewComments.find(
    (entry) => reviewCommentContextId(entry.id) === contextId,
  );
  if (reviewComment) return { kind: "review-comment", item: reviewComment };

  const terminal = draft.terminalContexts.find(
    (entry) => terminalContextReference(entry).contextId === contextId,
  );
  if (terminal) return { kind: "terminal", item: terminal };

  const threadRecord = draft.threadContexts.find((entry) => entry.contextId === contextId);
  if (threadRecord) return { kind: "thread", item: threadRecord };

  const envRecord = draft.environmentContexts.find((entry) => entry.contextId === contextId);
  if (envRecord) return { kind: "environment", item: envRecord };

  return null;
}

function cloneImageAttachmentForDraft(image: ComposerImageAttachment): ComposerImageAttachment {
  const shouldMintBlobUrl =
    image.previewUrl.startsWith("blob:") &&
    image.file instanceof Blob &&
    typeof URL !== "undefined" &&
    typeof URL.createObjectURL === "function";
  return {
    ...image,
    previewUrl: shouldMintBlobUrl ? URL.createObjectURL(image.file) : image.previewUrl,
  };
}

function buildEditFileReviewComment(filePath: string, commentId: string): ReviewCommentContext {
  const normalizedPath = filePath.replaceAll("\\", "/");
  return {
    id: commentId,
    sectionId: `file:${normalizedPath}`,
    // oxlint-disable-next-line cobyte/no-untranslated-copy -- stored in the review comment record sent to the agent
    sectionTitle: "File comment",
    filePath: normalizedPath,
    startIndex: 0,
    endIndex: 0,
    // oxlint-disable-next-line cobyte/no-untranslated-copy -- stored in the review comment record sent to the agent
    rangeLabel: "File",
    text: "",
    diff: "",
    fenceLanguage: inferReviewCommentFenceLanguage(normalizedPath),
  };
}

function resolveCrossComposerSourceDraft(
  payload: V2ObjectDragPayload,
): ComposerThreadDraftState | null {
  const state = useComposerDraftStore.getState();
  if (payload.sourceDraftKey) {
    const byKey = state.draftsByThreadKey[payload.sourceDraftKey];
    if (byKey) return byKey;
  }
  if (payload.sourceEnvironmentId && payload.sourceThreadId) {
    return state.getComposerDraft(
      scopeThreadRef(
        EnvironmentId.make(payload.sourceEnvironmentId),
        ThreadId.make(payload.sourceThreadId),
      ),
    );
  }
  return null;
}

function importDraftSourceMatch(
  match: DraftSourceMatch,
  input: RegisterV2ObjectDropInput,
): RegisterV2ObjectDropResult {
  const store = useComposerDraftStore.getState();
  const targetAttachmentDraft = store.getComposerDraft(input.attachmentDraftTarget);
  const targetComposerDraft = store.getComposerDraft(input.composerDraftTarget);

  switch (match.kind) {
    case "image": {
      const existing = targetAttachmentDraft?.images.find(
        (candidate) =>
          candidate.id === match.item.id ||
          composerImageDedupKey(candidate) === composerImageDedupKey(match.item),
      );
      if (existing) {
        return succeedWithReference(imageContextReference(existing));
      }
      const cloned = cloneImageAttachmentForDraft(match.item);
      const accepted = store.addImages(input.attachmentDraftTarget, [cloned]);
      if (!accepted.includes(cloned.id)) {
        return { ok: false, reason: "attachment-rejected" };
      }
      return succeedWithReference(imageContextReference(cloned));
    }

    case "file": {
      const existing = targetAttachmentDraft?.files.find(
        (candidate) =>
          candidate.id === match.item.id ||
          composerFileDedupKey(candidate) === composerFileDedupKey(match.item),
      );
      if (existing) {
        return succeedWithReference(fileContextReference(existing));
      }
      const cloned: ComposerFileAttachment = { ...match.item };
      const accepted = store.addFiles(input.attachmentDraftTarget, [cloned], {
        appendReference: false,
      });
      if (!accepted.includes(cloned.id)) {
        return { ok: false, reason: "attachment-rejected" };
      }
      return succeedWithReference(fileContextReference(cloned));
    }

    case "preview-annotation": {
      const existing = targetComposerDraft?.previewAnnotations.find(
        (candidate) => candidate.id === match.item.id,
      );
      if (!existing) {
        if (match.screenshot) {
          const hasScreenshot = targetAttachmentDraft?.images.some(
            (candidate) => candidate.id === match.screenshot?.id,
          );
          if (!hasScreenshot) {
            store.addImages(input.attachmentDraftTarget, [
              cloneImageAttachmentForDraft(match.screenshot),
            ]);
          }
        }
        store.addPreviewAnnotation(
          input.composerDraftTarget,
          { ...match.item },
          { appendReference: false },
        );
      }
      const ref = previewAnnotationContextReference(existing ?? match.item);
      return succeedWithReference({
        ...ref,
        label: input.payload.label || ref.label,
      });
    }

    case "review-comment": {
      const existing = targetComposerDraft?.reviewComments.find(
        (candidate) => candidate.id === match.item.id,
      );
      if (!existing) {
        store.addReviewComment(
          input.composerDraftTarget,
          { ...match.item },
          { appendReference: false },
        );
      }
      const ref = reviewCommentContextReference(existing ?? match.item);
      return succeedWithReference({
        ...ref,
        label: input.payload.label || ref.label,
      });
    }

    case "terminal": {
      const existing = targetComposerDraft?.terminalContexts.find(
        (candidate) =>
          candidate.id === match.item.id ||
          (candidate.terminalId === match.item.terminalId &&
            candidate.lineStart === match.item.lineStart &&
            candidate.lineEnd === match.item.lineEnd),
      );
      if (existing) {
        return succeedWithReference(terminalContextReference(existing));
      }
      const cloned = {
        ...match.item,
        ...(input.targetThreadId ? { threadId: input.targetThreadId } : {}),
      };
      store.addTerminalContexts(input.composerDraftTarget, [cloned], { appendReference: false });
      const stored = useComposerDraftStore
        .getState()
        .getComposerDraft(input.composerDraftTarget)
        ?.terminalContexts.find(
          (candidate) =>
            candidate.id === cloned.id ||
            (candidate.terminalId === cloned.terminalId &&
              candidate.lineStart === cloned.lineStart &&
              candidate.lineEnd === cloned.lineEnd),
        );
      if (!stored) {
        return { ok: false, reason: "missing-source-record" };
      }
      return succeedWithReference(terminalContextReference(stored));
    }

    case "thread": {
      const existing = targetAttachmentDraft?.threadContexts.find(
        (candidate) =>
          candidate.environmentId === match.item.environmentId &&
          candidate.threadId === match.item.threadId,
      );
      const effective = existing ?? { ...match.item };
      if (!existing) {
        store.addThreadContexts(input.attachmentDraftTarget, [effective], {
          appendReference: false,
        });
      }
      return succeedWithReference(threadContextReference(effective));
    }

    case "environment": {
      const existing = targetComposerDraft?.environmentContexts.find(
        (candidate) => candidate.environmentId === match.item.environmentId,
      );
      const effective = existing ?? { ...match.item };
      if (!existing) {
        store.addEnvironmentContexts(input.composerDraftTarget, [effective], {
          appendReference: false,
        });
      }
      return succeedWithReference(environmentContextReference(effective));
    }
  }
}

/**
 * Registers or deduplicates the backing Layer-1 draft record/attachment before returning the
 * matching Layer-2 `cobyte-context://` inline reference so provider projection never emits
 * `unavailable="true"` markers.
 */
export function registerV2ObjectDropInComposerDraft(
  input: RegisterV2ObjectDropInput,
): RegisterV2ObjectDropResult {
  const { payload } = input;
  const store = useComposerDraftStore.getState();

  if (payload.objectKind === "thread" || payload.objectKind === "subagent") {
    const rawThreadId = payload.threadId?.trim();
    const rawEnvId = payload.environmentId?.trim() || input.targetEnvironmentId;
    if (!rawThreadId || !rawEnvId) {
      return { ok: false, reason: "missing-thread-identity" };
    }
    const ref = scopeThreadRef(EnvironmentId.make(rawEnvId), ThreadId.make(rawThreadId));
    const existing = store
      .getComposerDraft(input.attachmentDraftTarget)
      ?.threadContexts.find(
        (candidate) =>
          candidate.environmentId === ref.environmentId && candidate.threadId === ref.threadId,
      );
    if (existing) {
      return succeedWithReference(threadContextReference(existing));
    }
    const title = input.resolveThreadTitle?.(ref) ?? payload.label;
    const record = threadContextRecord(ref, title);
    store.addThreadContexts(input.attachmentDraftTarget, [record], { appendReference: false });
    return succeedWithReference(threadContextReference(record));
  }

  if (payload.objectKind === "edit-file") {
    const rawPath = payload.filePath?.trim();
    if (!rawPath) {
      return { ok: false, reason: "missing-file-path" };
    }
    const normalizedPath = rawPath.replaceAll("\\", "/");
    const commentId = `edit-file:${normalizedPath}`;
    const existing = store
      .getComposerDraft(input.composerDraftTarget)
      ?.reviewComments.find((candidate) => candidate.id === commentId);
    const comment = existing ?? buildEditFileReviewComment(normalizedPath, commentId);
    if (!existing) {
      store.addReviewComment(input.composerDraftTarget, comment, { appendReference: false });
    }
    return succeedWithReference({
      kind: "review-comment",
      contextId: reviewCommentContextId(comment.id),
      label: payload.label,
    });
  }

  if (payload.objectKind === "diff-range") {
    const targetDraft = store.getComposerDraft(input.composerDraftTarget);
    if (payload.contextId) {
      const existingByContextId = targetDraft?.reviewComments.find(
        (candidate) => reviewCommentContextId(candidate.id) === payload.contextId,
      );
      if (existingByContextId) {
        return succeedWithReference({
          kind: "review-comment",
          contextId: reviewCommentContextId(existingByContextId.id),
          label: payload.label,
        });
      }
    }
    const rawPath = payload.filePath?.trim();
    if (!rawPath) {
      return { ok: false, reason: "missing-file-path" };
    }
    const normalizedPath = rawPath.replaceAll("\\", "/");
    const commentId = `diff-range:${normalizedPath}:${payload.label}`;
    const existing = targetDraft?.reviewComments.find((candidate) => candidate.id === commentId);
    const comment = existing ?? buildEditFileReviewComment(normalizedPath, commentId);
    if (!existing) {
      store.addReviewComment(input.composerDraftTarget, comment, { appendReference: false });
    }
    return succeedWithReference({
      kind: "review-comment",
      contextId: reviewCommentContextId(comment.id),
      label: payload.label,
    });
  }

  if (payload.objectKind === "preview-annotation" || payload.objectKind === "composer-source") {
    const contextId = payload.contextId?.trim();
    if (!contextId) {
      return { ok: false, reason: "missing-source-record" };
    }

    const isCrossComposer = Boolean(
      payload.sourceDraftKey && payload.sourceDraftKey !== input.targetDraftKey,
    );

    if (!isCrossComposer) {
      const targetComposerDraft = store.getComposerDraft(input.composerDraftTarget);
      const targetAttachmentDraft = store.getComposerDraft(input.attachmentDraftTarget);
      const found =
        findSourceInDraft(targetAttachmentDraft, contextId) ??
        findSourceInDraft(targetComposerDraft, contextId);
      if (!found) {
        return { ok: false, reason: "missing-source-record" };
      }
      return importDraftSourceMatch(found, input);
    }

    const sourceDraft = resolveCrossComposerSourceDraft(payload);
    const found = findSourceInDraft(sourceDraft, contextId);
    if (!found) {
      return { ok: false, reason: "missing-source-record" };
    }
    return importDraftSourceMatch(found, input);
  }

  return { ok: false, reason: "missing-source-record" };
}
