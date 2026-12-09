import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2TurnItem,
} from "@cobyte/contracts";
import { parseStandaloneStructuredReviewVerdict } from "@cobyte/shared/aiReview";
import { type LegendListRef } from "@legendapp/list/react";
import * as DateTime from "effect/DateTime";
import { GTProvider } from "gt-react";
import { type ComponentProps, createRef } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import ko from "~/i18n/translations/ko.json";

import { render } from "../../../test/render";
import { AiReviewVerdictReportCard } from "./AiReviewVerdictReportCard";
import { MessagesTimeline } from "./MessagesTimeline";
import { V2LifecycleRow } from "./V2LifecycleRow";

const ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const CREATED_AT = "2026-12-08T10:00:00.000Z";

function timelineBaseProps() {
  return {
    isWorking: false,
    listRef: createRef<LegendListRef | null>(),
    latestRun: null,
    turnDiffSummaries: [],
    runs: [],
    routeThreadKey: `environment-local:thread-${Math.random().toString(36).slice(2)}`,
    onOpenThread: () => {},
    onForkFromRun: async () => {},
    supportsConversationRollback: false,
    onRevertToTurnCount: () => {},
    isRevertingCheckpoint: false,
    onImageExpand: () => {},
    activeThreadEnvironmentId: ENVIRONMENT_ID,
    markdownCwd: undefined,
    resolvedTheme: "light" as const,
    timestampFormat: "24-hour" as const,
    workspaceRoot: undefined,
    anchorMessageId: null,
    onAnchorReady: () => {},
    onAnchorSizeChanged: () => {},
    contentInsetEndAdjustment: 0,
    emptyPlaceholderInset: 0,
    liveFollowEnabled: true,
    onIsAtEndChange: () => {},
  };
}

