import type { ShellThreadRow, Tier } from "./model";

export const REMOTE_STAGE_STRIP_STORAGE_KEY = "cobyte:remote-stage-strip:v1";
export const DEFAULT_STAGE_STRIP_MAX_ITEMS = 8;

const MAX_PINNED_IDS = 32;
const MAX_SEEN_ENTRIES = 128;

export type StageStripBeaconStatus = "approval" | "running" | "selected" | "unread" | "idle";

export interface RemoteStageStripPersistedState {
  readonly pinnedIds: readonly string[];
  readonly lastSelectedId: string | null;
  readonly seenCompletedAtById?: Readonly<Record<string, number>> | undefined;
}

export type RemoteStageStripStore = Readonly<Record<string, RemoteStageStripPersistedState>>;

export interface StageStripApprovalSignal {
  readonly threadId?: string | null | undefined;
  readonly status?: string | undefined;
}

export interface StageStripStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface DeriveRemoteStageStripInput {
  readonly threads: readonly ShellThreadRow[];
  readonly hostApprovals?: readonly StageStripApprovalSignal[] | undefined;
  readonly pendingApprovalThreadIds?: ReadonlySet<string> | readonly string[] | undefined;
  readonly selectedThreadId: string | null;
  readonly persisted: RemoteStageStripPersistedState;
  readonly maxItems?: number | undefined;
}

export interface RemoteStageStripItem {
  readonly id: string;
  readonly title: string;
  readonly projectId: string;
  readonly running: boolean;
  readonly selected: boolean;
  readonly pinned: boolean;
  readonly pendingApproval: boolean;
  readonly unread: boolean;
  readonly beacon: StageStripBeaconStatus;
  readonly updatedAtMs: number;
  readonly isChild: boolean;
  readonly sideChat: boolean;
}

export const EMPTY_STAGE_STRIP_STATE: RemoteStageStripPersistedState = Object.freeze({
  pinnedIds: Object.freeze([]),
  lastSelectedId: null,
  seenCompletedAtById: Object.freeze({}),
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function defaultBrowserStorage(): StageStripStorageLike | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

function normalizeThreadId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function sanitizeSeenMap(raw: unknown): Record<string, number> {
  if (!isRecord(raw)) return {};
  const entries: [string, number][] = [];
  for (const [key, value] of Object.entries(raw)) {
    const id = normalizeThreadId(key);
    if (!id || typeof value !== "number" || !Number.isFinite(value) || value <= 0) continue;
    entries.push([id, Math.floor(value)]);
  }
  if (entries.length > MAX_SEEN_ENTRIES) {
    entries.sort((a, b) => b[1] - a[1]);
    entries.length = MAX_SEEN_ENTRIES;
  }
  const out: Record<string, number> = {};
  for (const [id, ts] of entries) out[id] = ts;
  return out;
}

export function decodeRemoteStageStripState(raw: unknown): RemoteStageStripPersistedState {
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return EMPTY_STAGE_STRIP_STATE;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return EMPTY_STAGE_STRIP_STATE;
    }
  }
  if (!isRecord(parsed)) return EMPTY_STAGE_STRIP_STATE;

  const pinnedIds: string[] = [];
  const seenPinned = new Set<string>();
  if (Array.isArray(parsed.pinnedIds)) {
    for (const item of parsed.pinnedIds) {
      const id = normalizeThreadId(item);
      if (!id || seenPinned.has(id)) continue;
      seenPinned.add(id);
      pinnedIds.push(id);
      if (pinnedIds.length >= MAX_PINNED_IDS) break;
    }
  }

  const lastSelectedId = normalizeThreadId(parsed.lastSelectedId);
  const seenCompletedAtById = sanitizeSeenMap(parsed.seenCompletedAtById);

  return {
    pinnedIds,
    lastSelectedId,
    seenCompletedAtById,
  };
}

export function decodeRemoteStageStripStore(raw: unknown): RemoteStageStripStore {
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return {};
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return {};
    }
  }
  if (!isRecord(parsed)) return {};
  const source = isRecord(parsed.hosts) ? parsed.hosts : parsed;
  const out: Record<string, RemoteStageStripPersistedState> = {};
  for (const [hostKey, hostValue] of Object.entries(source)) {
    const hostId = normalizeThreadId(hostKey);
    if (!hostId || !isRecord(hostValue)) continue;
    out[hostId] = decodeRemoteStageStripState(hostValue);
  }
  return out;
}

