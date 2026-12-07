import type { OrchestrationV2ProviderFailure, ProviderInstanceId } from "@cobyte/contracts";
import * as Context from "effect/Context";

export interface RuntimeQuotaDepletionEntry {
  readonly providerInstanceId: ProviderInstanceId;
  readonly reason: string;
  readonly code: string | null;
  readonly depletedAtMs: number;
}

export interface RuntimeQuotaDepletionStore {
  readonly markDepleted: (input: {
    readonly providerInstanceId: ProviderInstanceId;
    readonly reason: string;
    readonly code?: string | null | undefined;
    readonly depletedAtMs?: number | undefined;
  }) => void;
  readonly clearDepleted: (providerInstanceId: ProviderInstanceId) => void;
  readonly getDepleted: (
    providerInstanceId: ProviderInstanceId,
  ) => RuntimeQuotaDepletionEntry | undefined;
  readonly listDepleted: () => ReadonlyMap<ProviderInstanceId, RuntimeQuotaDepletionEntry>;
  readonly clearAll: () => void;
}

const RUNTIME_BILLING_DEPLETION_CODES = new Set([
  "api_error_402",
  "billing_error",
  "insufficient_balance",
  "payment_required",
  "billing_hard_limit_reached",
]);

const RUNTIME_BILLING_DEPLETION_MESSAGE_PATTERNS: ReadonlyArray<RegExp> = [
  /\bapi\s+error:\s*402\b/i,
  /\b(?:http\s*|status(?:\s+code)?\s*[:=]?\s*)402\b/i,
  /\b402\s+payment\s+required\b/i,
  /\binsufficient[_\s-]?(?:balance|credits?|funds)\b/i,
  /\bcredit\s+balance\s+is\s+too\s+low\b/i,
  /\bout\s+of\s+credits\b/i,
  /\bpayment\s+required\b/i,
  /\bbilling[_\s-]?error\b/i,
  /\bbilling\s+hard\s+limit\b/i,
];

/** True when error text indicates account billing/balance depletion rather than a transient rate limit. */
function isRuntimeBillingDepletionMessage(message: string | null | undefined): boolean {
  if (!message) return false;
  const trimmed = message.trim();
  if (trimmed.length === 0) return false;
  return RUNTIME_BILLING_DEPLETION_MESSAGE_PATTERNS.some((pattern) => pattern.test(trimmed));
}

/**
 * Classifies terminal provider failures and transport errors representing HTTP 402 / billing /
 * insufficient-balance exhaustion eligible for instance-level runtime depletion guarding.
 */
export function isRuntimeBillingDepletionFailure(errorOrFailure: unknown): boolean {
  if (errorOrFailure === null || errorOrFailure === undefined) return false;
  if (typeof errorOrFailure === "number") return errorOrFailure === 402;
  if (typeof errorOrFailure === "string") {
    const trimmed = errorOrFailure.trim();
    if (trimmed.length === 0) return false;
    if (RUNTIME_BILLING_DEPLETION_CODES.has(trimmed.toLowerCase())) return true;
    return isRuntimeBillingDepletionMessage(trimmed);
  }
  if (typeof errorOrFailure === "object") {
    const record = errorOrFailure as Record<string, unknown>;
    const status =
      typeof record.status === "number"
        ? record.status
        : typeof record.statusCode === "number"
          ? record.statusCode
          : undefined;
    if (status === 402) return true;
    if (typeof record.code === "string") {
      if (RUNTIME_BILLING_DEPLETION_CODES.has(record.code.trim().toLowerCase())) {
        return true;
      }
    }
    for (const key of ["detail", "message", "reason"] as const) {
      const text = record[key];
      if (typeof text === "string" && isRuntimeBillingDepletionMessage(text)) {
        return true;
      }
    }
    if (record.cause !== undefined && record.cause !== errorOrFailure) {
      return isRuntimeBillingDepletionFailure(record.cause);
    }
  }
  return false;
}

export function extractRuntimeBillingDepletionDetails(
  failure: Pick<OrchestrationV2ProviderFailure, "code" | "message">,
): { readonly code: string | null; readonly reason: string } {
  return {
    code: failure.code ?? null,
    reason: failure.message.trim() || "Insufficient balance or billing limit reached.",
  };
}

export function makeRuntimeQuotaDepletionStore(): RuntimeQuotaDepletionStore {
  const depletedByInstanceId = new Map<ProviderInstanceId, RuntimeQuotaDepletionEntry>();
  return {
    markDepleted: (input) => {
      depletedByInstanceId.set(input.providerInstanceId, {
        providerInstanceId: input.providerInstanceId,
        reason: input.reason.trim() || "Insufficient balance or billing limit reached.",
        code: input.code ?? null,
        depletedAtMs: input.depletedAtMs ?? 0,
      });
    },
    clearDepleted: (providerInstanceId) => {
      depletedByInstanceId.delete(providerInstanceId);
    },
    getDepleted: (providerInstanceId) => depletedByInstanceId.get(providerInstanceId),
    listDepleted: () => new Map(depletedByInstanceId),
    clearAll: () => {
      depletedByInstanceId.clear();
    },
  };
}

const defaultRuntimeQuotaDepletionStore = makeRuntimeQuotaDepletionStore();

/**
 * Process-scoped guard tracking provider instances depleted by HTTP 402 / billing exhaustion.
 * Cleared immediately when any subsequent turn or review call succeeds on that instance.
 */
export class RuntimeQuotaDepletionGuard extends Context.Reference<RuntimeQuotaDepletionStore>(
  "cobyte/usage/RuntimeQuotaDepletionGuard",
  {
    defaultValue: () => defaultRuntimeQuotaDepletionStore,
  },
) {}