describe("AiReviewVerdictReportCard", () => {
  it("renders pass state compactly with 0 findings and no findings or missing-evidence sections", async () => {
    const raw = JSON.stringify({
      review_id: "rev_pass_1",
      attempt_id: "att_1",
      stage: "design",
      method: "single-pass",
      artifact: "openspec/changes/review-card/design.md",
      content_fingerprint: "sha256:pass123",
      verdict: "pass",
      summary: "All design constraints and accessibility checks are satisfied.",
      covered_criteria: ["Zero restyle violations", "Exact palette tokens"],
      findings: [],
      missing_or_unverified: [],
      inspected_dependencies: [],
    });
    const parsed = parseStandaloneStructuredReviewVerdict(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    await using screen = await render(
      <AiReviewVerdictReportCard verdict={parsed.parsed} rawJsonText={parsed.rawJson} />,
    );

    await expect.element(screen.getByTestId("ai-review-verdict-card")).toBeVisible();
    await expect.element(screen.getByTestId("ai-review-verdict-status")).toHaveTextContent("Pass");
    await expect.element(screen.getByText("design · single-pass")).toBeVisible();
    await expect.element(screen.getByText("openspec/changes/review-card/design.md")).toBeVisible();
    await expect.element(screen.getByText("0")).toBeVisible();
    await expect.element(screen.getByText("findings")).toBeVisible();
    await expect
      .element(screen.getByText("All design constraints and accessibility checks are satisfied."))
      .toBeVisible();
    await expect.element(screen.getByTestId("ai-review-verdict-findings")).not.toBeInTheDocument();
    await expect
      .element(screen.getByTestId("ai-review-verdict-missing-evidence"))
      .not.toBeInTheDocument();
  });

  it("renders changes_required findings, severity pills, and expands covered criteria and technical details", async () => {
    const raw = JSON.stringify({
      review_id: "rev_chg_2",
      attempt_id: "att_9",
      stage: "delivery",
      method: "deep",
      artifact: "apps/web/src/components/ChatMarkdown.tsx",
      content_fingerprint: "sha256:deadbeef",
      verdict: "changes_required",
      summary: "Two issues found in inline-code thread link recovery.",
      covered_criteria: ["Fenced blocks stay code", "Island renderer matches inline code"],
      findings: [
        {
          severity: "major",
          affected_criterion: "Island renderer parity",
          evidence: "case 'code' skipped inline-code thread links.",
          effect: "Chips never hydrated inside static HTML.",
          corrective_action: "Add parseInlineCodeThreadLink check in markdownIslandOptions.",
          verification_criterion: "Browser test asserts clickable chip.",
        },
        {
          severity: "blocking",
          affected_criterion: "No prose leakage",
          evidence: "Unanchored fence regex matched prose plus JSON.",
          effect: "Ordinary replies turned into review cards.",
          corrective_action: "Anchor standalone fence regex.",
          verification_criterion: "Unit test rejects prose-wrapped JSON.",
        },
      ],
      missing_or_unverified: [],
      inspected_dependencies: [
        { reference: "packages/shared/src/threadLinks.ts", observed_version: "sha256:aaa111" },
      ],
    });
    const parsed = parseStandaloneStructuredReviewVerdict(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    await using screen = await render(
      <AiReviewVerdictReportCard verdict={parsed.parsed} rawJsonText={parsed.rawJson} />,
    );

    await expect
      .element(screen.getByTestId("ai-review-verdict-status"))
      .toHaveTextContent("Changes required");
    await expect.element(screen.getByText("delivery · deep")).toBeVisible();
    await expect.element(screen.getByTestId("ai-review-verdict-findings")).toBeVisible();
    await expect
      .element(screen.getByText("ISLAND RENDERER PARITY", { exact: false }))
      .toBeVisible();
    await expect
      .element(screen.getByText("Chips never hydrated inside static HTML."))
      .toBeVisible();
    await expect
      .element(screen.getByText("Add parseInlineCodeThreadLink check in markdownIslandOptions."))
      .toBeVisible();
    await expect.element(screen.getByText("Browser test asserts clickable chip.")).toBeVisible();

    await screen.getByRole("button", { name: /Covered criteria/ }).click();
    await expect.element(screen.getByText("Fenced blocks stay code")).toBeVisible();
    await expect.element(screen.getByText("Island renderer matches inline code")).toBeVisible();

    await screen.getByRole("button", { name: /Technical details/ }).click();
    await expect
      .element(screen.getByText("packages/shared/src/threadLinks.ts · sha256:aaa111"))
      .toBeVisible();
    await expect
      .element(screen.getByText("review rev_chg_2 · attempt att_9 · fp sha256:deadbeef"))
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Copy raw JSON" })).toBeVisible();
  });

  it("renders needs_evidence callout with bulleted missing items", async () => {
    const raw = JSON.stringify({
      review_id: "rev_ev_3",
      verdict: "needs_evidence",
      summary: "Cannot confirm mobile layout without viewport evidence.",
      findings: [],
      missing_or_unverified: ["Dark mode mobile screenshot", "i18n check output"],
    });
    const parsed = parseStandaloneStructuredReviewVerdict(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    await using screen = await render(
      <AiReviewVerdictReportCard verdict={parsed.parsed} rawJsonText={parsed.rawJson} />,
    );

    await expect
      .element(screen.getByTestId("ai-review-verdict-status"))
      .toHaveTextContent("Needs evidence");
    await expect.element(screen.getByTestId("ai-review-verdict-missing-evidence")).toBeVisible();
    await expect.element(screen.getByText("Dark mode mobile screenshot")).toBeVisible();
    await expect.element(screen.getByText("i18n check output")).toBeVisible();
  });
});

describe("MessagesTimeline AI review integration", () => {
  it("falls back safely during partial streaming JSON and upgrades to AiReviewVerdictReportCard once complete", async () => {
    const props = timelineBaseProps();
    const partialText = '{"review_id":"rev_stream","verdict":"pass","summary":"Still streaming';
    const completeText = JSON.stringify({
      review_id: "rev_stream",
      stage: "delivery",
      method: "single-pass",
      verdict: "pass",
      summary: "Streaming completed cleanly.",
      findings: [],
    });

    const entryFor = (text: string, streaming: boolean) => ({
      id: "assistant-1",
      kind: "message" as const,
      createdAt: CREATED_AT,
      message: {
        id: MessageId.make("assistant-1"),
        role: "assistant" as const,
        text,
        runId: null,
        createdAt: CREATED_AT,
        updatedAt: CREATED_AT,
        streaming,
      },
    });

    await using screen = await render(
      <MessagesTimeline {...props} timelineEntries={[entryFor(partialText, true)]} />,
    );

    await expect.element(screen.getByTestId("ai-review-verdict-card")).not.toBeInTheDocument();
    await expect.element(screen.getByText(partialText)).toBeVisible();

    await screen.rerender(
      <MessagesTimeline {...props} timelineEntries={[entryFor(completeText, false)]} />,
    );

    await expect.element(screen.getByTestId("ai-review-verdict-card")).toBeVisible();
    await expect.element(screen.getByText("Streaming completed cleanly.")).toBeVisible();
  });

  it("keeps generic status JSON, non-string verdict payloads, and invalid fences on ChatMarkdown", async () => {
    const props = timelineBaseProps();
    const cases = [
      '{"verdict":{"toString":null},"summary":"Invalid verdict field type","findings":[]}',
      '{"verdict":["pass"],"summary":"Array verdict","findings":[]}',
      '{"verdict":123,"summary":"Numeric verdict","findings":[]}',
      '{"verdict":"pass","summary":"Backup integrity check passed.","backup_id":"bk1"}',
      '```json {"verdict":"pass","summary":"Single-line fence","findings":[]} ```',
      '```json\n{"verdict":"pass","summary":"Same-line close","findings":[]}```',
      '```json\n{"verdict":"pass","summary":"Missing close","findings":[]}',
      '```json\n{"verdict":"pass","summary":"Trailing prose","findings":[]}\n```\nExtra note.',
    ];

    const entries = cases.map((text, index) => ({
      id: `assistant-fallback-${index}`,
      kind: "message" as const,
      createdAt: CREATED_AT,
      message: {
        id: MessageId.make(`assistant-fallback-${index}`),
        role: "assistant" as const,
        text,
        runId: null,
        createdAt: CREATED_AT,
        updatedAt: CREATED_AT,
        streaming: false,
      },
    }));

    await using screen = await render(<MessagesTimeline {...props} timelineEntries={entries} />);

    await expect.element(screen.getByTestId("ai-review-verdict-card")).not.toBeInTheDocument();
    await expect
      .element(screen.getByText("Backup integrity check passed.", { exact: false }))
      .toBeVisible();
    await expect
      .element(screen.getByText("Invalid verdict field type", { exact: false }))
      .toBeVisible();
  });

  it("formats standalone AI review JSON as a concise subtitle on V2LifecycleRow subagent cards", async () => {
    const verdictJson = JSON.stringify({
      review_id: "rev_sub_1",
      verdict: "changes_required",
      summary: "Address missing null guard before merge.",
      findings: [{ severity: "blocking", evidence: "Null dereference on empty state." }],
    });
    const timestamp = DateTime.makeUnsafe(CREATED_AT);
    const subagentItem: Extract<OrchestrationV2TurnItem, { type: "subagent" }> = {
      id: TurnItemId.make("turn-item-subagent-1"),
      threadId: ThreadId.make("thread-main"),
      runId: RunId.make("run-1"),
      nodeId: NodeId.make("node-1"),
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      type: "subagent",
      status: "completed",
      title: "Delivery Reviewer",
      startedAt: timestamp,
      completedAt: timestamp,
      updatedAt: timestamp,
      subagentId: NodeId.make("subagent-node-1"),
      origin: "app_owned",
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      childThreadId: ThreadId.make("child-thread-1"),
      prompt: "Review the diff.",
      result: verdictJson,
    };

    await using screen = await render(
      <V2LifecycleRow
        item={subagentItem}
        environmentId={ENVIRONMENT_ID}
        runs={[]}
        onOpenThread={() => {}}
      />,
    );

    await vi.waitFor(() => {
      expect(screen.container.textContent).toContain("Delivery Reviewer");
      expect(screen.container.textContent).toContain(
        "Changes required (1 blocking): Address missing null guard before merge.",
      );
      expect(screen.container.textContent).not.toContain('"review_id"');
    });
  });

  it("formats non-zero severity counts using locale templates (e.g. Korean 차단 1건) and omits zero-count severities", async () => {
    const raw = JSON.stringify({
      review_id: "rev_ko_1",
      verdict: "changes_required",
      summary: "One blocking issue found.",
      findings: [
        {
          severity: "blocking",
          evidence: "Missing authentication check.",
        },
      ],
    });
    const parsed = parseStandaloneStructuredReviewVerdict(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const translations = { ko } as unknown as ComponentProps<typeof GTProvider>["translations"];
    await using screen = await render(
      <GTProvider locale="ko" translations={translations}>
        <AiReviewVerdictReportCard verdict={parsed.parsed} rawJsonText={parsed.rawJson} />
      </GTProvider>,
    );

    const countsEl = screen.getByTestId("ai-review-verdict-counts");
    await expect.element(countsEl).toHaveTextContent("차단 1건");
    expect(
      screen.container.querySelector('[data-testid="ai-review-verdict-counts"]')?.textContent,
    ).toBe("차단 1건");
  });
});
