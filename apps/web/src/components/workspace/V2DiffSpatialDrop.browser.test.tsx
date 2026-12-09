import { RegistryContext } from "@effect/atom-react";
import { scopeThreadRef } from "@cobyte/client-runtime/environment";
import {
  createPresetWorkspaceLayout,
  createSessionDockPanel,
  V2_OBJECT_DRAG_MIME,
} from "@cobyte/client-runtime/state/workspace-layout";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  ProjectId,
  ThreadId,
  TurnItemId,
  type ClientSettings,
  type OrchestrationV2TurnItem,
  type ReviewBranchCommitsResult,
  type ReviewDiffPreviewResult,
  type ScopedThreadRef,
  type VcsListRefsResult,
  type VcsStatusResult,
} from "@cobyte/contracts";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { makeThreadFixture } from "~/test-fixtures";
import type { ThreadRouteTarget } from "~/threadRoutes";

type ResultAtom<A> = Atom.Atom<AsyncResult.AsyncResult<A, Error>>;

const harnessState = vi.hoisted(() => ({
  activeRouteThreadRef: null as ScopedThreadRef | null,
  threadsByKey: new Map<string, ReturnType<typeof makeThreadFixture>>(),
  projects: [
    {
      environmentId: "env-local" as EnvironmentId,
      id: "proj-1" as ProjectId,
      title: "cobyte",
      workspaceRoot: "/repo/cobyte",
      repositoryIdentity: null as { rootPath: string } | null,
      archivedAt: null,
    },
  ],
  turnItemDetailsByKey: new Map<string, OrchestrationV2TurnItem>(),
  previewsByCwd: new Map<string, ResultAtom<ReviewDiffPreviewResult>>(),
  configAtom: null as unknown as Atom.Atom<null>,
  statusAtom: null as unknown as ResultAtom<VcsStatusResult>,
  refsAtom: null as unknown as ResultAtom<VcsListRefsResult>,
  commitsAtom: null as unknown as ResultAtom<ReviewBranchCommitsResult>,
}));

vi.mock(import("~/components/ThreadRouteView"), () => ({
  ThreadRouteView: function MockThreadRouteView({
    target,
  }: {
    readonly target: ThreadRouteTarget;
  }) {
    const key =
      target.kind === "server"
        ? `server:${target.threadRef.environmentId}:${target.threadRef.threadId}`
        : `draft:${target.draftId}`;
    return (
      <div data-testid={`thread-route-${key}`} className="h-full w-full" style={{ minHeight: 400 }}>
        Active Session: {key}
      </div>
    );
  },
}));

vi.mock("~/components/settings/v2/V2SettingsSurface", () => ({
  V2SettingsSurface: () => null,
}));

vi.mock("~/state/server", () => ({
  serverEnvironment: {
    configValueAtom: () => harnessState.configAtom,
    reclaimDatabaseSpace: { permissionAtom: () => Atom.make(false) },
  },
  primaryServerKeybindingsAtom: Atom.make([]),
}));

vi.mock("~/state/review", () => ({
  reviewEnvironment: {
    diffPreview: ({ input }: { input: { cwd: string } }) =>
      harnessState.previewsByCwd.get(input.cwd) ??
      harnessState.previewsByCwd.values().next().value!,
    branchCommits: () => harnessState.commitsAtom,
    diffFilePatch: () => Atom.make(AsyncResult.initial()),
    diffFileContents: {},
  },
}));

vi.mock("~/state/vcs", () => ({
  vcsEnvironment: {
    status: () => harnessState.statusAtom,
    listRefs: () => harnessState.refsAtom,
  },
}));

vi.mock("~/state/entities", async (original) => ({
  ...(await original()),
  readProjects: () => harnessState.projects as never,
  readThreadShell: (ref: ScopedThreadRef | null) =>
    (ref
      ? (harnessState.threadsByKey.get(`${ref.environmentId}:${ref.threadId}`) ?? null)
      : null) as never,
  useQuietThreadShell: (ref: ScopedThreadRef | null) =>
    (ref
      ? (harnessState.threadsByKey.get(`${ref.environmentId}:${ref.threadId}`) ?? null)
      : null) as never,
  useProject: () => harnessState.projects[0] as never,
  useThreadCheckpointSummaries: () => [],
  useQuietThreadVisibleTurnItems: () => [],
  useQuietThreadProjection: () => null,
}));

