import type {
  ProviderUsageLimitsUpdate,
  ServerProviderExtraCredits,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@cobyte/contracts";

const WINDOW_KIND_ORDER: Record<ServerProviderUsageWindow["kind"], number> = {
  session: 0,
  weekly: 1,
  monthly: 2,
  other: 3,
};

export function clampPercent(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 0;
}

function sortWindows(
  windows: Iterable<ServerProviderUsageWindow>,
): ReadonlyArray<ServerProviderUsageWindow> {
  return [...windows].toSorted(
    (left, right) =>
      WINDOW_KIND_ORDER[left.kind] - WINDOW_KIND_ORDER[right.kind] ||
      left.id.localeCompare(right.id),
  );
}

export function makeUsageLimits(input: {
  readonly checkedAt: string;
  readonly windows: Iterable<ServerProviderUsageWindow>;
}): ServerProviderUsageLimits {
  return { checkedAt: input.checkedAt, windows: sortWindows(input.windows) };
}

export function makeUnavailableUsageLimits(input: {
  readonly checkedAt: string;
  readonly reason: "unsupported" | "probeFailed";
  readonly message?: string;
}): ServerProviderUsageLimits {
  return {
    checkedAt: input.checkedAt,
    windows: [],
    unavailable: {
      reason: input.reason,
      ...(input.message ? { message: input.message } : {}),
    },
  };
}

export function applyUsageLimitsUpdate(input: {
  readonly previous: ServerProviderUsageLimits | undefined;
  readonly update: ProviderUsageLimitsUpdate;
  readonly checkedAt: string;
}): ServerProviderUsageLimits | undefined {
  const { previous, update } = input;
  if (
    (update.windows.length === 0 && update.extraCredits === undefined) ||
    previous?.unavailable?.reason === "unsupported"
  ) {
    return previous;
  }
  const merged = new Map(previous?.windows.map((window) => [window.id, window] as const));
  // Codex repeats unchanged limits on token ticks; avoid allocating snapshots for no-ops.
  let changed = false;
  for (const window of update.windows) {
    const existing = merged.get(window.id);
    const next: ServerProviderUsageWindow = {
      ...window,
      usedPercent: clampPercent(window.usedPercent),
      ...(window.resetsAt === undefined && existing?.resetsAt !== undefined
        ? { resetsAt: existing.resetsAt }
        : {}),
      ...(window.windowDurationMins === undefined && existing?.windowDurationMins !== undefined
        ? { windowDurationMins: existing.windowDurationMins }
        : {}),
      ...(window.startsAt === undefined &&
      existing?.startsAt !== undefined &&
      (window.resetsAt === undefined || window.resetsAt === existing.resetsAt)
        ? { startsAt: existing.startsAt }
        : {}),
    };
    if (existing === undefined || !usageWindowEquals(existing, next)) {
      merged.set(window.id, next);
      changed = true;
    }
  }
  const nextExtraCredits =
    update.extraCredits === undefined
      ? previous?.extraCredits
      : update.extraCredits === null
        ? undefined
        : update.extraCredits;
  if (!extraCreditsEquals(previous?.extraCredits, nextExtraCredits)) {
    changed = true;
  }
  if (!changed && previous !== undefined) {
    return previous;
  }
  const unavailable =
    previous === undefined ? { reason: "probeFailed" as const } : previous.unavailable;
  return {
    ...makeUsageLimits({ checkedAt: input.checkedAt, windows: merged.values() }),
    ...(previous?.provider ? { provider: previous.provider } : {}),
    ...(previous?.resetCredits !== undefined ? { resetCredits: previous.resetCredits } : {}),
    ...(nextExtraCredits !== undefined ? { extraCredits: nextExtraCredits } : {}),
    ...(previous?.subscription ? { subscription: previous.subscription } : {}),
    ...(previous?.zeroSpendCap ? { zeroSpendCap: true } : {}),
    ...(unavailable !== undefined ? { unavailable } : {}),
  };
}

function extraCreditsEquals(
  a: ServerProviderExtraCredits | undefined,
  b: ServerProviderExtraCredits | undefined,
): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  return (
    a.hasCredits === b.hasCredits &&
    a.unlimited === b.unlimited &&
    a.balance === b.balance &&
    a.spendControlReached === b.spendControlReached
  );
}

function usageWindowEquals(a: ServerProviderUsageWindow, b: ServerProviderUsageWindow): boolean {
  return (
    a.id === b.id &&
    a.kind === b.kind &&
    a.label === b.label &&
    a.usedPercent === b.usedPercent &&
    (a.modelIds === b.modelIds ||
      (a.modelIds !== undefined &&
        b.modelIds !== undefined &&
        a.modelIds.length === b.modelIds.length &&
        a.modelIds.every((id, index) => id === b.modelIds?.[index]))) &&
    (a.providerIds === b.providerIds ||
      (a.providerIds !== undefined &&
        b.providerIds !== undefined &&
        a.providerIds.length === b.providerIds.length &&
        a.providerIds.every((id, index) => id === b.providerIds?.[index]))) &&
    a.resetsAt === b.resetsAt &&
    a.startsAt === b.startsAt &&
    a.windowDurationMins === b.windowDurationMins
  );
}

const STALE_PUBLISHED_LIMITS_MS = 30 * 60_000;

function isPublishedLimitsStale(
  published: ServerProviderUsageLimits,
  probedCheckedAt: string,
): boolean {
  const probedMs = Date.parse(probedCheckedAt);
  const publishedMs = Date.parse(published.checkedAt);
  if (!Number.isFinite(probedMs) || !Number.isFinite(publishedMs)) return false;
  if (probedMs - publishedMs > STALE_PUBLISHED_LIMITS_MS) return true;
  return published.windows.some((window) => {
    if (!window.resetsAt) return false;
    const resetMs = Date.parse(window.resetsAt);
    return Number.isFinite(resetMs) && resetMs <= probedMs;
  });
}

export function resolveUsageLimitsAfterProbe(input: {
  readonly published: ServerProviderUsageLimits | undefined;
  readonly probed: ServerProviderUsageLimits | undefined;
}): ServerProviderUsageLimits | undefined {
  const { published, probed } = input;
  if (probed?.provider?.id === "devin" && probed.unavailable?.reason === "probeFailed")
    return probed;
  if (
    probed?.unavailable?.reason === "probeFailed" &&
    published &&
    !published.unavailable &&
    !isPublishedLimitsStale(published, probed.checkedAt)
  ) {
    return published;
  }
  if (
    published &&
    probed &&
    !published.unavailable &&
    !probed.unavailable &&
    Date.parse(published.checkedAt) > Date.parse(probed.checkedAt)
  ) {
    return { ...probed, checkedAt: published.checkedAt, windows: published.windows };
  }
  return probed;
}
