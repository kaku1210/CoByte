import { describe, expect, it } from "vite-plus/test";
import type { ShellThreadRow } from "./model";
import {
  DEFAULT_STAGE_STRIP_MAX_ITEMS,
  EMPTY_STAGE_STRIP_STATE,
  REMOTE_STAGE_STRIP_STORAGE_KEY,
  clearAllStageStripStorage,
  decodeRemoteStageStripState,
  deriveRemoteStageStripItems,
  readHostStageStripState,
  recordStageStripSelection,
  removeHostStageStripState,
  resolveReconnectThreadId,
  toggleStageStripPin,
  writeHostStageStripState,
  type StageStripStorageLike,
} from "./stageStrip";

function createMockStorage(): {
  storage: StageStripStorageLike;
  map: Map<string, string>;
  reads: number;
  writes: number;
} {
  const map = new Map<string, string>();
  const tracker = {
    map,
    reads: 0,
    writes: 0,
    storage: {
      getItem(key: string): string | null {
        tracker.reads += 1;
        return map.get(key) ?? null;
      },
      setItem(key: string, value: string): void {
        tracker.writes += 1;
        map.set(key, value);
      },
      removeItem(key: string): void {
        map.delete(key);
      },
    },
  };
  return tracker;
}

function makeThread(overrides: Partial<ShellThreadRow> & { id: string }): ShellThreadRow {
  return {
    title: `Thread ${overrides.id}`,
    projectId: "proj-1",
    running: false,
    ...overrides,
  };
}

