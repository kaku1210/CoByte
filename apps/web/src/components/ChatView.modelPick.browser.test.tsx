import { createMemoryHistory } from "@tanstack/react-router";
import {
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@cobyte/client-runtime/environment";
import type { EnvironmentConnectionLease } from "@cobyte/client-runtime/connection";
import {
  DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
  EventId,
  ORCHESTRATION_V2_WS_METHODS,
  ProviderInstanceId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2Command,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadStreamItem,
  type ServerConfig,
  type ThreadCoordinatorMode,
} from "@cobyte/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@cobyte/contracts/settings";
import { createModelSelection } from "@cobyte/shared/model";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import { draftFanoutSelectionsAtom } from "~/components/chat/chatViewSend";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  dispatchedCommands,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";

const AT = DateTime.makeUnsafe("2026-03-17T19:12:28.000Z");

interface CollaborationTestState {
  settingsPatch: Partial<ServerConfig["settings"]>;
  capabilitiesPatch: Partial<ServerConfig["environment"]["capabilities"]>;
  threadCoordinatorModes: Map<ThreadId, ThreadCoordinatorMode | null>;
  threadModelSelections: Map<ThreadId, ModelSelection>;
  shellThreads: Map<ThreadId, OrchestrationV2ThreadShell>;
  projectionThreads: Map<ThreadId, OrchestrationV2ThreadProjection["thread"]>;
  shellQueue: Queue.Queue<OrchestrationV2ShellStreamItem> | null;
  threadQueues: Map<ThreadId, Queue.Queue<OrchestrationV2ThreadStreamItem>>;
  sequence: number;
}

function createEmptyCollaborationState(): CollaborationTestState {
  return {
    settingsPatch: {},
    capabilitiesPatch: {},
    threadCoordinatorModes: new Map(),
    threadModelSelections: new Map(),
    shellThreads: new Map(),
    projectionThreads: new Map(),
    shellQueue: null,
    threadQueues: new Map(),
    sequence: 100,
  };
}

const collabTestState = vi.hoisted(() => ({
  active: null as CollaborationTestState | null,
}));

function installCollaborationTestState(input: {
  readonly settingsPatch?: Partial<ServerConfig["settings"]>;
  readonly capabilitiesPatch?: Partial<ServerConfig["environment"]["capabilities"]>;
  readonly threadCoordinatorModes?: ReadonlyArray<
    readonly [ThreadId, ThreadCoordinatorMode | null]
  >;
}): Disposable {
  const next = createEmptyCollaborationState();
  next.settingsPatch = input.settingsPatch ?? {};
  next.capabilitiesPatch = input.capabilitiesPatch ?? {};
  for (const [threadId, mode] of input.threadCoordinatorModes ?? []) {
    next.threadCoordinatorModes.set(threadId, mode);
  }
  collabTestState.active = next;
  return {
    [Symbol.dispose]: () => {
      collabTestState.active = null;
    },
  };
}

function patchServerConfig(config: ServerConfig): ServerConfig {
  const active = collabTestState.active;
  if (!active) return config;
  return {
    ...config,
    environment: {
      ...config.environment,
      capabilities: {
        ...config.environment.capabilities,
        ...active.capabilitiesPatch,
      },
    },
    settings: {
      ...config.settings,
      ...active.settingsPatch,
    },
  };
}

function patchThreadShell(thread: OrchestrationV2ThreadShell): OrchestrationV2ThreadShell {
  const active = collabTestState.active;
  if (!active) return thread;
  const coordinatorMode = active.threadCoordinatorModes.get(thread.id);
  const modelSelection = active.threadModelSelections.get(thread.id) ?? thread.modelSelection;
  const patched: OrchestrationV2ThreadShell = {
    ...thread,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    ...(coordinatorMode === undefined ? {} : { coordinatorMode }),
  };
  active.shellThreads.set(thread.id, patched);
  return patched;
}

function patchProjectionThread(
  thread: OrchestrationV2ThreadProjection["thread"],
): OrchestrationV2ThreadProjection["thread"] {
  const active = collabTestState.active;
  if (!active) return thread;
  const coordinatorMode = active.threadCoordinatorModes.get(thread.id);
  const modelSelection = active.threadModelSelections.get(thread.id) ?? thread.modelSelection;
  const patched: OrchestrationV2ThreadProjection["thread"] = {
    ...thread,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    ...(coordinatorMode === undefined ? {} : { coordinatorMode }),
  };
  active.projectionThreads.set(thread.id, patched);
  return patched;
}

function wrapFakeLease(lease: EnvironmentConnectionLease): EnvironmentConnectionLease {
  const rawClient = lease.session.client as unknown as Record<string, (input: never) => unknown>;
  const wrappedClient = new Proxy(rawClient, {
    get: (target, method: string) => {
      const original = target[method];
      if (!collabTestState.active || typeof original !== "function") {
        return original;
      }
      if (method === ORCHESTRATION_V2_WS_METHODS.subscribeShell) {
        return (input: never) =>
          Stream.unwrap(
            Effect.gen(function* () {
              const queue = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
              const active = collabTestState.active;
              if (active) active.shellQueue = queue;
              yield* Effect.addFinalizer(() =>
                Effect.sync(() => {
                  if (active && active.shellQueue === queue) active.shellQueue = null;
                }),
              );
              const baseStream = original(input) as Stream.Stream<OrchestrationV2ShellStreamItem>;
              return Stream.merge(
                Stream.map(baseStream, (item) =>
                  item.kind === "snapshot"
                    ? {
                        ...item,
                        snapshot: {
                          ...item.snapshot,
                          threads: item.snapshot.threads.map(patchThreadShell),
                        },
                      }
                    : item.kind === "thread.updated"
                      ? { ...item, thread: patchThreadShell(item.thread) }
                      : item,
                ),
                Stream.fromQueue(queue),
              );
            }),
          );
      }
      if (method === ORCHESTRATION_V2_WS_METHODS.subscribeThread) {
        return (input: { readonly threadId: ThreadId }) =>
          Stream.unwrap(
            Effect.gen(function* () {
              const queue = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
              const active = collabTestState.active;
              if (active) active.threadQueues.set(input.threadId, queue);
              yield* Effect.addFinalizer(() =>
                Effect.sync(() => {
                  if (active && active.threadQueues.get(input.threadId) === queue) {
                    active.threadQueues.delete(input.threadId);
                  }
                }),
              );
              const baseStream = original(
                input as never,
              ) as Stream.Stream<OrchestrationV2ThreadStreamItem>;
              return Stream.merge(
                Stream.map(baseStream, (item) =>
                  item.kind === "snapshot"
                    ? {
                        ...item,
                        projection: {
                          ...item.projection,
                          thread: patchProjectionThread(item.projection.thread),
                        },
                      }
                    : item,
                ),
                Stream.fromQueue(queue),
              );
            }),
          );
      }
      if (method === ORCHESTRATION_V2_WS_METHODS.getThreadProjection) {
        return (input: never) =>
          Effect.map(
            original(input) as Effect.Effect<OrchestrationV2ThreadProjection>,
            (projection) => ({
              ...projection,
              thread: patchProjectionThread(projection.thread),
            }),
          );
      }
      if (method === ORCHESTRATION_V2_WS_METHODS.dispatchCommand) {
        return (command: OrchestrationV2Command) =>
          Effect.tap(original(command as never) as Effect.Effect<unknown>, () =>
            Effect.gen(function* () {
              const active = collabTestState.active;
              if (!active) return;
              if (command.type === "thread.coordinator-mode.set") {
                active.threadCoordinatorModes.set(command.threadId, command.coordinatorMode);
                active.sequence += 1;
                const seq = active.sequence;
                const shell = active.shellThreads.get(command.threadId);
                if (shell && active.shellQueue) {
                  const updatedShell = patchThreadShell(shell);
                  yield* Queue.offer(active.shellQueue, {
                    kind: "thread.updated",
                    sequence: seq,
                    location: "active",
                    thread: updatedShell,
                  });
                }
                const projThread = active.projectionThreads.get(command.threadId);
                const threadQueue = active.threadQueues.get(command.threadId);
                if (projThread && threadQueue) {
                  const updatedProj = patchProjectionThread(projThread);
                  yield* Queue.offer(threadQueue, {
                    kind: "event",
                    sequence: seq,
                    event: {
                      id: EventId.make(`collab-event-${seq}`),
                      threadId: command.threadId,
                      occurredAt: AT,
                      type: "thread.coordinator-mode-updated",
                      payload: updatedProj,
                    },
                  } as OrchestrationV2ThreadStreamItem);
                }
              } else if (command.type === "thread.model-selection.set") {
                active.threadModelSelections.set(command.threadId, command.modelSelection);
                active.sequence += 1;
                const seq = active.sequence;
                const shell = active.shellThreads.get(command.threadId);
                if (shell && active.shellQueue) {
                  const updatedShell = patchThreadShell(shell);
                  yield* Queue.offer(active.shellQueue, {
                    kind: "thread.updated",
                    sequence: seq,
                    location: "active",
                    thread: updatedShell,
                  });
                }
                const projThread = active.projectionThreads.get(command.threadId);
                const threadQueue = active.threadQueues.get(command.threadId);
                if (projThread && threadQueue) {
                  const updatedProj = patchProjectionThread(projThread);
                  yield* Queue.offer(threadQueue, {
                    kind: "event",
                    sequence: seq,
                    event: {
                      id: EventId.make(`collab-event-${seq}`),
                      threadId: command.threadId,
                      occurredAt: AT,
                      type: "thread.model-selection-updated",
                      payload: updatedProj,
                    },
                  } as OrchestrationV2ThreadStreamItem);
                }
              }
            }),
          );
      }
      return original;
    },
  });

  return {
    ...lease,
    session: {
      ...lease.session,
      client: wrappedClient as unknown as EnvironmentConnectionLease["session"]["client"],
      initialConfig: Effect.map(lease.session.initialConfig, patchServerConfig),
      subscribeServerConfig: () =>
        Stream.map(lease.session.subscribeServerConfig(), (event) =>
          event.type === "snapshot" ? { ...event, config: patchServerConfig(event.config) } : event,
        ),
    },
  };
}

// The socket is the only fake layer; see test/appScenarios.renders.tsx.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  const wrappedDriver: FakeDriver = {
    ...fakeDriver,
    connect: (entry) => Effect.map(fakeDriver.connect(entry), wrapFakeLease),
  };
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, wrappedDriver) };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

