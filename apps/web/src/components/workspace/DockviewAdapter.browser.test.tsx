import {
  activateDockPanel,
  activateFloatingPanel,
  closeDockPanel,
  closeFloatingPanel,
  createDefaultWorkspaceLayout,
  createDockPanelDescriptor,
  createPresetWorkspaceLayout,
  DOCK_PANEL_DRAG_MIME,
  dockFloatingGroupToTree,
  dockPanelToRootPerimeter,
  focusDockGroup,
  focusFloatingGroup,
  insertOrMoveDockPanelAtZone,
  moveDockPanel,
  moveFloatingGroup,
  openOrFocusDockPanel,
  resetWorkspaceLayout,
  resizeDockSplit,
  resizeFloatingGroup,
  setDirectoryMode,
  splitDockGroup,
  tearOffPanelToFloat,
  toggleDirectoryMode,
  toggleMaximizeDockGroup,
  V2_OBJECT_DRAG_MIME,
  WORKSPACE_MAIN_PANEL_ID,
  type WorkspaceDockLayoutState,
} from "@cobyte/client-runtime/state/workspace-layout";
import { StrictMode, useEffect, useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";

import {
  clearActiveV2ObjectDragPayload,
  encodeV2ObjectDragPayload,
  setActiveV2ObjectDragPayload,
} from "~/lib/v2ComposerTwoLayerRefs";
import { DockviewAdapter, type DockviewAdapterApi } from "./DockviewAdapter";

function StatefulProbe({
  testId,
  inputTestId,
  onMount,
  includeComposerZone = false,
}: {
  readonly testId: string;
  readonly inputTestId: string;
  readonly onMount: () => void;
  readonly includeComposerZone?: boolean;
}) {
  useEffect(() => {
    onMount();
  }, [onMount]);
  return (
    <div data-testid={testId} className="h-full w-full" style={{ minHeight: 400 }}>
      <input data-testid={inputTestId} defaultValue="" />
      {includeComposerZone ? (
        <div data-testid="composer-drop-zone" className="composer-drop-zone h-16 w-full" />
      ) : null}
    </div>
  );
}

function DockviewHarness({
  onMainMount,
  onScratchpadMount,
  onFocusGroup,
  initialLayout,
}: {
  readonly onMainMount: () => void;
  readonly onScratchpadMount?: () => void;
  readonly onFocusGroup: (groupId: string) => void;
  readonly initialLayout?: WorkspaceDockLayoutState;
}) {
  const [layout, setLayout] = useState<WorkspaceDockLayoutState>(
    () => initialLayout ?? createDefaultWorkspaceLayout(),
  );

  const api: DockviewAdapterApi = {
    openPanel: (kind, target) =>
      setLayout((prev) => openOrFocusDockPanel(prev, createDockPanelDescriptor({ kind }), target)),
    closePanel: (panelId) => setLayout((prev) => closeDockPanel(prev, panelId)),
    activatePanel: (groupId, panelId) =>
      setLayout((prev) => activateDockPanel(prev, groupId, panelId)),
    focusGroup: (groupId) => {
      onFocusGroup(groupId);
      setLayout((prev) => focusDockGroup(prev, groupId));
    },
    splitGroup: (groupId, direction, kind) =>
      setLayout((prev) =>
        splitDockGroup(prev, groupId, direction, createDockPanelDescriptor({ kind })),
      ),
    movePanel: (sourcePanelId, targetGroupId, position, targetTabIndex) =>
      setLayout((prev) =>
        moveDockPanel(prev, sourcePanelId, targetGroupId, position, targetTabIndex),
      ),
    resizeSplit: (splitId, sizes, containerSpanPx, minSpanPx) =>
      setLayout((prev) => resizeDockSplit(prev, splitId, sizes, containerSpanPx, minSpanPx)),
    tearOffPanelToFloat: (panelId, rect, arena) =>
      setLayout((prev) => tearOffPanelToFloat(prev, panelId, rect, arena)),
    dockFloatingGroupToTree: (floatId, targetGroupId, position, targetTabIndex) =>
      setLayout((prev) =>
        dockFloatingGroupToTree(prev, floatId, targetGroupId, position, targetTabIndex),
      ),
    dockPanelToRootPerimeter: (panelId, side, ratioPct, descriptor) =>
      setLayout((prev) => dockPanelToRootPerimeter(prev, panelId, side, ratioPct, descriptor)),
    insertOrMovePanelAtZone: (panel, target) =>
      setLayout((prev) => insertOrMoveDockPanelAtZone(prev, panel, target)),
    moveFloatingGroup: (floatId, x, y, arena) =>
      setLayout((prev) => moveFloatingGroup(prev, floatId, x, y, arena)),
    resizeFloatingGroup: (floatId, rect, arena) =>
      setLayout((prev) => resizeFloatingGroup(prev, floatId, rect, arena)),
    focusFloatingGroup: (floatId) => setLayout((prev) => focusFloatingGroup(prev, floatId)),
    activateFloatingPanel: (floatId, panelId) =>
      setLayout((prev) => activateFloatingPanel(prev, floatId, panelId)),
    closeFloatingPanel: (floatId, panelId) =>
      setLayout((prev) => closeFloatingPanel(prev, floatId, panelId)),
    setDirectoryMode: (mode) => setLayout((prev) => setDirectoryMode(prev, mode)),
    toggleDirectoryMode: () => setLayout((prev) => toggleDirectoryMode(prev)),
    toggleMaximizeGroup: (groupId) => setLayout((prev) => toggleMaximizeDockGroup(prev, groupId)),
    applyPreset: (preset) => setLayout(() => createPresetWorkspaceLayout(preset)),
    resetLayout: () => setLayout((prev) => resetWorkspaceLayout(prev)),
  };

  return (
    <div style={{ width: 1000, height: 600, display: "flex", flexDirection: "column" }}>
      <div>
        <button
          type="button"
          data-testid="btn-split"
          onClick={() => api.splitGroup(layout.activeGroupId, "horizontal", "workspace-scratchpad")}
        >
          split
        </button>
        <button
          type="button"
          data-testid="btn-three-col"
          onClick={() => api.applyPreset("three-column")}
        >
          three-col
        </button>
        <button
          type="button"
          data-testid="btn-arc-drawer"
          onClick={() => api.setDirectoryMode?.("arc-drawer")}
        >
          arc-drawer
        </button>
        <button type="button" data-testid="btn-reset" onClick={() => api.resetLayout()}>
          reset
        </button>
      </div>
      <DockviewAdapter
        layout={layout}
        api={api}
        renderPanel={({ panel }) =>
          panel.id === WORKSPACE_MAIN_PANEL_ID ? (
            <StatefulProbe
              testId="main-probe"
              inputTestId="uncontrolled-composer"
              onMount={onMainMount}
              includeComposerZone
            />
          ) : panel.id === "workspace-scratchpad" && onScratchpadMount ? (
            <StatefulProbe
              testId="pane-body-workspace-scratchpad"
              inputTestId="scratchpad-uncontrolled"
              onMount={onScratchpadMount}
            />
          ) : (
            <div data-testid={`pane-body-${panel.id}`} className="h-full w-full">
              <button type="button" data-testid={`pane-inner-${panel.id}`}>
                inner-{panel.id}
              </button>
            </div>
          )
        }
      />
    </div>
  );
}

describe("DockviewAdapter V2 optical portal engine and pane-body events", () => {
  it("preserves workspace-main mount identity and uncontrolled input value across splits, presets, and reset under StrictMode", async () => {
    const onMainMount = vi.fn();
    const onFocusGroup = vi.fn();

    await using screen = await render(
      <StrictMode>
        <DockviewHarness onMainMount={onMainMount} onFocusGroup={onFocusGroup} />
      </StrictMode>,
    );

    const input = screen.getByTestId("uncontrolled-composer").element() as HTMLInputElement;
    input.value = "unsent draft text";
    const initialMountCalls = onMainMount.mock.calls.length;
    expect(initialMountCalls).toBeGreaterThan(0);

    // 1. First split (single group -> split tree).
    await screen.getByTestId("btn-split").click();
    expect(onMainMount.mock.calls.length).toBe(initialMountCalls);
    expect((screen.getByTestId("uncontrolled-composer").element() as HTMLInputElement).value).toBe(
      "unsent draft text",
    );

    // Adjacent groups receive distinct computed data-tone values for 0px borderless separation.
    const groups = Array.from(screen.container.querySelectorAll("[data-dock-group]"));
    expect(groups).toHaveLength(2);
    const tones = groups.map((el) => el.getAttribute("data-tone"));
    expect(tones[0]).not.toBe(tones[1]);

    // 2. Clicking inside the portaled scratchpad body must call focusGroup for its group.
    onFocusGroup.mockClear();
    const scratchpadInner = screen.getByTestId("pane-inner-workspace-scratchpad").element();
    scratchpadInner.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    expect(onFocusGroup).toHaveBeenCalled();

    // 3. OS/external file dragover inside a portaled pane body must NOT be intercepted by dock drag handlers.
    const externalDragOver = new DragEvent("dragover", { bubbles: true, cancelable: true });
    scratchpadInner.dispatchEvent(externalDragOver);
    expect(externalDragOver.defaultPrevented).toBe(false);

    // 4. Dock tab dragover and drop over a portaled pane body MUST be accepted and move the panel without remounting main.
    const scratchpadTab = screen.container.querySelector('[data-dock-tab="workspace-scratchpad"]');
    expect(scratchpadTab).not.toBeNull();
    const mainBody = screen.getByTestId("main-probe").element();
    const mainSection = mainBody.closest("[data-dock-group]");
    expect(mainSection).not.toBeNull();
    const mainRect = mainSection!.getBoundingClientRect();
    const centerX = mainRect.left + mainRect.width / 2;
    const centerY = mainRect.top + mainRect.height / 2;
    const dataTransfer = new DataTransfer();
    scratchpadTab!.dispatchEvent(
      new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer }),
    );
    const dockDragOver = new DragEvent("dragover", {
      bubbles: true,
      cancelable: true,
      clientX: centerX,
      clientY: centerY,
      dataTransfer,
    });
    mainBody.dispatchEvent(dockDragOver);
    expect(dockDragOver.defaultPrevented).toBe(true);
    const dockDrop = new DragEvent("drop", {
      bubbles: true,
      cancelable: true,
      clientX: centerX,
      clientY: centerY,
      dataTransfer,
    });
    mainBody.dispatchEvent(dockDrop);
    expect(dockDrop.defaultPrevented).toBe(true);
    await expect
      .poll(() =>
        screen.container
          .querySelector("[data-cobyte-dockview]")
          ?.getAttribute("data-dock-group-count"),
      )
      .toBe("1");
    expect(onMainMount.mock.calls.length).toBe(initialMountCalls);
    expect((screen.getByTestId("uncontrolled-composer").element() as HTMLInputElement).value).toBe(
      "unsent draft text",
    );

    // 5. Apply three-column preset -> main probe must stay mounted with draft intact.
    await screen.getByTestId("btn-three-col").click();
    expect(onMainMount.mock.calls.length).toBe(initialMountCalls);
    expect((screen.getByTestId("uncontrolled-composer").element() as HTMLInputElement).value).toBe(
      "unsent draft text",
    );

    // 6. Reset layout back to single pane -> main probe STILL never remounted!
    await screen.getByTestId("btn-reset").click();
    expect(onMainMount.mock.calls.length).toBe(initialMountCalls);
    expect((screen.getByTestId("uncontrolled-composer").element() as HTMLInputElement).value).toBe(
      "unsent draft text",
    );
  });

  it("preserves portal mount identity and uncontrolled state across split -> float tear-off -> re-dock", async () => {
    const onMainMount = vi.fn();
    const onScratchpadMount = vi.fn();
    const onFocusGroup = vi.fn();

    await using screen = await render(
      <StrictMode>
        <DockviewHarness
          onMainMount={onMainMount}
          onScratchpadMount={onScratchpadMount}
          onFocusGroup={onFocusGroup}
        />
      </StrictMode>,
    );

    await screen.getByTestId("btn-split").click();
    const scratchpadInput = screen
      .getByTestId("scratchpad-uncontrolled")
      .element() as HTMLInputElement;
    scratchpadInput.value = "floating portal draft";
    const initialScratchpadMounts = onScratchpadMount.mock.calls.length;
    expect(initialScratchpadMounts).toBeGreaterThan(0);

    // Tear off scratchpad into floats[].
    const tearOffBtn = screen.container.querySelector(
      '[data-dock-tear-off="workspace-scratchpad"]',
    ) as HTMLButtonElement | null;
    expect(tearOffBtn).not.toBeNull();
    tearOffBtn!.click();

    await expect.poll(() => screen.container.querySelector("[data-dock-float]")).not.toBeNull();

    // Scratchpad MUST NOT remount when moved into floats[]!
    expect(onScratchpadMount.mock.calls.length).toBe(initialScratchpadMounts);
    expect(
      (screen.getByTestId("scratchpad-uncontrolled").element() as HTMLInputElement).value,
    ).toBe("floating portal draft");

    // Re-dock floating group back into layout.root.
    const redockBtn = screen.container.querySelector(
      "[data-dock-float-redock]",
    ) as HTMLButtonElement | null;
    expect(redockBtn).not.toBeNull();
    redockBtn!.click();

    await expect.poll(() => screen.container.querySelector("[data-dock-float]")).toBeNull();
    expect(onScratchpadMount.mock.calls.length).toBe(initialScratchpadMounts);
    expect(
      (screen.getByTestId("scratchpad-uncontrolled").element() as HTMLInputElement).value,
    ).toBe("floating portal draft");
  });

  it("engages Smart Breathing Seam only after >5px pointer drag and passes through plain-text and composer-drop-zone drags", async () => {
    const onMainMount = vi.fn();
    const onFocusGroup = vi.fn();

    await using screen = await render(
      <DockviewHarness onMainMount={onMainMount} onFocusGroup={onFocusGroup} />,
    );

    await screen.getByTestId("btn-split").click();
    const arena = screen.container.querySelector(".v2-dock-arena")!;
    const seamHandle = screen.container.querySelector(".v2-seam-handle")!;
    expect(arena.getAttribute("data-breathing")).toBeNull();

    // <= 5px movement must NOT trigger breathing or active rail.
    seamHandle.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        button: 0,
        pointerId: 1,
        clientX: 500,
        clientY: 200,
      }),
    );
    seamHandle.dispatchEvent(
      new PointerEvent("pointermove", { bubbles: true, pointerId: 1, clientX: 503, clientY: 202 }),
    );
    expect(arena.getAttribute("data-breathing")).toBeNull();
    expect(seamHandle.getAttribute("data-active")).toBeNull();

    // > 5px movement activates breathing seam and active rail, settling on pointerup.
    seamHandle.dispatchEvent(
      new PointerEvent("pointermove", { bubbles: true, pointerId: 1, clientX: 520, clientY: 200 }),
    );
    await expect.poll(() => arena.getAttribute("data-breathing")).toBe("true");
    expect(seamHandle.getAttribute("data-active")).toBe("true");

    seamHandle.dispatchEvent(
      new PointerEvent("pointerup", { bubbles: true, pointerId: 1, clientX: 520, clientY: 200 }),
    );
    await expect.poll(() => arena.getAttribute("data-breathing")).toBeNull();
    expect(seamHandle.getAttribute("data-active")).toBeNull();

    // Plain-text dragover over main pane MUST pass through untouched (never preventDefault or breathe).
    const mainBody = screen.getByTestId("main-probe").element();
    const plainTextTransfer = new DataTransfer();
    plainTextTransfer.setData("text/plain", "selected paragraph");
    const plainDragOver = new DragEvent("dragover", {
      bubbles: true,
      cancelable: true,
      clientX: 200,
      clientY: 200,
      dataTransfer: plainTextTransfer,
    });
    mainBody.dispatchEvent(plainDragOver);
    expect(plainDragOver.defaultPrevented).toBe(false);
    expect(arena.getAttribute("data-breathing")).toBeNull();

    // V2_OBJECT_DRAG_MIME inside .composer-drop-zone MUST pass through to composer citation drop.
    const composerZone = screen.getByTestId("composer-drop-zone").element();
    const v2ObjectTransfer = new DataTransfer();
    v2ObjectTransfer.setData(V2_OBJECT_DRAG_MIME, JSON.stringify({ kind: "file", path: "a.ts" }));
    const composerDragOver = new DragEvent("dragover", {
      bubbles: true,
      cancelable: true,
      clientX: 200,
      clientY: 220,
      dataTransfer: v2ObjectTransfer,
    });
    composerZone.dispatchEvent(composerDragOver);
    expect(composerDragOver.defaultPrevented).toBe(false);
    expect(screen.container.querySelector(".v2-dock-drop-preview")).toBeNull();

    // Dock drag with DOCK_PANEL_DRAG_MIME at 14px root-perimeter left edge renders root-perimeter preview.
    const arenaRect = arena.getBoundingClientRect();
    const rootDragTransfer = new DataTransfer();
    rootDragTransfer.setData(DOCK_PANEL_DRAG_MIME, "workspace-scratchpad");
    const rootPerimeterDragOver = new DragEvent("dragover", {
      bubbles: true,
      cancelable: true,
      clientX: arenaRect.left + 4,
      clientY: arenaRect.top + arenaRect.height / 2,
      dataTransfer: rootDragTransfer,
    });
    mainBody.dispatchEvent(rootPerimeterDragOver);
    expect(rootPerimeterDragOver.defaultPrevented).toBe(true);
    await expect
      .poll(() =>
        screen.container.querySelector(
          '.v2-dock-drop-preview[data-zone="root-perimeter"][data-edge="left"]',
        ),
      )
      .not.toBeNull();

    // Arc drawer trigger opens .v2-arc-drawer[data-open="true"] when directoryMode === "arc-drawer".
    await screen.getByTestId("btn-arc-drawer").click();
    const trigger = screen.container.querySelector(
      ".v2-arc-drawer-trigger",
    ) as HTMLButtonElement | null;
    expect(trigger).not.toBeNull();
    trigger!.click();
    await expect
      .poll(() => screen.container.querySelector('.v2-arc-drawer[data-open="true"]'))
      .not.toBeNull();
  });

  it("opens unopened directory threads and edit-file rows on spatial drop while rejecting unsupported composer-source drags with zero preview", async () => {
    const onMainMount = vi.fn();
    const onFocusGroup = vi.fn();

    await using screen = await render(
      <DockviewHarness onMainMount={onMainMount} onFocusGroup={onFocusGroup} />,
    );

    const mainBody = screen.getByTestId("main-probe").element();
    const mainSection = mainBody.closest("[data-dock-group]")!;
    const mainRect = mainSection.getBoundingClientRect();
    const rightSplitX = mainRect.left + Math.round(mainRect.width * 0.85);
    const midY = mainRect.top + Math.round(mainRect.height / 2);

    // 1. Unsupported composer-source image dragged over spatial edge -> ZERO preview and rejected drop!
    const sourcePayload = {
      objectKind: "composer-source" as const,
      contextId: "image_shot1",
      inlineKind: "image" as const,
      label: "shot.png",
    };
    const unsupportedTransfer = new DataTransfer();
    unsupportedTransfer.setData(V2_OBJECT_DRAG_MIME, encodeV2ObjectDragPayload(sourcePayload));
    setActiveV2ObjectDragPayload(sourcePayload);

    const unsupportedDragOver = new DragEvent("dragover", {
      bubbles: true,
      cancelable: true,
      clientX: rightSplitX,
      clientY: midY,
      dataTransfer: unsupportedTransfer,
    });
    mainBody.dispatchEvent(unsupportedDragOver);
    expect(unsupportedDragOver.defaultPrevented).toBe(false);
    expect(screen.container.querySelector(".v2-dock-drop-preview")).toBeNull();

    const unsupportedDrop = new DragEvent("drop", {
      bubbles: true,
      cancelable: true,
      clientX: rightSplitX,
      clientY: midY,
      dataTransfer: unsupportedTransfer,
    });
    mainBody.dispatchEvent(unsupportedDrop);
    expect(unsupportedDrop.defaultPrevented).toBe(false);
    expect(
      screen.container
        .querySelector("[data-cobyte-dockview]")
        ?.getAttribute("data-dock-group-count"),
    ).toBe("1");
    clearActiveV2ObjectDragPayload();

    // 2. Unopened directory thread dragged onto right split zone opens & splits a real session panel!
    const unopenedThreadPayload = {
      objectKind: "thread" as const,
      environmentId: "env-local",
      threadId: "thread-unopened-1",
      label: "Unopened Feature Thread",
    };
    const threadTransfer = new DataTransfer();
    threadTransfer.setData(DOCK_PANEL_DRAG_MIME, "session:env-local:thread-unopened-1");
    threadTransfer.setData(V2_OBJECT_DRAG_MIME, encodeV2ObjectDragPayload(unopenedThreadPayload));
    setActiveV2ObjectDragPayload(unopenedThreadPayload);

    const threadDragOver = new DragEvent("dragover", {
      bubbles: true,
      cancelable: true,
      clientX: rightSplitX,
      clientY: midY,
      dataTransfer: threadTransfer,
    });
    mainBody.dispatchEvent(threadDragOver);
    expect(threadDragOver.defaultPrevented).toBe(true);
    await expect
      .poll(() => {
        const preview = screen.container.querySelector(".v2-dock-drop-preview");
        return preview
          ? `${preview.getAttribute("data-zone")}:${preview.getAttribute("data-edge") ?? ""}`
          : null;
      })
      .toBe("local-split:right");

    const threadDrop = new DragEvent("drop", {
      bubbles: true,
      cancelable: true,
      clientX: rightSplitX,
      clientY: midY,
      dataTransfer: threadTransfer,
    });
    mainBody.dispatchEvent(threadDrop);
    expect(threadDrop.defaultPrevented).toBe(true);

    await expect
      .poll(() =>
        screen.container.querySelector(
          '[data-testid="pane-body-session:env-local:thread-unopened-1"]',
        ),
      )
      .not.toBeNull();
    expect(
      screen.container
        .querySelector("[data-cobyte-dockview]")
        ?.getAttribute("data-dock-group-count"),
    ).toBe("2");

    // 3. Edit-file row dragged onto bottom split zone opens a Diff panel!
    const editFilePayload = {
      objectKind: "edit-file" as const,
      filePath: "apps/web/src/components/chat/ChatComposer.tsx",
      label: "ChatComposer.tsx",
    };
    const editFileTransfer = new DataTransfer();
    editFileTransfer.setData(V2_OBJECT_DRAG_MIME, encodeV2ObjectDragPayload(editFilePayload));
    setActiveV2ObjectDragPayload(editFilePayload);

    const updatedMainRect = mainSection.getBoundingClientRect();
    const bottomSplitX = updatedMainRect.left + Math.round(updatedMainRect.width / 2);
    const bottomSplitY = updatedMainRect.top + Math.round(updatedMainRect.height * 0.85);

    const editDragOver = new DragEvent("dragover", {
      bubbles: true,
      cancelable: true,
      clientX: bottomSplitX,
      clientY: bottomSplitY,
      dataTransfer: editFileTransfer,
    });
    mainBody.dispatchEvent(editDragOver);
    expect(editDragOver.defaultPrevented).toBe(true);

    const editDrop = new DragEvent("drop", {
      bubbles: true,
      cancelable: true,
      clientX: bottomSplitX,
      clientY: bottomSplitY,
      dataTransfer: editFileTransfer,
    });
    mainBody.dispatchEvent(editDrop);
    expect(editDrop.defaultPrevented).toBe(true);

    await expect
      .poll(() =>
        screen.container.querySelector(
          '[data-testid="pane-body-diff:apps/web/src/components/chat/ChatComposer.tsx"]',
        ),
      )
      .not.toBeNull();
  });
});
