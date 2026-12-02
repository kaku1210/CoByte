import * as Schema from "effect/Schema";
import { findPlaintextSecretViolation } from "@cobyte/plugin-kernel/pluginConfigSchemas";

export const NIGHT_GUARD_PLUGIN_ID = "official.night-guard";

const TIME_OF_DAY_RE = /^([01]\d|2[0-3]):([0-5]\d)$/u;
const SAFE_CHANNEL_ID_RE = /^(?:surface:(?:notify|push)|bot:[a-z0-9][a-z0-9._-]{1,80})$/u;
const FORBIDDEN_URL_SCHEME_RE = /^(?:https?|wss?|ftp|file):\/\//i;

export const QuietHoursConfigSchema = Schema.Struct({
  enabled: Schema.Boolean,
  start: Schema.String.check(Schema.isMinLength(5)),
  end: Schema.String.check(Schema.isMinLength(5)),
  timezone: Schema.String.check(Schema.isMinLength(1)),
  daysOfWeek: Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 6 }))),
});
export type QuietHoursConfig = typeof QuietHoursConfigSchema.Type;

export const BreakthroughRulesConfigSchema = Schema.Struct({
  allowCriticalErrors: Schema.Boolean,
  breakthroughErrorLevel: Schema.Literals(["critical", "error"]),
  allowHighRiskApprovals: Schema.Boolean,
  keywordWhitelist: Schema.Array(Schema.String),
  projectWhitelist: Schema.Array(Schema.String),
});
export type BreakthroughRulesConfig = typeof BreakthroughRulesConfigSchema.Type;

export const MorningDigestConfigSchema = Schema.Struct({
  autoEmitOnQuietEnd: Schema.Boolean,
  includeEmptyDigest: Schema.Boolean,
  maxItemsPerSection: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })),
  maxArtifactHighlights: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 })),
  channels: Schema.Array(Schema.String),
});
export type MorningDigestConfig = typeof MorningDigestConfigSchema.Type;

export const NightGuardRetentionConfigSchema = Schema.Struct({
  maxQueuedEvents: Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 2000 })),
  maxDigestHistory: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 90 })),
});
export type NightGuardRetentionConfig = typeof NightGuardRetentionConfigSchema.Type;

export const NightGuardConfigSchema = Schema.Struct({
  quietHours: QuietHoursConfigSchema,
  breakthrough: BreakthroughRulesConfigSchema,
  digest: MorningDigestConfigSchema,
  retention: NightGuardRetentionConfigSchema,
});
export type NightGuardConfig = typeof NightGuardConfigSchema.Type;

const decodeNightGuardConfig = Schema.decodeUnknownSync(NightGuardConfigSchema);

export const DEFAULT_NIGHT_GUARD_CONFIG: NightGuardConfig = {
  quietHours: {
    enabled: true,
    start: "23:00",
    end: "08:00",
    timezone: "UTC",
    daysOfWeek: [0, 1, 2, 3, 4, 5, 6],
  },
  breakthrough: {
    allowCriticalErrors: true,
    breakthroughErrorLevel: "critical",
    allowHighRiskApprovals: true,
    keywordWhitelist: ["URGENT", "SEV1", "P0", "SECURITY"],
    projectWhitelist: [],
  },
  digest: {
    autoEmitOnQuietEnd: true,
    includeEmptyDigest: false,
    maxItemsPerSection: 10,
    maxArtifactHighlights: 8,
    channels: ["surface:notify"],
  },
  retention: {
    maxQueuedEvents: 500,
    maxDigestHistory: 30,
  },
};

export type NightGuardConfigValidationResult =
  | { readonly ok: true; readonly config: NightGuardConfig }
  | { readonly ok: false; readonly message: string };

