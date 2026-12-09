import { scopedThreadKey, scopeThreadRef } from "@cobyte/client-runtime/environment";
import { EnvironmentId, ThreadId, type ComposerContextId } from "@cobyte/contracts";
import {
  collectComposerContextReferences,
  formatComposerContextReference,
  projectComposerContextForProvider,
  toKindScopedComposerContextId,
} from "@cobyte/shared/composerContextReferences";
import { describe, expect, it } from "vite-plus/test";

import { useComposerDraftStore } from "~/composerDraftStore";
import { buildMessageContext } from "./composerContextRecords";
import { registerV2ObjectDropInComposerDraft } from "./v2ComposerDropRegistration";
import {
  V2_OBJECT_DRAG_MIME,
  buildInlineReferenceMarkdownForObjectDrop,
  countInlineRefsByContextId,
  decodeV2ObjectDragPayload,
  deriveLayer1SourceRefStates,
  encodeV2ObjectDragPayload,
  getInlineRefCount,
  getLayer1SourceRefState,
  removeSourceAndStripAllInlineRefs,
  removeSourceAndStripAllInlineRefsWithCursor,
  resolveInlineReferenceForObjectDrop,
  resolveSpatialPanelForV2ObjectDrag,
} from "./v2ComposerTwoLayerRefs";

