import {
  MessageId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2TurnItem,
} from "@cobyte/contracts";
import { it as effectIt } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { describe, expect, it } from "vite-plus/test";

import {
  continuationSummaryDeliveryBudget,
  foldOldToolOutputs,
  formatFoldedTranscriptForSummarizer,
  renderContinuationSummary,
} from "./externalCompaction.ts";
import { fromRunner } from "./textGenerationOperations.ts";

const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const threadId = ThreadId.make("thread:ext-compact");

function userItem(run: number, ordinal: number, text: string): OrchestrationV2TurnItem {
  return {
    id: TurnItemId.make(`item:u-${run}-${ordinal}`),
    threadId,
    runId: RunId.make(`run:${run}`),
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed",
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type: "user_message",
    messageId: MessageId.make(`msg:u-${run}-${ordinal}`),
    text,
    attachments: [],
    createdBy: "user",
    creationSource: "web",
    inputIntent: "turn_start",
  };
}

function commandItem(
  run: number,
  ordinal: number,
  command: string,
  output: string,
): OrchestrationV2TurnItem {
  return {
    id: TurnItemId.make(`item:cmd-${run}-${ordinal}`),
    threadId,
    runId: RunId.make(`run:${run}`),
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed",
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type: "command_execution",
    input: command,
    output,
    exitCode: 0,
  };
}

function dynamicToolItem(
  run: number,
  ordinal: number,
  toolName: string,
  output: string,
): OrchestrationV2TurnItem {
  return {
    id: TurnItemId.make(`item:tool-${run}-${ordinal}`),
    threadId,
    runId: RunId.make(`run:${run}`),
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed",
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type: "dynamic_tool",
    toolName,
    input: { path: "apps/server/src/index.ts" },
    output,
  };
}

