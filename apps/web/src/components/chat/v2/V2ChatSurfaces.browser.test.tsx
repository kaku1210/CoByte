import { scopedThreadKey, scopeThreadRef } from "@cobyte/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@cobyte/contracts";
import {
  formatComposerContextReference,
  projectComposerContextForProvider,
  toKindScopedComposerContextId,
} from "@cobyte/shared/composerContextReferences";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { useComposerDraftStore } from "~/composerDraftStore";
import { buildMessageContext } from "~/lib/composerContextRecords";
import { registerV2ObjectDropInComposerDraft } from "~/lib/v2ComposerDropRegistration";
import {
  V2_OBJECT_DRAG_MIME,
  countInlineRefsByContextId,
  decodeV2ObjectDragPayload,
  removeSourceAndStripAllInlineRefs,
} from "~/lib/v2ComposerTwoLayerRefs";
import { render } from "../../../../test/render";
import {
  V2ComposerFourInOnePopover,
  V2RunningQueueAndStopControls,
  type V2PopoverModel,
} from "./V2ComposerFourInOnePopover";
import { V2ComposerTopShelf, type V2ComposerSource } from "./V2ComposerTopShelfAndMarkup";
import { V2SeparatedApprovalRibbons } from "./V2PinnedComposerRibbons";
import { V2SessionHeader } from "./V2SessionHeader";