export function readHostStageStripState(
  hostId: string,
  tier: Tier,
  storage: StageStripStorageLike | null = defaultBrowserStorage(),
): RemoteStageStripPersistedState {
  // Privacy invariant: Tier 0 private tabs never read or write persistent browser storage.
  if (tier === 0 || !hostId.trim() || !storage) return EMPTY_STAGE_STRIP_STATE;
  try {
    const raw = storage.getItem(REMOTE_STAGE_STRIP_STORAGE_KEY);
    if (!raw) return EMPTY_STAGE_STRIP_STATE;
    const store = decodeRemoteStageStripStore(raw);
    return store[hostId] ?? EMPTY_STAGE_STRIP_STATE;
  } catch {
    return EMPTY_STAGE_STRIP_STATE;
  }
}

export function writeHostStageStripState(
  hostId: string,
  state: RemoteStageStripPersistedState,
  tier: Tier,
  storage: StageStripStorageLike | null = defaultBrowserStorage(),
): boolean {
  // Privacy invariant: Tier 0 private tabs keep Stage-Strip state strictly in memory (0 bytes stored).
  if (tier === 0 || !hostId.trim() || !storage) return false;
  try {
    const existing = decodeRemoteStageStripStore(storage.getItem(REMOTE_STAGE_STRIP_STORAGE_KEY));
    const next: Record<string, RemoteStageStripPersistedState> = {
      ...existing,
      [hostId]: decodeRemoteStageStripState(state),
    };
    storage.setItem(REMOTE_STAGE_STRIP_STORAGE_KEY, JSON.stringify(next));
    return true;
  } catch {
    return false;
  }
}

export function removeHostStageStripState(
  hostId: string,
  storage: StageStripStorageLike | null = defaultBrowserStorage(),
): void {
  if (!hostId.trim() || !storage) return;
  try {
    const raw = storage.getItem(REMOTE_STAGE_STRIP_STORAGE_KEY);
    if (!raw) return;
    const existing = decodeRemoteStageStripStore(raw);
    if (!(hostId in existing)) return;
    const next: Record<string, RemoteStageStripPersistedState> = {};
    for (const [key, value] of Object.entries(existing)) {
      if (key !== hostId) next[key] = value;
    }
    if (Object.keys(next).length === 0) {
      storage.removeItem(REMOTE_STAGE_STRIP_STORAGE_KEY);
    } else {
      storage.setItem(REMOTE_STAGE_STRIP_STORAGE_KEY, JSON.stringify(next));
    }
  } catch {
    // Ignore storage quota or private-mode security errors.
  }
}

export function clearAllStageStripStorage(
  storage: StageStripStorageLike | null = defaultBrowserStorage(),
): void {
  if (!storage) return;
  try {
    storage.removeItem(REMOTE_STAGE_STRIP_STORAGE_KEY);
  } catch {
    // Ignore storage errors during reset.
  }
}

export function toggleStageStripPin(
  state: RemoteStageStripPersistedState,
  threadId: string,
): RemoteStageStripPersistedState {
  const id = normalizeThreadId(threadId);
  if (!id) return state;
  const exists = state.pinnedIds.includes(id);
  const pinnedIds = exists
    ? state.pinnedIds.filter((item) => item !== id)
    : [...state.pinnedIds, id].slice(-MAX_PINNED_IDS);
  return {
    ...state,
    pinnedIds,
  };
}

export function recordStageStripSelection(
  state: RemoteStageStripPersistedState,
  threadId: string | null,
  updatedAtMs?: number,
): RemoteStageStripPersistedState {
  const id = normalizeThreadId(threadId);
  if (!id) {
    return {
      ...state,
      lastSelectedId: null,
    };
  }
  const prevSeen = state.seenCompletedAtById ?? {};
  let nextSeen = prevSeen;
  if (typeof updatedAtMs === "number" && Number.isFinite(updatedAtMs) && updatedAtMs > 0) {
    const normalizedTs = Math.floor(updatedAtMs);
    const currentSeen = prevSeen[id] ?? 0;
    if (normalizedTs > currentSeen) {
      nextSeen = sanitizeSeenMap({ ...prevSeen, [id]: normalizedTs });
    }
  }
  return {
    ...state,
    lastSelectedId: id,
    seenCompletedAtById: nextSeen,
  };
}