const TOP_LEVEL_KEYS: ReadonlySet<string> = new Set([
  "quietHours",
  "breakthrough",
  "digest",
  "retention",
]);
const SECTION_KEYS: Readonly<Record<string, ReadonlySet<string>>> = {
  quietHours: new Set(["enabled", "start", "end", "timezone", "daysOfWeek"]),
  breakthrough: new Set([
    "allowCriticalErrors",
    "breakthroughErrorLevel",
    "allowHighRiskApprovals",
    "keywordWhitelist",
    "projectWhitelist",
  ]),
  digest: new Set([
    "autoEmitOnQuietEnd",
    "includeEmptyDigest",
    "maxItemsPerSection",
    "maxArtifactHighlights",
    "channels",
  ]),
  retention: new Set(["maxQueuedEvents", "maxDigestHistory"]),
};

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Parses strict 24-hour HH:MM into minutes since midnight [0, 1439]. */
export function parseTimeOfDayMinutes(hhmm: string): number | undefined {
  const match = TIME_OF_DAY_RE.exec(hhmm.trim());
  if (!match) return undefined;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  return hours * 60 + minutes;
}

/** Validates an IANA timezone identifier via Intl.DateTimeFormat. */
export function isValidIanaTimezone(timezone: string): boolean {
  const trimmed = timezone.trim();
  if (!trimmed || trimmed.length > 100) return false;
  try {
    return (
      Intl.DateTimeFormat("en-US", { timeZone: trimmed }).resolvedOptions().timeZone.length > 0
    );
  } catch {
    return false;
  }
}

function normalizeUniqueStrings(
  items: ReadonlyArray<string>,
  options?: { readonly lowercase?: boolean | undefined },
): ReadonlyArray<string> {
  const seen = new Set<string>();
  const out: Array<string> = [];
  for (const item of items) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    const dedupeKey = options?.lowercase ? trimmed.toLowerCase() : trimmed;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push(trimmed);
  }
  return out;
}

function normalizeUniqueDays(days: ReadonlyArray<number>): ReadonlyArray<number> {
  const seen = new Set<number>();
  for (const day of days) {
    seen.add(day);
  }
  return [...seen].sort((a, b) => a - b);
}

function validateChannelTarget(channel: string): string | undefined {
  const trimmed = channel.trim();
  if (!trimmed) {
    return 'Invalid config for "official.night-guard": digest.channels cannot contain empty strings.';
  }
  if (FORBIDDEN_URL_SCHEME_RE.test(trimmed)) {
    return `Invalid config for "official.night-guard": digest.channels entry "${trimmed}" must reference an enabled logical CoByte channel (surface:* or bot:*), never a raw URL.`;
  }
  if (!SAFE_CHANNEL_ID_RE.test(trimmed)) {
    return `Invalid config for "official.night-guard": unsupported channel target "${trimmed}". Allowed formats: "surface:notify", "surface:push", or "bot:<pluginId>".`;
  }
  return undefined;
}

