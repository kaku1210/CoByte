import {
  DEFAULT_TEXT_GENERATION_REASONING_EFFORT,
  type ModelSelection,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
} from "@cobyte/contracts";
import type { TextGenerationPolicy } from "@cobyte/provider-core/server/textGenerationPolicy";

const EXTERNAL_COMPACTION_REASONING_OPTION_IDS = new Set([
  "thought_level",
  "thinking_level",
  "reasoningEffort",
  "effort",
]);
const LIGHTWEIGHT_THINKING_CANDIDATES = [
  DEFAULT_TEXT_GENERATION_REASONING_EFFORT,
  "minimal",
  "none",
] as const;
const HIGH_THINKING_VALUES = new Set(["high", "xhigh", "max", "ultra"]);

function defaultReasoningOptionIdForDriver(driverKind: string | undefined): string | undefined {
  switch (driverKind) {
    case "antigravity":
      return "thought_level";
    case "codex":
      return "reasoningEffort";
    case "claudeAgent":
      return "effort";
    default:
      return undefined;
  }
}

/**
 * Injects a lightweight reasoning/thinking default (`"low"`) for external compaction summaries
 * when the user has not explicitly configured a reasoning option on `modelSelection`.
 * Preserves any explicit user thinking/reasoning option verbatim.
 */
export function withDefaultExternalCompactionReasoningOption(
  selection: ModelSelection,
  input?: {
    readonly driverKind?: string | undefined;
    readonly optionDescriptors?: ReadonlyArray<ProviderOptionDescriptor> | undefined;
  },
): ModelSelection {
  const existingOptions = selection.options ?? [];
  const reasoningDescriptor = input?.optionDescriptors?.find(
    (descriptor) =>
      descriptor.type === "select" &&
      (descriptor.role === "reasoning" ||
        EXTERNAL_COMPACTION_REASONING_OPTION_IDS.has(descriptor.id)),
  );
  const hasExplicitReasoningOption = existingOptions.some(
    (option) =>
      EXTERNAL_COMPACTION_REASONING_OPTION_IDS.has(option.id) ||
      (reasoningDescriptor !== undefined && option.id === reasoningDescriptor.id),
  );
  if (hasExplicitReasoningOption) {
    return selection;
  }

  let defaultOption: ProviderOptionSelection | undefined;
  if (reasoningDescriptor !== undefined && reasoningDescriptor.type === "select") {
    const supportedValue =
      reasoningDescriptor.options.length === 0
        ? DEFAULT_TEXT_GENERATION_REASONING_EFFORT
        : LIGHTWEIGHT_THINKING_CANDIDATES.find((candidate) =>
            reasoningDescriptor.options.some((opt) => opt.id === candidate),
          );
    if (supportedValue !== undefined) {
      defaultOption = { id: reasoningDescriptor.id, value: supportedValue };
    }
  } else {
    const optionId = defaultReasoningOptionIdForDriver(input?.driverKind);
    if (optionId !== undefined) {
      defaultOption = { id: optionId, value: DEFAULT_TEXT_GENERATION_REASONING_EFFORT };
    }
  }

  if (defaultOption === undefined) {
    return selection;
  }
  return {
    ...selection,
    options: [...existingOptions, defaultOption],
  };
}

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
