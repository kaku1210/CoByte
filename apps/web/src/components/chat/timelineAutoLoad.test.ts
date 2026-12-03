import { describe, expect, it } from "vite-plus/test";
import {
  AUTO_LOAD_EARLIER_TOP_THRESHOLD_PX,
  shouldAutoLoadEarlierHistory,
  type AutoLoadEarlierHistoryInput,
} from "./timelineAutoLoad";

function baseInput(
  overrides: Partial<AutoLoadEarlierHistoryInput> = {},
): AutoLoadEarlierHistoryInput {
  return {
    hasMoreHistory: true,
    loading: false,
    hasError: false,
    restoringThreadPosition: false,
    settling: false,
    findActive: false,
    citationPositioning: false,
    anchoredEndSpace: false,
    rowCount: 12,
    scrollTop: 120,
    scrollHeight: 2400,
    clientHeight: 800,
    isAtEnd: false,
    ...overrides,
  };
}

describe("shouldAutoLoadEarlierHistory", () => {
  it("triggers when scrolled near the top of a scrollable timeline", () => {
    expect(shouldAutoLoadEarlierHistory(baseInput({ scrollTop: 0 }))).toBe(true);
    expect(
      shouldAutoLoadEarlierHistory(baseInput({ scrollTop: AUTO_LOAD_EARLIER_TOP_THRESHOLD_PX })),
    ).toBe(true);
    expect(
      shouldAutoLoadEarlierHistory(
        baseInput({ scrollTop: AUTO_LOAD_EARLIER_TOP_THRESHOLD_PX + 1 }),
      ),
    ).toBe(false);
  });

  it("does not trigger while anchored at the bottom of a scrollable timeline", () => {
    expect(shouldAutoLoadEarlierHistory(baseInput({ isAtEnd: true, scrollTop: 0 }))).toBe(false);
  });

  it("triggers when folded turns leave the viewport unfilled", () => {
    expect(
      shouldAutoLoadEarlierHistory(
        baseInput({
          scrollTop: 0,
          scrollHeight: 500,
          clientHeight: 800,
          isAtEnd: true,
        }),
      ),
    ).toBe(true);
  });

  it("suppresses auto-load while loading, errored, settling, restoring, or navigating", () => {
    expect(shouldAutoLoadEarlierHistory(baseInput({ hasMoreHistory: false }))).toBe(false);
    expect(shouldAutoLoadEarlierHistory(baseInput({ loading: true }))).toBe(false);
    expect(shouldAutoLoadEarlierHistory(baseInput({ hasError: true }))).toBe(false);
    expect(shouldAutoLoadEarlierHistory(baseInput({ restoringThreadPosition: true }))).toBe(false);
    expect(shouldAutoLoadEarlierHistory(baseInput({ settling: true }))).toBe(false);
    expect(shouldAutoLoadEarlierHistory(baseInput({ findActive: true }))).toBe(false);
    expect(shouldAutoLoadEarlierHistory(baseInput({ citationPositioning: true }))).toBe(false);
    expect(shouldAutoLoadEarlierHistory(baseInput({ anchoredEndSpace: true }))).toBe(false);
    expect(shouldAutoLoadEarlierHistory(baseInput({ rowCount: 0 }))).toBe(false);
    expect(shouldAutoLoadEarlierHistory(baseInput({ clientHeight: 0 }))).toBe(false);
  });
});
