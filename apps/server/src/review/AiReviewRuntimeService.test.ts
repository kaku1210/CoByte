// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { it as effectIt } from "@effect/vitest";
import {
  BUILT_IN_COORDINATOR_ROLE_TEMPLATE_CONFIG,
  CoordinatorRoleTemplateId,
  DEFAULT_COORDINATOR_REVIEW_SETTINGS,
  DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
  DEFAULT_SERVER_SETTINGS,
  IsoDateTime,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type CoordinatorAuthorizedRepairGrant,
  type CurrencyCode,
  type ModelSelection,
  type ServerProvider,
  type ServerSettings,
  type TextGeneratorConfig,
  type ThreadCoordinatorMode,
} from "@cobyte/contracts";
import * as SecretResolver from "@cobyte/secret-provider-core/server/SecretResolver";
import { REVIEW_VERDICT_SUMMARY_MAX_CHARS } from "@cobyte/shared/aiReview";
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
  makeRuntimeQuotaDepletionStore,
  RuntimeQuotaDepletionGuard,
} from "../usage/RuntimeQuotaDepletionGuard.ts";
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
const ENABLED_COORDINATOR_BASE: ThreadCoordinatorMode = {
  enabled: true,
  templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
  strategy: "auto",
};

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

        // While strategy is "off", automatic policy-triggered review is suppressed (0 calls).
        const offPolicySkip = yield* dispatchAiReview({
          thread: {
            id: ROOT_THREAD_ID,
            projectId: TEST_PROJECT_ID,
            modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
            interactionMode: "default",
            worktreePath: null,
            coordinatorMode: persistedMode,
          },
          settings,
          providers: PROVIDERS,
          stage: "delivery",
          trigger: "policy",
          artifactScope: "inventory-dialog-off-skip",
          question: "Should skip while collaboration is off",
          manifestInputs: [{ ref: "src/InventoryDialog.tsx", content: "v1" }],
          now,
        });
        expect(offPolicySkip.decision).toBe("skip");
        expect(offPolicySkip.providerCalls).toBe(0);

        // Enable collaboration ("auto") so policy-triggered walkthrough executes.
        persistedMode = {
          ...persistedMode,
          enabled: true,
          strategy: "auto",
        };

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
        expect(delivered.updatedMode.enabled).toBe(true);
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
                coordinatorMode: ENABLED_COORDINATOR_BASE,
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
              coordinatorMode: ENABLED_COORDINATOR_BASE,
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
            coordinatorMode: ENABLED_COORDINATOR_BASE,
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
        expect(manualRecorded.record?.verdict).toBeNull();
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

