import * as Schema from "effect/Schema";
import type { PromptResponse, Usage } from "effect-acp/compat";

const tokens = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const legacyQuota = Schema.Struct({
  quota: Schema.Struct({
    token_count: Schema.Struct({ input_tokens: tokens, output_tokens: tokens }),
  }),
});

export function geminiPromptUsage(result: PromptResponse): Usage | undefined {
  if (result.usage) {
    // Gemini reports candidate and thinking tokens separately. CoByte includes thinking in output.
    const outputTokens = result.usage.outputTokens + (result.usage.thoughtTokens ?? 0);
    return { ...result.usage, outputTokens, totalTokens: result.usage.inputTokens + outputTokens };
  }
  if (!Schema.is(legacyQuota)(result._meta)) return undefined;
  const { input_tokens, output_tokens } = result._meta.quota.token_count;
  return {
    inputTokens: input_tokens,
    outputTokens: output_tokens,
    totalTokens: input_tokens + output_tokens,
  };
}