describe("V2ChatSurfaces (Blocks 2-5 Chromium verification)", () => {
  it("strictly separates control-plane one-time Approve/Reject from provider Always allow", async () => {
    const onControlApprove = vi.fn();
    const onControlReject = vi.fn();
    await using controlScreen = await render(
      <V2SeparatedApprovalRibbons
        controlPlaneApproval={{
          requestId: "cp-1",
          summary: "Disable builtin.egress-guard firewall",
          ttlSeconds: 540,
          onApprove: onControlApprove,
          onReject: onControlReject,
        }}
        providerApproval={null}
      />,
    );

    const cpRibbon = controlScreen.container.querySelector('[data-contract="control-plane"]');
    expect(cpRibbon).not.toBeNull();
    await expect.element(controlScreen.getByRole("button", { name: "Approve" })).toBeVisible();
    await expect.element(controlScreen.getByRole("button", { name: "Reject" })).toBeVisible();
    expect(controlScreen.getByText(/always allow/i).query()).toBeNull();

    await controlScreen.getByRole("button", { name: "Approve" }).click();
    expect(onControlApprove).toHaveBeenCalledTimes(1);
    await controlScreen.getByRole("button", { name: "Reject" }).click();
    expect(onControlReject).toHaveBeenCalledTimes(1);

    const onProviderApprove = vi.fn();
    const onProviderAlways = vi.fn();
    const onProviderDecline = vi.fn();
    await using providerScreen = await render(
      <V2SeparatedApprovalRibbons
        controlPlaneApproval={null}
        providerApproval={{
          requestId: "prov-1",
          summary: "Run shell command: vp test",
          supportsAcceptForSession: true,
          alwaysAllowScopeLabel: "Allow for this session",
          onApprove: onProviderApprove,
          onAlwaysAllow: onProviderAlways,
          onDecline: onProviderDecline,
        }}
      />,
    );

    const providerRibbon = providerScreen.container.querySelector('[data-contract="provider"]');
    expect(providerRibbon).not.toBeNull();
    const alwaysTrigger = providerScreen.getByRole("button", { name: /always allow/i });
    await expect.element(alwaysTrigger).toBeVisible();
    await alwaysTrigger.click();
    await providerScreen.getByRole("button", { name: "Allow for this session" }).click();
    expect(onProviderAlways).toHaveBeenCalledWith("Allow for this session");
  });

  it("enforces two-layer refCount on Layer-2 backspaces and atomic cleanup on Layer-1 dismiss", async () => {
    const contextId = toKindScopedComposerContextId("file", "spec.md");
    const inlineToken = formatComposerContextReference({
      kind: "file",
      contextId,
      label: "spec.md",
    });

    function TwoLayerHarness() {
      const [prompt, setPrompt] = useState(`Compare ${inlineToken} with ${inlineToken}`);
      const [sources, setSources] = useState<ReadonlyArray<Omit<V2ComposerSource, "refCount">>>([
        {
          contextId,
          kind: "file",
          inlineKind: "file",
          label: "spec.md",
          note: "Architecture spec",
        },
      ]);

      const counts = countInlineRefsByContextId(prompt);
      const renderedSources: V2ComposerSource[] = sources.map((source) => ({
        ...source,
        refCount: counts[source.contextId] ?? 0,
      }));

      return (
        <div>
          <V2ComposerTopShelf
            sources={renderedSources}
            onRemoveSource={(id) => {
              setPrompt((current) => removeSourceAndStripAllInlineRefs(current, id));
              setSources((current) => current.filter((item) => item.contextId !== id));
            }}
            onInsertAtCaret={() => {
              setPrompt((current) => `${current} ${inlineToken}`);
            }}
            onSaveNote={() => undefined}
          />
          <button
            type="button"
            data-testid="backspace-one"
            onClick={() => setPrompt((current) => current.replace(inlineToken, "").trim())}
          >
            Backspace one inline ref
          </button>
          <output data-testid="prompt-value">{prompt}</output>
        </div>
      );
    }

    await using screen = await render(<TwoLayerHarness />);

    const badge = () => screen.container.querySelector(".v2-source-ref-badge");
    expect(badge()?.getAttribute("data-count")).toBe("2");

    // Backspace 1 inline chip -> refCount drops 2 -> 1, badge stays lit, Layer-1 stays mounted.
    await screen.getByTestId("backspace-one").click();
    expect(badge()?.getAttribute("data-count")).toBe("1");
    await expect.element(screen.getByText("spec.md")).toBeVisible();

    // Backspace final inline chip -> refCount drops 1 -> 0, Layer-1 source stays mounted.
    await screen.getByTestId("backspace-one").click();
    expect(badge()?.getAttribute("data-count")).toBe("0");
    await expect.element(screen.getByText("spec.md")).toBeVisible();

    // Re-insert two inline chips, then click Layer-1 × -> deletes source AND strips all inline links.
    await screen.getByRole("button", { name: /insert at caret/i }).click({ force: true });
    await screen.getByRole("button", { name: /insert at caret/i }).click({ force: true });
    expect(badge()?.getAttribute("data-count")).toBe("2");

    await screen
      .getByRole("button", { name: "Remove source and all its inline references" })
      .click({ force: true });
    expect(screen.container.querySelector(`[data-context-id="${contextId}"]`)).toBeNull();
    expect(screen.getByTestId("prompt-value").element().textContent).not.toContain(
      "cobyte-context://",
    );
  });

  it("wires Block 2 V2SessionHeader micro-menus and Block 5 4-in-1 popover + separated queue/stop controls", async () => {
    const onOpenDiff = vi.fn();
    const onSelectModel = vi.fn();
    const onPopLatest = vi.fn();
    const onStop = vi.fn();

    const models: V2PopoverModel[] = [
      {
        id: "claude-sonnet-4-6",
        label: "Claude Sonnet 4.6",
        shortLabel: "Sonnet 4.6",
        starred: true,
        hotkey: "⌘1",
        supportsFastMode: true,
        supportsEffort: true,
        traits: [
          { label: "Reasoning", on: true },
          { label: "1M Context", on: true },
        ],
      },
      {
        id: "gemini-4-neon",
        label: "Gemini 4 Neon",
        shortLabel: "Gemini 4 Neon",
        starred: false,
        supportsEffort: true,
        traits: [{ label: "Fast", on: true }],
      },
    ];

    await using screen = await render(
      <div>
        <V2SessionHeader
          status="running"
          title="Web UI V2"
          isDraft={false}
          isSideChat={false}
          branch="feat/web-ui-v2"
          prNumber={42}
          branchMenu={{
            mode: "worktree",
            path: "/repo/wt",
            onCopyPath: () => undefined,
            dirty: { files: 3, added: 120, removed: 45 },
            onOpenDiff,
            branches: ["feat/web-ui-v2", "develop"],
            onSwitchBranch: () => undefined,
            canCommit: true,
            onCommit: () => undefined,
            pushCount: 2,
            onPush: () => undefined,
            pr: { number: 42, ciState: "passing" },
            onOpenPr: () => undefined,
          }}
          slots={{
            openInEditor: { label: "VS Code", onOpen: () => undefined },
            projectScripts: { summary: "2 scripts", onOpen: () => undefined },
            threadUtilities: {
              onOpen: () => undefined,
              flyoutSlot: <div data-testid="utilities-slot">Note · Servers · Automations Body</div>,
            },
            usageFootnote: { text: "Context 42% · $0.18", onOpen: () => undefined },
          }}
          badges={[]}
          showFloatToggle
          isDocked
          onToggleFloat={() => undefined}
          canClose
          onPark={() => undefined}
          onFind={() => undefined}
        />

        <div style={{ position: "relative", marginTop: 340 }}>
          <V2ComposerFourInOnePopover
            open
            state={{
              selectedModelId: "claude-sonnet-4-6",
              effort: "high",
              fastMode: false,
              mode: "default",
              collab: "auto",
              aiReviewDeep: false,
              permission: "full",
            }}
            models={models}
            collabTemplates={[{ id: "default", label: "Default Coordinator" }]}
            onClose={() => undefined}
            onSelectModel={onSelectModel}
            onSetEffort={() => undefined}
            onToggleFastMode={() => undefined}
            onSetMode={() => undefined}
            onSetCollab={() => undefined}
            onSetCollabTemplate={() => undefined}
            onToggleAiReviewDeep={() => undefined}
            onSetPermission={() => undefined}
          />
        </div>

        <V2RunningQueueAndStopControls
          isRunning
          queued={[
            { id: "q-1", preview: "Follow up on tests" },
            { id: "q-2", preview: "Check seam gates" },
          ]}
          isSteering={false}
          onQueueNext={() => undefined}
          onPopLatest={onPopLatest}
          onSteer={() => undefined}
          onStop={onStop}
          canSend
          onSend={() => undefined}
        />
      </div>,
    );

    // Block 2: pruned branch menu -> Open Diff.
    await screen.getByRole("button", { name: /feat\/web-ui-v2/i }).click();
    await screen.getByRole("button", { name: /open diff/i }).click();
    expect(onOpenDiff).toHaveBeenCalledTimes(1);

    // Block 2: pruned `⋯` menu -> Note · Servers · Automations flyout.
    await screen.getByRole("button", { name: "Session menu" }).click({ force: true });
    await screen.getByRole("button", { name: /note · servers · automations/i }).click();
    await expect.element(screen.getByTestId("utilities-slot")).toBeVisible();
    await userEvent.keyboard("{Escape}");

    // Block 5: 4-in-1 popover -> All Models / Model Traits & Parallel flyout.
    await screen.getByRole("button", { name: /all models/i }).click();
    const searchInput = screen.getByPlaceholder("Fuzzy search models");
    await expect.element(searchInput).toBeVisible();
    await userEvent.type(searchInput, "Gemini");
    await screen.getByRole("button", { name: "Gemini 4 Neon" }).click();
    expect(onSelectModel).toHaveBeenCalledWith("gemini-4-neon");

    // Block 5: Queued · 2 pill separated cleanly from ■ Stop button.
    const queuedPill = screen.getByRole("button", { name: /2 prompts queued/i });
    const stopButton = screen.getByRole("button", { name: "Stop" });
    await expect.element(queuedPill).toBeVisible();
    await expect.element(stopButton).toBeVisible();
    await queuedPill.click();
    expect(onPopLatest).toHaveBeenCalledWith("q-2");
    expect(onStop).not.toHaveBeenCalled();
    await stopButton.click();
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it("carries sourceDraftKey on V2ComposerTopShelf dragstart so cross-composer drops register real Layer-1 records", async () => {
    const envId = EnvironmentId.make("env-local");
    const sourceRef = scopeThreadRef(envId, ThreadId.make("composer-src-1"));
    const targetRef = scopeThreadRef(envId, ThreadId.make("composer-dst-2"));
    const sourceKey = scopedThreadKey(sourceRef);
    const targetKey = scopedThreadKey(targetRef);

    const draftStore = useComposerDraftStore.getState();
    draftStore.clearComposerContent(sourceRef);
    draftStore.clearComposerContent(targetRef);

    const file = new File(["hello"], "notes.md", { type: "text/markdown" });
    draftStore.addFiles(
      sourceRef,
      [
        {
          type: "file",
          id: "shelf-file-1",
          name: "notes.md",
          mimeType: "text/markdown",
          sizeBytes: file.size,
          file,
        },
      ],
      { appendReference: false },
    );
    const sourceContextId = toKindScopedComposerContextId("file", "shelf-file-1");

    try {
      await using screen = await render(
        <V2ComposerTopShelf
          sourceDraftKey={sourceKey}
          sourceEnvironmentId={envId}
          sourceThreadId={sourceRef.threadId}
          sources={[
            {
              contextId: sourceContextId,
              kind: "file",
              inlineKind: "file",
              label: "notes.md",
              refCount: 0,
            },
          ]}
          onRemoveSource={() => undefined}
          onInsertAtCaret={() => undefined}
          onSaveNote={() => undefined}
        />,
      );

      const pillButton = screen.container.querySelector(".v2-source-pill");
      expect(pillButton).not.toBeNull();
      const transfer = new DataTransfer();
      pillButton!.dispatchEvent(
        new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: transfer }),
      );

      const decoded = decodeV2ObjectDragPayload(transfer.getData(V2_OBJECT_DRAG_MIME));
      expect(decoded).toMatchObject({
        objectKind: "composer-source",
        contextId: sourceContextId,
        inlineKind: "file",
        label: "notes.md",
        sourceDraftKey: sourceKey,
      });

      const drop1 = registerV2ObjectDropInComposerDraft({
        payload: decoded!,
        targetEnvironmentId: envId,
        targetThreadId: targetRef.threadId,
        composerDraftTarget: targetRef,
        attachmentDraftTarget: targetRef,
        targetDraftKey: targetKey,
      });
      const drop2 = registerV2ObjectDropInComposerDraft({
        payload: decoded!,
        targetEnvironmentId: envId,
        targetThreadId: targetRef.threadId,
        composerDraftTarget: targetRef,
        attachmentDraftTarget: targetRef,
        targetDraftKey: targetKey,
      });
      expect(drop1.ok).toBe(true);
      expect(drop2.ok).toBe(true);
      if (!drop1.ok || !drop2.ok) throw new Error("expected cross-composer registration");

      const targetDraft = useComposerDraftStore.getState().getComposerDraft(targetRef)!;
      expect(targetDraft.files).toHaveLength(1);

      const prompt = `${drop1.markdown} ${drop2.markdown}`;
      expect(countInlineRefsByContextId(prompt)[drop1.reference.contextId]).toBe(2);

      const context = buildMessageContext({
        terminalContexts: [],
        reviewComments: [],
        previewAnnotations: [],
        attachments: targetDraft.files.map((attachment) => ({
          attachment,
          attachmentId: attachment.id,
        })),
      });
      const projected = projectComposerContextForProvider({
        text: prompt,
        records: context!.records,
      });
      expect(projected).not.toContain('unavailable="true"');
      expect(projected).toContain("notes.md");
    } finally {
      draftStore.clearComposerContent(sourceRef);
      draftStore.clearComposerContent(targetRef);
    }
  });
});
