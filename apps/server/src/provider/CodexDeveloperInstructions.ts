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

/** Maximum number of split `cobyte_coordinator*` entries emitted into Codex additionalContext. */
const CODEX_COORDINATOR_MAX_ENTRIES = 2;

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

function splitCodexContextChunks(text: string, maxEntries: number): ReadonlyArray<string> {
  const trimmed = text.trim();
  if (utf8Encoder.encode(trimmed).length <= CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES) {
    return [trimmed];
  }
  const chunks: Array<string> = [];
  let remaining = trimmed;
  while (remaining.length > 0 && chunks.length < maxEntries - 1) {
    if (utf8Encoder.encode(remaining).length <= CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES) {
      chunks.push(remaining);
      return chunks;
    }
    let used = 0;
    let cutIndex = 0;
    let lastNewlineIndex = -1;
    for (const ch of remaining) {
      const chBytes = utf8Encoder.encode(ch).length;
      if (used + chBytes > CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES) break;
      used += chBytes;
      cutIndex += ch.length;
      if (ch === "\n") {
        lastNewlineIndex = cutIndex;
      }
    }
    const splitAt = lastNewlineIndex > 0 ? lastNewlineIndex : cutIndex;
    const head = remaining.slice(0, splitAt).trimEnd();
    if (head.length === 0) break;
    chunks.push(head);
    remaining = remaining.slice(splitAt).trimStart();
  }
  if (remaining.length > 0) {
    chunks.push(clampCodexContextValue(remaining));
  }
  return chunks;
}

export function buildCodexCoordinatorAdditionalContextEntry(
  coordinatorInstructions?: string,
): Record<string, V2TurnStartParams__AdditionalContextEntry> {
  if (coordinatorInstructions === undefined || coordinatorInstructions.trim() === "") {
    return {};
  }
  const chunks = splitCodexContextChunks(coordinatorInstructions, CODEX_COORDINATOR_MAX_ENTRIES);
  return Object.fromEntries(
    chunks.map((value, index) => [
      index === 0
        ? "cobyte_coordinator"
        : `cobyte_coordinator_${String(index + 1).padStart(2, "0")}`,
      { kind: "application" as const, value },
    ]),
  );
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
