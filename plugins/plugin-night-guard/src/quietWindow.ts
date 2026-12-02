// @effect-diagnostics globalDate:off -- Intl.DateTimeFormat and Gregorian calendar day shifts require Date constructed from explicit epoch timestamps.
import { parseTimeOfDayMinutes, type QuietHoursConfig } from "./config.ts";

export interface ManualQuietOverride {
  readonly enabled: boolean;
  readonly untilMs?: number | undefined;
}

export interface LocalWallClockParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly weekday: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  readonly dateKey: string;
  readonly timeLabel: string;
}

export interface QuietWindowEvaluation {
  readonly isQuiet: boolean;
  readonly reason: "scheduled" | "manual-override" | "disabled" | "outside-window";
  readonly windowId: string | undefined;
  readonly windowStartDate: string | undefined;
  readonly crossesMidnight: boolean;
  readonly localDate: string;
  readonly localTime: string;
  readonly timezone: string;
}

const WEEKDAY_INDEX: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat>();

function getTimezoneFormatter(timezone: string): Intl.DateTimeFormat {
  let fmt = FORMATTER_CACHE.get(timezone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    FORMATTER_CACHE.set(timezone, fmt);
  }
  return fmt;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatDateKey(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, "0")}-${pad2(month)}-${pad2(day)}`;
}

/** Shifts a Gregorian calendar date by whole days using a UTC noon anchor to avoid DST edge cases. */
function shiftCalendarDate(
  year: number,
  month: number,
  day: number,
  deltaDays: number,
): { readonly dateKey: string; readonly weekday: number } {
  const shifted = new Date(Date.UTC(year, month - 1, day, 12, 0, 0) + deltaDays * 86_400_000);
  return {
    dateKey: formatDateKey(
      shifted.getUTCFullYear(),
      shifted.getUTCMonth() + 1,
      shifted.getUTCDate(),
    ),
    weekday: shifted.getUTCDay(),
  };
}

/** Extracts local wall-clock date/time components in an IANA timezone for an epoch timestamp. */
export function getLocalWallClockParts(timestampMs: number, timezone: string): LocalWallClockParts {
  const parts = getTimezoneFormatter(timezone).formatToParts(new Date(timestampMs));
  let year = 1970;
  let month = 1;
  let day = 1;
  let weekday = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;

  for (const part of parts) {
    switch (part.type) {
      case "year":
        year = Number(part.value);
        break;
      case "month":
        month = Number(part.value);
        break;
      case "day":
        day = Number(part.value);
        break;
      case "weekday":
        weekday = WEEKDAY_INDEX[part.value] ?? 0;
        break;
      case "hour":
        // Normalize ICU midnight representation "24" to 0.
        hour = Number(part.value) % 24;
        break;
      case "minute":
        minute = Number(part.value);
        break;
      case "second":
        second = Number(part.value);
        break;
      default:
        break;
    }
  }

  return {
    year,
    month,
    day,
    weekday,
    hour,
    minute,
    second,
    dateKey: formatDateKey(year, month, day),
    timeLabel: `${pad2(hour)}:${pad2(minute)}:${pad2(second)}`,
  };
}

export function buildQuietWindowId(startDate: string, config: QuietHoursConfig): string {
  return `${startDate}@${config.start}-${config.end}@${config.timezone}`;
}

/**
 * Evaluates whether `timestampMs` falls inside configured quiet hours using half-open [start, end)
 * semantics. Cross-midnight windows anchor both evening and early-morning segments to the start date.
 */
export function evaluateQuietWindow(
  config: QuietHoursConfig,
  timestampMs: number,
  manualOverride?: ManualQuietOverride | undefined,
): QuietWindowEvaluation {
  const local = getLocalWallClockParts(timestampMs, config.timezone);
  const startMin = parseTimeOfDayMinutes(config.start) ?? 23 * 60;
  const endMin = parseTimeOfDayMinutes(config.end) ?? 8 * 60;
  const crossesMidnight = startMin > endMin;

  if (
    manualOverride !== undefined &&
    (manualOverride.untilMs === undefined || timestampMs < manualOverride.untilMs)
  ) {
    if (manualOverride.enabled) {
      return {
        isQuiet: true,
        reason: "manual-override",
        windowId: `manual:${local.dateKey}@${config.timezone}`,
        windowStartDate: local.dateKey,
        crossesMidnight,
        localDate: local.dateKey,
        localTime: local.timeLabel,
        timezone: config.timezone,
      };
    }
    return {
      isQuiet: false,
      reason: "manual-override",
      windowId: undefined,
      windowStartDate: undefined,
      crossesMidnight,
      localDate: local.dateKey,
      localTime: local.timeLabel,
      timezone: config.timezone,
    };
  }

  if (!config.enabled) {
    return {
      isQuiet: false,
      reason: "disabled",
      windowId: undefined,
      windowStartDate: undefined,
      crossesMidnight,
      localDate: local.dateKey,
      localTime: local.timeLabel,
      timezone: config.timezone,
    };
  }

  const localMinutes = local.hour * 60 + local.minute;
  const allowedDays = new Set(config.daysOfWeek);

  if (!crossesMidnight) {
    const inRange = localMinutes >= startMin && localMinutes < endMin;
    if (inRange && allowedDays.has(local.weekday)) {
      return {
        isQuiet: true,
        reason: "scheduled",
        windowId: buildQuietWindowId(local.dateKey, config),
        windowStartDate: local.dateKey,
        crossesMidnight: false,
        localDate: local.dateKey,
        localTime: local.timeLabel,
        timezone: config.timezone,
      };
    }
    return {
      isQuiet: false,
      reason: "outside-window",
      windowId: undefined,
      windowStartDate: undefined,
      crossesMidnight: false,
      localDate: local.dateKey,
      localTime: local.timeLabel,
      timezone: config.timezone,
    };
  }

  // Cross-midnight window: evening segment [start, 24:00) anchors to today; morning [00:00, end) anchors to yesterday.
  if (localMinutes >= startMin && allowedDays.has(local.weekday)) {
    return {
      isQuiet: true,
      reason: "scheduled",
      windowId: buildQuietWindowId(local.dateKey, config),
      windowStartDate: local.dateKey,
      crossesMidnight: true,
      localDate: local.dateKey,
      localTime: local.timeLabel,
      timezone: config.timezone,
    };
  }

  if (localMinutes < endMin) {
    const previousDay = shiftCalendarDate(local.year, local.month, local.day, -1);
    if (allowedDays.has(previousDay.weekday)) {
      return {
        isQuiet: true,
        reason: "scheduled",
        windowId: buildQuietWindowId(previousDay.dateKey, config),
        windowStartDate: previousDay.dateKey,
        crossesMidnight: true,
        localDate: local.dateKey,
        localTime: local.timeLabel,
        timezone: config.timezone,
      };
    }
  }

  return {
    isQuiet: false,
    reason: "outside-window",
    windowId: undefined,
    windowStartDate: undefined,
    crossesMidnight: true,
    localDate: local.dateKey,
    localTime: local.timeLabel,
    timezone: config.timezone,
  };
}

/**
 * Resolves the most recently completed quiet window ID when currently outside quiet hours.
 * Used to determine which overnight window is eligible for automatic morning digest emission.
 */
export function resolveMostRecentClosedWindowId(
  config: QuietHoursConfig,
  timestampMs: number,
): string | undefined {
  if (!config.enabled) return undefined;
  const evalNow = evaluateQuietWindow(config, timestampMs);
  if (evalNow.isQuiet) return undefined;

  const local = getLocalWallClockParts(timestampMs, config.timezone);
  const startMin = parseTimeOfDayMinutes(config.start) ?? 23 * 60;
  const endMin = parseTimeOfDayMinutes(config.end) ?? 8 * 60;
  const crossesMidnight = startMin > endMin;
  const localMinutes = local.hour * 60 + local.minute;
  const allowedDays = new Set(config.daysOfWeek);

  const initialOffset = crossesMidnight
    ? localMinutes >= endMin
      ? -1
      : -2
    : localMinutes >= endMin
      ? 0
      : -1;

  for (let step = 0; step < 7; step += 1) {
    const candidate = shiftCalendarDate(local.year, local.month, local.day, initialOffset - step);
    if (allowedDays.has(candidate.weekday)) {
      return buildQuietWindowId(candidate.dateKey, config);
    }
  }
  return undefined;
}