// Its own file: the app's shell subscription outlives a test, and it must list this thread.
it("a model picked for an existing thread reaches the server before any message is sent", async () => {
  using _registry = { [Symbol.dispose]: () => appAtomRegistry.reset() };
  const stored = {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-5.4",
    options: [{ id: "reasoningEffort", value: "high" }],
  };
  const thread = { ...threadWithHistory("thread-model-pick", 1), modelSelection: stored };
  const aliasThread = {
    ...threadWithHistory("thread-model-alias", 1),
    modelSelection: { ...stored, model: "gpt-5-codex" },
  };
  using _environment = installFakeEnvironment([thread, aliasThread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText("Answer 0 for thread-model-pick.")).toBeVisible();

  const modelSets = () =>
    dispatchedCommands().filter((command) => command.type === "thread.model-selection.set");

  await page.getByRole("button", { name: "GPT-5.4", exact: true }).click();
  await page.getByRole("option", { name: /GPT-5\.5/ }).click();
  await vi.waitFor(() =>
    expect(modelSets()).toEqual([
      expect.objectContaining({
        threadId: thread.id,
        modelSelection: { instanceId: "codex", model: "gpt-5.5" },
      }),
    ]),
  );

  // A thread stored under an alias keeps its options when its canonical model is picked.
  await userEvent.keyboard("{Escape}");
  await router.navigate({ href: `/${ENVIRONMENT_ID}/${aliasThread.id}` });
  await expect.element(page.getByText("Answer 0 for thread-model-alias.")).toBeVisible();
  await page.getByRole("button", { name: "GPT-5.4", exact: true }).click();
  await page.getByRole("option", { name: /GPT-5\.4/ }).click();
  await vi.waitFor(() =>
    expect(modelSets().at(-1)).toEqual(
      expect.objectContaining({ threadId: aliasThread.id, modelSelection: stored }),
    ),
  );
});

it("toggling Auto switches the frozen picker to pinned L0 & persists, and turning off keeps the switched model", async () => {
  using _registry = { [Symbol.dispose]: () => appAtomRegistry.reset() };
  const codexId = ProviderInstanceId.make("codex");
  const initialModel = createModelSelection(codexId, "gpt-5.4");
  const pinnedL0 = createModelSelection(codexId, "gpt-5.5");
  const thread = { ...threadWithHistory("thread-collab-toggle", 1), modelSelection: initialModel };

  using _collab = installCollaborationTestState({
    settingsPatch: {
      coordinatorRoleTemplates: {
        [DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID]: {
          name: "Default Coordinator",
          description: "",
          mode: "code",
          preferDelegation: true,
          delegationStrategy: "tiered",
          instructions: "",
          tierModels: { L0: pinnedL0, L1: null, L2: null },
        },
      },
    },
  });
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });

  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText("Answer 0 for thread-collab-toggle.")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "GPT-5.4", exact: true })).toBeVisible();

  const modelSets = () =>
    dispatchedCommands().filter((command) => command.type === "thread.model-selection.set");
  const coordinatorSets = () =>
    dispatchedCommands().filter((command) => command.type === "thread.coordinator-mode.set");

  // Switch Collaboration to Auto -> locks picker, switches model to pinned L0, and persists both.
  await page.getByTestId("coordinator-mode-trigger").click();
  await page.getByTestId("coordinator-strategy-option-auto").click();

  await vi.waitFor(() => {
    expect(coordinatorSets()).toEqual([
      expect.objectContaining({
        threadId: thread.id,
        coordinatorMode: expect.objectContaining({
          enabled: true,
          strategy: "auto",
          residentMainModelSelection: pinnedL0,
        }),
      }),
    ]);
    expect(modelSets()).toEqual([
      expect.objectContaining({
        threadId: thread.id,
        modelSelection: pinnedL0,
      }),
    ]);
  });
  await expect
    .element(page.getByTestId("composer-model-picker-frozen"))
    .toHaveTextContent("GPT-5.5");

  // Turning Collaboration off unlocks the picker and keeps GPT-5.5 without reverting to GPT-5.4.
  await page.getByTestId("coordinator-strategy-option-off").click();
  await vi.waitFor(() => {
    expect(coordinatorSets()).toHaveLength(2);
    expect(coordinatorSets().at(-1)).toEqual(
      expect.objectContaining({
        threadId: thread.id,
        coordinatorMode: expect.objectContaining({ enabled: false, strategy: "off" }),
      }),
    );
    expect(document.querySelector('[data-testid="composer-model-picker-frozen"]')).toBeNull();
  });
  await expect.element(page.getByRole("button", { name: "GPT-5.5", exact: true })).toBeVisible();
  expect(modelSets()).toHaveLength(1);
});

