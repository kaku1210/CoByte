import {
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ModelSelection,
  type ServerProvider,
} from "@cobyte/contracts";
import type { ProviderInstance } from "@cobyte/provider-core/server/driver";
import type { ContinuationSummaryGenerationResult } from "@cobyte/provider-core/server/textGeneration";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe, expect } from "vite-plus/test";

import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as TextGeneration from "./TextGeneration.ts";
import * as TextGenerators from "./TextGenerators.ts";

const SAMPLE_SUMMARY: ContinuationSummaryGenerationResult = {
  goalAndHardConstraints: "Keep zero telemetry and do not modify develop.",
  completedChangesAndFiles: "Added external compaction contracts and service.",
  openIssuesAndVerification: "Pending test execution.",
  nextConcreteSteps: "Run targeted vitest suites.",
};

function makeFakeInstance(input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly snapshot?: Partial<ServerProvider>;
  readonly onSummarize?: (selection: ModelSelection) => void;
}): ProviderInstance {
  const snapshot: ServerProvider = {
    instanceId: input.instanceId,
    driver: input.driver,
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    version: "1.0.0",
    checkedAt: "2026-01-01T00:00:00.000Z",
    supportsTextGeneration: true,
    models: [
      { slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null },
      {
        slug: "no-text-model",
        name: "No Text Model",
        isCustom: false,
        capabilities: null,
        supportsTextGeneration: false,
      },
    ],
    slashCommands: [],
    skills: [],
    ...input.snapshot,
  };
  return {
    instanceId: input.instanceId,
    driverKind: input.driver,
    continuationIdentity: { driverKind: input.driver, continuationKey: input.instanceId },
    displayName: undefined,
    enabled: snapshot.enabled,
    snapshot: { getSnapshot: Effect.succeed(snapshot) } as ProviderInstance["snapshot"],
    orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
    textGeneration: TextGeneration.TextGeneration.of({
      generateCommitMessage: () => Effect.die("unused"),
      generatePrContent: () => Effect.die("unused"),
      generateBranchName: () => Effect.die("unused"),
      generateThreadTitle: () => Effect.die("unused"),
      generateReviewGuide: () => Effect.die("unused"),
      generateSubtaskSummary: () => Effect.die("unused"),
      generateTranscriptionPostProcessing: () => Effect.die("unused"),
      generatePromptSuggestion: () => Effect.die("unused"),
      generateContinuationSummary: (req) =>
        Effect.sync(() => {
          input.onSummarize?.(req.modelSelection);
          return SAMPLE_SUMMARY;
        }),
    }),
  };
}

