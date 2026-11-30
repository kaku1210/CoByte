import type { UsageProviderKind } from "@cobyte/contracts";
import type { TranscriptUsageFormat } from "@cobyte/provider-core/server/usage";
import { piUsageFormat } from "@cobyte/provider-pi/server/usage";
import { grokUsageFormat } from "@cobyte/provider-grok/server/usage";
import { museUsageFormat } from "@cobyte/provider-muse/server/usage";

import { claudeUsageFormat } from "../provider/Drivers/claudeUsage.ts";
import { codexUsageFormat } from "../provider/Drivers/codexUsage.ts";

export const TEST_FORMATS: Record<
  "claude" | "codex" | "grok" | "pi" | "muse",
  TranscriptUsageFormat<unknown>
> = {
  claude: claudeUsageFormat,
  codex: codexUsageFormat,
  grok: grokUsageFormat,
  pi: piUsageFormat,
  muse: museUsageFormat,
};

export const TEST_FORMAT_MAP = new Map<UsageProviderKind, TranscriptUsageFormat<unknown>>(
  Object.entries(TEST_FORMATS) as Array<[UsageProviderKind, TranscriptUsageFormat<unknown>]>,
);
