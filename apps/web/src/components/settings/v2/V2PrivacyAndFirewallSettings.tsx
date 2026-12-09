import {
  createEnvironmentRpcCommand,
  squashAtomCommandFailure,
} from "@cobyte/client-runtime/state/runtime";
import { WS_METHODS, type ClientSettingsPatch, type EnvironmentId } from "@cobyte/contracts";
import type { JsonNode } from "@cobyte/plugin-ui-renderer/protocol";
import { AsyncResult } from "effect/reactivity";
import { msg, useMessages } from "gt-react";
import {
  CheckIcon,
  ClockIcon,
  FileTextIcon,
  LockIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { isDesktopLocalConnectionTarget } from "~/connection/desktopLocal";
import { connectionAtomRuntime } from "~/connection/runtime";
import { isLoopbackHostname } from "~/environments/primary/target";
import { useNowSecond } from "~/hooks/useNowSecond";
import { useStableCallback } from "~/hooks/useStableCallback";
import {
  assertValidControlPlaneDecision,
  buildControlPlaneApprovalSurfaceSnapshot,
  buildControlPlaneApprovalView,
  type ControlPlaneApprovalDecision,
  type V2ControlPlaneApprovalView,
} from "~/lib/v2ApprovalContracts";
import { useEnvironments } from "~/state/environments";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatDateTimeTimestamp } from "~/timestampFormat";
import { PluginNodeRenderer } from "../../plugin/PluginNodeRenderer";
import { setPendingApprovalCount, usePluginSlotState } from "../../plugin/PluginSlotStore";
import { isHostedByThisApp } from "../../sidebar/useUpdateEverything";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { toastManager } from "../../ui/toast";

const pluginsInvokeCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "cobyte:v2-privacy:plugins:invoke",
  tag: WS_METHODS.pluginsInvoke,
});

export interface V2ControlPlaneApprovalRecord {
  readonly requestId: string;
  readonly kind: string;
  readonly pluginId: string;
  readonly riskLevel?: string | undefined;
  readonly reasons: ReadonlyArray<string>;
  readonly summary: string;
  readonly diffPreview: {
    readonly before: unknown;
    readonly after: unknown;
  };
  readonly status: "pending" | "approved" | "rejected" | "expired";
  readonly createdAt: string;
  readonly createdAtMs?: number | undefined;
  readonly expiresAt: string;
  readonly expiresAtMs?: number | undefined;
  readonly resolvedAt?: string | undefined;
  readonly resolvedBy?: string | undefined;
  readonly resolutionNote?: string | undefined;
}

export interface V2EgressStatusPayload {
  readonly policy?: { readonly mode?: string | undefined } | undefined;
  readonly blockedCount?: number | undefined;
  readonly allowedCount?: number | undefined;
  readonly disclosures?:
    | {
        readonly coverageScope: string;
        readonly verifiablePromise: string;
        readonly tierMatrix: string;
      }
    | undefined;
}

export interface V2EgressProofSummary {
  readonly liveAttribution?: { readonly verdict?: string | undefined } | undefined;
  readonly detachedAllBlock?:
    | {
        readonly verdict?: string | undefined;
        readonly probes?:
          | ReadonlyArray<{ readonly name: string; readonly blocked: boolean }>
          | undefined;
      }
    | undefined;
}

export interface V2PrivacyAndFirewallSettingsProps {
  readonly environmentId: EnvironmentId | null;
  readonly environmentLabel?: string | undefined;
  readonly isLocalTarget?: boolean | undefined;
  readonly onApprovalsChanged?: (() => void) | undefined;
}

