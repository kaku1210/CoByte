import { RunId } from "@cobyte/contracts";
import type { TimestampFormat } from "@cobyte/contracts/settings";
import { describe, expect, it, vi } from "vite-plus/test";

import { usageLimitRecoveryBannerItem } from "./UsageLimitRecoveryBanner";

const stoppedAt = new Date(2026, 9, 20, 12, 0);

function bannerItem(resetAt: Date, timestampFormat: TimestampFormat = "24-hour") {
  return usageLimitRecoveryBannerItem({
    runId: RunId.make("run-1"),
    errorCode: null,
    resetAt: resetAt.toISOString(),
    stoppedAt: stoppedAt.toISOString(),
    settled: false,
    requestPending: false,
    snoozedUntil: null,
    recovery: null,
    timestampFormat,
    onChange: async () => {},
  });
}

describe("usageLimitRecoveryBannerItem", () => {
  // The day-period marker follows the host locale ("5:30 PM", "下午5:30"); the hour cycle is ours.
  it.each([
    ["12-hour", /^Resets \D*5:30\D*$/],
    ["24-hour", /^Resets 17:30$/],
  ] as const)("formats a same-day reset with the %s setting", (timestampFormat, expected) => {
    using _now = vi.spyOn(Date, "now").mockReturnValue(stoppedAt.getTime());
    expect(bannerItem(new Date(2026, 9, 20, 17, 30), timestampFormat).description).toMatch(
      expected,
    );
  });

  it("names the day when the reset is tomorrow", () => {
    using _now = vi.spyOn(Date, "now").mockReturnValue(stoppedAt.getTime());
    expect(bannerItem(new Date(2026, 9, 21, 17, 30)).description).toBe("Resets tomorrow at 17:30");
  });

  it("uses past-tense copy after the reset time has passed", () => {
    const resetAt = new Date(2026, 9, 20, 15, 0);
    {
      using _before = vi
        .spyOn(Date, "now")
        .mockReturnValue(new Date(2026, 9, 20, 14, 57).getTime());
      expect(bannerItem(resetAt).description).toBe("Resets 15:00");
    }
    {
      using _after = vi.spyOn(Date, "now").mockReturnValue(new Date(2026, 9, 20, 15, 14).getTime());
      expect(bannerItem(resetAt).description).toBe("Reset 15:00");
    }
  });

  it("keeps Resumes copy until a later snooze wake time, then falls back to Reset", () => {
    const resetAt = new Date(2026, 9, 20, 15, 0);
    const snoozedUntil = new Date(2026, 9, 20, 16, 0);
    const runId = RunId.make("run-1");
    const makeScheduled = () =>
      usageLimitRecoveryBannerItem({
        runId,
        errorCode: null,
        resetAt: resetAt.toISOString(),
        stoppedAt: stoppedAt.toISOString(),
        settled: false,
        requestPending: false,
        snoozedUntil: snoozedUntil.toISOString(),
        recovery: {
          runId,
          resetAt: resetAt.toISOString(),
          autoResume: true,
        },
        timestampFormat: "24-hour",
        onChange: async () => {},
      });
    {
      using _between = vi
        .spyOn(Date, "now")
        .mockReturnValue(new Date(2026, 9, 20, 15, 14).getTime());
      expect(makeScheduled().description).toBe("Resumes 16:00");
    }
    {
      using _afterSnooze = vi
        .spyOn(Date, "now")
        .mockReturnValue(new Date(2026, 9, 20, 16, 5).getTime());
      expect(makeScheduled().description).toBe("Reset 15:00");
    }
  });

  it("includes a 1-click L0 fallback switch action when collaboration fallback is configured", () => {
    const onSwitchToFallback = vi.fn();
    const item = usageLimitRecoveryBannerItem({
      runId: RunId.make("run-1"),
      errorCode: null,
      resetAt: null,
      stoppedAt: stoppedAt.toISOString(),
      settled: false,
      requestPending: false,
      snoozedUntil: null,
      recovery: null,
      timestampFormat: "24-hour",
      onChange: async () => {},
      coordinatorFallbackAction: {
        modelLabel: "Gemini 4 Neon",
        onSwitchToFallback,
      },
    });
    expect(item.actions).not.toBeNull();
  });

  it("preserves HTTP 402 insufficient balance detail without awkward reset-time copy and keeps L0 fallback action", () => {
    const onSwitchToFallback = vi.fn();
    const balanceMessage =
      "API Error: 402 Insufficient balance ($0.0169 available). Redeem a coupon at https://fableaiapi.com/dashboard/balance";
    const item = usageLimitRecoveryBannerItem({
      runId: RunId.make("run-402"),
      errorCode: "api_error_402",
      errorMessage: balanceMessage,
      resetAt: null,
      stoppedAt: stoppedAt.toISOString(),
      settled: false,
      requestPending: false,
      snoozedUntil: null,
      recovery: null,
      timestampFormat: "24-hour",
      onChange: async () => {},
      coordinatorFallbackAction: {
        modelLabel: "Gemini 4 Neon",
        onSwitchToFallback,
      },
    });
    expect(item.title).toBe("Usage limit reached");
    expect(item.description).toBe(balanceMessage);
    expect(item.actions).not.toBeNull();

    const withoutMessage = usageLimitRecoveryBannerItem({
      runId: RunId.make("run-billing"),
      errorCode: "billing_error",
      errorMessage: null,
      resetAt: null,
      stoppedAt: stoppedAt.toISOString(),
      settled: false,
      requestPending: false,
      snoozedUntil: null,
      recovery: null,
      timestampFormat: "24-hour",
      onChange: async () => {},
    });
    expect(withoutMessage.description).toBe("No extra credits available");
  });
});
