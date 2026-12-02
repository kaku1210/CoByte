import { it as effectIt } from "@effect/vitest";
import {
  DEFAULT_COORDINATOR_REVIEW_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type ServerProvider,
  type ServerSettings,
  type TextGeneratorConfig,
  type ThreadCoordinatorMode,
} from "@cobyte/contracts";
import * as SecretResolver from "@cobyte/secret-provider-core/server/SecretResolver";
import { createModelSelection } from "@cobyte/shared/model";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { describe, expect, vi } from "vite-plus/test";

import * as ServerSettingsService from "../serverSettings.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import { TextGeneratorRequestError } from "../textGeneration/textGeneratorDrivers.ts";
import {
  buildFamilyTaskAccounting,
  type FamilyThreadAccountingRecords,
} from "../usage/taskAccounting.ts";
import {
  InFlightReviewRegistry,
  applyReviewPolicyUpdate,
  dispatchAiReview,
  recordFullIdentityReviewOutcome,
} from "./AiReviewRuntimeService.ts";

const FABLE_ID = ProviderInstanceId.make("fableai");
const ANTHROPIC_GEN_ID = ProviderInstanceId.make("anthropic-review");
const CODEX_ID = ProviderInstanceId.make("codex-main");
const DEEP_REVIEWER_ID = ProviderInstanceId.make("claude-reviewer");
const ROOT_THREAD_ID = ThreadId.make("thread:ordinary-1");
const TEST_PROJECT_ID = ProjectId.make("project:test-1");

function makeProvider(
  instanceId: string,
  models: ReadonlyArray<string>,
  overrides: Partial<ServerProvider> = {},
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("codex"),
    displayName: instanceId,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated", type: "apiKey" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: models.map((slug) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: null,
    })),
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

const PROVIDERS: ReadonlyArray<ServerProvider> = [
  makeProvider("codex-main", ["gpt-5.4", "gpt-5.4-mini"]),
  makeProvider("claude-reviewer", ["claude-opus-4-6"], {
    driver: ProviderDriverKind.make("claudeAgent"),
  }),
];

function makeSettings(overrides: Partial<ServerSettings> = {}): ServerSettings {
  return {
    ...DEFAULT_SERVER_SETTINGS,
    textGenerators: {
      [FABLE_ID]: {
        kind: "openaiCompatible",
        baseUrl: "https://api.fableai.example/v1",
        apiKey: "",
        label: "FableAI",
        enabled: true,
      },
      [ANTHROPIC_GEN_ID]: {
        kind: "anthropic",
        baseUrl: "https://api.anthropic.example/v1",
        apiKey: "",
        label: "Anthropic Text",
        enabled: true,
      },
    } as ServerSettings["textGenerators"],
    coordinatorModelProfiles: {
      "claude-reviewer/claude-opus-4-6": {
        providerInstanceId: DEEP_REVIEWER_ID,
        model: "claude-opus-4-6",
        tierClass: "premium",
        allowedRoles: ["review"],
        reviewOnly: true,
        billingMode: "pay_as_you_go",
      },
    },
    coordinatorReviewDefaults: {
      ...DEFAULT_COORDINATOR_REVIEW_SETTINGS,
      singleTurnModelSelection: createModelSelection(FABLE_ID, "gpt-5.4-mini"),
      deepReviewModelSelection: createModelSelection(DEEP_REVIEWER_ID, "claude-opus-4-6"),
    },
    ...overrides,
  };
}

function makeTextGeneratorLayer(id: ProviderInstanceId, generator: Partial<TextGeneratorConfig>) {
  return Layer.effect(TextGenerators.TextGenerators, TextGenerators.make).pipe(
    Layer.provideMerge(
      ServerSettingsService.layerTest({
        textGenerators: {
          [id]: {
            kind: "openaiCompatible",
            baseUrl: "https://api.fableai.example/v1",
            apiKey: "test-key",
            enabled: true,
            ...generator,
          },
        },
      }),
    ),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.mock(SecretResolver.SecretResolver)({})),
  );
}