const COPY = {
  zeroTelemetryTitle: msg("Zero-Telemetry Architecture Guarantee"),
  zeroTelemetryBadge: msg("Locked · Always On"),
  zeroTelemetryBody: msg(
    "CoByte ships with zero commercial analytics SDKs, zero crash-reporting telemetry, and zero external CLI credential harvesting. All runtime state remains strictly isolated under ~/.cobyte/ and cannot be toggled off.",
  ),
  zeroTelemetryGuaranteeAnalytics: msg("No commercial analytics or crash SDKs"),
  zeroTelemetryGuaranteeCredentials: msg("Zero plaintext secret storage (secretRef only)"),
  zeroTelemetryGuaranteeIsolation: msg("Isolated ~/.cobyte/ local runtime state"),
  firewallSectionTitle: msg("Egress Guard L1 Firewall"),
  firewallSectionDesc: msg(
    "Audits and guards outbound plugin network requests with verifiable dual-segment EgressProof checks.",
  ),
  refresh: msg("Refresh"),
  runEgressProof: msg("Run EgressProof"),
  egressDisclosuresTitle: msg("Egress Security Boundaries (Honest Disclosures)"),
  egressProofPass: msg("PASS"),
  egressProofCheck: msg("CHECK"),
  egressProofIdle: msg("IDLE"),
  egressKpiTitle: msg("Egress Guard L1"),
  egressKpiMode: msg("Mode"),
  egressKpiBlocked: msg("Blocked"),
  egressKpiAllowed: msg("Allowed"),
  egressKpiProof: msg("EgressProof"),
  egressProofProbesTitle: msg("Detached Probe Verification"),
  egressProbeBlocked: msg("Blocked"),
  egressProbeAllowed: msg("Unblocked"),
  approvalsSectionTitle: msg("Privileged Control-Plane Approvals"),
  approvalsSectionDesc: msg(
    "High-risk control-plane mutations expire after 10 minutes and require one-time human approval in a local main session. Session-wide bypasses are never permitted.",
  ),
  approvalsPendingCount: msg("{count} pending"),
  approvalsEmpty: msg("No privileged approval requests are currently awaiting review."),
  approve: msg("Approve"),
  reject: msg("Reject"),
  expired: msg("Expired"),
  relayApprovalsHeading: msg("Desktop Relay Host Approvals"),
  relayReadOnlyNote: msg("Read-only relay access"),
  auditSectionTitle: msg("Tamper-Evident Hash-Chained Audit Log"),
  auditSectionDesc: msg(
    "Every privileged approval resolution and control-plane mutation is recorded in an append-only hash-chained ledger.",
  ),
  auditFilePathHint: msg("~/.cobyte/userdata/logs/control-plane-audit.jsonl"),
  auditEmpty: msg("No recent resolved or expired control-plane audit entries."),
  resolvedBy: msg("Resolved by {actor}"),
  statusApproved: msg("Approved"),
  statusRejected: msg("Rejected"),
  statusExpired: msg("Expired"),
  statusPending: msg("Pending"),
  noEnvironmentError: msg("No connected CoByte server environment."),
  loadError: msg("Failed to load privacy and firewall control-plane state."),
  resolveApprovalError: msg("Failed to resolve approval request."),
  egressProofError: msg("Failed to execute dual-segment EgressProof."),
  relayResolveErrorTitle: msg("Could not resolve remote approval"),
  relayResolveErrorFallback: msg("Request failed"),
} as const;

function isLoopbackUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl) return false;
  try {
    return isLoopbackHostname(new URL(rawUrl).hostname);
  } catch {
    return false;
  }
}

function isLocalEnvironmentApprovalTarget(
  environment: ReturnType<typeof useEnvironments>["environments"][number] | undefined,
): boolean {
  if (!environment) return false;
  if (isHostedByThisApp(environment)) return true;
  const target = environment.entry?.target;
  if (!target) return false;
  if (isDesktopLocalConnectionTarget(target)) return true;
  if (target._tag === "PrimaryConnectionTarget") {
    return isLoopbackUrl(target.httpBaseUrl) && isLoopbackUrl(target.wsBaseUrl);
  }
  return false;
}

async function persistClientSettingsPatchLazy(patch: ClientSettingsPatch): Promise<void> {
  const { persistClientSettingsPatch } = await import("~/hooks/useSettings");
  persistClientSettingsPatch(patch);
}

