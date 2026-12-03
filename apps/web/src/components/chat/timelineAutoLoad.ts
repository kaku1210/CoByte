import type { LegendListRef } from "@legendapp/list/react";
import { useEffect, useRef, type RefObject } from "react";
import type { MessagesTimelineHistoryControls } from "./MessagesTimeline";

export const AUTO_LOAD_EARLIER_TOP_THRESHOLD_PX = 400;
const AUTO_LOAD_EARLIER_UNFILLED_MARGIN_PX = 32;
const SCROLL_END_TOLERANCE_PX = 48;

export interface AutoLoadEarlierHistoryInput {
  readonly hasMoreHistory: boolean;
  readonly loading: boolean;
  readonly hasError: boolean;
  readonly restoringThreadPosition: boolean;
  readonly settling: boolean;
  readonly findActive: boolean;
  readonly citationPositioning: boolean;
  readonly anchoredEndSpace: boolean;
  readonly rowCount: number;
  readonly scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
  readonly isAtEnd: boolean;
}

/**
 * Decides whether scrolling near the top (or an unfilled viewport after a folded long turn)
 * should transparently request the next page of earlier thread history.
 */
export function shouldAutoLoadEarlierHistory(input: AutoLoadEarlierHistoryInput): boolean {
  if (
    !input.hasMoreHistory ||
    input.loading ||
    input.hasError ||
    input.restoringThreadPosition ||
    input.settling ||
    input.findActive ||
    input.citationPositioning ||
    input.anchoredEndSpace ||
    input.rowCount === 0 ||
    input.clientHeight <= 0
  ) {
    return false;
  }
  const scrollable = input.scrollHeight > input.clientHeight + AUTO_LOAD_EARLIER_UNFILLED_MARGIN_PX;
  if (!scrollable) {
    return input.scrollTop <= AUTO_LOAD_EARLIER_TOP_THRESHOLD_PX;
  }
  return !input.isAtEnd && input.scrollTop <= AUTO_LOAD_EARLIER_TOP_THRESHOLD_PX;
}

export function useTimelineAutoLoadEarlier(input: {
  readonly listIdentityKey: string;
  readonly firstRowId: string;
  readonly rowCount: number;
  readonly listRef: RefObject<LegendListRef | null>;
  readonly viewportElement: HTMLDivElement | null;
  readonly historyControls: MessagesTimelineHistoryControls | undefined;
  readonly restoringThreadPosition: boolean;
  readonly settling: boolean;
  readonly findActive: boolean;
  readonly citationPositioning: boolean;
  readonly anchoredEndSpace: boolean;
}): void {
  const {
    listIdentityKey,
    firstRowId,
    rowCount,
    listRef,
    viewportElement,
    historyControls,
    restoringThreadPosition,
    settling,
    findActive,
    citationPositioning,
    anchoredEndSpace,
  } = input;
  const lastAutoLoadCursorKeyRef = useRef<string | null>(null);

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- subscribes to DOM scroll events on the timeline scroller to auto-load earlier turns
  useEffect(() => {
    if (!viewportElement) return;
    const scrollNode = listRef.current?.getScrollableNode() ?? null;
    if (!scrollNode || !historyControls?.hasMoreHistory) return;

    const evaluate = () => {
      const distanceToEnd =
        scrollNode.scrollHeight - scrollNode.scrollTop - scrollNode.clientHeight;
      const isAtEnd = distanceToEnd <= SCROLL_END_TOLERANCE_PX;
      if (
        !shouldAutoLoadEarlierHistory({
          hasMoreHistory: historyControls.hasMoreHistory,
          loading: historyControls.loading,
          hasError: historyControls.error !== null,
          restoringThreadPosition,
          settling,
          findActive,
          citationPositioning,
          anchoredEndSpace,
          rowCount,
          scrollTop: scrollNode.scrollTop,
          scrollHeight: scrollNode.scrollHeight,
          clientHeight: scrollNode.clientHeight,
          isAtEnd,
        })
      ) {
        return;
      }
      const cursorKey = `${listIdentityKey}:${firstRowId}:${rowCount}`;
      if (lastAutoLoadCursorKeyRef.current === cursorKey) return;
      lastAutoLoadCursorKeyRef.current = cursorKey;
      historyControls.onLoadEarlier();
    };

    const onScroll = () => evaluate();
    scrollNode.addEventListener("scroll", onScroll, { passive: true });
    const frame = requestAnimationFrame(evaluate);
    return () => {
      cancelAnimationFrame(frame);
      scrollNode.removeEventListener("scroll", onScroll);
    };
  }, [
    anchoredEndSpace,
    citationPositioning,
    findActive,
    firstRowId,
    historyControls,
    listIdentityKey,
    listRef,
    restoringThreadPosition,
    rowCount,
    settling,
    viewportElement,
  ]);
}
