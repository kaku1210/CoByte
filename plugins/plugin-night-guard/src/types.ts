import type { JsonNode } from "@cobyte/plugin-ui-renderer/protocol";
import type { SurfaceEvents } from "@cobyte/surface-bridge";

import type { NIGHT_GUARD_PLUGIN_ID, NightGuardConfig } from "./config.ts";
import type { ManualQuietOverride, QuietWindowEvaluation } from "./quietWindow.ts";

export type NightGuardEventKind =
  | "task-completed"
  | "task-progress"
  | "scheduled-run"
  | "error"
  | "approval-required"
  | "artifact"
  | "system";

export type NightGuardEventSeverity = "info" | "warning" | "error" | "critical";

export interface NightGuardArtifactSummary {
  readonly name: string;
  readonly path?: string | undefined;
  readonly kind?: string | undefined;
  readonly summary?: string | undefined;
}

export interface NightGuardEvent {
  readonly eventId: string;
  readonly kind: NightGuardEventKind;
  readonly severity: NightGuardEventSeverity;
  readonly riskLevel?: "normal" | "high" | undefined;
  readonly projectId?: string | undefined;
  readonly projectName?: string | undefined;
  readonly threadId?: string | undefined;
  readonly requestId?: string | undefined;
  readonly scheduledTaskId?: string | undefined;
  readonly scheduledTaskName?: string | undefined;
  readonly title: string;
  readonly summary: string;
  readonly artifacts?: ReadonlyArray<NightGuardArtifactSummary> | undefined;
  readonly tags?: ReadonlyArray<string> | undefined;
  readonly timestampMs: number;
}

export interface QueuedNightGuardEvent extends NightGuardEvent {
  readonly windowId: string;
  readonly disposition: "folded" | "breakthrough";
  readonly breakthroughReason?: string | undefined;
  readonly approvalResolved?: boolean | undefined;
}

export interface ChannelDeliveryOutcome {
  readonly channel: string;
  readonly delivered: boolean;
  readonly skippedReason?: string | undefined;
  readonly error?: string | undefined;
}

export interface NotificationDecision {
  readonly eventId: string;
  readonly windowId: string | undefined;
  readonly decision: "pass-through" | "deliver-now" | "breakthrough" | "folded" | "duplicate";
  readonly reason: string;
  readonly deliveries: ReadonlyArray<ChannelDeliveryOutcome>;
}

export interface MorningDigestProjectSummary {
  readonly projectId: string;
  readonly projectName: string;
  readonly completedCount: number;
  readonly failedCount: number;
  readonly pendingApprovalCount: number;
  readonly scheduledRunCount: number;
  readonly artifactCount: number;
  readonly latestSummary: string;
}

export interface MorningDigestFailureItem {
  readonly eventId: string;
  readonly projectName: string;
  readonly title: string;
  readonly summary: string;
  readonly severity: NightGuardEventSeverity;
  readonly threadId?: string | undefined;
  readonly timestampMs: number;
  readonly brokeThrough: boolean;
}

export interface MorningDigestApprovalItem {
  readonly eventId: string;
  readonly requestId?: string | undefined;
  readonly projectName: string;
  readonly title: string;
  readonly riskLevel: "normal" | "high";
  readonly threadId?: string | undefined;
  readonly timestampMs: number;
}

export interface MorningDigestArtifactItem {
  readonly name: string;
  readonly projectName: string;
  readonly path?: string | undefined;
  readonly kind?: string | undefined;
  readonly summary?: string | undefined;
}

export interface MorningDigest {
  readonly digestId: string;
  readonly windowId: string;
  readonly idempotencyKey: string;
  readonly revision: number;
  readonly trigger: "quiet-end" | "manual";
  readonly generatedAtMs: number;
  readonly generatedAtIso: string;
  readonly timezone: string;
  readonly totalEvents: number;
  readonly completedCount: number;
  readonly failedCount: number;
  readonly pendingApprovalCount: number;
  readonly scheduledRunCount: number;
  readonly foldedCount: number;
  readonly breakthroughCount: number;
  readonly projects: ReadonlyArray<MorningDigestProjectSummary>;
  readonly failures: ReadonlyArray<MorningDigestFailureItem>;
  readonly pendingApprovals: ReadonlyArray<MorningDigestApprovalItem>;
  readonly artifactHighlights: ReadonlyArray<MorningDigestArtifactItem>;
  readonly acknowledged: boolean;
  readonly card: JsonNode;
  readonly plainText: string;
}

export interface DockPanelUiCommand {
  readonly action: "open_dock_panel";
  readonly pluginId: typeof NIGHT_GUARD_PLUGIN_ID;
  readonly node: JsonNode;
}

export interface DigestEmitResult {
  readonly emitted: boolean;
  readonly alreadyEmitted: boolean;
  readonly idempotentReplay: boolean;
  readonly digest: MorningDigest | undefined;
  readonly deliveries: ReadonlyArray<ChannelDeliveryOutcome>;
  readonly dockUiCommand?: DockPanelUiCommand | undefined;
  readonly reason: string;
}

export interface BotDigestMessage {
  readonly channelPluginId: string;
  readonly title: string;
  readonly text: string;
  readonly kind: "urgent-alert" | "morning-digest";
  readonly eventId?: string | undefined;
  readonly digestId?: string | undefined;
}

/** Host-provided routing bridge so Night Guard never hardcodes network calls or secrets. */
export interface NightGuardDeliveryBridge {
  readonly isChannelEnabled: (channelId: string) => Promise<boolean> | boolean;
  readonly emitSurfaceNotify?: (payload: SurfaceEvents["surface.notify"]) => Promise<void> | void;
  readonly emitSurfacePush?: (payload: SurfaceEvents["surface.push"]) => Promise<void> | void;
  readonly sendBotChannelMessage?: (message: BotDigestMessage) =>
    | Promise<{ readonly delivered: boolean; readonly error?: string | undefined }>
    | {
        readonly delivered: boolean;
        readonly error?: string | undefined;
      };
  readonly emitDockPanel?: (command: DockPanelUiCommand) => Promise<void> | void;
}

export interface NightGuardStatusSnapshot {
  readonly pluginId: typeof NIGHT_GUARD_PLUGIN_ID;
  readonly enabled: boolean;
  readonly config: NightGuardConfig;
  readonly quietWindow: QuietWindowEvaluation;
  readonly manualOverride: ManualQuietOverride | undefined;
  readonly queuedEventCount: number;
  readonly activeWindowQueuedCount: number;
  readonly pendingApprovalCount: number;
  readonly lastDigestId: string | undefined;
  readonly lastDigestWindowId: string | undefined;
  readonly lastDigestGeneratedAtIso: string | undefined;
  readonly lastConfigDiagnostic: string | undefined;
}

export interface EmittedWindowRecord {
  readonly windowId: string;
  readonly digestId: string;
  readonly idempotencyKey: string;
  readonly revision: number;
  readonly emittedAtMs: number;
}

export interface NightGuardPersistedState {
  readonly schemaVersion: 1;
  readonly queuedEvents: ReadonlyArray<QueuedNightGuardEvent>;
  readonly emittedWindows: Readonly<Record<string, EmittedWindowRecord>>;
  readonly digestHistory: ReadonlyArray<MorningDigest>;
  readonly manualOverride?: ManualQuietOverride | undefined;
}

export const EMPTY_NIGHT_GUARD_STATE: NightGuardPersistedState = {
  schemaVersion: 1,
  queuedEvents: [],
  emittedWindows: {},
  digestHistory: [],
};
