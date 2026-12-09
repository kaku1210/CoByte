import type {
  EnvironmentId,
  ProviderApprovalDecision,
  ProviderApprovalOption,
  RuntimeRequestId,
} from "@cobyte/contracts";

export const CONTROL_PLANE_APPROVAL_TTL_MS = 10 * 60_000;

export const CONTROL_PLANE_ALLOWED_DECISIONS = ["approve", "reject"] as const;
export type ControlPlaneApprovalDecision = (typeof CONTROL_PLANE_ALLOWED_DECISIONS)[number];

const DEFAULT_PROVIDER_RUNTIME_DECISIONS_WITHOUT_SESSION: readonly ProviderApprovalDecision[] = [
  "accept",
  "decline",
  "cancel",
];

const DEFAULT_PROVIDER_RUNTIME_DECISIONS_WITH_SESSION: readonly ProviderApprovalDecision[] = [
  "accept",
  "acceptForSession",
  "decline",
  "cancel",
];

export interface V2ControlPlaneApprovalView {
  readonly source: "plugin-control-plane";
  readonly requestId: string;
  readonly pluginId: string;
  readonly actionLabel: string;
  readonly expiresAtMs: number;
  readonly remainingMs: number;
  readonly isExpired: boolean;
  readonly allowedDecisions: readonly ["approve", "reject"];
  readonly environmentId?: EnvironmentId | string | null | undefined;
  readonly kind?: string | undefined;
  readonly summary?: string | undefined;
  readonly createdAtMs?: number | undefined;
}

export interface V2ProviderRuntimeApprovalView {
  readonly source: "provider-runtime";
  readonly requestId: RuntimeRequestId | string;
  readonly supportsAcceptForSession: boolean;
  readonly allowedDecisions: ReadonlyArray<ProviderApprovalDecision>;
  readonly options?: ReadonlyArray<ProviderApprovalOption> | undefined;
  readonly environmentId?: EnvironmentId | string | null | undefined;
  readonly threadId?: string | undefined;
  readonly label?: string | undefined;
}

export type V2ApprovalView = V2ControlPlaneApprovalView | V2ProviderRuntimeApprovalView;

export interface V2ControlPlaneApprovalAction {
  readonly source: "plugin-control-plane";
  readonly requestId: string;
  readonly decision: ControlPlaneApprovalDecision;
}

export interface V2ProviderRuntimeApprovalAction {
  readonly source: "provider-runtime";
  readonly requestId: RuntimeRequestId | string;
  readonly decision: ProviderApprovalDecision;
}

export type V2ApprovalAction = V2ControlPlaneApprovalAction | V2ProviderRuntimeApprovalAction;

export interface V2ControlPlaneApprovalInput {
  readonly requestId: string;
  readonly pluginId: string;
  readonly actionLabel: string;
  readonly expiresAtMs?: number | undefined;
  readonly expiresAt?: string | undefined;
  readonly createdAtMs?: number | undefined;
  readonly environmentId?: EnvironmentId | string | null | undefined;
  readonly kind?: string | undefined;
  readonly summary?: string | undefined;
}

export interface V2ProviderRuntimeApprovalInput {
  readonly requestId: RuntimeRequestId | string;
  readonly supportsAcceptForSession: boolean;
  readonly options?: ReadonlyArray<ProviderApprovalOption> | undefined;
  readonly allowedDecisions?: ReadonlyArray<ProviderApprovalDecision> | undefined;
  readonly environmentId?: EnvironmentId | string | null | undefined;
  readonly threadId?: string | undefined;
  readonly label?: string | undefined;
}

export interface V2ControlPlaneApprovalSurfaceSnapshot {
  readonly activeRibbon: V2ControlPlaneApprovalView | null;
  readonly backgroundRibbon: ReadonlyArray<V2ControlPlaneApprovalView>;
  readonly settingsCategory6: ReadonlyArray<V2ControlPlaneApprovalView>;
  readonly requestIds: ReadonlyArray<string>;
}

export function isControlPlaneApprovalView(
  view: V2ApprovalView,
): view is V2ControlPlaneApprovalView {
  return view.source === "plugin-control-plane";
}

export function isProviderRuntimeApprovalView(
  view: V2ApprovalView,
): view is V2ProviderRuntimeApprovalView {
  return view.source === "provider-runtime";
}

export function isValidControlPlaneDecision(
  decision: unknown,
): decision is ControlPlaneApprovalDecision {
  return decision === "approve" || decision === "reject";
}

/**
 * Runtime guard enforcing that PluginApprovalStore high-risk actions can never grant
 * session-wide bypasses (`acceptForSession`, `always-allow`, `acceptAlways`, etc.).
 */
