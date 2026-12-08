import { describe, expect, it } from "vite-plus/test";

import {
  formatSubagentReviewVerdictSummary,
  subagentCardDetail,
  subagentDetailPreview,
} from "./subagentDisplay.js";

describe("subagentDetailPreview", () => {
  it("prefers progress for live work and results for settled work", () => {
    const details = { progress: "Reading files", result: "Found two\n  problems" };
    expect(subagentDetailPreview({ ...details, status: "running" })).toBe("Reading files");
    expect(subagentDetailPreview({ ...details, status: "completed" })).toBe("Found two problems");
    expect(
      subagentDetailPreview({ status: "failed", progress: "Last progress", result: " " }),
    ).toBe("Last progress");
    expect(subagentDetailPreview({ status: "pending" })).toBeNull();
  });
});

it.each([279, 280, 281])("preserves the preview boundary at %i characters", (length) => {
  const result = "x".repeat(length);
  expect(subagentDetailPreview({ status: "completed", result })).toBe(
    length > 280 ? "x".repeat(280) + "…" : result,
  );
});

it("normalizes Unicode whitespace and ignores a large hidden suffix", () => {
  const progress = " \u00a0Reading\tfiles\n" + "x".repeat(1_000_000);
  expect(subagentDetailPreview({ status: "running", progress })).toBe(
    "Reading files " + "x".repeat(266) + "…",
  );
  expect(
    subagentDetailPreview({ status: "completed", result: "x".repeat(280) + " \n\u2028" }),
  ).toBe("x".repeat(280));
  expect(subagentDetailPreview({ status: "completed", result: "x".repeat(279) + " \n y" })).toBe(
    "x".repeat(279) + "…",
  );
  expect(
    subagentDetailPreview({ status: "running", progress: "\uFEFF\u2029", result: " Done " }),
  ).toBe("Done");
  expect(subagentDetailPreview({ status: "failed", result: "x".repeat(279) + "😀" })).toBe(
    "x".repeat(279) + "…",
  );
});

describe("subagentCardDetail", () => {
  it.each([
    ["![screenshot](screenshots/shot.png) Verified", "screenshot Verified"],
    ["[docs](https://en.wikipedia.org/wiki/T3_(protocol))", "docs"],
    ["[report](outputs/report%20(final).md)", "report"],
    ["[report](outputs/report\\(final.md)", "report"],
  ])("strips image and link markup from %s", (detail, expected) => {
    expect(subagentCardDetail(detail)).toBe(expected);
  });

  it("formats standalone AI review verdict JSON into concise subtitles and hover previews", () => {
    const passJson = JSON.stringify({
      review_id: "rev_1",
      verdict: "pass",
      summary: "All acceptance criteria verified.",
      findings: [],
    });
    expect(formatSubagentReviewVerdictSummary(passJson)).toBe(
      "Pass: All acceptance criteria verified.",
    );
    expect(subagentCardDetail(passJson)).toBe("Pass: All acceptance criteria verified.");
    expect(subagentDetailPreview({ status: "completed", result: passJson })).toBe(
      "Pass: All acceptance criteria verified.",
    );

    const changesRequiredFenced = [
      "```json",
      JSON.stringify({
        review_id: "rev_2",
        verdict: "changes_required",
        summary: "Fix listener leak and missing guard.",
        findings: [
          { severity: "major", evidence: "Missing guard." },
          { severity: "blocking", evidence: "Listener leaks on unmount." },
          { severity: "major", evidence: "Stale fallback branch." },
          { severity: "info", evidence: "Consider renaming helper." },
        ],
      }),
      "```",
    ].join("\n");
    expect(subagentCardDetail(changesRequiredFenced)).toBe(
      "Changes required (1 blocking, 2 major, 1 info): Fix listener leak and missing guard.",
    );
    expect(subagentDetailPreview({ status: "completed", result: changesRequiredFenced })).toBe(
      "Changes required (1 blocking, 2 major, 1 info): Fix listener leak and missing guard.",
    );

    const needsEvidenceJson = JSON.stringify({
      verdict: "needs_evidence",
      summary: "Need browser test output for dark mode.",
      missing_or_unverified: ["Dark mode screenshot"],
    });
    expect(subagentCardDetail(needsEvidenceJson)).toBe(
      "Needs evidence: Need browser test output for dark mode.",
    );

    // Partial streaming JSON or non-review text falls back without throwing.
    const partialJson = '{"review_id":"rev_3","verdict":"pass","summary":"In progress';
    expect(formatSubagentReviewVerdictSummary(partialJson)).toBeNull();
    expect(subagentCardDetail(partialJson)).toBe(partialJson);
    expect(subagentDetailPreview({ status: "running", progress: partialJson })).toBe(partialJson);

    // Non-string verdict values and generic business JSON never throw and fall back to raw text.
    const nonStringVerdictPayloads = [
      '{"verdict":{"toString":null},"summary":"Invalid","findings":[]}',
      '{"verdict":["pass"],"summary":"Invalid array","findings":[]}',
      '{"verdict":123,"summary":"Invalid number","findings":[]}',
      '{"verdict":"pass","summary":"Backup integrity check passed.","backup_id":"bk1"}',
    ];
    for (const raw of nonStringVerdictPayloads) {
      expect(formatSubagentReviewVerdictSummary(raw)).toBeNull();
      expect(subagentCardDetail(raw)).toBe(raw);
      expect(subagentDetailPreview({ status: "completed", result: raw })).toBe(raw);
    }
  });

  it("localizes verdict and non-zero severity counts via the provided resolver while omitting zero counts", () => {
    const makeResolver =
      (catalog: Record<string, string>) =>
      (template: string, variables?: Record<string, unknown>) => {
        const localized = catalog[template] ?? template;
        return localized.replace(/\{(\w+)\}/g, (_, key: string) => String(variables?.[key] ?? ""));
      };

    const zhResolve = makeResolver({
      "Changes required": "需要修改",
      "{count} blocking": "{count} 项阻塞",
      "{count} major": "{count} 项主要",
      "{count} minor": "{count} 项次要",
      "{count} info": "{count} 项提示",
    });
    const jaResolve = makeResolver({
      "Changes required": "修正が必要",
      "{count} blocking": "{count} 件のブロッカー",
      "{count} major": "{count} 件の重要",
      "{count} minor": "{count} 件の軽微",
      "{count} info": "{count} 件の情報",
    });

    const payload = JSON.stringify({
      review_id: "rev_i18n",
      verdict: "changes_required",
      summary: "Fix null guard before merge.",
      findings: [
        { severity: "blocking", evidence: "Null deref." },
        { severity: "major", evidence: "Missing check." },
        { severity: "major", evidence: "Stale fallback." },
      ],
    });

    expect(subagentCardDetail(payload, zhResolve as never)).toBe(
      "需要修改 (1 项阻塞, 2 项主要): Fix null guard before merge.",
    );
    expect(
      subagentDetailPreview({ status: "completed", result: payload }, zhResolve as never),
    ).toBe("需要修改 (1 项阻塞, 2 项主要): Fix null guard before merge.");

    expect(subagentCardDetail(payload, jaResolve as never)).toBe(
      "修正が必要 (1 件のブロッカー, 2 件の重要): Fix null guard before merge.",
    );
    expect(
      subagentDetailPreview({ status: "completed", result: payload }, jaResolve as never),
    ).toBe("修正が必要 (1 件のブロッカー, 2 件の重要): Fix null guard before merge.");
  });
});
