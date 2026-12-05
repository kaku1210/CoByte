import * as NodeAssert from "node:assert/strict";

import { COBYTE_DEVICE_TOOL_INSTRUCTIONS } from "@cobyte/provider-core/server/orchestrationInstructions";
import { describe, it } from "vite-plus/test";

import {
  buildCodexAdditionalContext,
  buildCodexCoordinatorAdditionalContextEntry,
  CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
} from "./CodexDeveloperInstructions.ts";

describe("buildCodexAdditionalContext", () => {
  describe.each([
    { model: "custom-model", modelName: "Custom 🦊 Model", reasoningEffort: "xhigh" },
  ])("with runtime $model", (runtime) => {
    it.each([undefined, { browser: true, device: true }])(
      "keeps every entry within Codex's per-entry cap with tools %j",
      (availability) => {
        const context = buildCodexAdditionalContext(runtime, availability);

        for (const [key, entry] of Object.entries(context)) {
          // Codex counts ceil(UTF-8 bytes / 4) tokens, excluding keys and wrappers.
          const bytes = Buffer.byteLength(entry.value, "utf8");
          const limit = CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES;
          NodeAssert.ok(
            bytes <= limit,
            `${key}: ${bytes} UTF-8 bytes exceeds Codex's ${limit}-byte per-entry cap by ${bytes - limit} bytes; split the instructions into separate entries to avoid silent truncation`,
          );
        }
      },
    );
  });
});

describe("Codex runtime context", () => {
  it("flattens multiline metadata into single-line runtime info", () => {
    const instructions = runtimeInstructions({
      model: "gpt\n5.3\ncodex",
      reasoningEffort: " high\neffort ",
    });

    NodeAssert.match(instructions, /as gpt 5\.3 codex with high effort reasoning effort/);
    NodeAssert.doesNotMatch(instructions, /<runtime_info>[^<]*\n/);
  });
});

describe("Codex orchestration context", () => {
  it("routes subagents native first, delegate_task for the rest", () => {
    const orchestration = Object.entries(buildCodexAdditionalContext({ model: "gpt-6.1-sol" }))
      .filter(([key]) => key.startsWith("cobyte_orchestration_"))
      .map(([, entry]) => entry.value)
      .join("\n");

    NodeAssert.ok(orchestration.includes("use your native tool when the child uses your provider"));
    NodeAssert.ok(orchestration.includes("`run_in_background:false`"));
    NodeAssert.ok(orchestration.includes("A native type on another provider's model"));
    NodeAssert.ok(
      orchestration.includes("Background agent: `delegate_task`, never a background `Agent`."),
    );
    NodeAssert.ok(
      orchestration.includes("Every new delegate review or re-check is a new `delegate_task`"),
    );
    NodeAssert.ok(orchestration.includes("never a `cobyte_thread_send`"));
    NodeAssert.ok(!orchestration.includes("inheritedOptions"));
    NodeAssert.ok(!orchestration.includes("Prefer native"));
    // The ACP terminal fallback is ACP-only; Codex agents never need it.
    NodeAssert.ok(!orchestration.includes("acp-mcp-call"));
  });
});

describe("Codex device context", () => {
  it("adds the shared device block only when the session holds device access", () => {
    const tools = (device: boolean) =>
      buildCodexAdditionalContext({ model: "gpt-6.1-sol" }, { browser: true, device }).cobyte_tools
        ?.value ?? "";

    NodeAssert.ok(tools(true).includes(COBYTE_DEVICE_TOOL_INSTRUCTIONS));
    NodeAssert.ok(!tools(true).includes("ToolSearch"));
    NodeAssert.ok(!tools(false).includes("## CoByte devices"));
  });
});

describe("Codex coordinator context", () => {
  it("omits cobyte_coordinator when instructions are absent or blank", () => {
    const base = buildCodexAdditionalContext({ model: "gpt-6.1-sol" });
    NodeAssert.equal(base.cobyte_coordinator, undefined);
    NodeAssert.deepStrictEqual(buildCodexCoordinatorAdditionalContextEntry(undefined), {});
    NodeAssert.deepStrictEqual(buildCodexCoordinatorAdditionalContextEntry("   \n\t "), {});
  });

  it("emits cobyte_coordinator and clamps oversized CJK instructions to Codex's 4,000-byte cap", () => {
    const longInstructions = `## CoByte L0 Coordinator Mode\n${"委派给子任务执行并核对结果。".repeat(300)}`;
    const context = buildCodexAdditionalContext(
      { model: "gpt-6.1-sol" },
      { browser: true, device: false },
      longInstructions,
    );

    NodeAssert.ok(context.cobyte_coordinator !== undefined);
    NodeAssert.equal(context.cobyte_coordinator.kind, "application");
    NodeAssert.ok(context.cobyte_coordinator.value.startsWith("## CoByte L0 Coordinator Mode"));
    const bytes = Buffer.byteLength(context.cobyte_coordinator.value, "utf8");
    NodeAssert.ok(
      bytes <= CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
      `cobyte_coordinator (${bytes} bytes) exceeded ${CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES}-byte limit`,
    );
    if (context.cobyte_coordinator_02 !== undefined) {
      const part2Bytes = Buffer.byteLength(context.cobyte_coordinator_02.value, "utf8");
      NodeAssert.ok(
        part2Bytes <= CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
        `cobyte_coordinator_02 (${part2Bytes} bytes) exceeded ${CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES}-byte limit`,
      );
    }
  });

  it("splits coordinator instructions above 4,000 bytes across entries without dropping template guidance", () => {
    const body = `## CoByte Collaboration (auto)\n${"- Rule line for coordinator guidance.\n".repeat(110)}`;
    const guidance = "Template guidance:\nMUST delegate heavy work to L2/L1.";
    const combined = `${body}\n${guidance}`;
    NodeAssert.ok(
      Buffer.byteLength(combined, "utf8") > CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
      "fixture should exceed a single Codex additionalContext entry",
    );

    const entries = buildCodexCoordinatorAdditionalContextEntry(combined);
    NodeAssert.ok(entries.cobyte_coordinator !== undefined);
    NodeAssert.ok(entries.cobyte_coordinator_02 !== undefined);
    for (const [key, entry] of Object.entries(entries)) {
      NodeAssert.equal(entry.kind, "application");
      NodeAssert.ok(
        Buffer.byteLength(entry.value, "utf8") <= CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
        `${key} exceeded ${CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES}-byte cap`,
      );
    }
    const reassembled = Object.values(entries)
      .map((entry) => entry.value)
      .join("\n");
    NodeAssert.ok(reassembled.includes(guidance));
  });
});

function runtimeInstructions(runtime: Parameters<typeof buildCodexAdditionalContext>[0]) {
  return buildCodexAdditionalContext(runtime).cobyte_runtime!.value;
}