vi.mock("~/state/session", async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));

vi.mock("~/state/filesystem", () => ({
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
  filesystemEnvironment: {},
}));

vi.mock("~/hooks/useThreadRouteTarget", () => ({
  useThreadRouteRef: () => harnessState.activeRouteThreadRef,
  useThreadRouteTarget: () =>
    harnessState.activeRouteThreadRef
      ? { kind: "server" as const, threadRef: harnessState.activeRouteThreadRef }
      : null,
}));

vi.mock("~/hooks/useSettings", () => ({
  useClientSettings: (select: (settings: ClientSettings) => unknown) =>
    select({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: false }),
  updateClientSettings: async () => {},
}));

vi.mock("~/hooks/useTheme", () => ({
  useRenderedAppearance: () => "dark",
  getRenderedAppearance: () => "dark",
  subscribeRenderedAppearance: () => () => {},
}));

vi.mock("~/state/queries", () => ({
  useCheckpointDiff: () => ({ data: null, error: null, isPending: false }),
  useThreadSearch: () => ({ matches: [], query: "", isPending: false, failed: false }),
  useTurnItemDetail: (
    target: {
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly itemId: TurnItemId;
      readonly revision: string;
    } | null,
  ) => {
    const item = target
      ? (harnessState.turnItemDetailsByKey.get(`${target.threadId}:${target.itemId}`) ?? null)
      : null;
    return {
      data: item ? { item } : null,
      error: null,
      isPending: false,
    };
  },
  useDebouncedValue: <A,>(value: A) => value,
}));

vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: () => vi.fn().mockResolvedValue({}),
}));

vi.mock("~/editorPreferences", () => ({
  useOpenInPreferredEditor: () => async () => {},
}));

vi.mock("~/fileContextMenu", () => ({
  useFileContextMenuHandler: () => () => {},
}));

vi.mock("~/browser/useOpenLink", () => ({
  useOpenLink: () => async () => {},
}));

vi.mock("~/components/diffs/DiffCommentAnnotation", () => ({
  DiffCommentAnnotation: () => null,
}));

vi.mock("~/components/diffs/DiffFileTree", () => ({
  DiffFileTree: () => null,
}));

vi.mock("~/components/DiffFilePathCopyButton", () => ({
  DiffFilePathCopyButton: () => null,
}));

import { useDiffPanelSessionStore, useDiffPanelStore } from "~/diffPanelStore";
import {
  clearActiveV2ObjectDragPayload,
  encodeV2ObjectDragPayload,
  setActiveV2ObjectDragPayload,
  type V2ObjectDragPayload,
} from "~/lib/v2ComposerTwoLayerRefs";
import { WorkspaceDockShell } from "./WorkspaceDockShell";
import { useWorkspaceLayoutStore } from "./workspaceLayoutStore";

function createFileChangeItem(
  threadId: ThreadId,
  itemId: TurnItemId,
  fileName: string,
  diffStr: string,
): OrchestrationV2TurnItem {
  return {
    type: "file_change",
    itemId,
    threadId,
    fileName,
    diffStr,
    changes: [{ path: fileName, operation: "modify" }],
  } as unknown as OrchestrationV2TurnItem;
}

function makeBranchPreview(cwd: string, diff: string): ReviewDiffPreviewResult {
  return {
    cwd,
    generatedAt: DateTime.makeUnsafe("2026-10-30T00:00:00Z"),
    sources: [
      {
        id: "branch",
        kind: "branch-range",
        title: "Changes",
        baseRef: "main",
        headRef: "dev",
        diff,
        diffHash: "branch-hash",
        truncated: false,
        patchesDeferred: false,
        files: [],
      },
    ],
  };
}

function ShellRouteWrapper({
  initialRef,
  secondaryRef,
}: {
  readonly initialRef: ScopedThreadRef;
  readonly secondaryRef: ScopedThreadRef;
}) {
  const [activeRef, setActiveRef] = useState<ScopedThreadRef>(initialRef);

  return (
    <div style={{ width: 1200, height: 700, display: "flex", flexDirection: "column" }}>
      <button
        type="button"
        data-testid="switch-to-session-2"
        onClick={() => {
          harnessState.activeRouteThreadRef = secondaryRef;
          setActiveRef(secondaryRef);
        }}
      >
        Switch to Session 2
      </button>
      <div style={{ flex: 1, minHeight: 0 }}>
        <WorkspaceDockShell target={{ kind: "server", threadRef: activeRef }} />
      </div>
    </div>
  );
}

