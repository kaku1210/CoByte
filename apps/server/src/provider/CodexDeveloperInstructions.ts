import type { AgentFeedbackMode } from "@cobyte/contracts";
import type { V2TurnStartParams__AdditionalContextEntry } from "effect-codex-app-server/schema";
import { buildRuntimeInstructions } from "@cobyte/provider-core/server/runtimeInstructions";

import {
  COBYTE_BROWSER_TOOL_INSTRUCTIONS,
  COBYTE_DEVICE_TOOL_INSTRUCTIONS,
  COBYTE_ORCHESTRATION_SECTIONS,
} from "@cobyte/provider-core/server/orchestrationInstructions";

/** Codex silently truncates additionalContext values over 1,000 tokens, counted as UTF-8 bytes / 4. */
export const CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES = 4_000;

export interface CoByteToolAvailability {
  readonly browser: boolean;
  readonly device: boolean;
}

const normalizeAvailability = (
  availability: boolean | CoByteToolAvailability,
): CoByteToolAvailability =>
  typeof availability === "boolean" ? { browser: availability, device: false } : availability;

/** Instructions for unavailable tools would steer the model away from its remaining automation. */
const toolInstructions = (availability: boolean | CoByteToolAvailability): string => {
  const tools = normalizeAvailability(availability);
  return [
    tools.browser ? COBYTE_BROWSER_TOOL_INSTRUCTIONS : "",
    tools.device ? COBYTE_DEVICE_TOOL_INSTRUCTIONS : "",
  ]
    .filter(Boolean)
    .join("\n\n");
};

export interface CodexRuntimeInfo {
  readonly agentFeedback?: AgentFeedbackMode;
  readonly model: string;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
}

const utf8Encoder = new TextEncoder();

function clampCodexContextValue(text: string): string {
  const trimmed = text.trim();
  if (utf8Encoder.encode(trimmed).length <= CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES) {
    return trimmed;
  }
  const suffix = "…";
  const budget = CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES - utf8Encoder.encode(suffix).length;
  let used = 0;
  let out = "";
  for (const ch of trimmed) {
    const chBytes = utf8Encoder.encode(ch).length;
    if (used + chBytes > budget) break;
    out += ch;
    used += chBytes;
  }
  return `${out.trimEnd()}${suffix}`;
}

export function buildCodexCoordinatorAdditionalContextEntry(
  coordinatorInstructions?: string,
): Record<string, V2TurnStartParams__AdditionalContextEntry> {
  if (coordinatorInstructions === undefined || coordinatorInstructions.trim() === "") {
    return {};
  }
  return {
    cobyte_coordinator: {
      kind: "application",
      value: clampCodexContextValue(coordinatorInstructions),
    },
  };
}

/** Keep this outside collaboration mode; model-catalog mode text overrides client developer_instructions. */
export function buildCodexAdditionalContext(
  runtime: CodexRuntimeInfo,
  toolsAvailable: boolean | CoByteToolAvailability = true,
  coordinatorInstructions?: string,
): Record<string, V2TurnStartParams__AdditionalContextEntry> {
  const tools = toolInstructions(toolsAvailable);
  // Split values to fit per-entry caps; number keys because Codex emits them in key order.
  return {
    ...Object.fromEntries(
      COBYTE_ORCHESTRATION_SECTIONS.map((section, index) => [
        `cobyte_orchestration_${String(index + 1).padStart(2, "0")}`,
        { kind: "application" as const, value: section },
      ]),
    ),
    ...buildCodexCoordinatorAdditionalContextEntry(coordinatorInstructions),
    cobyte_runtime: {
      kind: "application",
      value: buildRuntimeInstructions({ harness: "Codex", ...runtime }),
    },
    ...(tools ? { cobyte_tools: { kind: "application", value: tools } } : {}),
  };
}