/** Validates and merges partial plugins.yml config against schema, timezone/time bounds, channel safety, and zero-secret rules. */
export function validateNightGuardConfig(
  inputConfig: unknown,
  baseConfig: NightGuardConfig = DEFAULT_NIGHT_GUARD_CONFIG,
): NightGuardConfigValidationResult {
  if (inputConfig !== undefined && !isPlainRecord(inputConfig)) {
    return {
      ok: false,
      message: 'Plugin "official.night-guard" config must be a JSON/YAML mapping object.',
    };
  }

  const raw = inputConfig ?? {};
  const secretViolation = findPlaintextSecretViolation(
    raw,
    `plugins.${NIGHT_GUARD_PLUGIN_ID}.config`,
  );
  if (secretViolation) {
    return { ok: false, message: secretViolation };
  }

  for (const key of Object.keys(raw)) {
    if (!TOP_LEVEL_KEYS.has(key)) {
      return {
        ok: false,
        message: `Unknown config field "${key}" for plugin "${NIGHT_GUARD_PLUGIN_ID}".`,
      };
    }
    const sectionValue = raw[key];
    if (sectionValue !== undefined) {
      if (!isPlainRecord(sectionValue)) {
        return {
          ok: false,
          message: `Invalid config for "${NIGHT_GUARD_PLUGIN_ID}": section "${key}" must be an object.`,
        };
      }
      const allowedNested = SECTION_KEYS[key];
      for (const nestedKey of Object.keys(sectionValue)) {
        if (!allowedNested?.has(nestedKey)) {
          return {
            ok: false,
            message: `Unknown config field "${key}.${nestedKey}" for plugin "${NIGHT_GUARD_PLUGIN_ID}".`,
          };
        }
      }
    }
  }

  const mergedCandidate = {
    quietHours: {
      ...baseConfig.quietHours,
      ...(isPlainRecord(raw.quietHours) ? raw.quietHours : {}),
    },
    breakthrough: {
      ...baseConfig.breakthrough,
      ...(isPlainRecord(raw.breakthrough) ? raw.breakthrough : {}),
    },
    digest: {
      ...baseConfig.digest,
      ...(isPlainRecord(raw.digest) ? raw.digest : {}),
    },
    retention: {
      ...baseConfig.retention,
      ...(isPlainRecord(raw.retention) ? raw.retention : {}),
    },
  };

  let decoded: NightGuardConfig;
  try {
    decoded = decodeNightGuardConfig(mergedCandidate);
  } catch (cause) {
    return {
      ok: false,
      message: `Invalid config for "${NIGHT_GUARD_PLUGIN_ID}": ${cause instanceof Error ? cause.message : String(cause)}`,
    };
  }

  const startMin = parseTimeOfDayMinutes(decoded.quietHours.start);
  if (startMin === undefined) {
    return {
      ok: false,
      message: `Invalid config for "${NIGHT_GUARD_PLUGIN_ID}": quietHours.start must use 24-hour HH:MM format.`,
    };
  }
  const endMin = parseTimeOfDayMinutes(decoded.quietHours.end);
  if (endMin === undefined) {
    return {
      ok: false,
      message: `Invalid config for "${NIGHT_GUARD_PLUGIN_ID}": quietHours.end must use 24-hour HH:MM format.`,
    };
  }
  if (startMin === endMin) {
    return {
      ok: false,
      message: `Invalid config for "${NIGHT_GUARD_PLUGIN_ID}": quietHours.start and quietHours.end must differ.`,
    };
  }
  const timezone = decoded.quietHours.timezone.trim();
  if (!isValidIanaTimezone(timezone)) {
    return {
      ok: false,
      message: `Invalid config for "${NIGHT_GUARD_PLUGIN_ID}": unknown IANA timezone "${decoded.quietHours.timezone}".`,
    };
  }
  const daysOfWeek = normalizeUniqueDays(decoded.quietHours.daysOfWeek);
  if (daysOfWeek.length === 0) {
    return {
      ok: false,
      message: `Invalid config for "${NIGHT_GUARD_PLUGIN_ID}": quietHours.daysOfWeek must include at least one weekday (0-6).`,
    };
  }

  for (const ch of decoded.digest.channels) {
    const channelErr = validateChannelTarget(ch);
    if (channelErr) {
      return { ok: false, message: channelErr };
    }
  }

  const normalized: NightGuardConfig = {
    quietHours: {
      enabled: decoded.quietHours.enabled,
      start: decoded.quietHours.start.trim(),
      end: decoded.quietHours.end.trim(),
      timezone,
      daysOfWeek,
    },
    breakthrough: {
      allowCriticalErrors: decoded.breakthrough.allowCriticalErrors,
      breakthroughErrorLevel: decoded.breakthrough.breakthroughErrorLevel,
      allowHighRiskApprovals: decoded.breakthrough.allowHighRiskApprovals,
      keywordWhitelist: normalizeUniqueStrings(decoded.breakthrough.keywordWhitelist, {
        lowercase: true,
      }),
      projectWhitelist: normalizeUniqueStrings(decoded.breakthrough.projectWhitelist),
    },
    digest: {
      autoEmitOnQuietEnd: decoded.digest.autoEmitOnQuietEnd,
      includeEmptyDigest: decoded.digest.includeEmptyDigest,
      maxItemsPerSection: decoded.digest.maxItemsPerSection,
      maxArtifactHighlights: decoded.digest.maxArtifactHighlights,
      channels: normalizeUniqueStrings(decoded.digest.channels),
    },
    retention: {
      maxQueuedEvents: decoded.retention.maxQueuedEvents,
      maxDigestHistory: decoded.retention.maxDigestHistory,
    },
  };

  return { ok: true, config: normalized };
}
