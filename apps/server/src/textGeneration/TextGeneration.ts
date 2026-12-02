import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { ModelSelection, ProjectId, ProviderInstanceId } from "@cobyte/contracts";
import {
  isProviderAvailable,
  isProviderTextGenerationCapable,
  resolveProjectProviderInstanceEnabled,
} from "@cobyte/contracts";
import * as DateTime from "effect/DateTime";
import { readCustomModelEntries } from "@cobyte/shared/model";
import { exhaustedUsageWindow } from "@cobyte/shared/usageLimits";
import { fallbackTextGenerationModelSelection } from "@cobyte/shared/serverSettings";
import * as ServerSettings from "../serverSettings.ts";
import type { ProviderTextGeneration } from "@cobyte/provider-core/server/textGeneration";
import { TextGenerationError } from "@cobyte/contracts";

import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import type { ProviderInstance } from "@cobyte/provider-core/server/driver";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as ThreadTitleLinks from "./ThreadTitleLinks.ts";
import { withDefaultExternalCompactionReasoningOption } from "./TextGenerationPresets.ts";
import * as TextGenerators from "./TextGenerators.ts";
import * as TextGenerationOperations from "@cobyte/provider-core/server/textGenerationOperations";

export type {
  BranchNameGenerationInput,
  BranchNameGenerationResult,
  CommitMessageGenerationInput,
  CommitMessageGenerationResult,
  ContinuationSummaryGenerationInput,
  ContinuationSummaryGenerationResult,
  ContinuationSummaryReason,
  PrContentGenerationInput,
  PrContentGenerationResult,
  ReviewGuideGenerationInput,
  ReviewGuideGenerationResult,
  SinglePassReviewGenerationInput,
  SinglePassReviewGenerationResult,
  SubtaskSummaryGenerationInput,
  SubtaskSummaryGenerationResult,
  ThreadTitleGenerationInput,
  ThreadTitleGenerationResult,
  TranscriptionPostProcessingInput,
  TranscriptionPostProcessingResult,
} from "@cobyte/provider-core/server/textGeneration";

export class TextGeneration extends Context.Service<TextGeneration, ProviderTextGeneration>()(
  "cobyte/textGeneration/TextGeneration",
) {}

type TextGenerationOp =
  | "generateCommitMessage"
  | "generatePrContent"
  | "generateBranchName"
  | "generateThreadTitle"
  | "generateReviewGuide"
  | "generateSubtaskSummary"
  | "generateContinuationSummary"
  | "generateTranscriptionPostProcessing";

const resolveInstance = (
  registry: ProviderInstanceRegistry.ProviderInstanceRegistry["Service"],
  operation: TextGenerationOp,
  instanceId: ProviderInstanceId,
): Effect.Effect<ProviderInstance["textGeneration"], TextGenerationError> =>
  registry.getInstance(instanceId).pipe(
    Effect.flatMap((instance) =>
      instance
        ? Effect.succeed(instance.textGeneration)
        : Effect.fail(
            new TextGenerationError({
              operation,
              detail: `No provider instance registered for id '${instanceId}'.`,
            }),
          ),
    ),
  );

// Review guides investigate the checkout read-only; the other drivers reject that request.
const INVESTIGATING_DRIVERS = new Set(["codex", "claudeAgent"]);