export function resolveReconnectThreadId(
  threads: readonly ShellThreadRow[],
  persisted: RemoteStageStripPersistedState,
): string | null {
  const targetId = persisted.lastSelectedId;
  if (!targetId) return null;
  const match = threads.find((thread) => thread.id === targetId);
  if (!match || match.archived) return null;
  return match.id;
}

function collectApprovalThreadIds(
  hostApprovals: readonly StageStripApprovalSignal[] | undefined,
  extraIds: ReadonlySet<string> | readonly string[] | undefined,
): Set<string> {
  const result = new Set<string>();
  if (hostApprovals) {
    for (const item of hostApprovals) {
      if (item.status !== undefined && item.status !== "pending") continue;
      const id = normalizeThreadId(item.threadId);
      if (id) result.add(id);
    }
  }
  if (extraIds) {
    for (const rawId of extraIds) {
      const id = normalizeThreadId(rawId);
      if (id) result.add(id);
    }
  }
  return result;
}

function deriveBeacon(input: {
  pendingApproval: boolean;
  running: boolean;
  selected: boolean;
  unread: boolean;
}): StageStripBeaconStatus {
  if (input.pendingApproval) return "approval";
  if (input.running) return "running";
  if (input.selected) return "selected";
  if (input.unread) return "unread";
  return "idle";
}

interface RankedStageStripCandidate {
  readonly item: RemoteStageStripItem;
  readonly tier: number;
  readonly pinIndex: number;
}

export function deriveRemoteStageStripItems(
  input: DeriveRemoteStageStripInput,
): readonly RemoteStageStripItem[] {
  const maxItems = Math.max(1, Math.floor(input.maxItems ?? DEFAULT_STAGE_STRIP_MAX_ITEMS));
  const selectedId = normalizeThreadId(input.selectedThreadId);
  const pinnedOrder = new Map<string, number>();
  input.persisted.pinnedIds.forEach((id, index) => {
    const normalized = normalizeThreadId(id);
    if (normalized && !pinnedOrder.has(normalized)) pinnedOrder.set(normalized, index);
  });
  const approvalIds = collectApprovalThreadIds(input.hostApprovals, input.pendingApprovalThreadIds);
  const seenCompletedAtById = input.persisted.seenCompletedAtById ?? {};

  const dedupedIds = new Set<string>();
  const ranked: RankedStageStripCandidate[] = [];

  for (const row of input.threads) {
    const id = normalizeThreadId(row.id);
    if (!id || dedupedIds.has(id)) continue;
    dedupedIds.add(id);

    const selected = selectedId !== null && id === selectedId;
    const pinIndex = pinnedOrder.get(id) ?? -1;
    const pinned = pinIndex >= 0;
    const pendingApproval = approvalIds.has(id);
    const running = row.running === true;
    const archived = row.archived === true;
    const settled = row.settled === true;

    if ((archived || settled) && !selected && !pinned && !running && !pendingApproval) {
      continue;
    }

    const updatedAtMs =
      typeof row.updatedAtMs === "number" && Number.isFinite(row.updatedAtMs) && row.updatedAtMs > 0
        ? Math.floor(row.updatedAtMs)
        : 0;
    const seenAt = seenCompletedAtById[id];
    const unread =
      !selected && !running && updatedAtMs > 0 && seenAt !== undefined && updatedAtMs > seenAt;

    const tier = selected ? 0 : pinned ? 1 : pendingApproval ? 2 : running ? 3 : unread ? 4 : 5;

    ranked.push({
      tier,
      pinIndex,
      item: {
        id,
        title: row.title.trim() || "Untitled session",
        projectId: row.projectId,
        running,
        selected,
        pinned,
        pendingApproval,
        unread,
        beacon: deriveBeacon({ pendingApproval, running, selected, unread }),
        updatedAtMs,
        isChild: row.isChild === true,
        sideChat: row.sideChat === true,
      },
    });
  }

  ranked.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.tier === 1 && a.pinIndex !== b.pinIndex) return a.pinIndex - b.pinIndex;
    if (a.item.updatedAtMs !== b.item.updatedAtMs) return b.item.updatedAtMs - a.item.updatedAtMs;
    return a.item.id.localeCompare(b.item.id);
  });

  return ranked.slice(0, maxItems).map((entry) => entry.item);
}
