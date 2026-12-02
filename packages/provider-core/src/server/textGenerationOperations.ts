import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  type ChatAttachment,
  type ModelSelection,
  TextGenerationError,
  ThreadPromptSuggestionResult,
} from "@cobyte/contracts";
import { formatGeneratedBranchName, sanitizeFeatureBranchName } from "@cobyte/shared/git";
import { extractJsonObject } from "@cobyte/shared/schemaJson";

import type {
  ContinuationSummaryGenerationResult,
  ProviderTextGeneration,
  SubtaskSummaryGenerationResult,
} from "./textGeneration.ts";
import {
  buildBranchNamePrompt,
  buildCommitMessagePrompt,
  buildContinuationSummaryPrompt,
  buildPrContentPrompt,
  buildReviewGuidePrompt,
  buildSubtaskSummaryPrompt,
  buildThreadTitlePrompt,
} from "./textGenerationPrompts.ts";
import {
  sanitizeCommitSubject,
  sanitizePrTitle,
  sanitizeThreadTitle,
} from "./textGenerationUtils.ts";

export const TranscriptionPostProcessingOutput = Schema.Struct({ transcription: Schema.String });

export const SinglePassReviewFindingOutput = Schema.Struct({
  severity: Schema.Literals(["blocking", "major", "minor", "info"]),
  affected_criterion: Schema.String,
  evidence: Schema.String,
  effect: Schema.String,
  corrective_action: Schema.String,
  verification_criterion: Schema.String,
});

export const SinglePassReviewInspectedDependencyOutput = Schema.Struct({
  reference: Schema.String,
  observed_version: Schema.String,
});

export const SinglePassReviewOutput = Schema.Struct({
  review_id: Schema.String,
  attempt_id: Schema.String,
  stage: Schema.String,
  artifact: Schema.String,
  content_fingerprint: Schema.String,
  method: Schema.String,
  verdict: Schema.Literals(["pass", "changes_required", "needs_evidence"]),
  summary: Schema.String,
  covered_criteria: Schema.Array(Schema.String),
  findings: Schema.Array(SinglePassReviewFindingOutput),
  missing_or_unverified: Schema.Array(Schema.String),
  inspected_dependencies: Schema.Array(SinglePassReviewInspectedDependencyOutput),
});

export const encodeSinglePassReviewOutput = Schema.encodeEffect(
  Schema.fromJsonString(SinglePassReviewOutput),
);

export type Operation = keyof ProviderTextGeneration;

export interface Request<S extends Schema.Top> {
  readonly operation: Operation;
  readonly cwd: string;
  readonly prompt: string;
  readonly outputSchema: S;
  readonly modelSelection: ModelSelection;
  readonly attachments?: ReadonlyArray<ChatAttachment> | undefined;
  /** Investigate cwd with read-only tools across turns; fail if the runner cannot guarantee read-only access. */
  readonly investigate?:
    | {
        readonly timeoutMs: number;
        /** cwd holds the content under review; paths the user configured resolve here instead. */
        readonly projectCwd: string;
      }
    | undefined;
}

const INVESTIGATION_TIMEOUT_MS = 15 * 60_000;

export const investigationUnsupported = (operation: Operation, provider: string) =>
  new TextGenerationError({
    operation,
    detail: `${provider} cannot investigate a checkout read-only. Choose another review guide model, or source control writer model when none is set.`,
  });

export type Runner = <S extends Schema.Top>(
  request: Request<S>,
) => Effect.Effect<S["Type"], TextGenerationError, S["DecodingServices"]>;

export const withoutInvestigation =
  (provider: string, run: Runner): Runner =>
  (request) =>
    request.investigate
      ? Effect.fail(investigationUnsupported(request.operation, provider))
      : run(request);

export const decodeJsonReply = <S extends Schema.Top>(
  request: Pick<Request<S>, "operation" | "outputSchema">,
  provider: string,
  text: string,
) => {
  const decodeOutput = Schema.decodeEffect(Schema.fromJsonString(request.outputSchema));
  return decodeOutput(extractJsonObject(text)).pipe(
    Effect.mapError(
      (cause) =>
        new TextGenerationError({
          operation: request.operation,
          detail: `${provider} returned invalid structured output.`,
          cause,
        }),
    ),
  );
};

export const generatedThreadTitle = (raw: string) => {
  const title = sanitizeThreadTitle(raw);
  // Some models echo the output schema's key instead of a title.
  return title.toLowerCase() === "title"
    ? Effect.fail(
        new TextGenerationError({
          operation: "generateThreadTitle",
          detail: 'The model returned the placeholder title "title".',
        }),
      )
    : Effect.succeed(title);
};