/** @public */
export const make = Effect.gen(function* () {
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const sourceControl = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const installationGate = yield* ProviderInstallationGate.ProviderInstallationGate;
  const textGenerators = yield* TextGenerators.TextGenerators;
  const generate = Effect.fn("TextGeneration.generate")(function* <A>(
    operation: TextGenerationOp,
    selection: ModelSelection,
    projectId: ProjectId | null | undefined,
    invoke: (
      service: ProviderTextGeneration,
      modelSelection: ModelSelection,
    ) => Effect.Effect<A, TextGenerationError>,
  ) {
    const textGenerator = yield* textGenerators.runner(selection.instanceId);
    // A review guide reaches a text generator only through a fallback; it needs an agent instead.
    const textGeneratorId = selection.instanceId;
    const textGeneratorCannotRun =
      textGenerator !== undefined && operation === "generateReviewGuide";
    if (textGenerator !== undefined && !textGeneratorCannotRun) {
      return yield* invoke(
        TextGenerationOperations.fromRunner("TextGenerator", textGenerator),
        selection,
      );
    }
    const snapshots = yield* registry.listInstances.pipe(
      Effect.flatMap((instances) =>
        Effect.forEach(instances, (instance) => instance.snapshot.getSnapshot),
      ),
    );
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const selected = snapshots.find((provider) => provider.instanceId === selection.instanceId);
    const selectedDisabled = selected?.enabled === false;
    // Only a failed probe counts: a pending one is also not installed yet.
    const unusable =
      textGeneratorCannotRun ||
      selectedDisabled ||
      (selected?.enabled === true &&
        (!isProviderTextGenerationCapable(selected) ||
          selected.models.find((model) => model.slug === selection.model)
            ?.supportsTextGeneration === false ||
          (selected.status === "error" &&
            (!selected.installed || selected.auth.status === "unauthenticated"))));
    if (unusable || exhaustedUsageWindow(selected, now, selection.model)) {
      const settings = yield* serverSettings.getSettings.pipe(
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation,
              detail: "Could not read fallback model settings.",
              cause,
            }),
        ),
      );
      const rejected = selection;
      const fallbackWhere = (sameInstance: boolean) =>
        fallbackTextGenerationModelSelection(
          settings.providerInstances,
          (instanceId, driver, model) => {
            const provider = snapshots.find((candidate) => candidate.instanceId === instanceId);
            return (
              (sameInstance ? model !== rejected.model : instanceId !== rejected.instanceId) &&
              provider?.enabled === true &&
              resolveProjectProviderInstanceEnabled(settings, projectId ?? null, instanceId) &&
              provider.installed &&
              provider.auth.status !== "unauthenticated" &&
              provider.status !== "error" &&
              isProviderAvailable(provider) &&
              isProviderTextGenerationCapable(provider) &&
              provider.models.find((candidate) => candidate.slug === model)
                ?.supportsTextGeneration !== false &&
              (operation !== "generateReviewGuide" || INVESTIGATING_DRIVERS.has(driver)) &&
              !exhaustedUsageWindow(provider, now, model)
            );
          },
          { defaultModelSelection: settings.defaultModelSelection },
        );
      // Another instance first; the rejected instance's other models only when none qualifies.
      selection = fallbackWhere(false) ?? fallbackWhere(true) ?? selection;
    }
    if (textGeneratorCannotRun && selection.instanceId === textGeneratorId) {
      return yield* new TextGenerationError({
        operation,
        detail:
          "Review guides need a coding agent that can read the checkout. None is ready. Pick Codex or Claude as the review guide model in Settings → Source control & issues.",
      });
    }
    if (selectedDisabled && selection.instanceId === selected.instanceId) {
      return yield* new TextGenerationError({
        operation,
        detail:
          "No text generation provider is available. Enable a provider that can generate text in Settings → Providers.",
      });
    }
    return yield* installationGate.execute(
      selection.instanceId,
      resolveInstance(registry, operation, selection.instanceId).pipe(
        Effect.flatMap((service) => invoke(service, selection)),
      ),
    );
  });
  const resolveStrictInstanceTarget = Effect.fn("TextGeneration.resolveStrictInstanceTarget")(
    function* (
      operation: "generateContinuationSummary" | "generateSinglePassReview",
      targetLabel: string,
      selection: ModelSelection,
      projectId: ProjectId | null | undefined,
    ) {
      const instance = yield* registry.getInstance(selection.instanceId);
      if (instance === undefined) {
        return yield* new TextGenerationError({
          operation,
          detail: `${targetLabel} '${selection.instanceId}' is not registered.`,
        });
      }
      const snapshot = yield* instance.snapshot.getSnapshot;
      if (!snapshot.enabled) {
        return yield* new TextGenerationError({
          operation,
          detail: `${targetLabel} '${selection.instanceId}' is disabled.`,
        });
      }
      const settings = yield* serverSettings.getSettings.pipe(
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation,
              detail: `Could not read provider settings for ${targetLabel.toLowerCase()}.`,
              cause,
            }),
        ),
      );
      if (
        projectId != null &&
        !resolveProjectProviderInstanceEnabled(settings, projectId, selection.instanceId)
      ) {
        return yield* new TextGenerationError({
          operation,
          detail: `${targetLabel} '${selection.instanceId}' is disabled for this project.`,
        });
      }
      if (!snapshot.installed || snapshot.auth.status === "unauthenticated") {
        return yield* new TextGenerationError({
          operation,
          detail: `${targetLabel} '${selection.instanceId}' is not installed or authenticated.`,
        });
      }
      if (snapshot.status === "error" || !isProviderAvailable(snapshot)) {
        return yield* new TextGenerationError({
          operation,
          detail:
            snapshot.message ??
            snapshot.unavailableReason ??
            `${targetLabel} '${selection.instanceId}' is currently unavailable.`,
        });
      }
      if (!isProviderTextGenerationCapable(snapshot)) {
        return yield* new TextGenerationError({
          operation,
          detail: `${targetLabel} '${selection.instanceId}' does not support text generation.`,
        });
      }
      const instanceConfig = settings.providerInstances[selection.instanceId]?.config;
      const configuredCustomModels =
        instanceConfig !== null &&
        typeof instanceConfig === "object" &&
        "customModels" in instanceConfig
          ? readCustomModelEntries(
              (instanceConfig as { readonly customModels?: unknown }).customModels,
            )
          : [];
      const modelInfo = snapshot.models.find((candidate) => candidate.slug === selection.model);
      const isConfiguredCustomModel = configuredCustomModels.some(
        (entry) => entry.slug === selection.model,
      );
      if (modelInfo === undefined && !isConfiguredCustomModel) {
        return yield* new TextGenerationError({
          operation,
          detail: `Model '${selection.model}' is not available on '${selection.instanceId}'.`,
        });
      }
      if (modelInfo?.supportsTextGeneration === false) {
        return yield* new TextGenerationError({
          operation,
          detail: `Model '${selection.model}' on '${selection.instanceId}' does not support text generation.`,
        });
      }
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      if (exhaustedUsageWindow(snapshot, now, selection.model)) {
        return yield* new TextGenerationError({
          operation,
          detail: `${targetLabel} '${selection.instanceId}/${selection.model}' has exhausted its usage window.`,
        });
      }
      return instance;
    },
  );
  return TextGeneration.of({
    generatePromptSuggestion: Effect.fn("TextGeneration.generatePromptSuggestion")(
      function* (input) {
        const instance = yield* registry.getInstance(input.modelSelection.instanceId);
        const snapshot = instance ? yield* instance.snapshot.getSnapshot : undefined;
        if (
          !instance ||
          !snapshot?.enabled ||
          !isProviderAvailable(snapshot) ||
          !isProviderTextGenerationCapable(snapshot)
        ) {
          return { suggestion: null, emptyReason: "provider-unavailable" } as const;
        }
        const now = DateTime.toEpochMillis(yield* DateTime.now);
        if (exhaustedUsageWindow(snapshot, now, input.modelSelection.model)) {
          return { suggestion: null, emptyReason: "quota-exhausted" } as const;
        }
        // Conversation excerpts stay with the provider explicitly selected for suggestions.
        return yield* instance.textGeneration.generatePromptSuggestion(input);
      },
    ),
    generateCommitMessage: Effect.fn("TextGeneration.generateCommitMessage")(function (input) {
      return generate(
        "generateCommitMessage",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) => service.generateCommitMessage({ ...input, modelSelection }),
      );
    }),
    generatePrContent: Effect.fn("TextGeneration.generatePrContent")(function (input) {
      return generate(
        "generatePrContent",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) => service.generatePrContent({ ...input, modelSelection }),
      );
    }),
    generateBranchName: Effect.fn("TextGeneration.generateBranchName")(function (input) {
      return generate(
        "generateBranchName",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) => service.generateBranchName({ ...input, modelSelection }),
      );
    }),
    generateReviewGuide: Effect.fn("TextGeneration.generateReviewGuide")(function (input) {
      return generate(
        "generateReviewGuide",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) => service.generateReviewGuide({ ...input, modelSelection }),
      );
    }),
    generateSubtaskSummary: Effect.fn("TextGeneration.generateSubtaskSummary")(function (input) {
      return generate(
        "generateSubtaskSummary",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) => service.generateSubtaskSummary({ ...input, modelSelection }),
      );
    }),
    // Never silently fall back to another provider (which could be an expensive pay-per-token channel).
    generateContinuationSummary: Effect.fn("TextGeneration.generateContinuationSummary")(
      function* (input) {
        const selection = input.modelSelection;
        const textGenerator = yield* textGenerators.runner(selection.instanceId);
        if (textGenerator !== undefined) {
          return yield* TextGenerationOperations.fromRunner(
            "TextGenerator",
            textGenerator,
          ).generateContinuationSummary(input);
        }
        const instance = yield* resolveStrictInstanceTarget(
          "generateContinuationSummary",
          "External compaction target",
          selection,
          input.projectId,
        );
        const snapshot = yield* instance.snapshot.getSnapshot;
        const modelInfo = snapshot.models.find((candidate) => candidate.slug === selection.model);
        const effectiveSelection = withDefaultExternalCompactionReasoningOption(selection, {
          driverKind: instance.driverKind,
          optionDescriptors: modelInfo?.capabilities?.optionDescriptors,
        });
        return yield* installationGate.execute(
          effectiveSelection.instanceId,
          instance.textGeneration.generateContinuationSummary({
            ...input,
            modelSelection: effectiveSelection,
          }),
        );
      },
    ),
    // Single-pass review runs strictly on the explicit target with zero silent fallback.
    generateSinglePassReview: Effect.fn("TextGeneration.generateSinglePassReview")(
      function* (input) {
        const selection = input.modelSelection;
        const textGenerator = yield* textGenerators.runner(selection.instanceId);
        if (textGenerator !== undefined) {
          const singlePass = TextGenerationOperations.fromRunner(
            "TextGenerator",
            textGenerator,
          ).generateSinglePassReview;
          if (singlePass) {
            return yield* singlePass(input);
          }
        }
        const instance = yield* resolveStrictInstanceTarget(
          "generateSinglePassReview",
          "Single-pass review target",
          selection,
          input.projectId,
        );
        const runSinglePass = instance.textGeneration.generateSinglePassReview;
        if (!runSinglePass) {
          return yield* new TextGenerationError({
            operation: "generateSinglePassReview",
            detail: `Single-pass review target '${selection.instanceId}' does not support single-pass review generation.`,
          });
        }
        return yield* installationGate.execute(selection.instanceId, runSinglePass(input));
      },
    ),
    generateTranscriptionPostProcessing: Effect.fn(
      "TextGeneration.generateTranscriptionPostProcessing",
    )(function (input) {
      return generate(
        "generateTranscriptionPostProcessing",
        input.modelSelection,
        null,
        (service, modelSelection) =>
          service.generateTranscriptionPostProcessing({ ...input, modelSelection }),
      );
    }),
    generateThreadTitle: Effect.fn("TextGeneration.generateThreadTitle")(function (input) {
      return generate(
        "generateThreadTitle",
        input.modelSelection,
        input.projectId,
        (textGeneration, modelSelection) =>
          Effect.gen(function* () {
            const linkedContext =
              input.linkedContext ??
              (yield* ThreadTitleLinks.resolveThreadTitleLinks(input).pipe(
                Effect.provideService(
                  SourceControlProviderRegistry.SourceControlProviderRegistry,
                  sourceControl,
                ),
              ));
            return yield* textGeneration.generateThreadTitle({
              ...input,
              linkedContext,
              modelSelection,
            });
          }),
      );
    }),
  });
});

export const layer = Layer.effect(TextGeneration, make).pipe(
  Layer.provideMerge(TextGenerators.layer),
);