function formatRemainingMmSs(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1_000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function formatTimestamp(iso: string | undefined): string | null {
  if (!iso) return null;
  return formatDateTimeTimestamp(iso, "locale") || iso;
}

function buildEgressKpiNode(
  status: V2EgressStatusPayload | null,
  proof: V2EgressProofSummary | null,
  m: ReturnType<typeof useMessages>,
): JsonNode {
  const proofVerdict =
    proof?.liveAttribution?.verdict === "pass" && proof?.detachedAllBlock?.verdict === "pass"
      ? m(COPY.egressProofPass)
      : proof
        ? m(COPY.egressProofCheck)
        : m(COPY.egressProofIdle);
  const isPass =
    proof?.liveAttribution?.verdict === "pass" && proof?.detachedAllBlock?.verdict === "pass";

  return {
    k: "v2-egress-overview",
    t: "Card",
    p: {
      titleI18n: m(COPY.egressKpiTitle),
      kpiColumns: 4,
      kpi: [
        {
          labelI18n: m(COPY.egressKpiMode),
          value: status?.policy?.mode ?? "audit-only",
          tone: "info",
        },
        {
          labelI18n: m(COPY.egressKpiBlocked),
          value: status?.blockedCount ?? 0,
          tone: (status?.blockedCount ?? 0) > 0 ? "warning" : "success",
        },
        {
          labelI18n: m(COPY.egressKpiAllowed),
          value: status?.allowedCount ?? 0,
          tone: "neutral",
        },
        {
          labelI18n: m(COPY.egressKpiProof),
          value: proofVerdict,
          tone: isPass ? "success" : "info",
        },
      ],
    },
  };
}

function parseApprovalsPayload(raw: unknown): ReadonlyArray<V2ControlPlaneApprovalRecord> {
  if (Array.isArray(raw)) {
    return raw as ReadonlyArray<V2ControlPlaneApprovalRecord>;
  }
  if (raw && typeof raw === "object") {
    const record = raw as { readonly approvals?: unknown };
    if (Array.isArray(record.approvals)) {
      return record.approvals as ReadonlyArray<V2ControlPlaneApprovalRecord>;
    }
  }
  return [];
}

function PendingControlPlaneApprovalCard({
  view,
  record,
  busy,
  onResolve,
}: {
  readonly view: V2ControlPlaneApprovalView;
  readonly record: V2ControlPlaneApprovalRecord;
  readonly busy: boolean;
  readonly onResolve: (requestId: string, decision: ControlPlaneApprovalDecision) => Promise<void>;
}) {
  const m = useMessages();
  const isWarning = !view.isExpired && view.remainingMs < 60_000;

  return (
    <div
      data-cobyte-approval-id={view.requestId}
      data-cobyte-approval-status={record.status}
      data-v2-approval-contract="plugin-control-plane"
      className="flex flex-col gap-2 rounded-lg border border-warning/40 bg-(--v2-pg-bg) p-3 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <Badge variant="info" size="sm">
            {record.kind}
          </Badge>
          <span className="font-medium text-(--ink)">{record.summary}</span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <span
            data-cobyte-approval-countdown="true"
            data-cobyte-approval-expired={view.isExpired ? "true" : "false"}
            className={
              view.isExpired
                ? "inline-flex items-center gap-1 rounded bg-error-surface px-1.5 py-0.5 font-mono text-3xs font-medium text-error"
                : isWarning
                  ? "inline-flex items-center gap-1 rounded bg-warning/15 px-1.5 py-0.5 font-mono text-3xs font-medium text-warning"
                  : "inline-flex items-center gap-1 rounded bg-(--code-bg) px-1.5 py-0.5 font-mono text-3xs text-(--ink-2)"
            }
          >
            <ClockIcon className="size-3" />
            {view.isExpired ? m(COPY.expired) : formatRemainingMmSs(view.remainingMs)}
          </span>
          <Badge variant="warning" size="sm">
            {m(COPY.statusPending)}
          </Badge>
        </div>
      </div>

      <div className="font-mono text-2xs text-(--ink-2)">
        {`${record.pluginId} · ${record.reasons.join(", ")}`}
      </div>

      <pre className="max-h-32 overflow-auto rounded-md bg-(--code-bg) p-2 font-mono text-3xs text-(--ink)">
        {JSON.stringify(record.diffPreview, null, 2)}
      </pre>

      {/* Iron rule: PluginApprovalStore renders ONLY one-time Approve / Reject, never Always allow. */}
      <div className="flex items-center justify-end gap-2">
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={busy || view.isExpired}
          onClick={() => void onResolve(view.requestId, "reject")}
        >
          <XIcon className="size-3.5" />
          {m(COPY.reject)}
        </Button>
        <Button
          type="button"
          size="xs"
          variant="default"
          disabled={busy || view.isExpired}
          onClick={() => void onResolve(view.requestId, "approve")}
        >
          <CheckIcon className="size-3.5" />
          {m(COPY.approve)}
        </Button>
      </div>
    </div>
  );
}

function AuditLogEntryCard({ item }: { readonly item: V2ControlPlaneApprovalRecord }) {
  const m = useMessages();
  const timestamp = formatTimestamp(item.resolvedAt ?? item.expiresAt ?? item.createdAt);
  const badgeVariant =
    item.status === "approved"
      ? "success"
      : item.status === "expired"
        ? "warning"
        : ("error" as const);
  const statusLabel =
    item.status === "approved"
      ? m(COPY.statusApproved)
      : item.status === "expired"
        ? m(COPY.statusExpired)
        : m(COPY.statusRejected);

  return (
    <div
      data-cobyte-approval-id={item.requestId}
      data-cobyte-approval-status={item.status}
      className="flex flex-col gap-1 rounded-md border border-border/70 bg-(--v2-pg-bg) p-2.5 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <Badge variant="outline" size="sm">
            {item.kind}
          </Badge>
          <span className="font-medium text-(--ink)">{item.summary}</span>
        </div>
        <Badge variant={badgeVariant} size="sm">
          {statusLabel}
        </Badge>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-2xs text-(--ink-2)">
        <span>{`${item.requestId} · ${item.pluginId}`}</span>
        {timestamp ? <span>{timestamp}</span> : null}
      </div>

      {item.reasons.length > 0 ? (
        <div className="font-mono text-3xs text-(--ink-3)">{item.reasons.join(", ")}</div>
      ) : null}

      {item.resolvedBy ? (
        <div className="text-2xs text-(--ink-2)">
          {m(COPY.resolvedBy, { actor: item.resolvedBy })}
        </div>
      ) : null}

      {item.resolutionNote ? (
        <div
          data-cobyte-approval-note="true"
          className="rounded bg-(--code-bg) px-2 py-1 font-mono text-2xs text-(--ink-2)"
        >
          {item.resolutionNote}
        </div>
      ) : null}
    </div>
  );
}

export function V2PrivacyAndFirewallSettings({
  environmentId,
  environmentLabel,
  isLocalTarget,
  onApprovalsChanged,
}: V2PrivacyAndFirewallSettingsProps) {
  const m = useMessages();
  const nowMs = useNowSecond();
  const slotState = usePluginSlotState();
  const { environments } = useEnvironments();
  const runInvoke = useAtomCommand(pluginsInvokeCommand);

  const selectedEnvironment = environments.find((env) => env.environmentId === environmentId);
  const resolvedLocalTarget =
    isLocalTarget ?? isLocalEnvironmentApprovalTarget(selectedEnvironment);

  const refreshSeqRef = useRef(0);
  const [busy, setBusy] = useState(false);
  const [busyRelayApprovalId, setBusyRelayApprovalId] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [approvalsState, setApprovalsState] = useState<{
    readonly environmentId: EnvironmentId;
    readonly items: ReadonlyArray<V2ControlPlaneApprovalRecord>;
  } | null>(null);
  const [egressState, setEgressState] = useState<{
    readonly environmentId: EnvironmentId;
    readonly status: V2EgressStatusPayload | null;
  } | null>(null);
  const [egressProof, setEgressProof] = useState<V2EgressProofSummary | null>(null);

  const approvals =
    environmentId !== null && approvalsState?.environmentId === environmentId
      ? approvalsState.items
      : [];
  const egressStatus =
    environmentId !== null && egressState?.environmentId === environmentId
      ? egressState.status
      : null;

  const refreshSecurityState = useStableCallback(
    async (envId: EnvironmentId, reportError = true, payload: Record<string, unknown> = {}) => {
      const seq = ++refreshSeqRef.current;

      const [approvalsRes, egressRes] = await Promise.all([
        runInvoke({
          environmentId: envId,
          input: { pluginId: "builtin.control-plane", method: "listApprovals", payload },
        }),
        runInvoke({
          environmentId: envId,
          input: { pluginId: "builtin.egress-guard", method: "status", payload: {} },
        }),
      ]);
      if (refreshSeqRef.current !== seq) return;

      let nextApprovals: ReadonlyArray<V2ControlPlaneApprovalRecord> = [];
      if (AsyncResult.isSuccess(approvalsRes)) {
        nextApprovals = parseApprovalsPayload(approvalsRes.value.result);
      } else if (reportError) {
        setErrorText(m(COPY.loadError));
      }

      const nextEgressStatus =
        AsyncResult.isSuccess(egressRes) && egressRes.value.result
          ? (egressRes.value.result as V2EgressStatusPayload)
          : null;

      setApprovalsState({ environmentId: envId, items: nextApprovals });
      setEgressState({ environmentId: envId, status: nextEgressStatus });
      setPendingApprovalCount(
        nextApprovals.filter((item) => item.status === "pending").length,
        envId,
      );
    },
  );

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- loads live approvals and egress status when environment or control-plane revisions change
  useEffect(() => {
    if (!environmentId) return;
    const rev = slotState.configRevision;
    const approvalsRev = slotState.approvalsRevision;
    void refreshSecurityState(environmentId, false, { rev, approvalsRev });
    return () => {
      refreshSeqRef.current += 1;
    };
  }, [environmentId, refreshSecurityState, slotState.approvalsRevision, slotState.configRevision]);

  const handleRefresh = async () => {
    if (!environmentId) {
      setErrorText(m(COPY.noEnvironmentError));
      return;
    }
    setBusy(true);
    setErrorText(null);
    await refreshSecurityState(environmentId, true);
    setBusy(false);
  };

  const handleRunEgressProof = async () => {
    if (!environmentId) {
      setErrorText(m(COPY.noEnvironmentError));
      return;
    }
    setBusy(true);
    setErrorText(null);
    const res = await runInvoke({
      environmentId,
      input: { pluginId: "builtin.egress-guard", method: "runProof", payload: {} },
    });
    if (AsyncResult.isSuccess(res) && res.value.result) {
      setEgressProof(res.value.result as V2EgressProofSummary);
      await refreshSecurityState(environmentId, false);
    } else {
      setErrorText(m(COPY.egressProofError));
    }
    setBusy(false);
  };

  const handleResolveApproval = async (
    requestId: string,
    decision: ControlPlaneApprovalDecision,
  ) => {
    assertValidControlPlaneDecision(decision);
    if (!environmentId) {
      setErrorText(m(COPY.noEnvironmentError));
      return;
    }
    setBusy(true);
    setErrorText(null);
    const res = await runInvoke({
      environmentId,
      input: {
        pluginId: "builtin.control-plane",
        method: "resolveApproval",
        payload: { requestId, decision },
      },
    });
    if (!AsyncResult.isSuccess(res)) {
      const failure = AsyncResult.isFailure(res) ? squashAtomCommandFailure(res) : null;
      setErrorText(failure instanceof Error ? failure.message : m(COPY.resolveApprovalError));
    } else if (decision === "approve" && resolvedLocalTarget) {
      const resolution = res.value.result as
        | {
            readonly request?: {
              readonly kind?: string | undefined;
              readonly status?: string | undefined;
            };
            readonly hostResult?: {
              readonly clientSettingsPatch?: Readonly<Record<string, unknown>> | undefined;
            };
          }
        | undefined;
      const clientSettingsPatch = resolution?.hostResult?.clientSettingsPatch;
      if (
        resolution?.request?.status === "approved" &&
        resolution?.request?.kind === "config-sync" &&
        clientSettingsPatch &&
        typeof clientSettingsPatch === "object" &&
        !Array.isArray(clientSettingsPatch) &&
        Object.keys(clientSettingsPatch).length > 0
      ) {
        await persistClientSettingsPatchLazy(clientSettingsPatch as ClientSettingsPatch);
      }
    }
    await refreshSecurityState(environmentId, false);
    onApprovalsChanged?.();
    setBusy(false);
  };

  const handleResolveRelayApproval = async (
    connectionId: string,
    requestId: string,
    decision: ControlPlaneApprovalDecision,
  ) => {
    assertValidControlPlaneDecision(decision);
    const relayConnector = window.desktopBridge?.relayConnector;
    if (!relayConnector) return;
    setBusyRelayApprovalId(requestId);
    try {
      await relayConnector.respondHostApproval({ connectionId, requestId, decision });
      onApprovalsChanged?.();
    } catch (error) {
      toastManager.add({
        type: "error",
        title: m(COPY.relayResolveErrorTitle),
        description: error instanceof Error ? error.message : m(COPY.relayResolveErrorFallback),
      });
    }
    setBusyRelayApprovalId((cur) => (cur === requestId ? null : cur));
  };

  const pendingRecordsById = new Map<string, V2ControlPlaneApprovalRecord>();
  const pendingApprovalViews: V2ControlPlaneApprovalView[] = [];
  const auditHistory: V2ControlPlaneApprovalRecord[] = [];

  for (const item of approvals) {
    if (item.status === "pending") {
      pendingRecordsById.set(item.requestId, item);
      pendingApprovalViews.push(
        buildControlPlaneApprovalView(
          {
            requestId: item.requestId,
            pluginId: item.pluginId,
            actionLabel: item.summary,
            expiresAt: item.expiresAt,
            expiresAtMs: item.expiresAtMs,
            createdAtMs: item.createdAtMs,
            environmentId,
            kind: item.kind,
            summary: item.summary,
          },
          nowMs,
        ),
      );
    } else {
      auditHistory.push(item);
    }
  }

  const surfaceSnapshot = buildControlPlaneApprovalSurfaceSnapshot(pendingApprovalViews, {
    activeEnvironmentId: environmentId,
    nowMs,
  });

  const totalPendingCount =
    surfaceSnapshot.settingsCategory6.length + slotState.relayPendingApprovals.length;

  return (
    <div data-v2-settings-category="privacy-firewall" className="flex flex-col gap-6 text-(--ink)">
      {errorText ? (
        <div
          role="alert"
          className="rounded-lg border border-error/30 bg-error-surface px-3 py-2 text-xs text-error"
        >
          {errorText}
        </div>
      ) : null}

      {/* Immutable Zero-Telemetry Guarantee Card */}
      <section
        id="privacy"
        data-v2-zero-telemetry-locked="true"
        className="flex flex-col gap-3 rounded-xl border border-success/30 bg-(--v2-pg-bg-1) p-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <ShieldCheckIcon className="size-4 shrink-0 text-(--ok)" />
            <h2 className="text-sm font-semibold text-(--ink)">{m(COPY.zeroTelemetryTitle)}</h2>
          </div>
          <Badge variant="success" size="sm">
            <LockIcon className="size-3" />
            {m(COPY.zeroTelemetryBadge)}
          </Badge>
        </div>

        <p className="text-xs leading-relaxed text-(--ink-2)">{m(COPY.zeroTelemetryBody)}</p>

        <div className="flex flex-wrap gap-2 text-2xs text-(--ink-2)">
          <span className="inline-flex items-center gap-1 rounded-md bg-(--v2-pg-bg) px-2 py-1 shadow-(--aux-line)">
            <CheckIcon className="size-3 text-(--ok)" />
            {m(COPY.zeroTelemetryGuaranteeAnalytics)}
          </span>
          <span className="inline-flex items-center gap-1 rounded-md bg-(--v2-pg-bg) px-2 py-1 shadow-(--aux-line)">
            <CheckIcon className="size-3 text-(--ok)" />
            {m(COPY.zeroTelemetryGuaranteeCredentials)}
          </span>
          <span className="inline-flex items-center gap-1 rounded-md bg-(--v2-pg-bg) px-2 py-1 shadow-(--aux-line)">
            <CheckIcon className="size-3 text-(--ok)" />
            {m(COPY.zeroTelemetryGuaranteeIsolation)}
          </span>
        </div>
      </section>

      {/* Egress Guard L1 Firewall */}
      <section
        id="firewall"
        data-v2-egress-firewall="true"
        className="flex flex-col gap-3 rounded-xl border border-border/70 bg-(--v2-pg-bg-1) p-4"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex flex-col gap-0.5">
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-semibold text-(--ink)">{m(COPY.firewallSectionTitle)}</h2>
              {environmentLabel ? (
                <Badge variant="outline" size="sm">
                  {environmentLabel}
                </Badge>
              ) : null}
            </div>
            <p className="text-xs text-(--ink-2)">{m(COPY.firewallSectionDesc)}</p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={busy || !environmentId}
              onClick={() => void handleRefresh()}
            >
              <RefreshCwIcon className="size-3.5" />
              {m(COPY.refresh)}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="default"
              disabled={busy || !environmentId}
              onClick={() => void handleRunEgressProof()}
            >
              {m(COPY.runEgressProof)}
            </Button>
          </div>
        </div>

        <PluginNodeRenderer node={buildEgressKpiNode(egressStatus, egressProof, m)} />

        {egressProof?.detachedAllBlock?.probes && egressProof.detachedAllBlock.probes.length > 0 ? (
          <div className="flex flex-col gap-1.5 rounded-lg border border-border/60 bg-(--v2-pg-bg) p-3 text-xs">
            <div className="font-medium text-(--ink)">{m(COPY.egressProofProbesTitle)}</div>
            <div className="flex flex-wrap gap-1.5">
              {egressProof.detachedAllBlock.probes.map((probe) => (
                <Badge key={probe.name} variant={probe.blocked ? "success" : "warning"} size="sm">
                  {`${probe.name}: ${
                    probe.blocked ? m(COPY.egressProbeBlocked) : m(COPY.egressProbeAllowed)
                  }`}
                </Badge>
              ))}
            </div>
          </div>
        ) : null}

        {egressStatus?.disclosures ? (
          <div className="flex flex-col gap-1.5 rounded-lg border border-border/60 bg-(--v2-pg-bg) p-3 text-xs text-(--ink-2)">
            <div className="font-medium text-(--ink)">{m(COPY.egressDisclosuresTitle)}</div>
            <p>{egressStatus.disclosures.coverageScope}</p>
            <p>{egressStatus.disclosures.verifiablePromise}</p>
            <p>{egressStatus.disclosures.tierMatrix}</p>
          </div>
        ) : null}
      </section>

      {/* 10-Minute TTL Privileged PluginApprovalStore Queue */}
      <section
        id="approvals"
        data-cobyte-approvals-section="true"
        className={
          totalPendingCount > 0
            ? "flex flex-col gap-3 rounded-xl border border-warning/45 bg-(--v2-pg-bg-1) p-4"
            : "flex flex-col gap-3 rounded-xl border border-border/70 bg-(--v2-pg-bg-1) p-4"
        }
      >
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="flex flex-col gap-0.5">
            <div className="flex items-center gap-2">
              <ShieldAlertIcon
                className={
                  totalPendingCount > 0
                    ? "size-4 shrink-0 text-(--warn)"
                    : "size-4 shrink-0 text-(--ink-3)"
                }
              />
              <h2 className="text-sm font-semibold text-(--ink)">
                {m(COPY.approvalsSectionTitle)}
              </h2>
              {totalPendingCount > 0 ? (
                <Badge variant="warning" size="sm">
                  {m(COPY.approvalsPendingCount, { count: totalPendingCount })}
                </Badge>
              ) : null}
            </div>
            <p className="text-xs text-(--ink-2)">{m(COPY.approvalsSectionDesc)}</p>
          </div>
        </div>

        {surfaceSnapshot.settingsCategory6.length > 0 ? (
          <div data-cobyte-pending-approvals-list="true" className="flex flex-col gap-2">
            {surfaceSnapshot.settingsCategory6.map((view) => {
              const record = pendingRecordsById.get(view.requestId);
              if (!record) return null;
              return (
                <PendingControlPlaneApprovalCard
                  key={view.requestId}
                  view={view}
                  record={record}
                  busy={busy}
                  onResolve={handleResolveApproval}
                />
              );
            })}
          </div>
        ) : slotState.relayPendingApprovals.length === 0 ? (
          <p className="rounded-lg bg-(--v2-pg-bg) px-3 py-2.5 text-xs text-(--ink-2) shadow-(--aux-line)">
            {m(COPY.approvalsEmpty)}
          </p>
        ) : null}

        {slotState.relayPendingApprovals.length > 0 ? (
          <div data-cobyte-relay-approvals-list="true" className="flex flex-col gap-2 pt-1">
            <div className="text-2xs font-medium text-(--ink-2)">
              {m(COPY.relayApprovalsHeading)}
            </div>
            {slotState.relayPendingApprovals.map((entry) => {
              const isRelayBusy = busyRelayApprovalId === entry.approval.requestId;
              return (
                <div
                  key={`${entry.connectionId}:${entry.approval.requestId}`}
                  data-cobyte-relay-approval-alert={entry.approval.requestId}
                  data-v2-approval-contract="plugin-control-plane"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/40 bg-(--v2-pg-bg) p-3 text-xs"
                >
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="font-medium text-(--ink)">
                      {`${entry.hostLabel}: ${entry.approval.summary}`}
                    </span>
                    <span className="font-mono text-2xs text-(--ink-3)">
                      {entry.approval.requestId}
                    </span>
                  </div>
                  {entry.access !== "read" ? (
                    <div className="flex shrink-0 items-center gap-2">
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={isRelayBusy}
                        onClick={() =>
                          void handleResolveRelayApproval(
                            entry.connectionId,
                            entry.approval.requestId,
                            "reject",
                          )
                        }
                      >
                        <XIcon className="size-3.5" />
                        {m(COPY.reject)}
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="default"
                        disabled={isRelayBusy}
                        onClick={() =>
                          void handleResolveRelayApproval(
                            entry.connectionId,
                            entry.approval.requestId,
                            "approve",
                          )
                        }
                      >
                        <CheckIcon className="size-3.5" />
                        {m(COPY.approve)}
                      </Button>
                    </div>
                  ) : (
                    <Badge variant="outline" size="sm">
                      {m(COPY.relayReadOnlyNote)}
                    </Badge>
                  )}
                </div>
              );
            })}
          </div>
        ) : null}
      </section>

      {/* Tamper-Evident Hash-Chained Audit Log */}
      <section
        id="audit-log"
        data-v2-audit-log="true"
        className="flex flex-col gap-3 rounded-xl border border-border/70 bg-(--v2-pg-bg-1) p-4"
      >
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="flex flex-col gap-0.5">
            <div className="flex items-center gap-2">
              <FileTextIcon className="size-4 shrink-0 text-(--ink-3)" />
              <h2 className="text-sm font-semibold text-(--ink)">{m(COPY.auditSectionTitle)}</h2>
            </div>
            <p className="text-xs text-(--ink-2)">{m(COPY.auditSectionDesc)}</p>
          </div>
          <code className="rounded bg-(--code-bg) px-2 py-0.5 font-mono text-3xs text-(--ink-2)">
            {m(COPY.auditFilePathHint)}
          </code>
        </div>

        {auditHistory.length > 0 ? (
          <div data-cobyte-resolved-approvals-list="true" className="flex flex-col gap-2">
            {auditHistory.map((item) => (
              <AuditLogEntryCard key={item.requestId} item={item} />
            ))}
          </div>
        ) : (
          <p className="rounded-lg bg-(--v2-pg-bg) px-3 py-2.5 font-mono text-2xs text-(--ink-3) shadow-(--aux-line)">
            {m(COPY.auditEmpty)}
          </p>
        )}
      </section>
    </div>
  );
}