describe("WorkspaceDockShell real V2DiffAuxPane + DiffPanel spatial drop", () => {
  function setupEnvironment() {
    useDiffPanelStore.setState({ byThreadKey: {}, branchBaseRefByThreadKey: {} });
    useDiffPanelSessionStore.setState({ collapsedFileKeysByScopeKey: {}, ignoreWhitespace: null });
    harnessState.threadsByKey.clear();
    harnessState.turnItemDetailsByKey.clear();
    harnessState.previewsByCwd.clear();

    const envId = EnvironmentId.make("env-local");
    const projectId = ProjectId.make("proj-1");
    const thread1 = ThreadId.make("thread-1");
    const thread2 = ThreadId.make("thread-2");
    const thread1Ref = scopeThreadRef(envId, thread1);
    const thread2Ref = scopeThreadRef(envId, thread2);
    const itemFileA = TurnItemId.make("item-file-a");
    const itemFileB = TurnItemId.make("item-file-b");
    const itemFileC = TurnItemId.make("item-file-c");

    const cwd1 = "/repo/cobyte/wt-1";
    const cwd2 = "/repo/cobyte/wt-2";

    harnessState.activeRouteThreadRef = thread1Ref;
    harnessState.threadsByKey.set(
      `${envId}:${thread1}`,
      makeThreadFixture({
        environmentId: envId,
        id: thread1,
        projectId,
        title: "Session One",
        branch: "feat/one",
        worktreePath: cwd1,
      }),
    );
    harnessState.threadsByKey.set(
      `${envId}:${thread2}`,
      makeThreadFixture({
        environmentId: envId,
        id: thread2,
        projectId,
        title: "Session Two",
        branch: "feat/two",
        worktreePath: cwd2,
      }),
    );

    const alphaPatch =
      "diff --git a/src/alpha.ts b/src/alpha.ts\n--- a/src/alpha.ts\n+++ b/src/alpha.ts\n@@ -1 +1,2 @@\n export const alpha = 0;\n+const alphaDiffLine = 1;\n";
    const betaPatch =
      "diff --git a/src/beta.ts b/src/beta.ts\n--- a/src/beta.ts\n+++ b/src/beta.ts\n@@ -1 +1,2 @@\n export const beta = 0;\n+const betaDiffLine = 2;\n";
    const gammaPatch =
      "diff --git a/src/gamma.ts b/src/gamma.ts\n--- a/src/gamma.ts\n+++ b/src/gamma.ts\n@@ -1 +1,2 @@\n export const gamma = 0;\n+const gammaDiffLine = 3;\n";

    harnessState.turnItemDetailsByKey.set(
      `${thread1}:${itemFileA}`,
      createFileChangeItem(thread1, itemFileA, "src/alpha.ts", alphaPatch),
    );
    harnessState.turnItemDetailsByKey.set(
      `${thread1}:${itemFileB}`,
      createFileChangeItem(thread1, itemFileB, "src/beta.ts", betaPatch),
    );
    harnessState.turnItemDetailsByKey.set(
      `${thread2}:${itemFileC}`,
      createFileChangeItem(thread2, itemFileC, "src/gamma.ts", gammaPatch),
    );

    harnessState.previewsByCwd.set(
      cwd1,
      Atom.make(AsyncResult.success(makeBranchPreview(cwd1, `${alphaPatch}\n${betaPatch}`))),
    );
    harnessState.previewsByCwd.set(
      cwd2,
      Atom.make(AsyncResult.success(makeBranchPreview(cwd2, gammaPatch))),
    );

    harnessState.configAtom = Atom.make(null);
    harnessState.statusAtom = Atom.make(
      AsyncResult.success({
        isRepo: true,
        hasPrimaryRemote: false,
        isDefaultRef: false,
        refName: "dev",
        hasWorkingTreeChanges: false,
        workingTree: { rootPath: "/repo/cobyte", files: [], insertions: 0, deletions: 0 },
        hasUpstream: false,
        aheadCount: 0,
        behindCount: 0,
        pr: null,
      }),
    );
    harnessState.refsAtom = Atom.make(
      AsyncResult.success({
        isRepo: true,
        hasPrimaryRemote: false,
        nextCursor: null,
        totalCount: 0,
        refs: [],
      }),
    );
    harnessState.commitsAtom = Atom.make(AsyncResult.success({ commits: [], truncated: false }));

    // Pre-seed diffPanelStore for Session 1 to File B and Session 2 to File C so any leakage is exposed immediately.
    useDiffPanelStore.getState().selectToolCall(thread1Ref, {
      threadId: thread1,
      itemId: itemFileB,
      revision: "rev-b",
    });
    useDiffPanelStore.getState().selectToolCall(thread2Ref, {
      threadId: thread2,
      itemId: itemFileC,
      revision: "rev-c",
    });

    const sessionPanel = createSessionDockPanel({
      environmentId: envId,
      threadId: thread1,
      title: "Session One",
    });
    const focusLayout = createPresetWorkspaceLayout("focus", {
      directoryMode: "arc-drawer",
      sessions: [sessionPanel],
    });
    useWorkspaceLayoutStore.setState({ layout: focusLayout });

    const registry = AtomRegistry.make();
    return {
      envId,
      thread1,
      thread2,
      thread1Ref,
      thread2Ref,
      itemFileA,
      itemFileB,
      itemFileC,
      registry,
      [Symbol.dispose]() {
        clearActiveV2ObjectDragPayload();
        registry.dispose();
        useDiffPanelStore.setState({ byThreadKey: {}, branchBaseRefByThreadKey: {} });
        useDiffPanelSessionStore.setState({
          collapsedFileKeysByScopeKey: {},
          ignoreWhitespace: null,
        });
      },
    };
  }

  it("drops an edit-file payload onto WorkspaceDockShell to render real bound DiffPanel for File A and keeps it pinned across active session switches", async () => {
    using ctx = setupEnvironment();

    await using screen = await render(
      <RegistryContext.Provider value={ctx.registry}>
        <ShellRouteWrapper initialRef={ctx.thread1Ref} secondaryRef={ctx.thread2Ref} />
      </RegistryContext.Provider>,
      { router: `/${ctx.envId}/${ctx.thread1}` },
    );

    const sessionBody = screen
      .getByTestId(`thread-route-server:${ctx.envId}:${ctx.thread1}`)
      .element();
    const sessionGroup = sessionBody.closest("[data-dock-group]")!;
    const groupRect = sessionGroup.getBoundingClientRect();
    const rightSplitX = groupRect.left + Math.round(groupRect.width * 0.85);
    const midY = groupRect.top + Math.round(groupRect.height / 2);

    const dragPayload: V2ObjectDragPayload = {
      objectKind: "edit-file",
      filePath: "src/alpha.ts",
      label: "src/alpha.ts",
      environmentId: ctx.envId,
      threadId: ctx.thread1,
      sourceEnvironmentId: ctx.envId,
      sourceThreadId: ctx.thread1,
      itemId: ctx.itemFileA,
      revision: "rev-a",
    };
    const dataTransfer = new DataTransfer();
    dataTransfer.setData(V2_OBJECT_DRAG_MIME, encodeV2ObjectDragPayload(dragPayload));
    setActiveV2ObjectDragPayload(dragPayload);

    const dragOver = new DragEvent("dragover", {
      bubbles: true,
      cancelable: true,
      clientX: rightSplitX,
      clientY: midY,
      dataTransfer,
    });
    sessionBody.dispatchEvent(dragOver);
    expect(dragOver.defaultPrevented).toBe(true);

    const drop = new DragEvent("drop", {
      bubbles: true,
      cancelable: true,
      clientX: rightSplitX,
      clientY: midY,
      dataTransfer,
    });
    sessionBody.dispatchEvent(drop);
    expect(drop.defaultPrevented).toBe(true);
    clearActiveV2ObjectDragPayload();

    const expectedPanelId = `diff:${ctx.envId}:${ctx.thread1}:${ctx.itemFileA}:src/alpha.ts`;
    await expect
      .poll(() =>
        screen.container.querySelector(
          `[data-v2-panel-kind="diff"][data-v2-panel-id="${expectedPanelId}"]`,
        ),
      )
      .not.toBeNull();

    const diffRoot = screen.container.querySelector(
      `[data-v2-panel-id="${expectedPanelId}"] [data-diff-panel-root="true"]`,
    );
    expect(diffRoot).not.toBeNull();
    expect(diffRoot?.getAttribute("data-diff-thread-id")).toBe(ctx.thread1);
    expect(diffRoot?.getAttribute("data-diff-bound-file")).toBe("src/alpha.ts");
    expect(diffRoot?.getAttribute("data-diff-bound-item-id")).toBe(ctx.itemFileA);

    // Real DiffPanel renders File A (alphaDiffLine) and does NOT render pre-selected File B (betaDiffLine).
    await expect.element(screen.getByText("src/alpha.ts", { exact: true }).first()).toBeVisible();
    await expect.element(screen.getByText(/alphaDiffLine/).first()).toBeVisible();
    expect(screen.getByText("src/beta.ts", { exact: true }).query()).toBeNull();
    expect(screen.getByText(/betaDiffLine/).query()).toBeNull();

    // Switch active route & WorkspaceDockShell target from Session 1 to Session 2.
    await screen.getByTestId("switch-to-session-2").click();
    await expect.poll(() => harnessState.activeRouteThreadRef?.threadId).toBe(ctx.thread2);

    // Dropped DiffPanel MUST remain pinned to Session 1's File A and NOT drift to Session 2's File C.
    const diffRootAfterSwitch = screen.container.querySelector(
      `[data-v2-panel-id="${expectedPanelId}"] [data-diff-panel-root="true"]`,
    );
    expect(diffRootAfterSwitch?.getAttribute("data-diff-thread-id")).toBe(ctx.thread1);
    expect(diffRootAfterSwitch?.getAttribute("data-diff-bound-file")).toBe("src/alpha.ts");
    await expect.element(screen.getByText("src/alpha.ts", { exact: true }).first()).toBeVisible();
    await expect.element(screen.getByText(/alphaDiffLine/).first()).toBeVisible();
    expect(screen.getByText("src/gamma.ts", { exact: true }).query()).toBeNull();
    expect(screen.getByText(/gammaDiffLine/).query()).toBeNull();
  });

  it("filters to boundFilePath when edit-file drop has no diffItemId even if diffPanelStore points to another tool call", async () => {
    using ctx = setupEnvironment();

    await using screen = await render(
      <RegistryContext.Provider value={ctx.registry}>
        <ShellRouteWrapper initialRef={ctx.thread1Ref} secondaryRef={ctx.thread2Ref} />
      </RegistryContext.Provider>,
      { router: `/${ctx.envId}/${ctx.thread1}` },
    );

    const sessionBody = screen
      .getByTestId(`thread-route-server:${ctx.envId}:${ctx.thread1}`)
      .element();
    const sessionGroup = sessionBody.closest("[data-dock-group]")!;
    const groupRect = sessionGroup.getBoundingClientRect();
    const rightSplitX = groupRect.left + Math.round(groupRect.width * 0.85);
    const midY = groupRect.top + Math.round(groupRect.height / 2);

    const fileOnlyPayload: V2ObjectDragPayload = {
      objectKind: "edit-file",
      filePath: "src/alpha.ts",
      label: "src/alpha.ts",
      sourceEnvironmentId: ctx.envId,
      sourceThreadId: ctx.thread1,
    };
    const dataTransfer = new DataTransfer();
    dataTransfer.setData(V2_OBJECT_DRAG_MIME, encodeV2ObjectDragPayload(fileOnlyPayload));
    setActiveV2ObjectDragPayload(fileOnlyPayload);

    sessionBody.dispatchEvent(
      new DragEvent("dragover", {
        bubbles: true,
        cancelable: true,
        clientX: rightSplitX,
        clientY: midY,
        dataTransfer,
      }),
    );
    sessionBody.dispatchEvent(
      new DragEvent("drop", {
        bubbles: true,
        cancelable: true,
        clientX: rightSplitX,
        clientY: midY,
        dataTransfer,
      }),
    );
    clearActiveV2ObjectDragPayload();

    const expectedPanelId = `diff:${ctx.envId}:${ctx.thread1}:src/alpha.ts`;
    await expect
      .poll(() =>
        screen.container.querySelector(
          `[data-v2-panel-kind="diff"][data-v2-panel-id="${expectedPanelId}"]`,
        ),
      )
      .not.toBeNull();

    await expect.element(screen.getByText("src/alpha.ts", { exact: true }).first()).toBeVisible();
    await expect.element(screen.getByText(/alphaDiffLine/).first()).toBeVisible();
    expect(screen.getByText("src/beta.ts", { exact: true }).query()).toBeNull();
    expect(screen.getByText(/betaDiffLine/).query()).toBeNull();
  });
});