it("opening an already-locked thread converges to pinned L0 without polluting sticky model", async () => {
  using _registry = { [Symbol.dispose]: () => appAtomRegistry.reset() };
  const codexId = ProviderInstanceId.make("codex");
  const initialModel = createModelSelection(codexId, "gpt-5.4");
  const pinnedL0 = createModelSelection(codexId, "gpt-5.5");
  const thread = { ...threadWithHistory("thread-collab-locked", 1), modelSelection: initialModel };
  useComposerDraftStore.getState().setStickyModelSelection(initialModel);
  const stickyBefore = useComposerDraftStore.getState().stickyModelSelectionByProvider[codexId];
  expect(stickyBefore?.model).toBe("gpt-5.4");

  using _collab = installCollaborationTestState({
    settingsPatch: {
      coordinatorRoleTemplates: {
        [DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID]: {
          name: "Default Coordinator",
          description: "",
          mode: "code",
          preferDelegation: true,
          delegationStrategy: "tiered",
          instructions: "",
          tierModels: { L0: pinnedL0, L1: null, L2: null },
        },
      },
    },
    threadCoordinatorModes: [
      [
        thread.id,
        {
          enabled: true,
          strategy: "auto",
          templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
        },
      ],
    ],
  });
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });

  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText("Answer 0 for thread-collab-locked.")).toBeVisible();

  const modelSets = () =>
    dispatchedCommands().filter((command) => command.type === "thread.model-selection.set");

  await vi.waitFor(() =>
    expect(modelSets()).toEqual([
      expect.objectContaining({
        threadId: thread.id,
        modelSelection: pinnedL0,
      }),
    ]),
  );
  await expect
    .element(page.getByTestId("composer-model-picker-frozen"))
    .toHaveTextContent("GPT-5.5");
  // Passive reconciliation must not overwrite the user's global sticky model selection.
  expect(useComposerDraftStore.getState().stickyModelSelectionByProvider[codexId]).toEqual(
    stickyBefore,
  );
});