describe("externalCompaction folding and summary formatting", () => {
  it("keeps raw tool outputs for the latest N turns while folding older verbose outputs with recovery anchors", () => {
    const verboseOutput = Array.from(
      { length: 40 },
      (_, index) => `line-${index + 1}: ${"verbose-log-payload ".repeat(4)}`,
    ).join("\n");

    const items: OrchestrationV2TurnItem[] = [
      userItem(1, 1, "Turn 1 prompt"),
      commandItem(1, 2, "pnpm test", verboseOutput),
      dynamicToolItem(1, 3, "read_file", verboseOutput),
      userItem(2, 4, "Turn 2 prompt"),
      commandItem(2, 5, "pnpm lint", verboseOutput),
      userItem(3, 6, "Turn 3 prompt"),
      commandItem(3, 7, "pnpm typecheck", verboseOutput),
      userItem(4, 8, "Turn 4 prompt"),
      commandItem(4, 9, "git diff --stat", verboseOutput),
    ];

    const folded = foldOldToolOutputs({
      items,
      rawToolOutputRecentTurns: 2,
    });

    expect(folded.recentRunIds.has(RunId.make("run:4"))).toBe(true);
    expect(folded.recentRunIds.has(RunId.make("run:3"))).toBe(true);
    expect(folded.recentRunIds.has(RunId.make("run:2"))).toBe(false);
    expect(folded.recentRunIds.has(RunId.make("run:1"))).toBe(false);

    // Older turns (1 & 2) have their verbose tool outputs folded with recovery anchors.
    expect(folded.stats.foldedToolCount).toBe(3);
    expect(folded.stats.rawToolCount).toBe(2);
    expect(folded.stats.recentRawTurns).toBe(2);
    expect(folded.stats.foldedToolChars).toBeLessThan(folded.stats.originalToolChars);

    const turn1Cmd = folded.items[1]!;
    expect(turn1Cmd.type).toBe("command_execution");
    if (turn1Cmd.type === "command_execution") {
      expect(turn1Cmd.output).toContain("[Folded command output");
      expect(turn1Cmd.output).toContain("item=item:cmd-1-2");
      expect(turn1Cmd.output).toContain("line-1:");
      expect(turn1Cmd.output).toContain("line-40:");
    }

    const turn1Tool = folded.items[2]!;
    expect(turn1Tool.type).toBe("dynamic_tool");
    if (turn1Tool.type === "dynamic_tool") {
      expect(String(turn1Tool.output)).toContain("[Folded tool output (read_file)");
      expect(String(turn1Tool.output)).toContain("item=item:tool-1-3");
    }

    // Recent turns (3 & 4) stay raw and untouched.
    expect(folded.items[6]).toBe(items[6]);
    expect(folded.items[8]).toBe(items[8]);

    // rawToolOutputRecentTurns = 0 folds all verbose tool outputs.
    const foldAll = foldOldToolOutputs({ items, rawToolOutputRecentTurns: 0 });
    expect(foldAll.stats.foldedToolCount).toBe(5);
    expect(foldAll.stats.rawToolCount).toBe(0);
  });

  it("pins the earliest user prompt (goal and hard constraints) when middle turns overflow summarizer input budget", () => {
    const items: OrchestrationV2TurnItem[] = [
      userItem(1, 1, "HARD CONSTRAINT: NEVER touch develop branch and keep zero telemetry."),
      ...Array.from({ length: 12 }, (_, idx) =>
        userItem(idx + 2, idx + 2, `Intermediate turn ${idx + 2}: ${"x".repeat(400)}`),
      ),
      userItem(14, 14, "Latest concrete step: finish tests and verify."),
    ];

    const formatted = formatFoldedTranscriptForSummarizer({
      items,
      maxChars: 1_500,
    });

    expect(formatted.transcript).toContain("HARD CONSTRAINT: NEVER touch develop branch");
    expect(formatted.transcript).toContain("Latest concrete step: finish tests and verify.");
    expect(formatted.omittedCount).toBeGreaterThan(0);
  });

  it("renders all 4 required continuation summary sections and deterministically enforces summaryMaxTokens", () => {
    const summarizerModel = {
      instanceId: ProviderInstanceId.make("antigravity_gemini_ultra_endto1217"),
      model: "gemini-4-neon",
    };
    const rendered = renderContinuationSummary({
      threadId,
      coveredRunOrdinals: { from: 1, to: 4 },
      reason: "external_compaction",
      summarizerModel,
      summary: {
        goalAndHardConstraints: "Keep zero telemetry and never modify seam-locked files.",
        completedChangesAndFiles: "Updated packages/contracts/src/externalCompaction.ts.",
        openIssuesAndVerification: "Typecheck pending after UI updates.",
        nextConcreteSteps: "Run typecheck, unit tests, and seam check.",
      },
      summaryMaxTokens: 36_000,
    });

    expect(rendered.text).toContain("## 1. Goal & Hard Constraints");
    expect(rendered.text).toContain("## 2. Completed Changes & File Locations");
    expect(rendered.text).toContain("## 3. Open Issues & Verification State");
    expect(rendered.text).toContain("## 4. Next Concrete Steps");
    expect(rendered.truncated).toBe(false);

    // Oversized sections are trimmed deterministically while protecting Section 1 first.
    const tight = renderContinuationSummary({
      threadId,
      coveredRunOrdinals: { from: 1, to: 10 },
      reason: "external_compaction",
      summarizerModel,
      summary: {
        goalAndHardConstraints: "MUST PRESERVE: Never push to origin or merge to develop.",
        completedChangesAndFiles: `Changes:\n${"file-change-detail ".repeat(1_200)}`,
        openIssuesAndVerification: `Issues:\n${"open-issue-detail ".repeat(1_200)}`,
        nextConcreteSteps: `Next:\n${"concrete-next-step ".repeat(1_200)}`,
      },
      summaryMaxTokens: 2_000,
    });

    expect(tight.truncated).toBe(true);
    expect(tight.estimatedTokens).toBeLessThanOrEqual(2_000);
    expect(tight.text).toContain("MUST PRESERVE: Never push to origin or merge to develop.");
    expect(tight.text).toContain("## 1. Goal & Hard Constraints");
    expect(tight.text).toContain("## 4. Next Concrete Steps");
  });

  it("computes continuation summary delivery budgets above the 16k portable cap up to summaryMaxTokens", () => {
    const budget = continuationSummaryDeliveryBudget({
      summaryMaxTokens: 36_000,
      modelContextWindow: 200_000,
      nativeUsedTokens: 0,
      currentPromptTokens: 1_000,
    });
    expect(budget).toBeGreaterThan(64_000);
    expect(budget).toBeLessThanOrEqual(36_000 * 5 + 4_096);
  });

  effectIt.effect(
    "validates 4-section structured output in fromRunner.generateContinuationSummary",
    () =>
      Effect.gen(function* () {
        const selection = {
          instanceId: ProviderInstanceId.make("antigravity_gemini_ultra_endto1217"),
          model: "gemini-4-neon",
        };
        const validRunner = fromRunner("TestRunner", () =>
          Effect.succeed({
            goalAndHardConstraints: "Preserve zero-telemetry and seam boundaries.",
            completedChangesAndFiles: "Added externalCompaction.ts.",
            openIssuesAndVerification: "Tests not yet run.",
            nextConcreteSteps: "Run vitest suite.",
          } as never),
        );

        const result = yield* validRunner.generateContinuationSummary({
          cwd: "/repo",
          threadId,
          threadTitle: "External compaction thread",
          reason: "external_compaction",
          coveredRunOrdinals: { from: 1, to: 3 },
          summaryMaxTokens: 36_000,
          conversationTranscript: "User: Build feature",
          modelSelection: selection,
        });
        expect(result.goalAndHardConstraints).toContain("zero-telemetry");
        expect(result.nextConcreteSteps).toContain("vitest");

        const invalidRunner = fromRunner("TestRunner", () =>
          Effect.succeed({
            goalAndHardConstraints: "   ",
            completedChangesAndFiles: "Added file",
            openIssuesAndVerification: "None",
            nextConcreteSteps: "Run tests",
          } as never),
        );

        const invalidExit = yield* invalidRunner
          .generateContinuationSummary({
            cwd: "/repo",
            threadId,
            threadTitle: "External compaction thread",
            reason: "external_compaction",
            coveredRunOrdinals: { from: 1, to: 3 },
            summaryMaxTokens: 36_000,
            conversationTranscript: "User: Build feature",
            modelSelection: selection,
          })
          .pipe(Effect.exit);
        expect(Exit.isFailure(invalidExit)).toBe(true);
      }),
  );
});