const normalizeSummaryList = (items: ReadonlyArray<string>): ReadonlyArray<string> => {
  const seen = new Set<string>();
  const normalized: Array<string> = [];
  for (const item of items) {
    const trimmed = item.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    normalized.push(trimmed);
  }
  return normalized;
};

export const generatedSubtaskSummary = (
  raw: SubtaskSummaryGenerationResult,
): Effect.Effect<SubtaskSummaryGenerationResult, TextGenerationError> => {
  const goal = raw.goal.trim();
  const summary = raw.summary.trim();
  if (goal.length === 0 || summary.length === 0) {
    return Effect.fail(
      new TextGenerationError({
        operation: "generateSubtaskSummary",
        detail: "The model returned an empty goal or summary for the subtask handoff.",
      }),
    );
  }
  if (goal.toLowerCase() === "goal" && summary.toLowerCase() === "summary") {
    return Effect.fail(
      new TextGenerationError({
        operation: "generateSubtaskSummary",
        detail: "The model returned placeholder schema keys instead of a subtask summary.",
      }),
    );
  }
  return Effect.succeed({
    goal,
    constraints: normalizeSummaryList(raw.constraints),
    decisions: normalizeSummaryList(raw.decisions),
    openQuestions: normalizeSummaryList(raw.openQuestions),
    keyAnchors: normalizeSummaryList(raw.keyAnchors),
    summary,
  });
};

export const generatedContinuationSummary = (
  raw: ContinuationSummaryGenerationResult,
): Effect.Effect<ContinuationSummaryGenerationResult, TextGenerationError> => {
  const goalAndHardConstraints = raw.goalAndHardConstraints.trim();
  const completedChangesAndFiles = raw.completedChangesAndFiles.trim();
  const openIssuesAndVerification = raw.openIssuesAndVerification.trim();
  const nextConcreteSteps = raw.nextConcreteSteps.trim();
  if (goalAndHardConstraints.length === 0) {
    return Effect.fail(
      new TextGenerationError({
        operation: "generateContinuationSummary",
        detail: "The model returned an empty goalAndHardConstraints section.",
      }),
    );
  }
  if (
    completedChangesAndFiles.length === 0 &&
    openIssuesAndVerification.length === 0 &&
    nextConcreteSteps.length === 0
  ) {
    return Effect.fail(
      new TextGenerationError({
        operation: "generateContinuationSummary",
        detail: "The model returned no continuation details outside goalAndHardConstraints.",
      }),
    );
  }
  if (
    goalAndHardConstraints.toLowerCase() === "goalandhardconstraints" &&
    nextConcreteSteps.toLowerCase() === "nextconcretesteps"
  ) {
    return Effect.fail(
      new TextGenerationError({
        operation: "generateContinuationSummary",
        detail: "The model returned placeholder schema keys instead of a continuation summary.",
      }),
    );
  }
  return Effect.succeed({
    goalAndHardConstraints,
    completedChangesAndFiles,
    openIssuesAndVerification,
    nextConcreteSteps,
  });
};