it("enabling Collaboration on a draft with multiple models clears multi-model to pinned L0", async () => {
  using _registry = { [Symbol.dispose]: () => appAtomRegistry.reset() };
  const codexId = ProviderInstanceId.make("codex");
  const modelA = createModelSelection(codexId, "gpt-5.4");
  const pinnedL0 = createModelSelection(codexId, "gpt-5.5");
  const draftId = DraftId.make("draft-collab-multi");
  const draftThreadId = ThreadId.make("thread-draft-collab-multi");
  const draftRouteKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, draftThreadId));

  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: draftThreadId,
    });
  useComposerDraftStore.getState().setModelSelection(draftId, modelA, { explicit: true });
  appAtomRegistry.set(draftFanoutSelectionsAtom(draftRouteKey), [modelA, pinnedL0]);

  using _collab = installCollaborationTestState({
    capabilitiesPatch: { requiredWorktreeBootstrap: true },
    settingsPatch: {
      coordinatorRoleTemplates: {
        [DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID]: {
          name: "Default Coordinator",
          description: "",
          mode: "code",
          preferDelegation: true,
          delegationStrategy: "tiered",
          instructions: "",
          tierModels: { L0: pinnedL0, L1: null, L2: null },
        },
      },
    },
  });
  using _environment = installFakeEnvironment([], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });

  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "GPT-5.4, GPT-5.5", exact: true }))
    .toBeVisible();

  await page.getByTestId("coordinator-mode-trigger").click();
  await page.getByTestId("coordinator-strategy-option-auto").click();

  await vi.waitFor(() => {
    expect(appAtomRegistry.get(draftFanoutSelectionsAtom(draftRouteKey))).toBeNull();
  });
  await expect
    .element(page.getByTestId("composer-model-picker-frozen"))
    .toHaveTextContent("GPT-5.5");
  expect(page.getByTestId("composer-model-picker-frozen").element().textContent).not.toContain(
    "GPT-5.4",
  );
});
