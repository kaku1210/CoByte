import type { ModelSelection, ProviderOptionSelection } from "@cobyte/contracts";
import type { TextGenerationPolicy } from "@cobyte/provider-core/server/textGenerationPolicy";
import {
  EXTERNAL_COMPACTION_REASONING_OPTION_IDS,
  withDefaultExternalCompactionReasoningOption,
} from "@cobyte/shared/externalCompaction";

export { withDefaultExternalCompactionReasoningOption };

const HIGH_THINKING_VALUES = new Set(["high", "xhigh", "max", "ultra"]);

/** Finds an explicitly configured high thinking/reasoning option on a model selection, if any. */
export function findExplicitHighThinkingOption(
  selection: ModelSelection,
): ProviderOptionSelection | undefined {
  return selection.options?.find(
    (option) =>
      EXTERNAL_COMPACTION_REASONING_OPTION_IDS.has(option.id) &&
      typeof option.value === "string" &&
      HIGH_THINKING_VALUES.has(option.value.trim().toLowerCase()),
  );
}

/** Formats an actionable timeout diagnostic for external continuation summaries. */
export function formatExternalCompactionTimeoutDiagnostic(input: {
  readonly timeoutMs: number;
  readonly modelSelection: ModelSelection;
}): string {
  const highOption = findExplicitHighThinkingOption(input.modelSelection);
  if (highOption !== undefined) {
    return `External continuation summary timed out after ${input.timeoutMs}ms (model=${input.modelSelection.model}, ${highOption.id}=${String(highOption.value)}). High thinking/reasoning levels frequently exceed the ${input.timeoutMs}ms compaction timeout; switch to a lower thinking level (e.g. "low") or a faster model such as gemini-4-hydrogen.`;
  }
  return `External continuation summary timed out after ${input.timeoutMs}ms (model=${input.modelSelection.model}). Consider switching to a lower thinking/reasoning level (e.g. "low") or a faster model such as gemini-4-hydrogen.`;
}

export const conventionalCommitsTextGenerationPolicy: TextGenerationPolicy = {
  kind: "conventional_commits",
  commitInstructions:
    "Use Conventional Commits when generating commit subjects. Prefer the narrowest accurate type and include a scope only when it is obvious from the diff. Start the description after the colon with a lowercase word, never a proper noun or acronym, because commitlint rejects a capitalized description.",
  changeRequestInstructions:
    "Keep the change request title concise. When the listed commits use Conventional Commits, write the title as a Conventional Commit subject too, for example 'feat(web): add a recorder', with the narrowest accurate type, a scope only when obvious, and a lowercase description. Otherwise do not force Conventional Commit syntax into the title.",
  inferRepositoryConventions: false,
};

export const repositoryConventionsTextGenerationPolicy: TextGenerationPolicy = {
  kind: "repo_conventions",
  commitInstructions:
    "Follow the repository's established commit message style when examples are available.",
  changeRequestInstructions:
    "Follow the repository's established change request title and body style when examples are available.",
  inferRepositoryConventions: true,
};

export const customTextGenerationPolicy = (
  overrides: Omit<Partial<TextGenerationPolicy>, "kind">,
): TextGenerationPolicy => ({
  kind: "custom",
  inferRepositoryConventions: false,
  ...overrides,
});