export function assertValidControlPlaneDecision(
  decision: unknown,
): asserts decision is ControlPlaneApprovalDecision {
  if (!isValidControlPlaneDecision(decision)) {
    throw new Error(
      `Invalid control-plane approval decision "${String(decision)}": only "approve" or "reject" are permitted.`,
    );
  }
}

function resolveControlPlaneApprovalExpiryMs(
  input: Pick<V2ControlPlaneApprovalInput, "expiresAtMs" | "expiresAt" | "createdAtMs">,
  nowMs: number,
): number {
  if (typeof input.expiresAtMs === "number" && Number.isFinite(input.expiresAtMs)) {
    return input.expiresAtMs;
  }
  if (typeof input.expiresAt === "string") {
    const parsed = Date.parse(input.expiresAt);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  const baseMs =
    typeof input.createdAtMs === "number" && Number.isFinite(input.createdAtMs)
      ? input.createdAtMs
      : nowMs;
  return baseMs + CONTROL_PLANE_APPROVAL_TTL_MS;
}

export function computeControlPlaneApprovalRemainingMs(expiresAtMs: number, nowMs: number): number {
  if (!Number.isFinite(expiresAtMs) || !Number.isFinite(nowMs)) return 0;
  return Math.max(0, expiresAtMs - nowMs);
}

export function buildControlPlaneApprovalView(
  input: V2ControlPlaneApprovalInput,
  nowMs: number = Date.now(),
): V2ControlPlaneApprovalView {
  const requestId = input.requestId.trim();
  if (!requestId) {
    throw new Error("Control-plane approval requires a non-empty requestId.");
  }
  const expiresAtMs = resolveControlPlaneApprovalExpiryMs(input, nowMs);
  const remainingMs = computeControlPlaneApprovalRemainingMs(expiresAtMs, nowMs);

  return {
    source: "plugin-control-plane",
    requestId,
    pluginId: input.pluginId,
    actionLabel: input.actionLabel,
    expiresAtMs,
    remainingMs,
    isExpired: remainingMs === 0,
    allowedDecisions: CONTROL_PLANE_ALLOWED_DECISIONS,
    ...(input.environmentId !== undefined ? { environmentId: input.environmentId } : {}),
    ...(input.kind !== undefined ? { kind: input.kind } : {}),
    ...(input.summary !== undefined ? { summary: input.summary } : {}),
    ...(input.createdAtMs !== undefined ? { createdAtMs: input.createdAtMs } : {}),
  };
}

export function buildControlPlaneApprovalAction(
  requestId: string,
  decision: unknown,
): V2ControlPlaneApprovalAction {
  const normalizedId = requestId.trim();
  if (!normalizedId) {
    throw new Error("Control-plane approval action requires a non-empty requestId.");
  }
  assertValidControlPlaneDecision(decision);
  return {
    source: "plugin-control-plane",
    requestId: normalizedId,
    decision,
  };
}

function mergeControlPlaneApprovalViews(
  existing: V2ControlPlaneApprovalView,
  incoming: V2ControlPlaneApprovalView,
  nowMs: number | undefined,
): V2ControlPlaneApprovalView {
  const expiresAtMs = Math.max(existing.expiresAtMs, incoming.expiresAtMs);
  const remainingMs =
    nowMs !== undefined
      ? computeControlPlaneApprovalRemainingMs(expiresAtMs, nowMs)
      : Math.max(existing.remainingMs, incoming.remainingMs);

  return {
    ...existing,
    ...incoming,
    source: "plugin-control-plane",
    requestId: existing.requestId,
    pluginId: incoming.pluginId || existing.pluginId,
    actionLabel: incoming.actionLabel || existing.actionLabel,
    summary: incoming.summary ?? existing.summary,
    kind: incoming.kind ?? existing.kind,
    environmentId: incoming.environmentId ?? existing.environmentId,
    createdAtMs: existing.createdAtMs ?? incoming.createdAtMs,
    expiresAtMs,
    remainingMs,
    isExpired: remainingMs === 0,
    allowedDecisions: CONTROL_PLANE_ALLOWED_DECISIONS,
  };
}

/**
 * Deduplicates control-plane approvals by `requestId` so the active 30px ribbon, background 28px
 * ribbon, and Settings Category 6 stay synchronized on the exact same pending request records.
 */
export function dedupeControlPlaneApprovalsByRequestId(
  approvals: ReadonlyArray<V2ControlPlaneApprovalView>,
  options?: {
    readonly nowMs?: number | undefined;
    readonly excludeExpired?: boolean | undefined;
  },
): ReadonlyArray<V2ControlPlaneApprovalView> {
  const byRequestId = new Map<string, V2ControlPlaneApprovalView>();
  const nowMs = options?.nowMs;

  for (const entry of approvals) {
    const key = entry.requestId.trim();
    if (!key) continue;

    const normalized: V2ControlPlaneApprovalView =
      nowMs !== undefined
        ? {
            ...entry,
            requestId: key,
            remainingMs: computeControlPlaneApprovalRemainingMs(entry.expiresAtMs, nowMs),
            isExpired: computeControlPlaneApprovalRemainingMs(entry.expiresAtMs, nowMs) === 0,
            allowedDecisions: CONTROL_PLANE_ALLOWED_DECISIONS,
          }
        : {
            ...entry,
            requestId: key,
            isExpired: entry.remainingMs <= 0,
            allowedDecisions: CONTROL_PLANE_ALLOWED_DECISIONS,
          };

    const existing = byRequestId.get(key);
    byRequestId.set(
      key,
      existing ? mergeControlPlaneApprovalViews(existing, normalized, nowMs) : normalized,
    );
  }

  const deduped = [...byRequestId.values()];
  if (options?.excludeExpired) {
    return deduped.filter((item) => !item.isExpired);
  }
  return deduped;
}

export function buildControlPlaneApprovalSurfaceSnapshot(
  approvals: ReadonlyArray<V2ControlPlaneApprovalView>,
  options?: {
    readonly activeEnvironmentId?: EnvironmentId | string | null | undefined;
    readonly nowMs?: number | undefined;
    readonly excludeExpired?: boolean | undefined;
  },
): V2ControlPlaneApprovalSurfaceSnapshot {
  const settingsCategory6 = dedupeControlPlaneApprovalsByRequestId(approvals, {
    nowMs: options?.nowMs,
    excludeExpired: options?.excludeExpired,
  });

  const activeEnv = options?.activeEnvironmentId;
  const activeCandidate =
    activeEnv !== undefined
      ? (settingsCategory6.find((item) => item.environmentId === activeEnv) ??
        settingsCategory6[0] ??
        null)
      : (settingsCategory6[0] ?? null);

  const backgroundRibbon = activeCandidate
    ? settingsCategory6.filter((item) => item.requestId !== activeCandidate.requestId)
    : [];

  return {
    activeRibbon: activeCandidate,
    backgroundRibbon,
    settingsCategory6,
    requestIds: settingsCategory6.map((item) => item.requestId),
  };
}

export function buildProviderRuntimeApprovalView(
  input: V2ProviderRuntimeApprovalInput,
): V2ProviderRuntimeApprovalView {
  const filteredOptions = input.options?.filter(
    (option) => input.supportsAcceptForSession || option.decision !== "acceptForSession",
  );

  const rawDecisions: ReadonlyArray<ProviderApprovalDecision> =
    input.allowedDecisions !== undefined
      ? input.allowedDecisions
      : filteredOptions !== undefined
        ? filteredOptions.map((option) => option.decision)
        : input.supportsAcceptForSession
          ? DEFAULT_PROVIDER_RUNTIME_DECISIONS_WITH_SESSION
          : DEFAULT_PROVIDER_RUNTIME_DECISIONS_WITHOUT_SESSION;

  const allowedDecisions: ProviderApprovalDecision[] = [];
  const seen = new Set<ProviderApprovalDecision>();
  for (const decision of rawDecisions) {
    if (!input.supportsAcceptForSession && decision === "acceptForSession") continue;
    if (seen.has(decision)) continue;
    seen.add(decision);
    allowedDecisions.push(decision);
  }

  return {
    source: "provider-runtime",
    requestId: input.requestId,
    supportsAcceptForSession: input.supportsAcceptForSession,
    allowedDecisions,
    ...(filteredOptions !== undefined ? { options: filteredOptions } : {}),
    ...(input.environmentId !== undefined ? { environmentId: input.environmentId } : {}),
    ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
    ...(input.label !== undefined ? { label: input.label } : {}),
  };
}

export function assertValidProviderRuntimeDecision(
  view: V2ProviderRuntimeApprovalView,
  decision: ProviderApprovalDecision,
): void {
  if (decision === "acceptForSession" && !view.supportsAcceptForSession) {
    throw new Error(
      `Provider runtime approval "${view.requestId}" does not support "acceptForSession".`,
    );
  }
  if (!view.allowedDecisions.includes(decision)) {
    throw new Error(
      `Decision "${decision}" is not permitted for provider runtime approval "${view.requestId}".`,
    );
  }
}

export function buildProviderRuntimeApprovalAction(
  view: V2ProviderRuntimeApprovalView,
  decision: ProviderApprovalDecision,
): V2ProviderRuntimeApprovalAction {
  assertValidProviderRuntimeDecision(view, decision);
  return {
    source: "provider-runtime",
    requestId: view.requestId,
    decision,
  };
}