describe("remote stageStrip", () => {
  it("exports the canonical V1-compatible client storage key", () => {
    expect(REMOTE_STAGE_STRIP_STORAGE_KEY).toBe("cobyte:remote-stage-strip:v1");
    expect(DEFAULT_STAGE_STRIP_MAX_ITEMS).toBe(8);
  });

  it("decodes valid and corrupt payloads safely", () => {
    expect(decodeRemoteStageStripState(null)).toEqual(EMPTY_STAGE_STRIP_STATE);
    expect(decodeRemoteStageStripState("not-json{")).toEqual(EMPTY_STAGE_STRIP_STATE);
    expect(decodeRemoteStageStripState([])).toEqual(EMPTY_STAGE_STRIP_STATE);

    const decoded = decodeRemoteStageStripState(
      JSON.stringify({
        pinnedIds: ["t-1", "t-1", " ", 42, "t-2"],
        lastSelectedId: " t-2 ",
        seenCompletedAtById: { "t-1": 1700000001234.9, "t-bad": -5, "": 100, "t-nan": "x" },
      }),
    );

    expect(decoded).toEqual({
      pinnedIds: ["t-1", "t-2"],
      lastSelectedId: "t-2",
      seenCompletedAtById: { "t-1": 1700000001234 },
    });
  });

  it("toggles pins and records selection monotonically", () => {
    const pinnedOnce = toggleStageStripPin(EMPTY_STAGE_STRIP_STATE, "t-a");
    const pinnedTwice = toggleStageStripPin(pinnedOnce, "t-b");
    expect(pinnedTwice.pinnedIds).toEqual(["t-a", "t-b"]);

    const unpinned = toggleStageStripPin(pinnedTwice, "t-a");
    expect(unpinned.pinnedIds).toEqual(["t-b"]);

    const selected1 = recordStageStripSelection(unpinned, "t-b", 1_700_000_005_000);
    expect(selected1.lastSelectedId).toBe("t-b");
    expect(selected1.seenCompletedAtById).toEqual({ "t-b": 1_700_000_005_000 });

    // Older timestamps must never regress seenCompletedAtById.
    const selectedOlder = recordStageStripSelection(selected1, "t-b", 1_700_000_001_000);
    expect(selectedOlder.seenCompletedAtById).toEqual({ "t-b": 1_700_000_005_000 });

    const cleared = recordStageStripSelection(selectedOlder, null);
    expect(cleared.lastSelectedId).toBeNull();
    expect(cleared.pinnedIds).toEqual(["t-b"]);
  });

  it("enforces the Tier 0 privacy invariant (0 bytes read or written) while persisting Tier 1/2 per host", () => {
    const mock = createMockStorage();
    const stateA = recordStageStripSelection(
      toggleStageStripPin(EMPTY_STAGE_STRIP_STATE, "t-a"),
      "t-a",
      1_700_000_100_000,
    );
    const stateB = recordStageStripSelection(
      toggleStageStripPin(EMPTY_STAGE_STRIP_STATE, "t-b"),
      "t-b",
      1_700_000_200_000,
    );

    expect(writeHostStageStripState("host-a", stateA, 0, mock.storage)).toBe(false);
    expect(mock.writes).toBe(0);
    expect(mock.map.size).toBe(0);

    expect(writeHostStageStripState("host-a", stateA, 1, mock.storage)).toBe(true);
    expect(writeHostStageStripState("host-b", stateB, 2, mock.storage)).toBe(true);
    expect(mock.map.has(REMOTE_STAGE_STRIP_STORAGE_KEY)).toBe(true);

    // Tier 0 read must not touch storage even when other hosts saved state.
    const readsBeforeTier0 = mock.reads;
    expect(readHostStageStripState("host-a", 0, mock.storage)).toEqual(EMPTY_STAGE_STRIP_STATE);
    expect(mock.reads).toBe(readsBeforeTier0);

    expect(readHostStageStripState("host-a", 1, mock.storage)).toEqual(stateA);
    expect(readHostStageStripState("host-b", 2, mock.storage)).toEqual(stateB);

    removeHostStageStripState("host-a", mock.storage);
    expect(readHostStageStripState("host-a", 1, mock.storage)).toEqual(EMPTY_STAGE_STRIP_STATE);
    expect(readHostStageStripState("host-b", 2, mock.storage)).toEqual(stateB);

    removeHostStageStripState("host-b", mock.storage);
    expect(mock.map.size).toBe(0);

    writeHostStageStripState("host-a", stateA, 2, mock.storage);
    clearAllStageStripStorage(mock.storage);
    expect(mock.map.size).toBe(0);
  });

  it("filters archived and settled threads unless selected, pinned, running, or pending approval", () => {
    const threads: ShellThreadRow[] = [
      makeThread({ id: "t-archived-plain", archived: true, updatedAtMs: 9000 }),
      makeThread({ id: "t-settled-plain", settled: true, updatedAtMs: 8000 }),
      makeThread({ id: "t-settled-selected", settled: true, updatedAtMs: 1000 }),
      makeThread({ id: "t-archived-pinned", archived: true, updatedAtMs: 1000 }),
      makeThread({ id: "t-settled-running", settled: true, running: true, updatedAtMs: 1000 }),
      makeThread({ id: "t-archived-approval", archived: true, updatedAtMs: 1000 }),
      makeThread({ id: "t-active", updatedAtMs: 5000 }),
    ];

    const items = deriveRemoteStageStripItems({
      threads,
      hostApprovals: [
        { threadId: "t-archived-approval", status: "pending" },
        { threadId: "t-archived-plain", status: "approved" },
      ],
      selectedThreadId: "t-settled-selected",
      persisted: {
        pinnedIds: ["t-archived-pinned"],
        lastSelectedId: "t-settled-selected",
      },
    });

    expect(items.map((item) => item.id)).toEqual([
      "t-settled-selected",
      "t-archived-pinned",
      "t-archived-approval",
      "t-settled-running",
      "t-active",
    ]);
  });

  it("orders cockpit sessions deterministically by selection/pin, approval, running, unread, then recency", () => {
    const threads: ShellThreadRow[] = [
      makeThread({ id: "t-idle-old", updatedAtMs: 100 }),
      makeThread({ id: "t-idle-new", updatedAtMs: 900 }),
      makeThread({ id: "t-unread", updatedAtMs: 500 }),
      makeThread({ id: "t-running-old", running: true, updatedAtMs: 200 }),
      makeThread({ id: "t-running-new", running: true, updatedAtMs: 800 }),
      makeThread({ id: "t-approval", updatedAtMs: 300 }),
      makeThread({ id: "t-pin-2", updatedAtMs: 50 }),
      makeThread({ id: "t-pin-1", updatedAtMs: 10 }),
      makeThread({ id: "t-selected", updatedAtMs: 1 }),
    ];

    const items = deriveRemoteStageStripItems({
      threads,
      hostApprovals: [{ threadId: "t-approval" }],
      selectedThreadId: "t-selected",
      persisted: {
        pinnedIds: ["t-pin-1", "t-pin-2"],
        lastSelectedId: "t-selected",
        seenCompletedAtById: { "t-unread": 400 },
      },
      maxItems: 12,
    });

    expect(items.map((item) => [item.id, item.beacon])).toEqual([
      ["t-selected", "selected"],
      ["t-pin-1", "idle"],
      ["t-pin-2", "idle"],
      ["t-approval", "approval"],
      ["t-running-new", "running"],
      ["t-running-old", "running"],
      ["t-unread", "unread"],
      ["t-idle-new", "idle"],
      ["t-idle-old", "idle"],
    ]);
  });

  it("caps strip length to maxItems while always keeping selectedThreadId included", () => {
    const threads: ShellThreadRow[] = Array.from({ length: 12 }, (_, idx) =>
      makeThread({
        id: `t-${String(idx + 1).padStart(2, "0")}`,
        running: idx < 6,
        updatedAtMs: 1000 + idx,
      }),
    );

    const items = deriveRemoteStageStripItems({
      threads,
      selectedThreadId: "t-12",
      persisted: {
        pinnedIds: ["t-01", "t-02", "t-03", "t-04", "t-05", "t-06", "t-07", "t-08", "t-09"],
        lastSelectedId: "t-12",
      },
      maxItems: 8,
    });

    expect(items).toHaveLength(8);
    expect(items[0]?.id).toBe("t-12");
    expect(items[0]?.selected).toBe(true);
  });

  it("prioritizes approval and running beacons even on the currently selected session", () => {
    const threads: ShellThreadRow[] = [
      makeThread({ id: "t-run-sel", running: true, updatedAtMs: 500 }),
      makeThread({ id: "t-app-sel", running: true, updatedAtMs: 600 }),
    ];

    const runningSelected = deriveRemoteStageStripItems({
      threads,
      selectedThreadId: "t-run-sel",
      persisted: EMPTY_STAGE_STRIP_STATE,
    });
    expect(runningSelected[0]?.beacon).toBe("running");

    const approvalSelected = deriveRemoteStageStripItems({
      threads,
      hostApprovals: [{ threadId: "t-app-sel", status: "pending" }],
      selectedThreadId: "t-app-sel",
      persisted: EMPTY_STAGE_STRIP_STATE,
    });
    expect(approvalSelected[0]?.beacon).toBe("approval");
  });

  it("resolves reconnect target only for existing non-archived threads", () => {
    const threads: ShellThreadRow[] = [
      makeThread({ id: "t-live", updatedAtMs: 1000 }),
      makeThread({ id: "t-arch", archived: true, updatedAtMs: 2000 }),
    ];

    expect(resolveReconnectThreadId(threads, { pinnedIds: [], lastSelectedId: "t-live" })).toBe(
      "t-live",
    );
    expect(
      resolveReconnectThreadId(threads, { pinnedIds: [], lastSelectedId: "t-arch" }),
    ).toBeNull();
    expect(
      resolveReconnectThreadId(threads, { pinnedIds: [], lastSelectedId: "t-missing" }),
    ).toBeNull();
  });
});