describe("TextGeneration.generateContinuationSummary strict target routing", () => {
  it.effect(
    "dispatches to a valid configured provider instance without touching other channels",
    () =>
      Effect.gen(function* () {
        const expensiveId = ProviderInstanceId.make("claudeAgent_fableai");
        const cheapId = ProviderInstanceId.make("antigravity_gemini_ultra_endto1217");
        const calls: ModelSelection[] = [];

        const instances = [
          makeFakeInstance({
            instanceId: expensiveId,
            driver: ProviderDriverKind.make("claudeAgent"),
            onSummarize: (selection) => calls.push(selection),
          }),
          makeFakeInstance({
            instanceId: cheapId,
            driver: ProviderDriverKind.make("antigravity"),
            onSummarize: (selection) => calls.push(selection),
          }),
        ];

        const service = yield* TextGeneration.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
                listInstances: Effect.succeed(instances),
                getInstance: (id) =>
                  Effect.succeed(instances.find((candidate) => candidate.instanceId === id)),
              }),
              ServerSettings.layerTest({
                providerInstances: {
                  [expensiveId]: { driver: ProviderDriverKind.make("claudeAgent"), enabled: true },
                  [cheapId]: { driver: ProviderDriverKind.make("antigravity"), enabled: true },
                },
              }),
              Layer.mock(TextGenerators.TextGenerators)({ runner: () => Effect.undefined }),
              Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
                resolveLink: () => Effect.die("unused"),
              }),
              ProviderInstallationGate.layer,
            ),
          ),
        );

        const selection: ModelSelection = { instanceId: cheapId, model: "gemini-4-neon" };
        const result = yield* service.generateContinuationSummary({
          cwd: "/repo",
          threadId: "thread:1",
          threadTitle: "Test",
          reason: "external_compaction",
          coveredRunOrdinals: { from: 1, to: 4 },
          conversationTranscript: "User: build feature",
          summaryMaxTokens: 36_000,
          modelSelection: selection,
        });

        expect(result).toEqual(SAMPLE_SUMMARY);
        expect(calls).toEqual([{ ...selection, options: [{ id: "thought_level", value: "low" }] }]);
      }),
  );

  it.effect("dispatches to a configured TextGenerator runner when selected", () =>
    Effect.gen(function* () {
      const generatorId = ProviderInstanceId.make("openrouter-fast");
      const calledPrompts: string[] = [];

      const service = yield* TextGeneration.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
              listInstances: Effect.succeed([]),
              getInstance: () => Effect.undefined,
            }),
            ServerSettings.layerTest({}),
            Layer.mock(TextGenerators.TextGenerators)({
              runner: (id) =>
                Effect.succeed(
                  id === generatorId
                    ? (prompt) =>
                        Effect.sync(() => {
                          calledPrompts.push(prompt.prompt);
                          return SAMPLE_SUMMARY as never;
                        })
                    : undefined,
                ),
            }),
            Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
              resolveLink: () => Effect.die("unused"),
            }),
            ProviderInstallationGate.layer,
          ),
        ),
      );

      const result = yield* service.generateContinuationSummary({
        cwd: "/repo",
        threadId: "thread:2",
        threadTitle: "Test",
        reason: "model_relay_return",
        coveredRunOrdinals: { from: 1, to: 2 },
        conversationTranscript: "User: relay test",
        modelSelection: { instanceId: generatorId, model: "google/gemini-2.5-flash" },
      });

      expect(result).toEqual(SAMPLE_SUMMARY);
      expect(calledPrompts.length).toBe(1);
    }),
  );

  it.effect.each([
    {
      label: "missing target instance",
      snapshot: undefined,
      model: "gemini-4-neon",
      projectDisabled: false,
      expectedDetail: "is not registered",
    },
    {
      label: "disabled target instance",
      snapshot: { enabled: false, status: "disabled" as const },
      model: "gemini-4-neon",
      projectDisabled: false,
      expectedDetail: "is disabled.",
    },
    {
      label: "project-disabled target instance",
      snapshot: {},
      model: "gemini-4-neon",
      projectDisabled: true,
      expectedDetail: "is disabled for this project",
    },
    {
      label: "unauthenticated target instance",
      snapshot: { auth: { status: "unauthenticated" as const } },
      model: "gemini-4-neon",
      projectDisabled: false,
      expectedDetail: "not installed or authenticated",
    },
    {
      label: "error target instance",
      snapshot: { status: "error" as const, message: "CLI crashed" },
      model: "gemini-4-neon",
      projectDisabled: false,
      expectedDetail: "CLI crashed",
    },
    {
      label: "provider does not support text generation",
      snapshot: { supportsTextGeneration: false },
      model: "gemini-4-neon",
      projectDisabled: false,
      expectedDetail: "does not support text generation",
    },
    {
      label: "selected model does not support text generation",
      snapshot: {},
      model: "no-text-model",
      projectDisabled: false,
      expectedDetail: "Model 'no-text-model'",
    },
    {
      label: "quota-exhausted target instance",
      snapshot: {
        usageLimits: {
          checkedAt: "2026-01-01T00:00:00.000Z",
          windows: [
            { id: "session", kind: "session" as const, label: "Session", usedPercent: 100 },
          ],
        },
      },
      model: "gemini-4-neon",
      projectDisabled: false,
      expectedDetail: "exhausted its usage window",
    },
  ])(
    "fails cleanly without falling back to an expensive channel when target is $label",
    ({ snapshot, model, projectDisabled, expectedDetail }) =>
      Effect.gen(function* () {
        const expensiveId = ProviderInstanceId.make("claudeAgent_fableai");
        const cheapId = ProviderInstanceId.make("antigravity_gemini_ultra_endto1217");
        const projectId = ProjectId.make("project:1");
        const calls: ModelSelection[] = [];

        const expensiveInstance = makeFakeInstance({
          instanceId: expensiveId,
          driver: ProviderDriverKind.make("claudeAgent"),
          onSummarize: (selection) => calls.push(selection),
        });
        const instances: ProviderInstance[] = [
          expensiveInstance,
          ...(snapshot === undefined
            ? []
            : [
                makeFakeInstance({
                  instanceId: cheapId,
                  driver: ProviderDriverKind.make("antigravity"),
                  snapshot,
                  onSummarize: (selection) => calls.push(selection),
                }),
              ]),
        ];

        const service = yield* TextGeneration.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
                listInstances: Effect.succeed(instances),
                getInstance: (id) =>
                  Effect.succeed(instances.find((candidate) => candidate.instanceId === id)),
              }),
              ServerSettings.layerTest({
                providerInstances: {
                  [expensiveId]: { driver: ProviderDriverKind.make("claudeAgent"), enabled: true },
                  [cheapId]: { driver: ProviderDriverKind.make("antigravity"), enabled: true },
                },
                ...(projectDisabled
                  ? {
                      projectSettingsOverrides: {
                        [projectId]: {
                          providerInstances: {
                            [cheapId]: { enabled: false },
                          },
                        },
                      },
                    }
                  : {}),
              }),
              Layer.mock(TextGenerators.TextGenerators)({ runner: () => Effect.undefined }),
              Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
                resolveLink: () => Effect.die("unused"),
              }),
              ProviderInstallationGate.layer,
            ),
          ),
        );

        const failure = yield* service
          .generateContinuationSummary({
            cwd: "/repo",
            projectId,
            threadId: "thread:strict",
            threadTitle: "Strict test",
            reason: "external_compaction",
            coveredRunOrdinals: { from: 1, to: 5 },
            conversationTranscript: "User: keep costs bounded",
            modelSelection: { instanceId: cheapId, model },
          })
          .pipe(Effect.flip);

        expect(failure.detail).toContain(expectedDetail);
        // Critical safety guarantee: NEVER fell back to the expensive provider instance.
        expect(calls).toEqual([]);
      }),
  );

  it.effect(
    "rejects missing/removed catalog slugs while allowing explicitly configured custom slugs",
    () =>
      Effect.gen(function* () {
        const cheapId = ProviderInstanceId.make("antigravity_gemini_ultra_endto1217");
        const calls: ModelSelection[] = [];
        const instances = [
          makeFakeInstance({
            instanceId: cheapId,
            driver: ProviderDriverKind.make("antigravity"),
            onSummarize: (selection) => calls.push(selection),
          }),
        ];

        const service = yield* TextGeneration.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
                listInstances: Effect.succeed(instances),
                getInstance: (id) =>
                  Effect.succeed(instances.find((candidate) => candidate.instanceId === id)),
              }),
              ServerSettings.layerTest({
                providerInstances: {
                  [cheapId]: {
                    driver: ProviderDriverKind.make("antigravity"),
                    enabled: true,
                    config: {
                      customModels: [{ slug: "custom-fast-summarizer", name: "Custom Fast" }],
                    },
                  },
                },
              }),
              Layer.mock(TextGenerators.TextGenerators)({ runner: () => Effect.undefined }),
              Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
                resolveLink: () => Effect.die("unused"),
              }),
              ProviderInstallationGate.layer,
            ),
          ),
        );

        const missingFailure = yield* service
          .generateContinuationSummary({
            cwd: "/repo",
            threadId: "thread:missing-slug",
            threadTitle: "Missing slug",
            reason: "external_compaction",
            coveredRunOrdinals: { from: 1, to: 2 },
            conversationTranscript: "User: keep costs bounded",
            modelSelection: { instanceId: cheapId, model: "removed-model-slug" },
          })
          .pipe(Effect.flip);

        expect(missingFailure.detail).toContain("is not available");
        expect(calls).toEqual([]);

        const customResult = yield* service.generateContinuationSummary({
          cwd: "/repo",
          threadId: "thread:custom-slug",
          threadTitle: "Custom slug",
          reason: "external_compaction",
          coveredRunOrdinals: { from: 1, to: 2 },
          conversationTranscript: "User: keep costs bounded",
          modelSelection: { instanceId: cheapId, model: "custom-fast-summarizer" },
        });
        expect(customResult).toEqual(SAMPLE_SUMMARY);
        expect(calls).toEqual([
          {
            instanceId: cheapId,
            model: "custom-fast-summarizer",
            options: [{ id: "thought_level", value: "low" }],
          },
        ]);
      }),
  );

  it.effect("fails closed for project-scoped requests when reading server settings fails", () =>
    Effect.gen(function* () {
      const cheapId = ProviderInstanceId.make("antigravity_gemini_ultra_endto1217");
      const calls: ModelSelection[] = [];
      const instances = [
        makeFakeInstance({
          instanceId: cheapId,
          driver: ProviderDriverKind.make("antigravity"),
          onSummarize: (selection) => calls.push(selection),
        }),
      ];

      const service = yield* TextGeneration.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
              listInstances: Effect.succeed(instances),
              getInstance: (id) =>
                Effect.succeed(instances.find((candidate) => candidate.instanceId === id)),
            }),
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.fail(new Error("settings disk unavailable") as never),
            }),
            Layer.mock(TextGenerators.TextGenerators)({ runner: () => Effect.undefined }),
            Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
              resolveLink: () => Effect.die("unused"),
            }),
            ProviderInstallationGate.layer,
          ),
        ),
      );

      const failure = yield* service
        .generateContinuationSummary({
          cwd: "/repo",
          projectId: ProjectId.make("project:restricted"),
          threadId: "thread:settings-fail",
          threadTitle: "Settings fail",
          reason: "external_compaction",
          coveredRunOrdinals: { from: 1, to: 2 },
          conversationTranscript: "User: restricted project",
          modelSelection: { instanceId: cheapId, model: "gemini-4-neon" },
        })
        .pipe(Effect.flip);

      expect(failure.detail).toContain("Could not read provider settings");
      expect(calls).toEqual([]);
    }),
  );

  it.effect(
    "injects lightweight default thinking/reasoning options per driver while preserving explicit user overrides",
    () =>
      Effect.gen(function* () {
        const antigravityId = ProviderInstanceId.make("antigravity_ultra");
        const codexId = ProviderInstanceId.make("codex_main");
        const claudeId = ProviderInstanceId.make("claude_main");
        const calls: ModelSelection[] = [];

        const instances = [
          makeFakeInstance({
            instanceId: antigravityId,
            driver: ProviderDriverKind.make("antigravity"),
            onSummarize: (selection) => calls.push(selection),
          }),
          makeFakeInstance({
            instanceId: codexId,
            driver: ProviderDriverKind.make("codex"),
            snapshot: {
              models: [
                { slug: "gpt-5.4-mini", name: "GPT-5.4 Mini", isCustom: false, capabilities: null },
              ],
            },
            onSummarize: (selection) => calls.push(selection),
          }),
          makeFakeInstance({
            instanceId: claudeId,
            driver: ProviderDriverKind.make("claudeAgent"),
            snapshot: {
              models: [
                {
                  slug: "claude-sonnet-4-6",
                  name: "Claude Sonnet",
                  isCustom: false,
                  capabilities: null,
                },
              ],
            },
            onSummarize: (selection) => calls.push(selection),
          }),
        ];

        const service = yield* TextGeneration.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
                listInstances: Effect.succeed(instances),
                getInstance: (id) =>
                  Effect.succeed(instances.find((candidate) => candidate.instanceId === id)),
              }),
              ServerSettings.layerTest({
                providerInstances: {
                  [antigravityId]: {
                    driver: ProviderDriverKind.make("antigravity"),
                    enabled: true,
                  },
                  [codexId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
                  [claudeId]: { driver: ProviderDriverKind.make("claudeAgent"), enabled: true },
                },
              }),
              Layer.mock(TextGenerators.TextGenerators)({ runner: () => Effect.undefined }),
              Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
                resolveLink: () => Effect.die("unused"),
              }),
              ProviderInstallationGate.layer,
            ),
          ),
        );

        const baseReq = {
          cwd: "/repo",
          threadId: "thread:defaults",
          threadTitle: "Defaults",
          reason: "external_compaction" as const,
          coveredRunOrdinals: { from: 1, to: 3 },
          conversationTranscript: "User: summarize",
        };

        // Unset options default to lightweight "low" per driver.
        yield* service.generateContinuationSummary({
          ...baseReq,
          modelSelection: { instanceId: antigravityId, model: "gemini-4-neon" },
        });
        yield* service.generateContinuationSummary({
          ...baseReq,
          modelSelection: { instanceId: codexId, model: "gpt-5.4-mini" },
        });
        yield* service.generateContinuationSummary({
          ...baseReq,
          modelSelection: { instanceId: claudeId, model: "claude-sonnet-4-6" },
        });

        // Explicit user selections are preserved verbatim.
        yield* service.generateContinuationSummary({
          ...baseReq,
          modelSelection: {
            instanceId: antigravityId,
            model: "gemini-4-neon",
            options: [{ id: "thought_level", value: "high" }],
          },
        });
        yield* service.generateContinuationSummary({
          ...baseReq,
          modelSelection: {
            instanceId: codexId,
            model: "gpt-5.4-mini",
            options: [{ id: "reasoningEffort", value: "high" }],
          },
        });

        expect(calls).toEqual([
          {
            instanceId: antigravityId,
            model: "gemini-4-neon",
            options: [{ id: "thought_level", value: "low" }],
          },
          {
            instanceId: codexId,
            model: "gpt-5.4-mini",
            options: [{ id: "reasoningEffort", value: "low" }],
          },
          {
            instanceId: claudeId,
            model: "claude-sonnet-4-6",
            options: [{ id: "effort", value: "low" }],
          },
          {
            instanceId: antigravityId,
            model: "gemini-4-neon",
            options: [{ id: "thought_level", value: "high" }],
          },
          {
            instanceId: codexId,
            model: "gpt-5.4-mini",
            options: [{ id: "reasoningEffort", value: "high" }],
          },
        ]);
      }),
  );
});