describe("v2ComposerTwoLayerRefs", () => {
  it("tracks duplicate inline references with exact refCount transitions 2 -> 1 -> 0", () => {
    const contextId = toKindScopedComposerContextId("file", "src/app.ts");
    const link = formatComposerContextReference({
      kind: "file",
      contextId,
      label: "app.ts",
    });

    const promptTwoRefs = `Compare ${link} with the older copy of ${link} please.`;
    expect(countInlineRefsByContextId(promptTwoRefs)).toEqual({ [contextId]: 2 });
    expect(getInlineRefCount(promptTwoRefs, contextId)).toBe(2);
    expect(getLayer1SourceRefState(promptTwoRefs, contextId)).toEqual({
      contextId,
      refCount: 2,
      hasInlineRef: true,
    });

    // Backspace the second inline chip: refCount drops 2 -> 1 so Layer-1 `↳` stays lit.
    const promptOneRef = `Compare ${link} with the older copy please.`;
    expect(countInlineRefsByContextId(promptOneRef)).toEqual({ [contextId]: 1 });
    expect(getInlineRefCount(promptOneRef, contextId)).toBe(1);
    expect(getLayer1SourceRefState(promptOneRef, contextId)).toEqual({
      contextId,
      refCount: 1,
      hasInlineRef: true,
    });

    // Backspace the last inline chip: refCount drops 1 -> 0 so `↳` turns off while source stays.
    const promptZeroRefs = "Compare with the older copy please.";
    expect(countInlineRefsByContextId(promptZeroRefs)).toEqual({});
    expect(getInlineRefCount(promptZeroRefs, contextId)).toBe(0);
    expect(getLayer1SourceRefState(promptZeroRefs, contextId)).toEqual({
      contextId,
      refCount: 0,
      hasInlineRef: false,
    });
  });

  it("derives independent Layer-1 ref states across multiple sources and guards prototype keys", () => {
    const fileId = "file_alpha" as ComposerContextId;
    const threadId = "thread_beta" as ComposerContextId;
    const unusedId = "terminal_gamma" as ComposerContextId;

    const fileLink = formatComposerContextReference({
      kind: "file",
      contextId: fileId,
      label: "alpha.ts",
    });
    const threadLink = formatComposerContextReference({
      kind: "thread",
      contextId: threadId,
      label: "Beta thread",
    });
    const prompt = `${fileLink} ${threadLink} ${fileLink}`;

    expect(deriveLayer1SourceRefStates(prompt, [fileId, threadId, unusedId])).toEqual([
      { contextId: fileId, refCount: 2, hasInlineRef: true },
      { contextId: threadId, refCount: 1, hasInlineRef: true },
      { contextId: unusedId, refCount: 0, hasInlineRef: false },
    ]);
    expect(getInlineRefCount(prompt, "toString")).toBe(0);
    expect(getInlineRefCount(prompt, "constructor")).toBe(0);
  });

  it("atomically strips all inline links for a removed Layer-1 source without touching others", () => {
    const targetId = "file_target" as ComposerContextId;
    const keepId = "thread_keep" as ComposerContextId;
    const targetLink = formatComposerContextReference({
      kind: "file",
      contextId: targetId,
      label: "target.ts",
    });
    const keepLink = formatComposerContextReference({
      kind: "thread",
      contextId: keepId,
      label: "Keep thread",
    });

    const prompt = `Review ${targetLink}, cross-check ${keepLink}, and re-verify ${targetLink} again.`;
    const cleaned = removeSourceAndStripAllInlineRefs(prompt, targetId);

    expect(getInlineRefCount(cleaned, targetId)).toBe(0);
    expect(getInlineRefCount(cleaned, keepId)).toBe(1);
    expect(collectComposerContextReferences(cleaned).map((occ) => occ.contextId)).toEqual([keepId]);
    expect(cleaned).not.toContain(targetId);

    const withCursor = removeSourceAndStripAllInlineRefsWithCursor(prompt, targetId);
    expect(withCursor.prompt).toBe(cleaned);
    expect(withCursor.removedCount).toBe(2);
    expect(withCursor.cursor).toBeGreaterThanOrEqual(0);
  });

  it("encodes and decodes V2_OBJECT_DRAG_MIME payloads while rejecting plain text and malformed inputs", () => {
    expect(V2_OBJECT_DRAG_MIME).toBe("application/x-cobyte-v2-object");

    const encoded = encodeV2ObjectDragPayload({
      objectKind: "edit-file",
      contextId: "file_src_index",
      inlineKind: "file",
      label: "  index.ts  ",
      filePath: "apps/web/src/index.ts",
      environmentId: "env_local",
      threadId: "thread_1",
      sourceEnvironmentId: "env_local",
      sourceThreadId: "thread_1",
      itemId: "item_edit_1",
      revision: "rev_3",
    });

    expect(decodeV2ObjectDragPayload(encoded)).toEqual({
      objectKind: "edit-file",
      contextId: "file_src_index",
      inlineKind: "file",
      label: "index.ts",
      filePath: "apps/web/src/index.ts",
      environmentId: "env_local",
      threadId: "thread_1",
      sourceEnvironmentId: "env_local",
      sourceThreadId: "thread_1",
      itemId: "item_edit_1",
      revision: "rev_3",
    });

    // Plain text drops must never be misread as V2 drag payloads.
    expect(decodeV2ObjectDragPayload("hello plain text")).toBeNull();
    expect(decodeV2ObjectDragPayload("apps/web/src/index.ts")).toBeNull();
    expect(decodeV2ObjectDragPayload("")).toBeNull();
    expect(decodeV2ObjectDragPayload(null)).toBeNull();
    expect(decodeV2ObjectDragPayload(undefined)).toBeNull();
    expect(decodeV2ObjectDragPayload("{not valid json")).toBeNull();
    expect(decodeV2ObjectDragPayload("[]")).toBeNull();
    expect(
      decodeV2ObjectDragPayload(JSON.stringify({ objectKind: "unknown-kind", label: "x" })),
    ).toBeNull();
    expect(
      decodeV2ObjectDragPayload(JSON.stringify({ objectKind: "thread", label: "   " })),
    ).toBeNull();
    expect(
      decodeV2ObjectDragPayload(
        JSON.stringify({ objectKind: "edit-file", label: "a.ts", inlineKind: "INVALID KIND!" }),
      ),
    ).toBeNull();
    expect(
      decodeV2ObjectDragPayload(
        JSON.stringify({ objectKind: "edit-file", label: "a.ts", filePath: 123 }),
      ),
    ).toBeNull();
    expect(
      decodeV2ObjectDragPayload(
        JSON.stringify({ objectKind: "edit-file", label: "a.ts", itemId: 42 }),
      ),
    ).toBeNull();
    expect(
      decodeV2ObjectDragPayload(
        JSON.stringify({ objectKind: "edit-file", label: "a.ts", revision: false }),
      ),
    ).toBeNull();
  });

  it("builds exact cobyte-context:// Markdown links matching shared reference format", () => {
    const fileDrop = buildInlineReferenceMarkdownForObjectDrop({
      objectKind: "edit-file",
      label: "ChatComposer.tsx",
      filePath: "apps/web/src/components/ChatComposer.tsx",
    });
    const expectedFileRef = resolveInlineReferenceForObjectDrop({
      objectKind: "edit-file",
      label: "ChatComposer.tsx",
      filePath: "apps/web/src/components/ChatComposer.tsx",
    });

    expect(fileDrop).toBe(
      formatComposerContextReference({
        kind: expectedFileRef.kind,
        contextId: expectedFileRef.contextId as ComposerContextId,
        label: expectedFileRef.label,
      }),
    );
    expect(fileDrop).toContain("](cobyte-context://v1/file/");

    const imageDrop = buildInlineReferenceMarkdownForObjectDrop({
      objectKind: "composer-source",
      contextId: "image_shot1",
      inlineKind: "image",
      label: "screenshot.png",
    });
    expect(imageDrop).toBe("![screenshot.png](cobyte-context://v1/image/image_shot1)");

    const threadDrop = buildInlineReferenceMarkdownForObjectDrop({
      objectKind: "thread",
      threadId: "thr_42",
      label: "Fix [parser]",
    });
    const parsedThreadRefs = collectComposerContextReferences(threadDrop);
    expect(parsedThreadRefs).toHaveLength(1);
    expect(parsedThreadRefs[0]).toMatchObject({
      kind: "thread",
      contextId: toKindScopedComposerContextId("thread", "thr_42"),
      label: "Fix parser",
      image: false,
    });

    const diffDrop = buildInlineReferenceMarkdownForObjectDrop({
      objectKind: "diff-range",
      filePath: "apps/web/src/lib/utils.ts",
      label: "utils.ts L10-L24",
    });
    expect(diffDrop).toContain("](cobyte-context://v1/review-comment/");

    const subagentDrop = buildInlineReferenceMarkdownForObjectDrop({
      objectKind: "subagent",
      threadId: "sub_9",
      label: "Researcher",
    });
    expect(subagentDrop).toContain("](cobyte-context://v1/thread/");

    const annotationDrop = buildInlineReferenceMarkdownForObjectDrop({
      objectKind: "preview-annotation",
      contextId: "ann_7",
      label: "Checkout CTA",
    });
    expect(annotationDrop).toBe("[Checkout CTA](cobyte-context://v1/preview-annotation/ann_7)");
  });

  it("resolves spatial dock panels only for thread and edit-file V2 object drags", () => {
    const threadPanel = resolveSpatialPanelForV2ObjectDrag({
      objectKind: "thread",
      environmentId: "env-local",
      threadId: "thread-9",
      label: "Investigate sync",
    });
    expect(threadPanel).toMatchObject({
      id: "session:env-local:thread-9",
      kind: "session",
      environmentId: "env-local",
      threadId: "thread-9",
      title: "Investigate sync",
    });

    const diffPanel = resolveSpatialPanelForV2ObjectDrag({
      objectKind: "edit-file",
      filePath: "apps/web/src/components/chat/ChatComposer.tsx",
      label: "ChatComposer.tsx",
    });
    expect(diffPanel).toMatchObject({
      id: "diff:apps/web/src/components/chat/ChatComposer.tsx",
      kind: "diff",
      targetId: "apps/web/src/components/chat/ChatComposer.tsx",
      title: "ChatComposer.tsx",
    });

    const boundDiffPanel = resolveSpatialPanelForV2ObjectDrag({
      objectKind: "edit-file",
      filePath: "src/alpha.ts",
      label: "src/alpha.ts",
      sourceEnvironmentId: "env-local",
      sourceThreadId: "thread-1",
      itemId: "item-file-a",
      revision: "rev-1",
    });
    expect(boundDiffPanel).toMatchObject({
      id: "diff:env-local:thread-1:item-file-a:src/alpha.ts",
      kind: "diff",
      targetId: "src/alpha.ts",
      environmentId: "env-local",
      threadId: "thread-1",
      diffItemId: "item-file-a",
      diffRevision: "rev-1",
      title: "src/alpha.ts",
    });

    expect(
      resolveSpatialPanelForV2ObjectDrag({
        objectKind: "composer-source",
        contextId: "image_shot1",
        inlineKind: "image",
        label: "shot.png",
      }),
    ).toBeNull();
    expect(
      resolveSpatialPanelForV2ObjectDrag({
        objectKind: "preview-annotation",
        contextId: "ann_1",
        label: "CTA",
      }),
    ).toBeNull();
    expect(
      resolveSpatialPanelForV2ObjectDrag({
        objectKind: "subagent",
        environmentId: "env-local",
        threadId: "sub-1",
        label: "Worker",
      }),
    ).toBeNull();
  });

  it("registers real Layer-1 draft records for edit-file, thread, and cross-composer drops with zero unavailable markers and deduplicates repeated drops", () => {
    const envId = EnvironmentId.make("env-local");
    const targetRef = scopeThreadRef(envId, ThreadId.make("target-thread"));
    const sourceRef = scopeThreadRef(envId, ThreadId.make("source-thread"));
    const targetKey = scopedThreadKey(targetRef);
    const sourceKey = scopedThreadKey(sourceRef);

    const store = useComposerDraftStore.getState();
    store.clearComposerContent(targetRef);
    store.clearComposerContent(sourceRef);

    // Seed a real file attachment and image in the source composer draft for cross-composer drags.
    const sampleFile = new File(["export const x = 1;"], "config.ts", { type: "text/plain" });
    store.addFiles(
      sourceRef,
      [
        {
          type: "file",
          id: "file-src-1",
          name: "config.ts",
          mimeType: "text/plain",
          sizeBytes: sampleFile.size,
          file: sampleFile,
        },
      ],
      { appendReference: false },
    );
    const sampleImageFile = new File([new Uint8Array([137, 80, 78, 71])], "shot.png", {
      type: "image/png",
    });
    store.addImages(sourceRef, [
      {
        type: "image",
        id: "img-src-1",
        name: "shot.png",
        mimeType: "image/png",
        sizeBytes: sampleImageFile.size,
        previewUrl: "data:image/png;base64,iVBORw0KGgo=",
        file: sampleImageFile,
      },
    ]);

    // 1. Edit-file drop into empty target composer registers a deduplicated review-comment record.
    const editDrop1 = registerV2ObjectDropInComposerDraft({
      payload: {
        objectKind: "edit-file",
        filePath: "apps/web/src/components/chat/ChatComposer.tsx",
        label: "ChatComposer.tsx",
      },
      targetEnvironmentId: envId,
      targetThreadId: targetRef.threadId,
      composerDraftTarget: targetRef,
      attachmentDraftTarget: targetRef,
      targetDraftKey: targetKey,
    });
    const editDrop2 = registerV2ObjectDropInComposerDraft({
      payload: {
        objectKind: "edit-file",
        filePath: "apps/web/src/components/chat/ChatComposer.tsx",
        label: "ChatComposer.tsx",
      },
      targetEnvironmentId: envId,
      targetThreadId: targetRef.threadId,
      composerDraftTarget: targetRef,
      attachmentDraftTarget: targetRef,
      targetDraftKey: targetKey,
    });
    expect(editDrop1.ok).toBe(true);
    expect(editDrop2.ok).toBe(true);
    if (!editDrop1.ok || !editDrop2.ok) throw new Error("expected edit-file registration");
    expect(editDrop1.reference.contextId).toBe(editDrop2.reference.contextId);

    // Invalid edit-file without filePath is rejected cleanly.
    const invalidEdit = registerV2ObjectDropInComposerDraft({
      payload: { objectKind: "edit-file", label: "Broken.tsx" },
      targetEnvironmentId: envId,
      targetThreadId: targetRef.threadId,
      composerDraftTarget: targetRef,
      attachmentDraftTarget: targetRef,
      targetDraftKey: targetKey,
    });
    expect(invalidEdit).toEqual({ ok: false, reason: "missing-file-path" });

    // 2. Directory thread drop registers a deduplicated ThreadContextRecord.
    const threadDrop1 = registerV2ObjectDropInComposerDraft({
      payload: {
        objectKind: "thread",
        environmentId: envId,
        threadId: "dir-thread-42",
        label: "Audit seam ledger",
      },
      targetEnvironmentId: envId,
      targetThreadId: targetRef.threadId,
      composerDraftTarget: targetRef,
      attachmentDraftTarget: targetRef,
      targetDraftKey: targetKey,
    });
    const threadDrop2 = registerV2ObjectDropInComposerDraft({
      payload: {
        objectKind: "thread",
        environmentId: envId,
        threadId: "dir-thread-42",
        label: "Audit seam ledger",
      },
      targetEnvironmentId: envId,
      targetThreadId: targetRef.threadId,
      composerDraftTarget: targetRef,
      attachmentDraftTarget: targetRef,
      targetDraftKey: targetKey,
    });
    expect(threadDrop1.ok).toBe(true);
    expect(threadDrop2.ok).toBe(true);
    if (!threadDrop1.ok || !threadDrop2.ok) throw new Error("expected thread registration");
    expect(threadDrop1.reference.contextId).toBe(threadDrop2.reference.contextId);

    // 3. Cross-composer composer-source drops clone real attachments and deduplicate repeated drops.
    const fileSourceContextId = toKindScopedComposerContextId("file", "file-src-1");
    const crossFile1 = registerV2ObjectDropInComposerDraft({
      payload: decodeV2ObjectDragPayload(
        encodeV2ObjectDragPayload({
          objectKind: "composer-source",
          contextId: fileSourceContextId,
          inlineKind: "file",
          label: "config.ts",
          sourceDraftKey: sourceKey,
          sourceEnvironmentId: envId,
          sourceThreadId: sourceRef.threadId,
        }),
      )!,
      targetEnvironmentId: envId,
      targetThreadId: targetRef.threadId,
      composerDraftTarget: targetRef,
      attachmentDraftTarget: targetRef,
      targetDraftKey: targetKey,
    });
    const crossFile2 = registerV2ObjectDropInComposerDraft({
      payload: {
        objectKind: "composer-source",
        contextId: fileSourceContextId,
        inlineKind: "file",
        label: "config.ts",
        sourceDraftKey: sourceKey,
      },
      targetEnvironmentId: envId,
      targetThreadId: targetRef.threadId,
      composerDraftTarget: targetRef,
      attachmentDraftTarget: targetRef,
      targetDraftKey: targetKey,
    });
    expect(crossFile1.ok).toBe(true);
    expect(crossFile2.ok).toBe(true);
    if (!crossFile1.ok || !crossFile2.ok) throw new Error("expected cross-composer file import");
    expect(crossFile1.reference.contextId).toBe(crossFile2.reference.contextId);

    const imageSourceContextId = toKindScopedComposerContextId("image", "img-src-1");
    const crossImage = registerV2ObjectDropInComposerDraft({
      payload: {
        objectKind: "composer-source",
        contextId: imageSourceContextId,
        inlineKind: "image",
        label: "shot.png",
        sourceDraftKey: sourceKey,
      },
      targetEnvironmentId: envId,
      targetThreadId: targetRef.threadId,
      composerDraftTarget: targetRef,
      attachmentDraftTarget: targetRef,
      targetDraftKey: targetKey,
    });
    expect(crossImage.ok).toBe(true);
    if (!crossImage.ok) throw new Error("expected cross-composer image import");

    // 4. Unresolvable/deleted cross-composer source refuses insertion cleanly.
    const missingCross = registerV2ObjectDropInComposerDraft({
      payload: {
        objectKind: "composer-source",
        contextId: "file_deleted_source",
        inlineKind: "file",
        label: "gone.ts",
        sourceDraftKey: sourceKey,
      },
      targetEnvironmentId: envId,
      targetThreadId: targetRef.threadId,
      composerDraftTarget: targetRef,
      attachmentDraftTarget: targetRef,
      targetDraftKey: targetKey,
    });
    expect(missingCross).toEqual({ ok: false, reason: "missing-source-record" });

    // Verify Layer-1 deduplication counts, Layer-2 refCounts, and provider projection with ZERO unavailable="true".
    const targetDraft = useComposerDraftStore.getState().getComposerDraft(targetRef)!;
    expect(targetDraft.reviewComments).toHaveLength(1);
    expect(targetDraft.threadContexts).toHaveLength(1);
    expect(targetDraft.files).toHaveLength(1);
    expect(targetDraft.images).toHaveLength(1);

    const assembledPrompt = [
      editDrop1.markdown,
      editDrop2.markdown,
      threadDrop1.markdown,
      threadDrop2.markdown,
      crossFile1.markdown,
      crossFile2.markdown,
      crossImage.markdown,
    ].join(" ");
    expect(getInlineRefCount(assembledPrompt, editDrop1.reference.contextId)).toBe(2);
    expect(getInlineRefCount(assembledPrompt, threadDrop1.reference.contextId)).toBe(2);
    expect(getInlineRefCount(assembledPrompt, crossFile1.reference.contextId)).toBe(2);
    expect(getInlineRefCount(assembledPrompt, crossImage.reference.contextId)).toBe(1);

    const outgoingContext = buildMessageContext({
      terminalContexts: targetDraft.terminalContexts,
      reviewComments: targetDraft.reviewComments,
      previewAnnotations: targetDraft.previewAnnotations,
      threadContexts: targetDraft.threadContexts,
      environmentContexts: targetDraft.environmentContexts,
      replyTo: targetDraft.replyTo,
      attachments: [...targetDraft.images, ...targetDraft.files].map((attachment) => ({
        attachment,
        attachmentId: attachment.id,
      })),
    });
    expect(outgoingContext).toBeDefined();
    expect(outgoingContext!.records).toHaveLength(4);

    const projected = projectComposerContextForProvider({
      text: assembledPrompt,
      records: outgoingContext!.records,
    });
    expect(projected).not.toContain('unavailable="true"');
    expect(projected).toContain("ChatComposer.tsx");
    expect(projected).toContain("dir-thread-42");
    expect(projected).toContain("config.ts");
    expect(projected).toContain("shot.png");

    store.clearComposerContent(targetRef);
    store.clearComposerContent(sourceRef);
  });
});