describe("GPT Astra review regressions (Track 3b Blockers #1-#2, High #3-#8, Medium #9-#10)", () => {
  effectIt.effect(
    "Medium #9: preserves billed request id, observed model, and usage on malformed completion decode error",
    () =>
      Effect.gen(function* () {
        const fetchMock = vi.fn<typeof fetch>(async () => {
          return new Response(
            JSON.stringify({
              id: "chatcmpl_malformed_billing_1",
              model: "gpt-5.4-mini-2026-04-01",
              choices: "not-an-array-triggers-schema-decode-failure",
              usage: {
                prompt_tokens: 900,
                completion_tokens: 120,
                prompt_tokens_details: { cached_tokens: 100 },
              },
            }),
            {
              status: 200,
              headers: { "content-type": "application/json", "x-request-id": "req_hdr_m9" },
            },
          );
        });
        const svc = yield* TextGenerators.TextGenerators;
        const result = yield* Effect.result(
          svc
            .generateSinglePassIsolated({
              instanceId: FABLE_ID,
              model: "gpt-5.4-mini",
              prompt: "Review packet text only",
            })
            .pipe(Effect.provideService(FetchHttpClient.Fetch, fetchMock)),
        );
        expect(result._tag).toBe("Failure");
        if (result._tag === "Failure") {
          expect(result.failure.providerRequestId).toBe("chatcmpl_malformed_billing_1");
          expect(result.failure.observedModel).toBe("gpt-5.4-mini-2026-04-01");
          expect(result.failure.usage).toEqual({
            uncachedInputTokens: 800,
            cachedInputTokens: 100,
            cacheCreationTokens: 0,
            outputTokens: 120,
            reasoningTokens: 0,
            reportedCostUsd: null,
          });
        }
      }).pipe(Effect.provide(makeTextGeneratorLayer(FABLE_ID, {}))),
  );

  effectIt.effect(
    "Blocker #1 + High #4 + Medium #10: recordFullIdentityReviewOutcome rejects unverified/missing-freshness passes and clears verdict on blocked/stale records",
    () =>
      Effect.sync(() => {
        const now = DateTime.makeUnsafe("2026-12-02T10:15:00.000Z");
        const mode: ThreadCoordinatorMode = applyReviewPolicyUpdate({
          thread: {
            id: ROOT_THREAD_ID,
            modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
            coordinatorMode: ENABLED_COORDINATOR_BASE,
          },
          deliveryReview: "single_turn",
        });

        // 1. Caller-unverified formal pass is rejected to blocked with verdict: null
        const unverified = recordFullIdentityReviewOutcome({
          mode,
          taskId: mode.activeTaskId!,
          stage: "delivery",
          method: "single_turn",
          artifactScope: "auth-module",
          contentFingerprint: "sha256:v1",
          status: "passed",
          verdict: "pass",
          verdictSummary: "Caller claims passed.",
          reviewerModelSelection: createModelSelection(FABLE_ID, "gpt-5.4-mini"),
          reviewRunId: "unverified-run-1",
          hostVerifiedRun: false,
          currentArtifactFingerprint: "sha256:v1",
          requireCurrentArtifactFreshness: true,
          interactionMode: "default",
          now,
        });
        expect(unverified.record?.status).toBe("blocked");
        expect(unverified.record?.verdict).toBeNull();
        expect(unverified.record?.provenanceSource).toBe("caller_unverified");

        // 2. Host-verified run still fails closed when freshness is required but currentArtifactFingerprint omitted
        const missingFreshness = recordFullIdentityReviewOutcome({
          mode,
          taskId: mode.activeTaskId!,
          stage: "delivery",
          method: "deep",
          artifactScope: "auth-module",
          contentFingerprint: "sha256:v1",
          status: "passed",
          verdict: "pass",
          verdictSummary: "Deep reviewer passed v1.",
          reviewerModelSelection: createModelSelection(DEEP_REVIEWER_ID, "claude-opus-4-6"),
          reviewRunId: "subagent:deep-1",
          hostVerifiedRun: true,
          requireCurrentArtifactFreshness: true,
          interactionMode: "default",
          now,
        });
        expect(missingFreshness.record?.status).toBe("blocked");
        expect(missingFreshness.record?.verdict).toBeNull();

        // 3. Host-verified run with matching currentArtifactFingerprint succeeds, then late older verdict is marked stale with verdict: null
        const validV2 = recordFullIdentityReviewOutcome({
          mode,
          taskId: mode.activeTaskId!,
          stage: "delivery",
          method: "deep",
          artifactScope: "auth-module",
          contentFingerprint: "sha256:v2",
          status: "passed",
          verdict: "pass",
          verdictSummary: "Deep reviewer passed v2.",
          reviewerModelSelection: createModelSelection(DEEP_REVIEWER_ID, "claude-opus-4-6"),
          reviewRunId: "subagent:deep-2",
          hostVerifiedRun: true,
          observedModel: "claude-opus-4-6",
          observedProviderCalls: 1,
          currentArtifactFingerprint: "sha256:v2",
          requireCurrentArtifactFreshness: true,
          interactionMode: "default",
          now: DateTime.makeUnsafe("2026-12-02T10:16:00.000Z"),
        });
        expect(validV2.record?.status).toBe("passed");
        expect(validV2.record?.verdict).toBe("pass");
        expect(validV2.record?.billingProvenanceVerified).toBe(true);

        const lateOlderV1 = recordFullIdentityReviewOutcome({
          mode: validV2.updatedMode,
          taskId: mode.activeTaskId!,
          stage: "delivery",
          method: "deep",
          artifactScope: "auth-module",
          contentFingerprint: "sha256:v1",
          status: "passed",
          verdict: "pass",
          verdictSummary: "Late verdict for superseded v1.",
          reviewerModelSelection: createModelSelection(DEEP_REVIEWER_ID, "claude-opus-4-6"),
          reviewRunId: "subagent:deep-1-late",
          hostVerifiedRun: true,
          interactionMode: "default",
          now: DateTime.makeUnsafe("2026-12-02T10:17:00.000Z"),
        });
        expect(lateOlderV1.stale).toBe(true);
        expect(lateOlderV1.record?.status).toBe("stale");
        expect(lateOlderV1.record?.verdict).toBeNull();
      }),
  );

  effectIt.effect(
    "Blocker #2 + High #8: deep repair requires host grant and ACP exclusive-write enforcement; async deep dispatch reports 0 observed calls until execution",
    () =>
      Effect.gen(function* () {
        const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-review-repair-"));
        try {
          const targetFile = NodePath.join(tempDir, "src", "app.ts");
          NodeFS.mkdirSync(NodePath.dirname(targetFile), { recursive: true });
          NodeFS.writeFileSync(targetFile, "export const value = 1;\n", "utf8");
          const canonicalTarget = NodeFS.realpathSync(targetFile);

          const acpReviewerId = ProviderInstanceId.make("antigravity-reviewer");
          const codexReviewerId = ProviderInstanceId.make("codex-reviewer");
          const providers: ReadonlyArray<ServerProvider> = [
            ...PROVIDERS,
            makeProvider("antigravity-reviewer", ["gemini-4-carbon"], {
              driver: ProviderDriverKind.make("antigravity"),
            }),
            makeProvider("codex-reviewer", ["gpt-5.4-pro"], {
              driver: ProviderDriverKind.make("codex"),
            }),
          ];

          const now = DateTime.makeUnsafe("2026-12-02T10:20:00.000Z");
          let mode: ThreadCoordinatorMode = applyReviewPolicyUpdate({
            thread: {
              id: ROOT_THREAD_ID,
              modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
              coordinatorMode: ENABLED_COORDINATOR_BASE,
            },
            deliveryReview: "deep",
          });

          const grant: CoordinatorAuthorizedRepairGrant = {
            grantId: "grant-repair-1",
            stage: "delivery",
            artifactScope: "repair-scope",
            allowedPaths: ["src/app.ts"],
            grantedBy: "user",
            grantedAt: IsoDateTime.make("2026-12-02T10:19:00.000Z"),
            expiresAt: IsoDateTime.make("2026-12-02T10:30:00.000Z"),
          };

          const acpSettings = makeSettings({
            coordinatorModelProfiles: {},
            coordinatorReviewDefaults: {
              ...DEFAULT_COORDINATOR_REVIEW_SETTINGS,
              singleTurnModelSelection: createModelSelection(FABLE_ID, "gpt-5.4-mini"),
              deepReviewModelSelection: createModelSelection(acpReviewerId, "gemini-4-carbon"),
            },
          });

          // 1. Self-asserted userAuthorizedRepair WITHOUT host grant is blocked
          const noGrant = yield* dispatchAiReview({
            thread: {
              id: ROOT_THREAD_ID,
              projectId: TEST_PROJECT_ID,
              modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
              interactionMode: "default",
              worktreePath: tempDir,
              coordinatorMode: mode,
            },
            settings: acpSettings,
            providers,
            workspaceCwd: tempDir,
            stage: "delivery",
            artifactScope: "repair-scope",
            question: "Fix scoped bug",
            manifestInputs: [{ ref: "src/app.ts", content: "export const value = 1;" }],
            userAuthorizedRepair: true,
            authorizedRepairScope: ["src/app.ts"],
            hostAuthorizedRepairGrant: null,
            now,
          });
          expect(noGrant.decision).toBe("blocked");
          expect(noGrant.blockedCode).toBe("repair_authorization_required");
          expect(noGrant.providerCalls).toBe(0);

          // 2. Non-ACP driver (codex) cannot enforce exclusive per-file write roots -> blocked
          const codexSettings = makeSettings({
            coordinatorModelProfiles: {},
            coordinatorReviewDefaults: {
              ...DEFAULT_COORDINATOR_REVIEW_SETTINGS,
              singleTurnModelSelection: createModelSelection(FABLE_ID, "gpt-5.4-mini"),
              deepReviewModelSelection: createModelSelection(codexReviewerId, "gpt-5.4-pro"),
            },
          });
          const unsupportedDriver = yield* dispatchAiReview({
            thread: {
              id: ROOT_THREAD_ID,
              projectId: TEST_PROJECT_ID,
              modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
              interactionMode: "default",
              worktreePath: tempDir,
              coordinatorMode: mode,
            },
            settings: codexSettings,
            providers,
            workspaceCwd: tempDir,
            stage: "delivery",
            artifactScope: "repair-scope",
            question: "Fix scoped bug",
            manifestInputs: [{ ref: "src/app.ts", content: "export const value = 1;" }],
            userAuthorizedRepair: true,
            authorizedRepairScope: ["src/app.ts"],
            hostAuthorizedRepairGrant: grant,
            now,
          });
          expect(unsupportedDriver.decision).toBe("blocked");
          expect(unsupportedDriver.blockedCode).toBe("unsupported_sandbox_enforcement");
          expect(unsupportedDriver.providerCalls).toBe(0);

          // 3. Valid host grant + ACP driver dispatches with exclusiveWritableRoots & approvalPolicy:"never"
          //    and async pending deep dispatch records 0 observed provider calls & unverified billing.
          const capturedRequests: Array<
            Parameters<
              NonNullable<Parameters<typeof dispatchAiReview>[0]["deepDispatcher"]>["dispatchDeep"]
            >[0]
          > = [];
          const dispatched = yield* dispatchAiReview({
            thread: {
              id: ROOT_THREAD_ID,
              projectId: TEST_PROJECT_ID,
              modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
              interactionMode: "default",
              worktreePath: tempDir,
              coordinatorMode: mode,
            },
            settings: acpSettings,
            providers,
            workspaceCwd: tempDir,
            stage: "delivery",
            artifactScope: "repair-scope",
            question: "Fix scoped bug",
            manifestInputs: [{ ref: "src/app.ts", content: "export const value = 1;" }],
            userAuthorizedRepair: true,
            authorizedRepairScope: ["src/app.ts"],
            hostAuthorizedRepairGrant: grant,
            now,
            deepDispatcher: {
              dispatchDeep: (req) =>
                Effect.sync(() => {
                  capturedRequests.push(req);
                  return {
                    reviewRunId: "subagent:deep-repair-1",
                    childThreadId: "thread:child-deep-repair-1",
                  };
                }),
            },
            persistMode: (next) =>
              Effect.sync(() => {
                mode = next;
              }),
          });
          expect(dispatched.decision).toBe("dispatched");
          expect(dispatched.providerCalls).toBe(0);
          expect(dispatched.record?.observedProviderCalls).toBe(0);
          expect(dispatched.record?.billingProvenanceVerified).toBe(false);
          expect(dispatched.record?.childThreadId).toBe("thread:child-deep-repair-1");
          expect(capturedRequests).toHaveLength(1);
          expect(capturedRequests[0]!.runtimeMode).toBe("approval-required");
          expect(capturedRequests[0]!.approvalPolicy).toBe("never");
          expect(capturedRequests[0]!.sandboxPolicy).toEqual({
            type: "workspaceWrite",
            writableRoots: [canonicalTarget],
            exclusiveWritableRoots: true,
            networkAccess: false,
          });
        } finally {
          NodeFS.rmSync(tempDir, { recursive: true, force: true });
        }
      }),
  );

  effectIt.effect(
    "High #3, #5, #6, #7: verification changes fingerprint, one-time override consumed on reuse, concurrent writes preserve UI edits & sibling receipts, persist errors propagate, and persistent live deep run joins across fresh registry",
    () =>
      Effect.gen(function* () {
        const settings = makeSettings();
        const now = DateTime.makeUnsafe("2026-12-02T10:30:00.000Z");

        // High #3 + High #7: verification PASS -> FAIL invalidates reuse, and one-time override is consumed on reuse
        let mode: ThreadCoordinatorMode = applyReviewPolicyUpdate({
          thread: {
            id: ROOT_THREAD_ID,
            modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
            coordinatorMode: ENABLED_COORDINATOR_BASE,
          },
          deliveryReview: "off",
          oneTimeOverride: {
            stage: "delivery",
            method: "single_turn",
            artifactScope: "verif-scope",
            requestedAt: IsoDateTime.make("2026-12-02T10:29:00.000Z"),
          },
        });
        expect(mode.reviewSettings?.oneTimeOverride?.overrideId).toBeTruthy();

        let singleCalls = 0;
        const passTransport = {
          runIsolated: () =>
            Effect.sync(() => {
              singleCalls += 1;
              return {
                text: '{"verdict":"pass","summary":"Verified.","findings":[],"missing_evidence":[]}',
                observedModel: "gpt-5.4-mini-2026-04-01",
                providerRequestId: `req_h3_${singleCalls}`,
                finishReason: "stop",
                usage: null,
              };
            }),
        };

        const first = yield* dispatchAiReview({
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
          trigger: "explicit_user_once",
          requestedMethod: "single_turn",
          artifactScope: "verif-scope",
          question: "Check delivery",
          manifestInputs: [{ ref: "src/x.ts", content: "same-code" }],
          verification: ["vp test: PASS (10 passed)"],
          now,
          singlePassTransport: passTransport,
          readLatestMode: () => Effect.succeed(mode),
          persistMode: (next) =>
            Effect.sync(() => {
              mode = next;
            }),
        });
        expect(first.decision).toBe("dispatched");
        expect(singleCalls).toBe(1);
        expect(mode.reviewSettings?.oneTimeOverride?.consumedAt).toBeTruthy();

        // Set a fresh one-time override and re-dispatch identical verification -> reused AND override consumed!
        mode = applyReviewPolicyUpdate({
          thread: {
            id: ROOT_THREAD_ID,
            modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
            coordinatorMode: mode,
          },
          oneTimeOverride: {
            stage: "delivery",
            method: "single_turn",
            artifactScope: "verif-scope",
            requestedAt: IsoDateTime.make("2026-12-02T10:30:30.000Z"),
          },
        });
        expect(mode.reviewSettings?.oneTimeOverride?.consumedAt).toBeUndefined();
        const reusedWithOverride = yield* dispatchAiReview({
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
          trigger: "explicit_user_once",
          requestedMethod: "single_turn",
          artifactScope: "verif-scope",
          question: "Check delivery",
          manifestInputs: [{ ref: "src/x.ts", content: "same-code" }],
          verification: ["vp test: PASS (10 passed)"],
          now,
          singlePassTransport: passTransport,
          readLatestMode: () => Effect.succeed(mode),
          persistMode: (next) =>
            Effect.sync(() => {
              mode = next;
            }),
        });
        expect(reusedWithOverride.decision).toBe("reused");
        expect(singleCalls).toBe(1);
        expect(mode.reviewSettings?.oneTimeOverride?.consumedAt).toBeTruthy();

        // Changing verification PASS -> FAIL invalidates fingerprint and triggers fresh review call
        const afterVerifFail = yield* dispatchAiReview({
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
          trigger: "explicit_user_once",
          requestedMethod: "single_turn",
          artifactScope: "verif-scope",
          question: "Check delivery",
          manifestInputs: [{ ref: "src/x.ts", content: "same-code" }],
          verification: ["vp test: FAIL (1 failed)"],
          now,
          singlePassTransport: passTransport,
          readLatestMode: () => Effect.succeed(mode),
          persistMode: (next) =>
            Effect.sync(() => {
              mode = next;
            }),
        });
        expect(afterVerifFail.decision).toBe("dispatched");
        expect(singleCalls).toBe(2);

        // High #5: concurrent UI policy edit + newer override during in-flight dispatch are preserved
        const releaseGate = yield* Deferred.make<void>();
        const startedGate = yield* Deferred.make<void>();
        const concurrentThreadId = ThreadId.make("thread:concurrent-review-1");
        let sharedMode: ThreadCoordinatorMode = applyReviewPolicyUpdate({
          thread: {
            id: concurrentThreadId,
            modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
            coordinatorMode: ENABLED_COORDINATOR_BASE,
          },
          planReview: "single_turn",
          deliveryReview: "single_turn",
        });

        const fiberA = yield* Effect.forkChild(
          dispatchAiReview({
            thread: {
              id: concurrentThreadId,
              projectId: TEST_PROJECT_ID,
              modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
              interactionMode: "default",
              worktreePath: null,
              coordinatorMode: sharedMode,
            },
            settings,
            providers: PROVIDERS,
            stage: "delivery",
            artifactScope: "scope-A",
            question: "Review A",
            manifestInputs: [{ ref: "a.ts", content: "A" }],
            now,
            singlePassTransport: {
              runIsolated: () =>
                Effect.gen(function* () {
                  yield* Deferred.succeed(startedGate, undefined);
                  yield* Deferred.await(releaseGate);
                  return {
                    text: '{"verdict":"pass","summary":"A passed","findings":[],"missing_evidence":[]}',
                    observedModel: "gpt-5.4-mini",
                    providerRequestId: "req_conc_A",
                    finishReason: "stop",
                    usage: null,
                  };
                }),
            },
            readLatestMode: () => Effect.succeed(sharedMode),
            persistMode: (next) =>
              Effect.sync(() => {
                sharedMode = next;
              }),
          }),
        );

        yield* Deferred.await(startedGate);
        // While A is in flight, user changes planReview -> deep & sets a newer oneTimeOverride,
        // AND sibling review B runs to completion.
        sharedMode = applyReviewPolicyUpdate({
          thread: {
            id: concurrentThreadId,
            modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
            coordinatorMode: sharedMode,
          },
          planReview: "deep",
          oneTimeOverride: {
            stage: "design",
            method: "deep",
            artifactScope: "newer-design-override",
            requestedAt: IsoDateTime.make("2026-12-02T10:31:00.000Z"),
          },
        });
        yield* dispatchAiReview({
          thread: {
            id: concurrentThreadId,
            projectId: TEST_PROJECT_ID,
            modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
            interactionMode: "default",
            worktreePath: null,
            coordinatorMode: sharedMode,
          },
          settings,
          providers: PROVIDERS,
          stage: "delivery",
          artifactScope: "scope-B",
          question: "Review B",
          manifestInputs: [{ ref: "b.ts", content: "B" }],
          now,
          singlePassTransport: passTransport,
          readLatestMode: () => Effect.succeed(sharedMode),
          persistMode: (next) =>
            Effect.sync(() => {
              sharedMode = next;
            }),
        });

        yield* Deferred.succeed(releaseGate, undefined);
        yield* Fiber.join(fiberA);

        expect(sharedMode.reviewSettings?.planReview).toBe("deep");
        expect(sharedMode.reviewSettings?.oneTimeOverride?.artifactScope).toBe(
          "newer-design-override",
        );
        const scopes = new Set(sharedMode.reviewReceipts?.map((r) => r.identity?.artifactScope));
        expect(scopes.has("scope-A")).toBe(true);
        expect(scopes.has("scope-B")).toBe(true);

        // High #5: persistence failure propagates instead of being silently swallowed
        const persistFailure = yield* Effect.result(
          dispatchAiReview({
            thread: {
              id: concurrentThreadId,
              projectId: TEST_PROJECT_ID,
              modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
              interactionMode: "default",
              worktreePath: null,
              coordinatorMode: sharedMode,
            },
            settings,
            providers: PROVIDERS,
            stage: "delivery",
            artifactScope: "scope-persist-fail",
            question: "Review persist error",
            manifestInputs: [{ ref: "p.ts", content: "P" }],
            now,
            singlePassTransport: passTransport,
            readLatestMode: () => Effect.succeed(sharedMode),
            persistMode: () => Effect.fail({ message: "simulated storage write failure" }),
          }),
        );
        expect(persistFailure._tag).toBe("Failure");

        // High #6: live pending deep review joins across a fresh InFlightReviewRegistry with 0 duplicate spawns
        let deepMode: ThreadCoordinatorMode = applyReviewPolicyUpdate({
          thread: {
            id: ThreadId.make("thread:deep-join-1"),
            modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
            coordinatorMode: ENABLED_COORDINATOR_BASE,
          },
          deliveryReview: "deep",
        });
        let deepSpawnCount = 0;
        const firstDeep = yield* dispatchAiReview({
          thread: {
            id: ThreadId.make("thread:deep-join-1"),
            projectId: TEST_PROJECT_ID,
            modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
            interactionMode: "default",
            worktreePath: null,
            coordinatorMode: deepMode,
          },
          settings,
          providers: PROVIDERS,
          stage: "delivery",
          artifactScope: "deep-join-scope",
          question: "Deep join test",
          manifestInputs: [{ ref: "d.ts", content: "deep-v1" }],
          now,
          inFlightRegistry: new InFlightReviewRegistry(),
          deepDispatcher: {
            dispatchDeep: () =>
              Effect.sync(() => {
                deepSpawnCount += 1;
                return {
                  reviewRunId: "subagent:deep-live-1",
                  childThreadId: "thread:deep-live-child-1",
                };
              }),
          },
          readLatestMode: () => Effect.succeed(deepMode),
          persistMode: (next) =>
            Effect.sync(() => {
              deepMode = next;
            }),
        });
        expect(firstDeep.decision).toBe("dispatched");
        expect(deepSpawnCount).toBe(1);

        // Simulate restart / separate turn with fresh empty InFlightReviewRegistry
        const secondDeepJoin = yield* dispatchAiReview({
          thread: {
            id: ThreadId.make("thread:deep-join-1"),
            projectId: TEST_PROJECT_ID,
            modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
            interactionMode: "default",
            worktreePath: null,
            coordinatorMode: deepMode,
          },
          settings,
          providers: PROVIDERS,
          stage: "delivery",
          artifactScope: "deep-join-scope",
          question: "Deep join test",
          manifestInputs: [{ ref: "d.ts", content: "deep-v1" }],
          now,
          inFlightRegistry: new InFlightReviewRegistry(),
          checkPendingReviewRunLive: (pending) =>
            Effect.succeed(pending.reviewRunId === "subagent:deep-live-1" ? "live" : "missing"),
          deepDispatcher: {
            dispatchDeep: () =>
              Effect.sync(() => {
                deepSpawnCount += 1;
                return {
                  reviewRunId: "subagent:should-not-spawn",
                  childThreadId: "thread:should-not-spawn",
                };
              }),
          },
          readLatestMode: () => Effect.succeed(deepMode),
          persistMode: (next) =>
            Effect.sync(() => {
              deepMode = next;
            }),
        });
        expect(secondDeepJoin.decision).toBe("joined");
        expect(secondDeepJoin.joinedInFlight).toBe(true);
        expect(secondDeepJoin.providerCalls).toBe(0);
        expect(deepSpawnCount).toBe(1);
      }),
  );

  effectIt.effect(
    "Astra Medium #8: persists invocation-time tier/rate/rateUnavailable snapshot on isolated single-pass review attempts",
    () =>
      Effect.gen(function* () {
        const now = DateTime.makeUnsafe("2026-12-02T11:00:00.000Z");
        const USD = "USD" as CurrencyCode;
        let persistedMode: ThreadCoordinatorMode = applyReviewPolicyUpdate({
          thread: {
            id: ThreadId.make("thread:review-snap-1"),
            modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
            coordinatorMode: ENABLED_COORDINATOR_BASE,
          },
          deliveryReview: "single_turn",
        });
        const settingsWithRate = {
          ...makeSettings(),
          coordinatorModelProfiles: {
            [`${FABLE_ID}:gpt-5.4-mini`]: {
              providerInstanceId: FABLE_ID,
              model: "gpt-5.4-mini",
              tierClass: "economy" as const,
              allowedRoles: ["review_only" as const],
              reviewOnly: true,
              billingMode: "pay_as_you_go" as const,
              billingAccountId: "acct-fable-v1",
              rate: {
                currency: USD,
                inputCostPerMillionTokens: 2,
                outputCostPerMillionTokens: 8,
                rateVersion: "fable-v1",
              },
            },
          },
        };
        const out = yield* dispatchAiReview({
          thread: {
            id: ThreadId.make("thread:review-snap-1"),
            projectId: TEST_PROJECT_ID,
            modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
            interactionMode: "default",
            worktreePath: null,
            coordinatorMode: persistedMode,
          },
          settings: settingsWithRate,
          providers: PROVIDERS,
          stage: "delivery",
          artifactScope: "snap-scope",
          question: "Check frozen review pricing",
          manifestInputs: [{ ref: "a.ts", content: "v1" }],
          now,
          singlePassTransport: {
            runIsolated: () =>
              Effect.succeed({
                text: JSON.stringify({
                  verdict: "pass",
                  summary: "Looks solid.",
                  findings: [],
                  covered_criteria: ["criteria"],
                  limitations: [],
                  inspected_dependencies: [],
                  next_action: "Proceed.",
                }),
                observedModel: "gpt-5.4-mini",
                providerRequestId: "req-review-snap-1",
                finishReason: "stop",
                usage: {
                  uncachedInputTokens: 500_000,
                  cachedInputTokens: 0,
                  cacheCreationTokens: 0,
                  outputTokens: 125_000,
                  reasoningTokens: 0,
                  reportedCostUsd: null,
                },
              }),
          },
          readLatestMode: () => Effect.succeed(persistedMode),
          persistMode: (next) =>
            Effect.sync(() => {
              persistedMode = next;
            }),
        });
        expect(out.decision).toBe("dispatched");
        const attempt = persistedMode.reviewAttempts?.at(-1);
        expect(attempt?.tierClassAtInvocation).toBe("economy");
        expect(attempt?.billingModeAtInvocation).toBe("pay_as_you_go");
        expect(attempt?.billingModeSourceAtInvocation).toBe("profile");
        expect(attempt?.billingAccountIdAtInvocation).toBe("acct-fable-v1");
        expect(attempt?.connectionRateSnapshot?.rateVersion).toBe("fable-v1");
      }),
  );

  effectIt.effect(
    "dispatches single-pass review against a configured text-generation-capable provider without requiring a separate text generator",
    () =>
      Effect.gen(function* () {
        const now = DateTime.makeUnsafe("2026-12-02T11:30:00.000Z");
        let persistedMode = applyReviewPolicyUpdate({
          thread: {
            id: ThreadId.make("thread:review-provider-single-pass"),
            modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
            coordinatorMode: ENABLED_COORDINATOR_BASE,
          },
          deliveryReview: "single_turn",
        });
        const capturedRequests: Array<{
          readonly instanceId: ProviderInstanceId;
          readonly model: string;
          readonly modelSelection?: ModelSelection | undefined;
        }> = [];
        const settingsWithProviderBinding = makeSettings({
          coordinatorReviewDefaults: {
            ...DEFAULT_COORDINATOR_REVIEW_SETTINGS,
            singleTurnModelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
            deepReviewModelSelection: createModelSelection(DEEP_REVIEWER_ID, "claude-opus-4-6"),
          },
        });
        const outcome = yield* dispatchAiReview({
          thread: {
            id: ThreadId.make("thread:review-provider-single-pass"),
            projectId: TEST_PROJECT_ID,
            modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
            interactionMode: "default",
            worktreePath: null,
            coordinatorMode: persistedMode,
          },
          settings: settingsWithProviderBinding,
          providers: PROVIDERS,
          stage: "delivery",
          artifactScope: "provider-single-pass-scope",
          question: "Verify configured provider single-pass review",
          manifestInputs: [{ ref: "src/app.ts", content: "export const ok = true;" }],
          now,
          singlePassTransport: {
            runIsolated: (req) => {
              capturedRequests.push({
                instanceId: req.instanceId,
                model: req.model,
                modelSelection: req.modelSelection,
              });
              return Effect.succeed({
                text: JSON.stringify({
                  verdict: "pass",
                  summary: "Verified via configured provider.",
                  findings: [],
                  covered_criteria: ["configured provider supported"],
                  missing_or_unverified: [],
                  inspected_dependencies: [],
                }),
                observedModel: "gpt-5.4",
                providerRequestId: null,
                finishReason: "stop",
                usage: null,
              });
            },
          },
          readLatestMode: () => Effect.succeed(persistedMode),
          persistMode: (next) =>
            Effect.sync(() => {
              persistedMode = next;
            }),
        });
        expect(outcome.decision).toBe("dispatched");
        expect(outcome.record?.status).toBe("passed");
        expect(outcome.record?.enforcedAccessMode).toBe("isolated_packet_only");
        expect(outcome.record?.resolvedBinding).toMatchObject({
          instanceId: CODEX_ID,
          model: "gpt-5.4",
        });
        expect(capturedRequests).toHaveLength(1);
        expect(capturedRequests[0]?.modelSelection).toMatchObject({
          instanceId: CODEX_ID,
          model: "gpt-5.4",
        });
      }),
  );

  effectIt.effect(
    "reuses isolated_packet_only single-pass verdict (providerCalls=0) even when the reviewer returns non-empty inspected_dependencies, while still missing when dependencyVersions changes",
    () =>
      Effect.gen(function* () {
        const now = DateTime.makeUnsafe("2026-12-02T11:45:00.000Z");
        let persistedMode = applyReviewPolicyUpdate({
          thread: {
            id: ThreadId.make("thread:review-single-pass-cache-reuse"),
            modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
            coordinatorMode: ENABLED_COORDINATOR_BASE,
          },
          deliveryReview: "single_turn",
        });
        let providerCallCount = 0;
        const singlePassTransport = {
          runIsolated: () => {
            providerCallCount += 1;
            return Effect.succeed({
              text: JSON.stringify({
                verdict: "pass",
                summary: "Packet evidence satisfies acceptance criteria.",
                findings: [],
                covered_criteria: ["cache reuse verified"],
                missing_or_unverified: [],
                inspected_dependencies: [
                  {
                    reference: "docs/design.md",
                    observed_version: "file not inspected (packet-only)",
                  },
                ],
              }),
              observedModel: "gpt-5.4-mini",
              providerRequestId: `req-reuse-${providerCallCount}`,
              finishReason: "stop",
              usage: null,
            });
          },
        };
        const baseInput = {
          thread: {
            id: ThreadId.make("thread:review-single-pass-cache-reuse"),
            projectId: TEST_PROJECT_ID,
            modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
            interactionMode: "default" as const,
            worktreePath: null,
            coordinatorMode: persistedMode,
          },
          settings: makeSettings(),
          providers: PROVIDERS,
          stage: "delivery" as const,
          artifactScope: "single-pass-cache-scope",
          question: "Verify cache reuse on identical single-pass request",
          manifestInputs: [{ ref: "src/cache.ts", content: "export const v = 1;" }],
          now,
          singlePassTransport,
          readLatestMode: () => Effect.succeed(persistedMode),
          persistMode: (next: ThreadCoordinatorMode) =>
            Effect.sync(() => {
              persistedMode = next;
            }),
        };

        const first = yield* dispatchAiReview({
          ...baseInput,
          forceRerun: false,
        });
        expect(first.decision).toBe("dispatched");
        expect(first.reused).toBe(false);
        expect(first.providerCalls).toBe(1);
        expect(first.record?.enforcedAccessMode).toBe("isolated_packet_only");
        expect(first.record?.workspaceAccessGranted).toBe(false);
        expect(first.record?.inspectedDependencies).toBeUndefined();

        const second = yield* dispatchAiReview({
          ...baseInput,
          thread: { ...baseInput.thread, coordinatorMode: persistedMode },
          forceRerun: false,
        });
        expect(second.decision).toBe("reused");
        expect(second.reused).toBe(true);
        expect(second.providerCalls).toBe(0);
        expect(providerCallCount).toBe(1);

        // Passing a changed explicit dependencyVersions map must still compute a new fingerprint and miss cache.
        const third = yield* dispatchAiReview({
          ...baseInput,
          thread: { ...baseInput.thread, coordinatorMode: persistedMode },
          dependencyVersions: { "docs/design.md": "sha256:v2" },
          forceRerun: false,
        });
        expect(third.decision).toBe("dispatched");
        expect(third.reused).toBe(false);
        expect(third.providerCalls).toBe(1);
        expect(providerCallCount).toBe(2);
      }),
  );

  effectIt.effect(
    "injects specialist style guardrail when conditionalRoutes are active and executes 3-stage single-pass & deep failover on quota/unavailable",
    () =>
      Effect.gen(function* () {
        const now = DateTime.makeUnsafe("2026-12-02T12:00:00.000Z");
        const FALLBACK_ID = ProviderInstanceId.make("fallback-gen");
        const L0_TEXT_GEN_ID = ProviderInstanceId.make("l0-main");
        const failoverProviders: ReadonlyArray<ServerProvider> = [
          makeProvider("l0-main", ["l0-model"], {
            driver: ProviderDriverKind.make("codex"),
          }),
          makeProvider("claude-reviewer", ["claude-opus-4-6"], {
            driver: ProviderDriverKind.make("claudeAgent"),
          }),
          makeProvider("codex-fallback", ["gpt-5.4-fallback"], {
            driver: ProviderDriverKind.make("codex"),
          }),
        ];
        const settings = makeSettings({
          textGenerators: {
            ...makeSettings().textGenerators,
            [FALLBACK_ID]: {
              kind: "openaiCompatible",
              baseUrl: "https://api.fallback.example/v1",
              apiKey: "",
              label: "Fallback Gen",
              enabled: true,
            },
          } as ServerSettings["textGenerators"],
          fallbackModelSelection: createModelSelection(FALLBACK_ID, "fallback-mini"),
        });

        const modeWithConditionalRoute: ThreadCoordinatorMode = {
          ...ENABLED_COORDINATOR_BASE,
          reviewSettings: {
            planReview: "single_turn",
            deliveryReview: "single_turn",
            singleTurnModelSelection: createModelSelection(FABLE_ID, "gpt-5.4-mini"),
            deepReviewModelSelection: createModelSelection(DEEP_REVIEWER_ID, "claude-opus-4-6"),
          },
          conditionalRoutes: [
            {
              id: "ui-specialist",
              enabled: true,
              condition: "UI layout or game art styling",
              target: createModelSelection(CODEX_ID, "gpt-5.4"),
            },
          ],
        };

        // 1. Runtime 429 on primary single-pass reviewer fails over to Stage 2 fallback and injects aesthetic guardrail.
        const attemptedTargets: Array<string> = [];
        const capturedPrompts: Array<string> = [];
        const runtimeFailover = yield* dispatchAiReview({
          thread: {
            id: ROOT_THREAD_ID,
            projectId: TEST_PROJECT_ID,
            modelSelection: createModelSelection(L0_TEXT_GEN_ID, "l0-model"),
            interactionMode: "default",
            worktreePath: null,
            coordinatorMode: modeWithConditionalRoute,
          },
          settings,
          providers: failoverProviders,
          stage: "delivery",
          artifactScope: "failover-single-pass-test",
          question: "Verify game loop state invariants",
          manifestInputs: [{ ref: "src/game.ts", content: "export const tick = () => {};" }],
          now,
          singlePassTransport: {
            runIsolated: (req) => {
              attemptedTargets.push(`${req.instanceId}/${req.model}`);
              capturedPrompts.push(req.prompt);
              if (req.instanceId === FABLE_ID) {
                return Effect.fail(
                  new TextGeneratorRequestError({
                    detail: "HTTP 429 Too Many Requests: usage limit reached",
                  }),
                );
              }
              return Effect.succeed({
                text: JSON.stringify({
                  verdict: "pass",
                  summary: "Game loop state verified cleanly.",
                  findings: [],
                  missing_evidence: [],
                }),
                observedModel: req.model,
                providerRequestId: "req_fallback_1",
                finishReason: "stop",
                usage: null,
              });
            },
          },
        });
        expect(runtimeFailover.decision).toBe("dispatched");
        expect(runtimeFailover.record?.status).toBe("passed");
        expect(runtimeFailover.record?.fallbackUsed).toBe(true);
        expect(runtimeFailover.record?.fallbackReason).toContain(
          "⚠️ Primary model fableai/gpt-5.4-mini",
        );
        expect(runtimeFailover.record?.fallbackReason).toContain("fallback-gen/fallback-mini");
        expect(runtimeFailover.record?.verdictSummary).toContain("⚠️ Primary model");
        expect(attemptedTargets).toEqual(["fableai/gpt-5.4-mini", "fallback-gen/fallback-mini"]);
        expect(capturedPrompts[0]).toContain(
          "Respect creative, aesthetic, and gameplay style choices",
        );

        // 2. When Stage 2 fallback collides with implementationModels (self-review guard), skips Stage 2 -> falls through to Stage 3 L0!
        const l0Attempted: Array<string> = [];
        const skipSelfReview = yield* dispatchAiReview({
          thread: {
            id: ROOT_THREAD_ID,
            projectId: TEST_PROJECT_ID,
            modelSelection: createModelSelection(L0_TEXT_GEN_ID, "l0-model"),
            interactionMode: "default",
            worktreePath: null,
            coordinatorMode: modeWithConditionalRoute,
          },
          settings,
          providers: failoverProviders,
          implementationModels: [createModelSelection(FALLBACK_ID, "fallback-mini")],
          stage: "delivery",
          artifactScope: "failover-skip-self-review",
          question: "Check self-review skip to L0",
          manifestInputs: [{ ref: "src/core.ts", content: "export const x = 1;" }],
          now,
          singlePassTransport: {
            runIsolated: (req) => {
              l0Attempted.push(`${req.instanceId}/${req.model}`);
              if (req.instanceId === FABLE_ID) {
                return Effect.fail(
                  new TextGeneratorRequestError({
                    detail: "HTTP 402 Payment Required: credit balance is too low",
                  }),
                );
              }
              return Effect.succeed({
                text: JSON.stringify({
                  verdict: "pass",
                  summary: "L0 emergency review passed.",
                  findings: [],
                  missing_evidence: [],
                }),
                observedModel: req.model,
                providerRequestId: "req_l0_1",
                finishReason: "stop",
                usage: null,
              });
            },
          },
        }).pipe(
          Effect.provideService(RuntimeQuotaDepletionGuard, makeRuntimeQuotaDepletionStore()),
        );
        expect(skipSelfReview.record?.status).toBe("passed");
        expect(skipSelfReview.record?.fallbackUsed).toBe(true);
        expect(l0Attempted).toEqual(["fableai/gpt-5.4-mini", "l0-main/l0-model"]);

        // 3. Deep review runtime 503 failover -> Stage 2 workspace fallback -> annotates verdictSummary.
        const deepAttempted: Array<string> = [];
        const deepFallbackSettings = makeSettings({
          fallbackModelSelection: createModelSelection(
            ProviderInstanceId.make("codex-fallback"),
            "gpt-5.4-fallback",
          ),
        });
        const deepFailover = yield* dispatchAiReview({
          thread: {
            id: ROOT_THREAD_ID,
            projectId: TEST_PROJECT_ID,
            modelSelection: createModelSelection(L0_TEXT_GEN_ID, "l0-model"),
            interactionMode: "default",
            worktreePath: null,
            coordinatorMode: {
              ...modeWithConditionalRoute,
              reviewSettings: {
                planReview: "deep",
                deliveryReview: "deep",
                deepReviewModelSelection: createModelSelection(DEEP_REVIEWER_ID, "claude-opus-4-6"),
              },
            },
          },
          settings: deepFallbackSettings,
          providers: failoverProviders,
          stage: "delivery",
          artifactScope: "deep-failover-test",
          question: "Deep review failover check",
          manifestInputs: [{ ref: "src/deep.ts", content: "export const deep = true;" }],
          now,
          deepDispatcher: {
            dispatchDeep: (req) => {
              deepAttempted.push(`${req.target.instanceId}/${req.target.model}`);
              if (req.target.instanceId === DEEP_REVIEWER_ID) {
                return Effect.fail({ message: "503 Service Unavailable: upstream overloaded" });
              }
              return Effect.succeed({
                reviewRunId: "run:deep-fallback-1",
                childThreadId: "thread:deep-fallback-1",
                completedVerdictText: JSON.stringify({
                  verdict: "pass",
                  summary: "Deep fallback verified workspace.",
                  findings: [],
                  missing_evidence: [],
                }),
                observedModel: req.target.model,
                observedProviderCalls: 1,
              });
            },
          },
        });
        expect(deepFailover.decision).toBe("dispatched");
        expect(deepFailover.record?.status).toBe("passed");
        expect(deepFailover.record?.fallbackUsed).toBe(true);
        expect(deepFailover.record?.verdictSummary).toContain("⚠️ Primary model");
        expect(deepAttempted).toEqual([
          "claude-reviewer/claude-opus-4-6",
          "codex-fallback/gpt-5.4-fallback",
        ]);

        // 4. When BOTH Stage 2 fallback and Stage 3 L0 collide with implementationModels,
        // skips both and terminates cleanly without self-review!
        const noSelfReviewAttempted: Array<string> = [];
        const noSelfReview = yield* dispatchAiReview({
          thread: {
            id: ROOT_THREAD_ID,
            projectId: TEST_PROJECT_ID,
            modelSelection: createModelSelection(L0_TEXT_GEN_ID, "l0-model"),
            interactionMode: "default",
            worktreePath: null,
            coordinatorMode: modeWithConditionalRoute,
          },
          settings,
          providers: failoverProviders,
          implementationModels: [
            createModelSelection(FALLBACK_ID, "fallback-mini"),
            createModelSelection(L0_TEXT_GEN_ID, "l0-model"),
          ],
          stage: "delivery",
          artifactScope: "failover-no-l0-self-review",
          question: "Confirm L0 is never used for self-review when L0 implemented the work",
          manifestInputs: [{ ref: "src/self.ts", content: "export const self = 1;" }],
          now,
          singlePassTransport: {
            runIsolated: (req) => {
              noSelfReviewAttempted.push(`${req.instanceId}/${req.model}`);
              return Effect.fail(
                new TextGeneratorRequestError({
                  detail: "HTTP 429 Too Many Requests: quota exceeded",
                }),
              );
            },
          },
        });
        expect(noSelfReview.decision).toBe("dispatched");
        expect(noSelfReview.record?.status).toBe("failed");
        expect(noSelfReviewAttempted).toEqual(["fableai/gpt-5.4-mini"]);
      }),
  );

  effectIt.effect(
    "pre-flight fails over AI review when primary instance is runtime-depleted from HTTP 402 and clears depletion on success",
    () =>
      Effect.gen(function* () {
        const now = DateTime.makeUnsafe("2026-12-08T01:00:00.000Z");
        const FALLBACK_ID = ProviderInstanceId.make("fallback-gen");
        const depletionStore = makeRuntimeQuotaDepletionStore();
        const balanceError =
          "API Error: 402 Insufficient balance ($0.0169 available). Redeem a coupon at https://fableaiapi.com/dashboard/balance";
        depletionStore.markDepleted({
          providerInstanceId: FABLE_ID,
          reason: balanceError,
          code: "api_error_402",
        });

        const settings = makeSettings({
          fallbackModelSelection: createModelSelection(FALLBACK_ID, "fallback-mini"),
          textGenerators: {
            [FABLE_ID]: {
              label: "FableAI",
              kind: "openaiCompatible",
              baseUrl: "https://fableaiapi.com/v1",
              apiKey: "test-key",
              enabled: true,
            },
            [FALLBACK_ID]: {
              label: "Fallback Gen",
              kind: "openaiCompatible",
              baseUrl: "https://fallback.example/v1",
              apiKey: "test-key",
              enabled: true,
            },
          },
          coordinatorReviewDefaults: {
            ...DEFAULT_COORDINATOR_REVIEW_SETTINGS,
            singleTurnModelSelection: createModelSelection(FABLE_ID, "gpt-5.4-mini"),
          },
        });
        const mode: ThreadCoordinatorMode = {
          ...ENABLED_COORDINATOR_BASE,
          reviewSettings: {
            planReview: "single_turn",
            deliveryReview: "single_turn",
            singleTurnModelSelection: createModelSelection(FABLE_ID, "gpt-5.4-mini"),
          },
        };
        const attempted: Array<string> = [];
        const preflightFailover = yield* dispatchAiReview({
          thread: {
            id: ROOT_THREAD_ID,
            projectId: TEST_PROJECT_ID,
            modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
            interactionMode: "default",
            worktreePath: null,
            coordinatorMode: mode,
          },
          settings,
          providers: [makeProvider(CODEX_ID, ["gpt-5.4"])],
          stage: "delivery",
          artifactScope: "preflight-402-guard-test",
          question: "Verify pre-flight failover skips depleted FableAI",
          manifestInputs: [{ ref: "src/billing.ts", content: "export const ok = true;" }],
          now,
          singlePassTransport: {
            runIsolated: (req) => {
              attempted.push(`${req.instanceId}/${req.model}`);
              return Effect.succeed({
                text: JSON.stringify({
                  verdict: "pass",
                  summary: "Looks clean on fallback.",
                  blockingFindings: [],
                  advisoryFindings: [],
                  missingEvidence: [],
                }),
                observedModel: req.model,
                providerRequestId: "req-fallback-ok",
                usage: null,
                finishReason: "stop",
              });
            },
          },
        }).pipe(Effect.provideService(RuntimeQuotaDepletionGuard, depletionStore));

        expect(preflightFailover.decision).toBe("dispatched");
        expect(preflightFailover.record?.status).toBe("passed");
        expect(preflightFailover.record?.fallbackUsed).toBe(true);
        expect(preflightFailover.record?.fallbackReason).toContain("Insufficient balance");
        // FableAI was NEVER called because runtime depletion guard intercepted it pre-flight.
        expect(attempted).toEqual(["fallback-gen/fallback-mini"]);

        // Clearing depletion lets FableAI run directly again.
        depletionStore.clearDepleted(FABLE_ID);
        attempted.length = 0;
        const recovered = yield* dispatchAiReview({
          thread: {
            id: ROOT_THREAD_ID,
            projectId: TEST_PROJECT_ID,
            modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
            interactionMode: "default",
            worktreePath: null,
            coordinatorMode: mode,
          },
          settings,
          providers: [makeProvider(CODEX_ID, ["gpt-5.4"])],
          stage: "delivery",
          artifactScope: "preflight-402-recovered-test",
          question: "Verify FableAI runs after top-up clears depletion",
          manifestInputs: [{ ref: "src/billing2.ts", content: "export const ok = 2;" }],
          now,
          singlePassTransport: {
            runIsolated: (req) => {
              attempted.push(`${req.instanceId}/${req.model}`);
              return Effect.succeed({
                text: JSON.stringify({
                  verdict: "pass",
                  summary: "FableAI recovered.",
                  blockingFindings: [],
                  advisoryFindings: [],
                  missingEvidence: [],
                }),
                observedModel: req.model,
                providerRequestId: "req-fable-ok",
                usage: null,
                finishReason: "stop",
              });
            },
          },
        }).pipe(Effect.provideService(RuntimeQuotaDepletionGuard, depletionStore));

        expect(recovered.decision).toBe("dispatched");
        expect(recovered.record?.status).toBe("passed");
        expect(recovered.record?.fallbackUsed).toBeUndefined();
        expect(attempted).toEqual(["fableai/gpt-5.4-mini"]);
      }),
  );

  effectIt.effect(
    "honors template reviewSettings (planReview=off / planReview=deep + reviewModelSelection) when session reviewSettings is omitted",
    () =>
      Effect.gen(function* () {
        const now = DateTime.makeUnsafe("2026-12-07T14:00:00.000Z");
        const offTemplateId = CoordinatorRoleTemplateId.make("tpl-plan-off");
        const deepTemplateId = CoordinatorRoleTemplateId.make("tpl-plan-deep");
        const settings = makeSettings({
          coordinatorRoleTemplates: {
            [offTemplateId]: {
              ...BUILT_IN_COORDINATOR_ROLE_TEMPLATE_CONFIG,
              name: "Plan Review Off",
              reviewSettings: {
                planReview: "off",
                deliveryReview: "single_turn",
              },
            },
            [deepTemplateId]: {
              ...BUILT_IN_COORDINATOR_ROLE_TEMPLATE_CONFIG,
              name: "Plan Review Deep",
              reviewSettings: {
                planReview: "deep",
                deliveryReview: "off",
                reviewModelSelection: createModelSelection(DEEP_REVIEWER_ID, "claude-opus-4-6"),
              },
            },
          },
        });

        // 1. Template planReview="off" with NO session reviewSettings skips policy dispatch.
        const offCalls: Array<string> = [];
        const offOutcome = yield* dispatchAiReview({
          thread: {
            id: ROOT_THREAD_ID,
            projectId: TEST_PROJECT_ID,
            modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
            interactionMode: "default",
            worktreePath: null,
            coordinatorMode: {
              enabled: true,
              templateId: offTemplateId,
              strategy: "auto",
              policyVersion: 1,
            },
          },
          settings,
          providers: PROVIDERS,
          stage: "design",
          artifactScope: "tpl-off-design",
          question: "Should skip via template planReview=off",
          manifestInputs: [{ ref: "docs/plan.md", content: "# Plan" }],
          now,
          singlePassTransport: {
            runIsolated: (req) => {
              offCalls.push(`${req.instanceId}/${req.model}`);
              return Effect.die("should not run when template planReview is off");
            },
          },
        });
        expect(offOutcome.decision).toBe("skip");
        expect(offOutcome.storedPolicy).toBe("off");
        expect(offCalls).toEqual([]);
        expect(offOutcome.updatedMode.reviewSettings).toBeUndefined();

        // 2. Template planReview="deep" + template reviewModelSelection with NO session reviewSettings dispatches deep review on the template reviewer.
        const deepCalls: Array<string> = [];
        const deepOutcome = yield* dispatchAiReview({
          thread: {
            id: ROOT_THREAD_ID,
            projectId: TEST_PROJECT_ID,
            modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
            interactionMode: "default",
            worktreePath: null,
            coordinatorMode: {
              enabled: true,
              templateId: deepTemplateId,
              strategy: "auto",
              policyVersion: 1,
            },
          },
          settings,
          providers: PROVIDERS,
          stage: "design",
          artifactScope: "tpl-deep-design",
          question: "Verify deep design review from template policy",
          manifestInputs: [{ ref: "docs/design.md", content: "# Design" }],
          now,
          deepDispatcher: {
            dispatchDeep: (req) => {
              deepCalls.push(`${req.target.instanceId}/${req.target.model}`);
              return Effect.succeed({
                reviewRunId: "run:tpl-deep-1",
                childThreadId: "thread:tpl-deep-1",
                completedVerdictText: JSON.stringify({
                  verdict: "pass",
                  summary: "Template deep design review passed.",
                  findings: [],
                  missing_evidence: [],
                }),
                observedModel: req.target.model,
                observedProviderCalls: 1,
              });
            },
          },
        });
        expect(deepOutcome.decision).toBe("dispatched");
        expect(deepOutcome.method).toBe("deep");
        expect(deepOutcome.storedPolicy).toBe("deep");
        expect(deepOutcome.record?.status).toBe("passed");
        expect(deepCalls).toEqual(["claude-reviewer/claude-opus-4-6"]);
        expect(deepOutcome.updatedMode.reviewSettings).toBeUndefined();
      }),
  );

  effectIt.effect(
    "preserves review verdict summaries up to REVIEW_VERDICT_SUMMARY_MAX_CHARS (2400) and truncates longer summaries",
    () =>
      Effect.gen(function* () {
        const now = DateTime.makeUnsafe("2026-12-08T02:00:00.000Z");
        const settings = makeSettings();
        const mode: ThreadCoordinatorMode = {
          ...ENABLED_COORDINATOR_BASE,
          reviewSettings: {
            planReview: "single_turn",
            deliveryReview: "single_turn",
            singleTurnModelSelection: createModelSelection(FABLE_ID, "gpt-5.4-mini"),
          },
        };
        const preservedSummary = "R".repeat(2_000);
        const preserved = yield* dispatchAiReview({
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
          artifactScope: "summary-cap-preserved",
          question: "Verify 2000-char summary is preserved",
          manifestInputs: [{ ref: "src/summary.ts", content: "export const v = 1;" }],
          now,
          singlePassTransport: {
            runIsolated: (req) =>
              Effect.succeed({
                text: JSON.stringify({
                  verdict: "pass",
                  summary: preservedSummary,
                  findings: [],
                  missing_evidence: [],
                }),
                observedModel: req.model,
                providerRequestId: "req-summary-preserved",
                usage: null,
                finishReason: "stop",
              }),
          },
        });
        expect(preserved.record?.verdictSummary).toBe(preservedSummary);
        expect(preserved.record?.verdictSummary?.length).toBe(2_000);

        const oversizedSummary = "S".repeat(3_000);
        const truncated = recordFullIdentityReviewOutcome({
          mode: preserved.updatedMode,
          taskId: preserved.updatedMode.activeTaskId ?? "task:summary-cap-truncated",
          stage: "delivery",
          method: "single_turn",
          artifactScope: "summary-cap-truncated",
          contentFingerprint: "sha256:summary-cap",
          status: "changes_requested",
          verdict: "changes_required",
          verdictSummary: oversizedSummary,
          reviewerModelSelection: createModelSelection(FABLE_ID, "gpt-5.4-mini"),
          reviewRunId: "rev-run:summary-cap-truncated",
          hostVerifiedRun: true,
          observedModel: "gpt-5.4-mini",
          observedProviderCalls: 1,
          interactionMode: "default",
          now,
        });
        expect(truncated.record?.verdictSummary?.length).toBe(REVIEW_VERDICT_SUMMARY_MAX_CHARS);
        expect(truncated.record?.verdictSummary).toBe(
          oversizedSummary.slice(0, REVIEW_VERDICT_SUMMARY_MAX_CHARS),
        );

        // Failover-notice-annotated summaries (single-pass & deep) must stay <= REVIEW_VERDICT_SUMMARY_MAX_CHARS.
        const fallbackTextGenId = ProviderInstanceId.make("fallback-cap-gen");
        const deepFallbackId = ProviderInstanceId.make("codex-fallback-cap");
        const failoverSettings = makeSettings({
          fallbackModelSelection: createModelSelection(fallbackTextGenId, "fallback-mini"),
          textGenerators: {
            ...settings.textGenerators,
            [fallbackTextGenId]: {
              kind: "openaiCompatible",
              baseUrl: "https://api.fallback-cap.example/v1",
              apiKey: "",
              label: "Fallback Cap",
              enabled: true,
            },
          } as ServerSettings["textGenerators"],
        });
        const failoverProviders: ReadonlyArray<ServerProvider> = [
          ...PROVIDERS,
          makeProvider(deepFallbackId, ["gpt-5.4-fallback"]),
        ];

        const singleFailoverMax = yield* dispatchAiReview({
          thread: {
            id: ROOT_THREAD_ID,
            projectId: TEST_PROJECT_ID,
            modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
            interactionMode: "default",
            worktreePath: null,
            coordinatorMode: mode,
          },
          settings: failoverSettings,
          providers: failoverProviders,
          stage: "delivery",
          artifactScope: "summary-cap-single-failover",
          question: "Verify failover notice + max-length summary stays <= 2400 chars",
          manifestInputs: [{ ref: "src/failover-cap.ts", content: "export const c = 1;" }],
          now,
          singlePassTransport: {
            runIsolated: (req) => {
              if (req.instanceId === FABLE_ID) {
                return Effect.fail(
                  new TextGeneratorRequestError({
                    detail: "HTTP 503 Service Unavailable: upstream overloaded",
                    httpStatus: 503,
                  }),
                );
              }
              return Effect.succeed({
                text: JSON.stringify({
                  verdict: "needs_evidence",
                  findings: [],
                  missing_or_unverified: ["E".repeat(2_500)],
                }),
                observedModel: req.model,
                providerRequestId: "req-failover-cap-single",
                usage: null,
                finishReason: "stop",
              });
            },
          },
        }).pipe(
          Effect.provideService(RuntimeQuotaDepletionGuard, makeRuntimeQuotaDepletionStore()),
        );
        expect(singleFailoverMax.record?.fallbackUsed).toBe(true);
        expect(singleFailoverMax.record?.verdictSummary).toContain("⚠️ Primary model");
        expect(singleFailoverMax.record?.verdictSummary?.length).toBe(
          REVIEW_VERDICT_SUMMARY_MAX_CHARS,
        );

        const deepFailoverSettings = makeSettings({
          fallbackModelSelection: createModelSelection(deepFallbackId, "gpt-5.4-fallback"),
        });
        const deepFailoverMax = yield* dispatchAiReview({
          thread: {
            id: ROOT_THREAD_ID,
            projectId: TEST_PROJECT_ID,
            modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
            interactionMode: "default",
            worktreePath: null,
            coordinatorMode: {
              ...mode,
              reviewSettings: {
                planReview: "deep",
                deliveryReview: "deep",
                deepReviewModelSelection: createModelSelection(DEEP_REVIEWER_ID, "claude-opus-4-6"),
              },
            },
          },
          settings: deepFailoverSettings,
          providers: failoverProviders,
          stage: "delivery",
          artifactScope: "summary-cap-deep-failover",
          question: "Verify deep failover notice + max-length summary stays <= 2400 chars",
          manifestInputs: [{ ref: "src/deep-failover-cap.ts", content: "export const d = 1;" }],
          now,
          deepDispatcher: {
            dispatchDeep: (req) => {
              if (req.target.instanceId === DEEP_REVIEWER_ID) {
                return Effect.fail({ message: "503 Service Unavailable: upstream overloaded" });
              }
              return Effect.succeed({
                reviewRunId: "run:deep-failover-cap",
                childThreadId: "thread:deep-failover-cap",
                completedVerdictText: JSON.stringify({
                  verdict: "pass",
                  summary: "D".repeat(2_400),
                  findings: [],
                  missing_evidence: [],
                }),
                observedModel: req.target.model,
                observedProviderCalls: 1,
              });
            },
          },
        });
        expect(deepFailoverMax.record?.fallbackUsed).toBe(true);
        expect(deepFailoverMax.record?.verdictSummary).toContain("⚠️ Primary model");
        expect(deepFailoverMax.record?.verdictSummary?.length).toBe(
          REVIEW_VERDICT_SUMMARY_MAX_CHARS,
        );
      }),
  );

  effectIt.effect(
    "continues Deep Review in the same child session with Prior Review Ledger + deltaDiff, resets continuation on failover, and skips Round 2 after advisory-only Round 1",
    () =>
      Effect.gen(function* () {
        const settings = makeSettings();
        const now = DateTime.makeUnsafe("2026-12-09T11:00:00.000Z");
        const threadId = ThreadId.make("thread:same-session-review");
        let mode: ThreadCoordinatorMode = applyReviewPolicyUpdate({
          thread: {
            id: threadId,
            modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
            coordinatorMode: ENABLED_COORDINATOR_BASE,
          },
          deliveryReview: "deep",
        });

        const capturedDeepRequests: Array<
          Parameters<
            NonNullable<Parameters<typeof dispatchAiReview>[0]["deepDispatcher"]>["dispatchDeep"]
          >[0]
        > = [];

        // Round 1 Deep Review returns 1 blocking defect + 2 minor advisory suggestions
        const round1 = yield* dispatchAiReview({
          thread: {
            id: threadId,
            projectId: TEST_PROJECT_ID,
            modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
            interactionMode: "default",
            worktreePath: null,
            coordinatorMode: mode,
          },
          settings,
          providers: PROVIDERS,
          stage: "delivery",
          artifactScope: "tunnel-recovery-v1",
          question: "Verify external tunnel recovery implementation",
          criteria: ["C1: Reconnect timer cleans up stale sockets", "C2: Health probe passes"],
          manifestInputs: [{ ref: "src/tunnel.ts", content: "export const v = 1;" }],
          verification: ["vp test tunnel.test.ts: PASS"],
          now,
          deepDispatcher: {
            dispatchDeep: (req) =>
              Effect.sync(() => {
                capturedDeepRequests.push(req);
                return {
                  reviewRunId: "subagent:deep-round-1",
                  childThreadId: "thread:deep-child-same-1",
                  continuedSameSession: false,
                  completedVerdictText: JSON.stringify({
                    verdict: "changes_required",
                    summary: "Missing socket destroy on timeout plus minor style notes.",
                    covered_criteria: ["C2: Health probe passes"],
                    findings: [
                      {
                        id: "B1",
                        severity: "blocking",
                        summary: "Stale socket remains open when handshake times out.",
                      },
                      {
                        id: "A1",
                        severity: "minor",
                        summary: "Extract timeout constant.",
                      },
                      {
                        id: "A2",
                        severity: "info",
                        summary: "Add JSDoc on retry helper.",
                      },
                    ],
                  }),
                  observedModel: req.target.model,
                  observedProviderCalls: 1,
                };
              }),
          },
          readLatestMode: () => Effect.succeed(mode),
          persistMode: (next) =>
            Effect.sync(() => {
              mode = next;
            }),
        });

        expect(round1.decision).toBe("dispatched");
        expect(round1.roundOrdinal).toBe(1);
        expect(round1.maxPolicyRounds).toBe(2);
        expect(round1.continuedSameSession).toBe(false);
        expect(round1.stopRedispatching).toBe(false);
        expect(round1.escalatedToUser).toBe(false);
        expect(round1.record?.status).toBe("changes_requested");
        expect(round1.record?.blockingFindings).toEqual([
          "[B1] Stale socket remains open when handshake times out.",
        ]);
        expect(round1.record?.advisoryFindings).toEqual([
          "[A1] Extract timeout constant.",
          "[A2] Add JSDoc on retry helper.",
        ]);
        expect(capturedDeepRequests[0]?.continueChildThreadId).toBeUndefined();

        // Round 2 incremental Deep Review automatically continues thread:deep-child-same-1 with Prior Review Ledger + deltaDiff
        const round2 = yield* dispatchAiReview({
          thread: {
            id: threadId,
            projectId: TEST_PROJECT_ID,
            modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
            interactionMode: "default",
            worktreePath: null,
            coordinatorMode: mode,
          },
          settings,
          providers: PROVIDERS,
          stage: "delivery",
          artifactScope: "tunnel-recovery-v2",
          question: "Verify B1 socket destroy fix",
          criteria: ["C1: Reconnect timer cleans up stale sockets", "C2: Health probe passes"],
          manifestInputs: [{ ref: "src/tunnel.ts", content: "export const v = 2;" }],
          deltaDiff: "@@ -10,2 +10,3 @@\n+ socket.destroy();",
          verification: ["vp test tunnel.test.ts: PASS (timeout teardown verified)"],
          now,
          deepDispatcher: {
            dispatchDeep: (req) =>
              Effect.sync(() => {
                capturedDeepRequests.push(req);
                return {
                  reviewRunId: "subagent:deep-round-2",
                  childThreadId: req.continueChildThreadId ?? "thread:unexpected-fresh",
                  continuedSameSession: Boolean(req.continueChildThreadId),
                  completedVerdictText: JSON.stringify({
                    verdict: "pass",
                    summary: "B1 socket teardown verified cleanly.",
                    covered_criteria: [
                      "C1: Reconnect timer cleans up stale sockets",
                      "C2: Health probe passes",
                    ],
                    findings: [],
                  }),
                  observedModel: req.target.model,
                  observedProviderCalls: 1,
                };
              }),
          },
          readLatestMode: () => Effect.succeed(mode),
          persistMode: (next) =>
            Effect.sync(() => {
              mode = next;
            }),
        });

        expect(round2.decision).toBe("dispatched");
        expect(round2.roundOrdinal).toBe(2);
        expect(round2.continuedSameSession).toBe(true);
        expect(round2.record?.childThreadId).toBe("thread:deep-child-same-1");
        expect(round2.record?.continuedSameSession).toBe(true);
        expect(round2.record?.continuedFromReviewId).toBe(round1.record?.reviewId);
        expect(round2.record?.status).toBe("passed");
        expect(capturedDeepRequests[1]?.continueChildThreadId).toBe("thread:deep-child-same-1");
        expect(capturedDeepRequests[1]?.isIncrementalFollowUp).toBe(true);
        expect(capturedDeepRequests[1]?.packet).toContain(
          "=== PRIOR REVIEW LEDGER (HOST-VERIFIED) ===",
        );
        expect(capturedDeepRequests[1]?.packet).toContain(
          "[B1] Stale socket remains open when handshake times out.",
        );
        expect(capturedDeepRequests[1]?.packet).toContain("[A1] Extract timeout constant.");
        expect(capturedDeepRequests[1]?.packet).toContain("socket.destroy();");

        // Failover mid-Round-2 clears continueChildThreadId while preserving the Prior Review Ledger
        const deepFallbackId = ProviderInstanceId.make("codex-deep-fallback");
        const failoverSettings = makeSettings({
          fallbackModelSelection: createModelSelection(deepFallbackId, "gpt-5.4-fallback"),
        });
        const failoverProviders: ReadonlyArray<ServerProvider> = [
          ...PROVIDERS,
          makeProvider(deepFallbackId, ["gpt-5.4-fallback"]),
        ];
        let failoverMode: ThreadCoordinatorMode = applyReviewPolicyUpdate({
          thread: {
            id: threadId,
            modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
            coordinatorMode: ENABLED_COORDINATOR_BASE,
          },
          deliveryReview: "deep",
        });
        yield* dispatchAiReview({
          thread: {
            id: threadId,
            projectId: TEST_PROJECT_ID,
            modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
            interactionMode: "default",
            worktreePath: null,
            coordinatorMode: failoverMode,
          },
          settings: failoverSettings,
          providers: failoverProviders,
          stage: "delivery",
          artifactScope: "failover-scope-v1",
          question: "Round 1 on primary",
          manifestInputs: [{ ref: "src/f.ts", content: "v1" }],
          now,
          deepDispatcher: {
            dispatchDeep: (req) =>
              Effect.succeed({
                reviewRunId: "sub:fo-1",
                childThreadId: "thread:primary-child",
                completedVerdictText: JSON.stringify({
                  verdict: "changes_required",
                  summary: "Blocking issue",
                  findings: [{ id: "B1", severity: "blocking", summary: "Fix crash" }],
                }),
                observedModel: req.target.model,
                observedProviderCalls: 1,
              }),
          },
          readLatestMode: () => Effect.succeed(failoverMode),
          persistMode: (next) =>
            Effect.sync(() => {
              failoverMode = next;
            }),
        });

        const failoverAttemptContinueIds: Array<string | null | undefined> = [];
        let failoverFallbackPacket = "";
        const failoverRound2 = yield* dispatchAiReview({
          thread: {
            id: threadId,
            projectId: TEST_PROJECT_ID,
            modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
            interactionMode: "default",
            worktreePath: null,
            coordinatorMode: failoverMode,
          },
          settings: failoverSettings,
          providers: failoverProviders,
          stage: "delivery",
          artifactScope: "failover-scope-v2",
          question: "Round 2 with primary 503 failover",
          manifestInputs: [{ ref: "src/f.ts", content: "v2" }],
          deltaDiff: "+ fixCrash();",
          now,
          deepDispatcher: {
            dispatchDeep: (req) => {
              failoverAttemptContinueIds.push(req.continueChildThreadId);
              if (req.target.instanceId === DEEP_REVIEWER_ID) {
                return Effect.fail({ message: "503 Service Unavailable: upstream overloaded" });
              }
              failoverFallbackPacket = req.packet;
              return Effect.succeed({
                reviewRunId: "sub:fo-2",
                childThreadId: "thread:fallback-fresh-child",
                continuedSameSession: Boolean(req.continueChildThreadId),
                completedVerdictText: JSON.stringify({
                  verdict: "pass",
                  summary: "Verified on fallback.",
                  findings: [],
                }),
                observedModel: req.target.model,
                observedProviderCalls: 1,
              });
            },
          },
          readLatestMode: () => Effect.succeed(failoverMode),
          persistMode: (next) =>
            Effect.sync(() => {
              failoverMode = next;
            }),
        });
        expect(failoverAttemptContinueIds).toEqual(["thread:primary-child", undefined]);
        expect(failoverRound2.continuedSameSession).toBe(false);
        expect(failoverFallbackPacket).toContain("=== PRIOR REVIEW LEDGER (HOST-VERIFIED) ===");
        expect(failoverFallbackPacket).toContain("fixCrash();");

        // Advisory-only Round 1 (major/minor only) normalizes to pass (stopRedispatching=true) and skips Round 2 under Auto
        let autoMode: ThreadCoordinatorMode = applyReviewPolicyUpdate({
          thread: {
            id: threadId,
            modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
            coordinatorMode: ENABLED_COORDINATOR_BASE,
          },
          deliveryReview: "auto",
        });
        let singleTurnCalls = 0;
        const advisoryRound1 = yield* dispatchAiReview({
          thread: {
            id: threadId,
            projectId: TEST_PROJECT_ID,
            modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
            interactionMode: "default",
            worktreePath: null,
            coordinatorMode: autoMode,
          },
          settings,
          providers: PROVIDERS,
          stage: "delivery",
          artifactScope: "advisory-scope-v1",
          question: "Check feature with minor suggestions",
          hasMaterialRisk: true,
          packetSelfContained: true,
          manifestInputs: [{ ref: "src/ui.tsx", content: "v1" }],
          verification: ["vp test ui.test.tsx: PASS"],
          now,
          singlePassTransport: {
            runIsolated: (req) =>
              Effect.sync(() => {
                singleTurnCalls += 1;
                return {
                  text: JSON.stringify({
                    verdict: "changes_required",
                    summary: "Only non-blocking polish items.",
                    findings: [
                      { id: "M1", severity: "major", summary: "Simplify memoization." },
                      { id: "M2", severity: "minor", summary: "Tighten prop comment." },
                    ],
                  }),
                  observedModel: req.model,
                  providerRequestId: "req-adv-1",
                  finishReason: "stop",
                  usage: null,
                };
              }),
          },
          readLatestMode: () => Effect.succeed(autoMode),
          persistMode: (next) =>
            Effect.sync(() => {
              autoMode = next;
            }),
        });
        expect(advisoryRound1.record?.status).toBe("passed");
        expect(advisoryRound1.record?.verdict).toBe("pass");
        expect(advisoryRound1.stopRedispatching).toBe(true);
        expect(advisoryRound1.record?.advisoryFindings).toHaveLength(2);
        expect(singleTurnCalls).toBe(1);

        const advisoryRound2 = yield* dispatchAiReview({
          thread: {
            id: threadId,
            projectId: TEST_PROJECT_ID,
            modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
            interactionMode: "default",
            worktreePath: null,
            coordinatorMode: autoMode,
          },
          settings,
          providers: PROVIDERS,
          stage: "delivery",
          artifactScope: "advisory-scope-v2",
          question: "Re-check after local polish",
          hasMaterialRisk: true,
          packetSelfContained: true,
          manifestInputs: [{ ref: "src/ui.tsx", content: "v2-polished" }],
          verification: ["vp test ui.test.tsx: PASS"],
          now,
          singlePassTransport: {
            runIsolated: () => Effect.die("must not call reviewer on skipped Round 2"),
          },
          readLatestMode: () => Effect.succeed(autoMode),
          persistMode: (next) =>
            Effect.sync(() => {
              autoMode = next;
            }),
        });
        expect(advisoryRound2.decision).toBe("skip");
        expect(advisoryRound2.providerCalls).toBe(0);
      }),
  );

  effectIt.effect(
    "halts automatic re-review and escalates to user decision when blocking findings remain at the round cap (design=1, delivery=2), while allowing explicit user $ai-review",
    () =>
      Effect.gen(function* () {
        const settings = makeSettings();
        const now = DateTime.makeUnsafe("2026-12-09T11:15:00.000Z");
        const threadId = ThreadId.make("thread:round-cap-escalation");
        let mode: ThreadCoordinatorMode = applyReviewPolicyUpdate({
          thread: {
            id: threadId,
            modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
            coordinatorMode: ENABLED_COORDINATOR_BASE,
          },
          planReview: "single_turn",
          deliveryReview: "single_turn",
        });

        let designCalls = 0;
        // 1. Design cap = 1: Round 1 returns blocking defect -> immediately escalates to user
        const designR1 = yield* dispatchAiReview({
          thread: {
            id: threadId,
            projectId: TEST_PROJECT_ID,
            modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
            interactionMode: "default",
            worktreePath: null,
            coordinatorMode: mode,
          },
          settings,
          providers: PROVIDERS,
          stage: "design",
          trigger: "policy",
          artifactScope: "mobile-architecture-v1",
          question: "Review mobile architecture plan",
          manifestInputs: [{ ref: "plan.md", content: "plan-v1" }],
          now,
          singlePassTransport: {
            runIsolated: (req) =>
              Effect.sync(() => {
                designCalls += 1;
                return {
                  text: JSON.stringify({
                    verdict: "changes_required",
                    summary: "Auth pairing flow has an unresolved key-exchange decision.",
                    findings: [
                      {
                        id: "B-DESIGN-1",
                        severity: "blocking",
                        summary: "Key rotation behavior on offline relay is unspecified.",
                      },
                    ],
                  }),
                  observedModel: req.model,
                  providerRequestId: `req-design-${designCalls}`,
                  finishReason: "stop",
                  usage: null,
                };
              }),
          },
          readLatestMode: () => Effect.succeed(mode),
          persistMode: (next) =>
            Effect.sync(() => {
              mode = next;
            }),
        });
        expect(designCalls).toBe(1);
        expect(designR1.roundOrdinal).toBe(1);
        expect(designR1.maxPolicyRounds).toBe(1);
        expect(designR1.stopRedispatching).toBe(true);
        expect(designR1.escalatedToUser).toBe(true);
        expect(designR1.record?.nextOwner).toBe("user");
        expect(designR1.unresolvedBlockingFindings).toEqual([
          "[B-DESIGN-1] Key rotation behavior on offline relay is unspecified.",
        ]);

        // Automatic Round 2 on versioned scope name (mobile-architecture-v2) is physically blocked & escalated
        const designR2Auto = yield* dispatchAiReview({
          thread: {
            id: threadId,
            projectId: TEST_PROJECT_ID,
            modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
            interactionMode: "default",
            worktreePath: null,
            coordinatorMode: mode,
          },
          settings,
          providers: PROVIDERS,
          stage: "design",
          trigger: "policy",
          artifactScope: "mobile-architecture-v2",
          question: "Re-review mobile architecture plan v2",
          manifestInputs: [{ ref: "plan.md", content: "plan-v2" }],
          now,
          singlePassTransport: {
            runIsolated: () => Effect.die("must not call reviewer after design round cap"),
          },
          readLatestMode: () => Effect.succeed(mode),
          persistMode: (next) =>
            Effect.sync(() => {
              mode = next;
            }),
        });
        expect(designR2Auto.decision).toBe("round_limit_escalated");
        expect(designR2Auto.providerCalls).toBe(0);
        expect(designR2Auto.stopRedispatching).toBe(true);
        expect(designR2Auto.escalatedToUser).toBe(true);
        expect(designR2Auto.unresolvedBlockingFindings).toEqual([
          "[B-DESIGN-1] Key rotation behavior on offline relay is unspecified.",
        ]);
        expect(designCalls).toBe(1);

        // Explicit user one-time request ($ai-review) bypasses automatic policy round cap
        const designExplicitUser = yield* dispatchAiReview({
          thread: {
            id: threadId,
            projectId: TEST_PROJECT_ID,
            modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
            interactionMode: "default",
            worktreePath: null,
            coordinatorMode: mode,
          },
          settings,
          providers: PROVIDERS,
          stage: "design",
          trigger: "explicit_user_once",
          artifactScope: "mobile-architecture-v2",
          question: "User requested explicit re-review of plan v2",
          manifestInputs: [{ ref: "plan.md", content: "plan-v2" }],
          now,
          singlePassTransport: {
            runIsolated: (req) =>
              Effect.sync(() => {
                designCalls += 1;
                return {
                  text: JSON.stringify({
                    verdict: "pass",
                    summary: "Key rotation clarified.",
                    findings: [],
                  }),
                  observedModel: req.model,
                  providerRequestId: "req-design-explicit",
                  finishReason: "stop",
                  usage: null,
                };
              }),
          },
          readLatestMode: () => Effect.succeed(mode),
          persistMode: (next) =>
            Effect.sync(() => {
              mode = next;
            }),
        });
        expect(designExplicitUser.decision).toBe("dispatched");
        expect(designCalls).toBe(2);

        // 2. Delivery cap = 2: Round 1 blocking -> Round 2 still blocking -> escalates to user & blocks Round 3
        let deliveryCalls = 0;
        const deliveryTransport = {
          runIsolated: (req: { readonly model: string }) =>
            Effect.sync(() => {
              deliveryCalls += 1;
              return {
                text: JSON.stringify({
                  verdict: "changes_required",
                  summary: `Round ${deliveryCalls} still has blocking data race.`,
                  findings: [
                    {
                      id: `B-DELIV-${deliveryCalls}`,
                      severity: "blocking",
                      summary: `Unresolved race condition in worker shutdown (attempt ${deliveryCalls}).`,
                    },
                  ],
                }),
                observedModel: req.model,
                providerRequestId: `req-deliv-${deliveryCalls}`,
                finishReason: "stop",
                usage: null,
              };
            }),
        };

        const deliveryR1 = yield* dispatchAiReview({
          thread: {
            id: threadId,
            projectId: TEST_PROJECT_ID,
            modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
            interactionMode: "default",
            worktreePath: null,
            coordinatorMode: mode,
          },
          settings,
          providers: PROVIDERS,
          stage: "delivery",
          trigger: "policy",
          artifactScope: "worker-shutdown",
          question: "Verify worker shutdown safety",
          manifestInputs: [{ ref: "src/worker.ts", content: "deliv-v1" }],
          verification: ["vp test worker.test.ts: PASS"],
          now,
          singlePassTransport: deliveryTransport,
          readLatestMode: () => Effect.succeed(mode),
          persistMode: (next) =>
            Effect.sync(() => {
              mode = next;
            }),
        });
        expect(deliveryR1.roundOrdinal).toBe(1);
        expect(deliveryR1.maxPolicyRounds).toBe(2);
        expect(deliveryR1.stopRedispatching).toBe(false);
        expect(deliveryR1.escalatedToUser).toBe(false);

        const deliveryR2 = yield* dispatchAiReview({
          thread: {
            id: threadId,
            projectId: TEST_PROJECT_ID,
            modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
            interactionMode: "default",
            worktreePath: null,
            coordinatorMode: mode,
          },
          settings,
          providers: PROVIDERS,
          stage: "delivery",
          trigger: "policy",
          artifactScope: "worker-shutdown-v2",
          question: "Re-verify worker shutdown fix",
          manifestInputs: [{ ref: "src/worker.ts", content: "deliv-v2" }],
          deltaDiff: "+ await drainQueue();",
          verification: ["vp test worker.test.ts: PASS"],
          now,
          singlePassTransport: deliveryTransport,
          readLatestMode: () => Effect.succeed(mode),
          persistMode: (next) =>
            Effect.sync(() => {
              mode = next;
            }),
        });
        expect(deliveryCalls).toBe(2);
        expect(deliveryR2.roundOrdinal).toBe(2);
        expect(deliveryR2.maxPolicyRounds).toBe(2);
        expect(deliveryR2.stopRedispatching).toBe(true);
        expect(deliveryR2.escalatedToUser).toBe(true);
        expect(deliveryR2.record?.nextOwner).toBe("user");
        expect(deliveryR2.unresolvedBlockingFindings).toEqual([
          "[B-DELIV-2] Unresolved race condition in worker shutdown (attempt 2).",
        ]);

        const deliveryR3 = yield* dispatchAiReview({
          thread: {
            id: threadId,
            projectId: TEST_PROJECT_ID,
            modelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
            interactionMode: "default",
            worktreePath: null,
            coordinatorMode: mode,
          },
          settings,
          providers: PROVIDERS,
          stage: "delivery",
          trigger: "policy",
          artifactScope: "worker-shutdown-v3",
          question: "Attempt automatic Round 3",
          manifestInputs: [{ ref: "src/worker.ts", content: "deliv-v3" }],
          verification: ["vp test worker.test.ts: PASS"],
          now,
          singlePassTransport: {
            runIsolated: () => Effect.die("must not dispatch automatic Round 3"),
          },
          readLatestMode: () => Effect.succeed(mode),
          persistMode: (next) =>
            Effect.sync(() => {
              mode = next;
            }),
        });
        expect(deliveryR3.decision).toBe("round_limit_escalated");
        expect(deliveryR3.providerCalls).toBe(0);
        expect(deliveryR3.stopRedispatching).toBe(true);
        expect(deliveryR3.escalatedToUser).toBe(true);
        expect(deliveryR3.unresolvedBlockingFindings).toEqual([
          "[B-DELIV-2] Unresolved race condition in worker shutdown (attempt 2).",
        ]);
        expect(deliveryCalls).toBe(2);
      }),
  );
});