export function fromRunner(name: string, run: Runner): ProviderTextGeneration {
  const generateCommitMessage: ProviderTextGeneration["generateCommitMessage"] = Effect.fn(
    `${name}.generateCommitMessage`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generateCommitMessage",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      ...buildCommitMessagePrompt({
        branch: input.branch,
        stagedSummary: input.stagedSummary,
        stagedPatch: input.stagedPatch,
        includeBranch: input.includeBranch === true,
        policy: input.policy,
      }),
    });
    return {
      subject: sanitizeCommitSubject(generated.subject),
      body: generated.body.trim(),
      ...("branch" in generated && typeof generated.branch === "string"
        ? { branch: sanitizeFeatureBranchName(generated.branch) }
        : {}),
    };
  });

  const generatePrContent: ProviderTextGeneration["generatePrContent"] = Effect.fn(
    `${name}.generatePrContent`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generatePrContent",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      ...buildPrContentPrompt({
        baseBranch: input.baseBranch,
        headBranch: input.headBranch,
        commitSummary: input.commitSummary,
        diffSummary: input.diffSummary,
        diffPatch: input.diffPatch,
        policy: input.policy,
        changeRequestTemplate: input.changeRequestTemplate,
        threadContext: input.threadContext,
        producedBy: input.producedBy,
      }),
    });
    return { title: sanitizePrTitle(generated.title), body: generated.body.trim() };
  });

  const generateBranchName: ProviderTextGeneration["generateBranchName"] = Effect.fn(
    `${name}.generateBranchName`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generateBranchName",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      attachments: input.attachments,
      ...buildBranchNamePrompt({
        message: input.message,
        attachments: input.attachments,
        naming: input.naming,
      }),
    });
    return { branch: formatGeneratedBranchName(generated.branch, input.naming) };
  });

  const generateThreadTitle: ProviderTextGeneration["generateThreadTitle"] = Effect.fn(
    `${name}.generateThreadTitle`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generateThreadTitle",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      attachments: input.attachments,
      ...buildThreadTitlePrompt({
        message: input.message,
        projectTitle: input.projectTitle,
        previousTitle: input.previousTitle,
        forkSource: input.forkSource,
        linkedContext: input.linkedContext,
        attachments: input.attachments,
        instructions: input.instructions,
      }),
    });
    return {
      title: yield* generatedThreadTitle(generated.title),
      ...(generated.needsRefinement ? { needsRefinement: true } : {}),
    };
  });

  const generateTranscriptionPostProcessing: ProviderTextGeneration["generateTranscriptionPostProcessing"] =
    Effect.fn(`${name}.generateTranscriptionPostProcessing`)(function* (input) {
      return yield* run({
        operation: "generateTranscriptionPostProcessing",
        cwd: input.cwd,
        prompt: input.prompt,
        outputSchema: TranscriptionPostProcessingOutput,
        modelSelection: input.modelSelection,
      });
    });

  const generatePromptSuggestion: ProviderTextGeneration["generatePromptSuggestion"] = Effect.fn(
    `${name}.generatePromptSuggestion`,
  )(function (input) {
    return run({
      operation: "generatePromptSuggestion",
      cwd: input.cwd,
      prompt: input.prompt,
      // The server determines the reason; the model only returns the suggestion.
      outputSchema: Schema.Struct({ suggestion: ThreadPromptSuggestionResult.fields.suggestion }),
      modelSelection: input.modelSelection,
    });
  });

  const generateReviewGuide: ProviderTextGeneration["generateReviewGuide"] = Effect.fn(
    `${name}.generateReviewGuide`,
  )(function* (input) {
    return yield* run({
      operation: "generateReviewGuide",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      investigate: { timeoutMs: INVESTIGATION_TIMEOUT_MS, projectCwd: input.projectCwd },
      ...buildReviewGuidePrompt(input),
    });
  });

  const generateSubtaskSummary: ProviderTextGeneration["generateSubtaskSummary"] = Effect.fn(
    `${name}.generateSubtaskSummary`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generateSubtaskSummary",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      ...buildSubtaskSummaryPrompt({
        parentThreadId: input.parentThreadId,
        parentTitle: input.parentTitle,
        parentGoal: input.parentGoal,
        sourceCutoff: input.sourceCutoff,
        selectedExcerpt: input.selectedExcerpt,
        conversationExcerpt: input.conversationExcerpt,
        maxSummaryChars: input.maxSummaryChars,
        strategyVersion: input.strategyVersion,
      }),
    });
    return yield* generatedSubtaskSummary(generated);
  });

  const generateContinuationSummary: ProviderTextGeneration["generateContinuationSummary"] =
    Effect.fn(`${name}.generateContinuationSummary`)(function* (input) {
      const generated = yield* run({
        operation: "generateContinuationSummary",
        cwd: input.cwd,
        modelSelection: input.modelSelection,
        ...buildContinuationSummaryPrompt({
          threadId: input.threadId,
          threadTitle: input.threadTitle,
          reason: input.reason,
          coveredRunOrdinals: input.coveredRunOrdinals,
          conversationTranscript: input.conversationTranscript,
          additionalContext: input.additionalContext,
          summaryMaxTokens: input.summaryMaxTokens,
        }),
      });
      return yield* generatedContinuationSummary(generated);
    });

  const generateSinglePassReview: NonNullable<ProviderTextGeneration["generateSinglePassReview"]> =
    Effect.fn(`${name}.generateSinglePassReview`)(function* (input) {
      const generated = yield* run({
        operation: "generateSinglePassReview",
        cwd: input.cwd,
        prompt: input.prompt,
        outputSchema: SinglePassReviewOutput,
        modelSelection: input.modelSelection,
      });
      const text = yield* encodeSinglePassReviewOutput(generated).pipe(
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation: "generateSinglePassReview",
              detail: `${name} returned a single-pass review payload that could not be serialized.`,
              cause,
            }),
        ),
      );
      return {
        text,
        observedModel: input.modelSelection.model,
      };
    });

  return {
    generateCommitMessage,
    generatePrContent,
    generateBranchName,
    generateThreadTitle,
    generateReviewGuide,
    generateSubtaskSummary,
    generateContinuationSummary,
    generateTranscriptionPostProcessing,
    generatePromptSuggestion,
    generateSinglePassReview,
  } satisfies ProviderTextGeneration;
}