describe("TextGenerators.generateSinglePassIsolated (isolated HTTP transport)", () => {
  effectIt.effect(
    "issues exactly 1 tool-free, history-free POST to OpenAI-compatible endpoint and captures observed model/usage without fabricating absent fields",
    () =>
      Effect.gen(function* () {
        const calls: Array<{
          url: string;
          init: RequestInit | undefined;
          body: Record<string, unknown>;
        }> = [];
        const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          calls.push({ url, init, body });
          return new Response(
            JSON.stringify({
              id: "chatcmpl_obs_123",
              model: "gpt-5.4-mini-2026-04-01",
              choices: [
                {
                  finish_reason: "stop",
                  message: {
                    role: "assistant",
                    content: JSON.stringify({
                      verdict: "pass",
                      summary: "Single dialog confirmed.",
                      findings: [],
                      missing_evidence: [],
                    }),
                  },
                },
              ],
              usage: {
                prompt_tokens: 1200,
                completion_tokens: 180,
                prompt_tokens_details: { cached_tokens: 200 },
                completion_tokens_details: { reasoning_tokens: 40 },
              },
            }),
            {
              status: 200,
              headers: { "content-type": "application/json", "x-request-id": "req_hdr_99" },
            },
          );
        });
        const svc = yield* TextGenerators.TextGenerators;
        const res = yield* svc
          .generateSinglePassIsolated({
            instanceId: FABLE_ID,
            model: "gpt-5.4-mini",
            prompt: "Review packet text only",
          })
          .pipe(Effect.provideService(FetchHttpClient.Fetch, fetchMock));
        expect(calls).toHaveLength(1);
        expect(calls[0]!.url).toBe("https://api.fableai.example/v1/chat/completions");
        expect(calls[0]!.init?.redirect).toBe("error");
        expect(calls[0]!.body.tools).toBeUndefined();
        expect(calls[0]!.body.tool_choice).toBeUndefined();
        expect(calls[0]!.body.functions).toBeUndefined();
        expect(Array.isArray(calls[0]!.body.messages)).toBe(true);
        expect((calls[0]!.body.messages as unknown[]).length).toBe(1);

        expect(res.observedModel).toBe("gpt-5.4-mini-2026-04-01");
        expect(res.providerRequestId).toBe("chatcmpl_obs_123");
        expect(res.usage).toEqual({
          uncachedInputTokens: 1000,
          cachedInputTokens: 200,
          cacheCreationTokens: 0,
          outputTokens: 180,
          reasoningTokens: 40,
          reportedCostUsd: null,
        });
      }).pipe(Effect.provide(makeTextGeneratorLayer(FABLE_ID, { kind: "openaiCompatible" }))),
  );

  effectIt.effect(
    "rejects tool_calls in single-pass reply, preserves billed failure usage, and never retries",
    () =>
      Effect.gen(function* () {
        let count = 0;
        const fetchMock = vi.fn<typeof fetch>(async () => {
          count += 1;
          return new Response(
            JSON.stringify({
              id: "chatcmpl_tool_violation",
              model: "gpt-5.4-mini",
              choices: [
                {
                  finish_reason: "tool_calls",
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "tc_1",
                        type: "function",
                        function: { name: "read_file", arguments: "{}" },
                      },
                    ],
                  },
                },
              ],
              usage: { prompt_tokens: 500, completion_tokens: 25 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        });
        const svc = yield* TextGenerators.TextGenerators;
        const result = yield* Effect.result(
          svc
            .generateSinglePassIsolated({
              instanceId: FABLE_ID,
              model: "gpt-5.4-mini",
              prompt: "Review packet",
            })
            .pipe(Effect.provideService(FetchHttpClient.Fetch, fetchMock)),
        );
        expect(count).toBe(1);
        expect(result._tag).toBe("Failure");
        if (result._tag === "Failure") {
          expect(result.failure.observedModel).toBe("gpt-5.4-mini");
          expect(result.failure.providerRequestId).toBe("chatcmpl_tool_violation");
          expect(result.failure.usage?.uncachedInputTokens).toBe(500);
          expect(result.failure.usage?.outputTokens).toBe(25);
        }
      }).pipe(Effect.provide(makeTextGeneratorLayer(FABLE_ID, { kind: "openaiCompatible" }))),
  );

  effectIt.effect(
    "supports isolated Anthropic endpoint, leaves absent usage/model as null, and rejects tool_use blocks",
    () =>
      Effect.gen(function* () {
        let callIndex = 0;
        const fetchMock = vi.fn<typeof fetch>(async () => {
          callIndex += 1;
          if (callIndex === 1) {
            return new Response(
              JSON.stringify({
                id: "msg_anth_1",
                stop_reason: "end_turn",
                content: [
                  {
                    type: "text",
                    text: '{"verdict":"pass","summary":"OK","findings":[],"missing_evidence":[]}',
                  },
                ],
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({
              id: "msg_anth_tool",
              model: "claude-sonnet-4-5",
              stop_reason: "tool_use",
              content: [{ type: "tool_use", id: "tu_1", name: "bash", input: {} }],
              usage: { input_tokens: 300, output_tokens: 15 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        });
        const svc = yield* TextGenerators.TextGenerators;
        const okRes = yield* svc
          .generateSinglePassIsolated({
            instanceId: ANTHROPIC_GEN_ID,
            model: "claude-sonnet-4-5",
            prompt: "Packet",
          })
          .pipe(Effect.provideService(FetchHttpClient.Fetch, fetchMock));
        expect(okRes.observedModel).toBeNull();
        expect(okRes.usage).toBeNull();
        expect(okRes.providerRequestId).toBe("msg_anth_1");

        const toolRes = yield* Effect.result(
          svc
            .generateSinglePassIsolated({
              instanceId: ANTHROPIC_GEN_ID,
              model: "claude-sonnet-4-5",
              prompt: "Packet",
            })
            .pipe(Effect.provideService(FetchHttpClient.Fetch, fetchMock)),
        );
        expect(toolRes._tag).toBe("Failure");
        if (toolRes._tag === "Failure") {
          expect(toolRes.failure.usage?.uncachedInputTokens).toBe(300);
        }
      }).pipe(
        Effect.provide(
          makeTextGeneratorLayer(ANTHROPIC_GEN_ID, {
            kind: "anthropic",
            baseUrl: "https://api.anthropic.example/v1",
          }),
        ),
      ),
  );
});

describe("AiReviewRuntimeService end-to-end walkthrough, isolation, dedupe, and accounting", () => {
  const now = DateTime.makeUnsafe(Date.parse("2026-12-02T09:00:00.000Z"));

  effectIt.effect(
    "completes the ordinary-chat inventory dialog walkthrough with 0 calls on skip/missing-evidence, 1 isolated FableAI call, receipt reuse, and invalidation on edit",
    () =>
      Effect.gen(function* () {
        const settings = makeSettings();
        let persistedMode: ThreadCoordinatorMode | undefined = applyReviewPolicyUpdate({
          thread: {
            id: ROOT_THREAD_ID,
            modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
            coordinatorMode: undefined,
          },
          planReview: "off",
          deliveryReview: "single_turn",
          scope: "thread",
          source: "user_menu",
          clientLocale: "en",
        });

        // Ordinary chat must remain enabled=false, strategy=off while allocating a stable activeTaskId.
        expect(persistedMode.enabled).toBe(false);
        expect(persistedMode.strategy).toBe("off");
        expect(persistedMode.activeTaskId).toBeTruthy();

        const providerCalls: Array<{ instanceId: string; model: string; prompt: string }> = [];
        const transport = {
          runIsolated: (req: { instanceId: ProviderInstanceId; model: string; prompt: string }) =>
            Effect.sync(() => {
              providerCalls.push(req);
              return {
                text: JSON.stringify({
                  verdict: "pass",
                  summary: "One dialog per click verified across three reopen cycles.",
                  findings: [],
                  missing_evidence: [],
                }),
                observedModel: "gpt-5.4-mini-2026-04-01",
                providerRequestId: `req_fable_${providerCalls.length}`,
                finishReason: "stop",
                usage: {
                  uncachedInputTokens: 900,
                  cachedInputTokens: 100,
                  cacheCreationTokens: 0,
                  outputTokens: 150,
                  reasoningTokens: 0,
                  reportedCostUsd: 0.0021,
                },
              };
            }),
        };

        const thread = () => ({
          id: ROOT_THREAD_ID,
          projectId: TEST_PROJECT_ID,
          modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
          interactionMode: "default" as const,
          worktreePath: null,
          coordinatorMode: persistedMode,
        });

        // 1. Design sign-off with planReview=off -> skips with 0 provider calls.
        const designSkip = yield* dispatchAiReview({
          thread: thread(),
          settings,
          providers: PROVIDERS,
          stage: "design",
          artifactScope: "inventory-dialog",
          question: "Approve design for duplicate inventory dialog fix?",
          manifestInputs: [{ ref: "docs/plan.md", content: "Detach listener on unmount" }],
          now,
          singlePassTransport: transport,
          persistMode: (next) =>
            Effect.sync(() => {
              persistedMode = next;
            }),
        });
        expect(designSkip.decision).toBe("skip");
        expect(designSkip.providerCalls).toBe(0);
        expect(providerCalls).toHaveLength(0);

        // 2. Delivery without 3-cycle observation -> returns for evidence with 0 provider calls.
        const missingEvidence = yield* dispatchAiReview({
          thread: thread(),
          settings,
          providers: PROVIDERS,
          stage: "delivery",
          artifactScope: "inventory-dialog",
          question: "Verify one dialog per click after three reopen cycles",
          criteria: ["One dialog per click after three reopen cycles"],
          manifestInputs: [{ ref: "src/inventory/Dialog.tsx", content: "v1 fixed" }],
          missingObtainableEvidence: ["Dialog count observation across 3 reopen cycles"],
          now,
          singlePassTransport: transport,
          persistMode: (next) =>
            Effect.sync(() => {
              persistedMode = next;
            }),
        });
        expect(missingEvidence.decision).toBe("return_for_evidence");
        expect(missingEvidence.providerCalls).toBe(0);
        expect(providerCalls).toHaveLength(0);

        // 3. Delivery with 3-cycle evidence -> exactly 1 isolated FableAI request, 0 tools, 0 workspace access.
        const delivered = yield* dispatchAiReview({
          thread: thread(),
          settings,
          providers: PROVIDERS,
          stage: "delivery",
          artifactScope: "inventory-dialog",
          question: "Verify one dialog per click after three reopen cycles",
          criteria: ["One dialog per click after three reopen cycles"],
          manifestInputs: [{ ref: "src/inventory/Dialog.tsx", content: "v1 fixed" }],
          manifestVerifications: [
            { ref: "reopen-3x", check: "e2e", result: "1 dialog per click across 3 cycles" },
          ],
          baseline: "849c76c",
          now,
          singlePassTransport: transport,
          persistMode: (next) =>
            Effect.sync(() => {
              persistedMode = next;
            }),
        });
        expect(delivered.decision).toBe("dispatched");
        expect(delivered.providerCalls).toBe(1);
        expect(delivered.reused).toBe(false);
        expect(providerCalls).toHaveLength(1);
        expect(providerCalls[0]!.instanceId).toBe(FABLE_ID);
        expect(delivered.record?.status).toBe("passed");
        expect(delivered.record?.observedToolCalls).toBe(0);
        expect(delivered.record?.workspaceAccessGranted).toBe(false);
        expect(delivered.record?.enforcedAccessMode).toBe("isolated_packet_only");
        expect(delivered.record?.provenanceSource).toBe("host_single_pass_adapter");
        expect(delivered.updatedMode.enabled).toBe(false);
        expect(delivered.updatedMode.reviewAttempts).toHaveLength(1);

        // 4. Repeat callback / reconnect with identical artifact -> reuses original receipt (0 new calls, 0 duplicate accounting).
        const replayed = yield* dispatchAiReview({
          thread: thread(),
          settings,
          providers: PROVIDERS,
          stage: "delivery",
          artifactScope: "inventory-dialog",
          question: "Verify one dialog per click after three reopen cycles",
          criteria: ["One dialog per click after three reopen cycles"],
          manifestInputs: [{ ref: "src/inventory/Dialog.tsx", content: "v1 fixed" }],
          manifestVerifications: [
            { ref: "reopen-3x", check: "e2e", result: "1 dialog per click across 3 cycles" },
          ],
          baseline: "849c76c",
          now,
          singlePassTransport: transport,
          persistMode: (next) =>
            Effect.sync(() => {
              persistedMode = next;
            }),
        });
        expect(replayed.decision).toBe("reused");
        expect(replayed.reused).toBe(true);
        expect(replayed.providerCalls).toBe(0);
        expect(replayed.record?.originalReviewId).toBe(delivered.record?.reviewId);
        expect(replayed.record?.originalAttemptId).toBe(delivered.record?.attemptId);
        expect(providerCalls).toHaveLength(1);
        expect(persistedMode?.reviewAttempts).toHaveLength(1);

        // 5. Modify working file content at SAME Git HEAD -> earlier receipt cannot clear updated artifact!
        const afterEdit = yield* dispatchAiReview({
          thread: thread(),
          settings,
          providers: PROVIDERS,
          stage: "delivery",
          artifactScope: "inventory-dialog",
          question: "Verify one dialog per click after three reopen cycles",
          criteria: ["One dialog per click after three reopen cycles"],
          manifestInputs: [{ ref: "src/inventory/Dialog.tsx", content: "v2 edited locally" }],
          manifestVerifications: [
            { ref: "reopen-3x", check: "e2e", result: "1 dialog per click across 3 cycles" },
          ],
          baseline: "849c76c",
          now,
          singlePassTransport: transport,
          persistMode: (next) =>
            Effect.sync(() => {
              persistedMode = next;
            }),
        });
        expect(afterEdit.decision).toBe("dispatched");
        expect(afterEdit.reused).toBe(false);
        expect(afterEdit.providerCalls).toBe(1);
        expect(providerCalls).toHaveLength(2);
        expect(afterEdit.record?.artifactVersion).not.toBe(delivered.record?.artifactVersion);

        // 6. Explicit one-time $ai-review override while design policy is Off -> runs without mutating planReview='off'.
        const oneTime = yield* dispatchAiReview({
          thread: thread(),
          settings,
          providers: PROVIDERS,
          stage: "design",
          trigger: "explicit_user_once",
          requestedMethod: "single_turn",
          artifactScope: "inventory-dialog-plan",
          question: "One-time design check",
          manifestInputs: [{ ref: "docs/plan.md", content: "Detach listener on unmount" }],
          now,
          singlePassTransport: transport,
          persistMode: (next) =>
            Effect.sync(() => {
              persistedMode = next;
            }),
        });
        expect(oneTime.decision).toBe("dispatched");
        expect(oneTime.trigger).toBe("explicit_user_once");
        expect(oneTime.storedPolicy).toBe("off");
        expect(persistedMode?.reviewSettings?.planReview).toBe("off");
        expect(providerCalls).toHaveLength(3);
      }),
  );

  effectIt.effect(
    "produces ZERO provider calls on missing/mismatched bindings and joins concurrent identical in-flight dispatches atomically",
    () =>
      Effect.gen(function* () {
        const missingSettings = makeSettings({
          coordinatorReviewDefaults: {
            ...DEFAULT_COORDINATOR_REVIEW_SETTINGS,
            singleTurnModelSelection: null,
            deepReviewModelSelection: null,
            reviewModelSelection: null,
          },
        });
        let callCount = 0;
        const blocked = yield* dispatchAiReview({
          thread: {
            id: ROOT_THREAD_ID,
            projectId: TEST_PROJECT_ID,
            modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
            interactionMode: "default",
            worktreePath: null,
            coordinatorMode: applyReviewPolicyUpdate({
              thread: {
                id: ROOT_THREAD_ID,
                modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
                coordinatorMode: undefined,
              },
              deliveryReview: "single_turn",
            }),
          },
          settings: missingSettings,
          providers: PROVIDERS,
          stage: "delivery",
          artifactScope: "missing-binding-check",
          question: "Check missing binding",
          manifestInputs: [{ ref: "a.ts", content: "export const a = 1;" }],
          now,
          singlePassTransport: {
            runIsolated: () =>
              Effect.sync(() => {
                callCount += 1;
                throw new Error("must not be called");
              }),
          },
        });
        expect(blocked.decision).toBe("blocked");
        expect(blocked.providerCalls).toBe(0);
        expect(callCount).toBe(0);
        expect(blocked.record?.status).toBe("blocked");
        expect(blocked.manualHandoffPacket).toContain(
          "=== HOST-OWNED REVIEW DIRECTIVE (AUTHORITATIVE) ===",
        );

        // Atomic concurrent in-flight join: 2 identical dispatches -> 1 provider call!
        const gate = yield* Deferred.make<void>();
        let concurrentCalls = 0;
        const registry = new InFlightReviewRegistry();
        const sharedSettings = makeSettings();
        const sharedThread = {
          id: ROOT_THREAD_ID,
          projectId: TEST_PROJECT_ID,
          modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
          interactionMode: "default" as const,
          worktreePath: null,
          coordinatorMode: applyReviewPolicyUpdate({
            thread: {
              id: ROOT_THREAD_ID,
              modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
              coordinatorMode: undefined,
            },
            deliveryReview: "single_turn",
          }),
        };

        const slowTransport = {
          runIsolated: () =>
            Effect.gen(function* () {
              concurrentCalls += 1;
              yield* Deferred.await(gate);
              return {
                text: '{"verdict":"pass","summary":"Concurrent join OK","findings":[],"missing_evidence":[]}',
                observedModel: "gpt-5.4-mini",
                providerRequestId: "req_concurrent_1",
                finishReason: "stop",
                usage: {
                  uncachedInputTokens: 400,
                  cachedInputTokens: 0,
                  cacheCreationTokens: 0,
                  outputTokens: 60,
                  reasoningTokens: 0,
                  reportedCostUsd: null,
                },
              };
            }),
        };

        const dispatchInput = {
          thread: sharedThread,
          settings: sharedSettings,
          providers: PROVIDERS,
          stage: "delivery" as const,
          artifactScope: "concurrent-scope",
          question: "Concurrent dedupe check",
          manifestInputs: [{ ref: "src/c.ts", content: "export const c = 1;" }],
          now,
          singlePassTransport: slowTransport,
          inFlightRegistry: registry,
        };

        const f1 = yield* Effect.forkChild(dispatchAiReview(dispatchInput));
        const f2 = yield* Effect.forkChild(dispatchAiReview(dispatchInput));
        yield* Effect.yieldNow;
        yield* Deferred.succeed(gate, undefined);
        const [r1, r2] = yield* Effect.all([Fiber.join(f1), Fiber.join(f2)]);

        expect(concurrentCalls).toBe(1);
        expect([r1.joinedInFlight, r2.joinedInFlight].filter(Boolean)).toHaveLength(1);
        expect(r1.record?.reviewId).toBe(r2.record?.reviewId);
        expect(r1.record?.attemptId).toBe(r2.record?.attemptId);
      }),
  );

  effectIt.effect(
    "keeps needs_evidence distinct from billed failure, flags late results stale, enforces deep read-only & repair boundaries, and projects attempts into TaskAccounting",
    () =>
      Effect.gen(function* () {
        const settings = makeSettings();
        let mode: ThreadCoordinatorMode = applyReviewPolicyUpdate({
          thread: {
            id: ROOT_THREAD_ID,
            modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
            coordinatorMode: undefined,
          },
          deliveryReview: "single_turn",
        });

        // 1. needs_evidence is distinct from transport failure
        const needsEv = yield* dispatchAiReview({
          thread: {
            id: ROOT_THREAD_ID,
            projectId: TEST_PROJECT_ID,
            modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
            interactionMode: "default",
            worktreePath: null,
            coordinatorMode: mode,
          },
          settings,
          providers: PROVIDERS,
          stage: "delivery",
          artifactScope: "needs-ev",
          question: "Is migration safe?",
          manifestInputs: [{ ref: "src/m.ts", content: "migrate()" }],
          now,
          singlePassTransport: {
            runIsolated: () =>
              Effect.succeed({
                text: JSON.stringify({
                  verdict: "needs_evidence",
                  summary: "Provide rollback SQL test log.",
                  findings: [],
                  missing_evidence: ["rollback SQL test log"],
                }),
                observedModel: "gpt-5.4-mini",
                providerRequestId: "req_ne_1",
                finishReason: "stop",
                usage: null,
              }),
          },
          persistMode: (next) =>
            Effect.sync(() => {
              mode = next;
            }),
        });
        expect(needsEv.record?.status).toBe("needs_evidence");
        expect(needsEv.record?.missingEvidence).toEqual(["rollback SQL test log"]);

        // 2. Billed transport failure records status=failed AND preserves billed attempt in reviewAttempts
        const billedFail = yield* dispatchAiReview({
          thread: {
            id: ROOT_THREAD_ID,
            projectId: TEST_PROJECT_ID,
            modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
            interactionMode: "default",
            worktreePath: null,
            coordinatorMode: mode,
          },
          settings,
          providers: PROVIDERS,
          stage: "delivery",
          artifactScope: "billed-fail",
          question: "Check billed failure",
          manifestInputs: [{ ref: "src/f.ts", content: "fail()" }],
          now,
          singlePassTransport: {
            runIsolated: () =>
              Effect.fail(
                new TextGeneratorRequestError({
                  detail: "Upstream 502 after token processing",
                  httpStatus: 502,
                  observedModel: "gpt-5.4-mini-2026-04-01",
                  providerRequestId: "req_fail_502",
                  usage: {
                    uncachedInputTokens: 750,
                    cachedInputTokens: 0,
                    cacheCreationTokens: 0,
                    outputTokens: 12,
                    reasoningTokens: 0,
                    reportedCostUsd: 0.001,
                  },
                }),
              ),
          },
          persistMode: (next) =>
            Effect.sync(() => {
              mode = next;
            }),
        });
        expect(billedFail.record?.status).toBe("failed");
        expect(billedFail.providerCalls).toBe(1);

        // 3. Late-arriving result after artifact changed is flagged stale
        const staleLate = yield* dispatchAiReview({
          thread: {
            id: ROOT_THREAD_ID,
            projectId: TEST_PROJECT_ID,
            modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
            interactionMode: "default",
            worktreePath: null,
            coordinatorMode: mode,
          },
          settings,
          providers: PROVIDERS,
          stage: "delivery",
          artifactScope: "stale-scope",
          question: "Check late result staleness",
          manifestInputs: [{ ref: "src/s.ts", content: "v1" }],
          now,
          readCurrentArtifactFingerprint: () => Effect.succeed("sha256:newer-version-after-edit"),
          singlePassTransport: {
            runIsolated: () =>
              Effect.succeed({
                text: '{"verdict":"pass","summary":"Passed v1","findings":[],"missing_evidence":[]}',
                observedModel: null,
                providerRequestId: "req_stale_1",
                finishReason: "stop",
                usage: null,
              }),
          },
          persistMode: (next) =>
            Effect.sync(() => {
              mode = next;
            }),
        });
        expect(staleLate.record?.stale).toBe(true);
        expect(staleLate.record?.status).toBe("stale");

        // 4. Deep review blocks user-authorized repair on reviewOnly model (zero calls)
        const deepRepairBlocked = yield* dispatchAiReview({
          thread: {
            id: ROOT_THREAD_ID,
            projectId: TEST_PROJECT_ID,
            modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
            interactionMode: "default",
            worktreePath: "/repo",
            coordinatorMode: applyReviewPolicyUpdate({
              thread: {
                id: ROOT_THREAD_ID,
                modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
                coordinatorMode: mode,
              },
              deliveryReview: "deep",
            }),
          },
          settings,
          providers: PROVIDERS,
          workspaceCwd: "/repo",
          stage: "delivery",
          artifactScope: "repair-scope",
          question: "Repair bug within scope",
          manifestInputs: [{ ref: "src/app.ts", content: "bug()" }],
          userAuthorizedRepair: true,
          authorizedRepairScope: ["src/app.ts"],
          now,
        });
        expect(deepRepairBlocked.decision).toBe("blocked");
        expect(deepRepairBlocked.providerCalls).toBe(0);

        // 5. Manual handoff preserves unknown observed model/usage (never fabricates)
        const manualRecorded = recordFullIdentityReviewOutcome({
          mode,
          taskId: mode.activeTaskId!,
          stage: "delivery",
          trigger: "explicit_user_once",
          method: "single_turn",
          artifactScope: "manual-scope",
          contentFingerprint: "fp_manual_1",
          status: "passed",
          verdict: "pass",
          verdictSummary: "External reviewer approved manually.",
          manualHandoff: true,
          interactionMode: "default",
          now,
        });
        expect(manualRecorded.record?.provenanceSource).toBe("manual_handoff");
        expect(manualRecorded.record?.status).toBe("blocked");
        expect(manualRecorded.record?.observedModel ?? null).toBeNull();
        expect(manualRecorded.record?.observedUsage ?? null).toBeNull();

        // 6. TaskAccounting projects ordinary-chat reviewAttempts (including billed failure & unknown model) into TaskAccountingAttemptEntry!
        const rootRunId = RunId.make("run:ordinary-1");
        const t0 = Date.parse("2026-12-02T09:00:00.000Z");
        const familyEntry: FamilyThreadAccountingRecords = {
          thread: {
            id: ROOT_THREAD_ID,
            title: "Ordinary chat with AI Review",
            createdAt: DateTime.makeUnsafe(t0),
            coordinatorMode: mode,
            lineage: { rootThreadId: ROOT_THREAD_ID, parentThreadId: null, kind: "root" } as never,
          },
          runs: [
            {
              id: rootRunId,
              ordinal: 1,
              status: "completed",
              coordinatorTaskId: mode.activeTaskId!,
              modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
              requestedAt: DateTime.makeUnsafe(t0),
              startedAt: DateTime.makeUnsafe(t0),
              workStartedAt: DateTime.makeUnsafe(t0),
              completedAt: DateTime.makeUnsafe(t0 + 5_000),
            } as never,
          ],
          attempts: [],
          providerThreads: [],
          providerTurns: [],
          subagents: [],
          nodes: [],
          runtimeRequests: [],
        };

        const accounting = buildFamilyTaskAccounting({
          rootThreadId: ROOT_THREAD_ID,
          familyThreads: [familyEntry],
          transcriptRecords: [],
          settings,
          providers: PROVIDERS,
          rateTable: new Map(),
          priceOverrides: new Map(),
          modelAliases: new Map(),
          nowMs: t0 + 10_000,
        });

        const taskEntry = accounting.tasks.find((t) => t.taskId === mode.activeTaskId);
        expect(taskEntry).toBeDefined();
        const reviewAttempts = taskEntry!.attempts.filter((a) => a.stepKind === "review_delivery");
        // All 3 actual single-pass attempts (needs_evidence, billed_failure, stale_late) projected once each!
        expect(reviewAttempts.length).toBe(3);
        const failedAttempt = reviewAttempts.find((a) => a.status === "failed");
        expect(failedAttempt?.observedModel).toBe("gpt-5.4-mini-2026-04-01");
        expect(failedAttempt?.tokens.totalTokens).toBe(762);
        const unknownModelAttempt = reviewAttempts.find((a) => a.observedModel === null);
        expect(unknownModelAttempt).toBeDefined();
        expect(unknownModelAttempt?.tokens.totalTokens).toBe(0);
      }),
  );
});
