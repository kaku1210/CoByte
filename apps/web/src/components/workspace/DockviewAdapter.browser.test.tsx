import {
  activateDockPanel,
  closeDockPanel,
  createDefaultWorkspaceLayout,
  createDockPanelDescriptor,
  createPresetWorkspaceLayout,
  focusDockGroup,
  moveDockPanel,
  openOrFocusDockPanel,
  resetWorkspaceLayout,
  resizeDockSplit,
  splitDockGroup,
  toggleMaximizeDockGroup,
  WORKSPACE_MAIN_PANEL_ID,
  type WorkspaceDockLayoutState,
} from "@cobyte/client-runtime/state/workspace-layout";
import { StrictMode, useEffect, useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";

import { DockviewAdapter, type DockviewAdapterApi } from "./DockviewAdapter";

function StatefulMainProbe({ onMount }: { readonly onMount: () => void }) {
  useEffect(() => {
    onMount();
  }, [onMount]);
  return (
    <div data-testid="main-probe" className="h-full w-full">
      <input data-testid="uncontrolled-composer" defaultValue="" />
    </div>
  );
}

function DockviewHarness({
  onMainMount,
  onFocusGroup,
}: {
  readonly onMainMount: () => void;
  readonly onFocusGroup: (groupId: string) => void;
}) {
  const [layout, setLayout] = useState<WorkspaceDockLayoutState>(() =>
    createDefaultWorkspaceLayout(),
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
    resizeSplit: (splitId, sizes) => setLayout((prev) => resizeDockSplit(prev, splitId, sizes)),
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
        <button type="button" data-testid="btn-reset" onClick={() => api.resetLayout()}>
          reset
        </button>
      </div>
      <DockviewAdapter
        layout={layout}
        api={api}
        renderPanel={({ panel }) =>
          panel.id === WORKSPACE_MAIN_PANEL_ID ? (
            <StatefulMainProbe onMount={onMainMount} />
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

describe("DockviewAdapter portal identity and pane-body events", () => {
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
});
