/**
 * CoByte V2 Blocks 2/3/4 integration bridge for ChatView: wires V2SessionHeader,
 * V2DraftIsolationStrip, V2TaskProgressMicroBar, V2QuotaCooldownRibbon, and
 * V2SeparatedApprovalRibbons to live server/plugin/layout state.
 */
import type { ContextWindowSnapshot } from "@cobyte/client-runtime/state/context-window";
import { createEnvironmentRpcCommand } from "@cobyte/client-runtime/state/runtime";
import type { ThreadStructure } from "@cobyte/client-runtime/state/shell";
import type { ThreadPendingApproval } from "@cobyte/client-runtime/state/thread-requests";
import {
  WS_METHODS,
  type EditorId,
  type EnvironmentId,
  type ProjectScript,
  type ProviderApprovalDecision,
  type ResolvedKeybindingsConfig,
  type RunId,
  type RuntimeRequestId,
  type ScopedThreadRef,
  type ThreadId,
} from "@cobyte/contracts";
import * as DateTime from "effect/DateTime";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react";
import React, { memo, useEffect, useState } from "react";

import { connectionAtomRuntime } from "~/connection/runtime";
import {
  assertValidControlPlaneDecision,
  buildControlPlaneApprovalSurfaceSnapshot,
  buildControlPlaneApprovalView,
  buildProviderRuntimeApprovalView,
  type ControlPlaneApprovalDecision,
  type V2ControlPlaneApprovalView,
} from "~/lib/v2ApprovalContracts";
import { executeV2SideChatClose } from "~/lib/v2SideChatLifecycle";
import { usePluginSlotState } from "~/components/plugin/PluginSlotStore";
import ProjectScriptsControl, {
  type NewProjectScriptInput,
  type ProjectScriptActionResult,
} from "~/components/ProjectScriptsControl";
import { toastManager } from "~/components/ui/toast";
import { useWorkspaceLayoutStore } from "~/components/workspace/workspaceLayoutStore";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { vcsEnvironment } from "~/state/vcs";
import { OpenInPicker } from "../OpenInPicker";
import { ThreadAutomationsPanel } from "../ThreadAutomationsPanel";
import { ThreadDetailsNote } from "../ThreadDetailsNote";
import { ThreadServersPanel } from "../ThreadServersPanel";
import { deriveThreadTasks } from "../threadTasks";
import { ThreadUsageSummary } from "../ThreadUsageSummary";
import {
  V2DraftIsolationStrip,
  V2PinnedComposerRibbons,
  type V2ControlPlaneApproval,
  type V2ProviderApproval,
  type V2QuotaCooldown,
  type V2TaskProgress,
} from "./V2PinnedComposerRibbons";
import {
  V2SessionHeader,
  type V2BranchMenuState,
  type V2LiveBadge,
  type V2SessionStatus,
} from "./V2SessionHeader";

const controlPlaneInvokeCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "cobyte:v2:control-plane-approvals",
  tag: WS_METHODS.pluginsInvoke,
});

interface RawControlPlaneApprovalRecord {
  readonly requestId?: unknown;
  readonly status?: unknown;
  readonly pluginId?: unknown;
  readonly kind?: unknown;
  readonly summary?: unknown;
  readonly expiresAt?: unknown;
  readonly expiresAtMs?: unknown;
  readonly createdAtMs?: unknown;
}

function parseControlPlaneApprovals(
  raw: unknown,
  environmentId: EnvironmentId,
  nowMs: number,
): ReadonlyArray<V2ControlPlaneApprovalView> {
  if (!Array.isArray(raw)) return [];
  const views: V2ControlPlaneApprovalView[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const record = item as RawControlPlaneApprovalRecord;
    if (record.status !== "pending" || typeof record.requestId !== "string") continue;
    const summary =
      typeof record.summary === "string" && record.summary.trim().length > 0
        ? record.summary.trim()
        : "High-risk CoByte change requires approval";
    views.push(
      buildControlPlaneApprovalView(
        {
          requestId: record.requestId,
          pluginId: typeof record.pluginId === "string" ? record.pluginId : "builtin.control-plane",
          actionLabel: summary,
          summary,
          environmentId,
          ...(typeof record.kind === "string" ? { kind: record.kind } : {}),
          ...(typeof record.expiresAt === "string" ? { expiresAt: record.expiresAt } : {}),
          ...(typeof record.expiresAtMs === "number" ? { expiresAtMs: record.expiresAtMs } : {}),
          ...(typeof record.createdAtMs === "number" ? { createdAtMs: record.createdAtMs } : {}),
        },
        nowMs,
      ),
    );
  }
  return views;
}

function useV2ControlPlaneApprovals(environmentId: EnvironmentId) {
  const gt = useGT();
  const { approvalsRevision, latestPendingApproval } = usePluginSlotState();
  const runInvoke = useAtomCommand(controlPlaneInvokeCommand, { reportFailure: false });
  const [approvals, setApprovals] = useState<ReadonlyArray<V2ControlPlaneApprovalView>>([]);
  const [nowMs, setNowMs] = useState(() => Date.now());

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- hydrates pending control-plane approvals from builtin.control-plane whenever the approval revision or environment changes
  useEffect(() => {
    if (approvalsRevision < 0) return;
    let cancelled = false;
    void (async () => {
      const result = await runInvoke({
        environmentId,
        input: {
          pluginId: "builtin.control-plane",
          method: "listApprovals",
          payload: {},
        },
      });
      if (cancelled) return;
      if (AsyncResult.isSuccess(result)) {
        setApprovals(parseControlPlaneApprovals(result.value.result, environmentId, Date.now()));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [approvalsRevision, environmentId, runInvoke]);

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- ticks TTL countdown once per 15s while a control-plane approval is pending
  useEffect(() => {
    if (approvals.length === 0 && !latestPendingApproval) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, [approvals.length, latestPendingApproval]);

  const combined: V2ControlPlaneApprovalView[] = [...approvals];
  if (
    latestPendingApproval &&
    (latestPendingApproval.environmentId === null ||
      latestPendingApproval.environmentId === environmentId)
  ) {
    combined.push(
      buildControlPlaneApprovalView(
        {
          requestId: latestPendingApproval.requestId,
          pluginId: latestPendingApproval.pluginId,
          actionLabel:
            latestPendingApproval.summary || gt("High-risk CoByte change requires human approval"),
          summary:
            latestPendingApproval.summary || gt("High-risk CoByte change requires human approval"),
          environmentId: latestPendingApproval.environmentId ?? environmentId,
          kind: latestPendingApproval.kind,
          ...(latestPendingApproval.expiresAt
            ? { expiresAt: latestPendingApproval.expiresAt }
            : {}),
        },
        nowMs,
      ),
    );
  }

  const snapshot = buildControlPlaneApprovalSurfaceSnapshot(combined, {
    activeEnvironmentId: environmentId,
    nowMs,
    excludeExpired: true,
  });

  const resolveControlPlaneApproval = async (
    requestId: string,
    decision: ControlPlaneApprovalDecision,
  ) => {
    assertValidControlPlaneDecision(decision);
    const result = await runInvoke({
      environmentId,
      input: {
        pluginId: "builtin.control-plane",
        method: "resolveApproval",
        payload: { requestId, decision },
      },
    });
    if (AsyncResult.isSuccess(result)) {
      setApprovals((prev) => prev.filter((item) => item.requestId !== requestId));
    } else {
      toastManager.add({
        type: "error",
        title: gt("Could not resolve approval"),
      });
    }
  };

  return {
    activeControlPlaneApproval: snapshot.activeRibbon,
    backgroundControlPlaneApprovals: snapshot.backgroundRibbon,
    resolveControlPlaneApproval,
  };
}

export interface V2SessionHeaderBridgeProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly threadRef: ScopedThreadRef | null;
  readonly title: string;
  readonly isDraft: boolean;
  readonly isServerThread: boolean;
  readonly isSideChat: boolean;
  readonly parentTitle?: string | undefined;
  readonly parentThreadId?: ThreadId | undefined;
  readonly onNavigateToParent?: (() => void) | undefined;
  readonly draftProjectName?: string | undefined;
  readonly onSwitchDraftProject?: (() => void) | undefined;
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly gitCwd: string | null;
  readonly isGitRepo: boolean;
  readonly dirtyFilesCount: number;
  readonly dirtyAdded: number;
  readonly dirtyRemoved: number;
  readonly pushCount: number;
  readonly prNumber?: number | undefined;
  readonly prCiState?: "passing" | "failing" | "pending" | undefined;
  readonly onOpenDiff: () => void;
  readonly onOpenPr?: (() => void) | undefined;
  readonly onSwitchBranch?: ((branch: string) => void) | undefined;
  readonly onMoveToWorktree?: (() => void) | undefined;
  readonly onCommit?: (() => void) | undefined;
  readonly onPush?: (() => void) | undefined;
  readonly availableEditors: ReadonlyArray<EditorId>;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly showOpenInPicker: boolean;
  readonly projectScripts: ReadonlyArray<ProjectScript>;
  readonly preferredScriptId: string | null;
  readonly onRunProjectScript: (script: ProjectScript) => void;
  readonly onAddProjectScript: (input: NewProjectScriptInput) => Promise<ProjectScriptActionResult>;
  readonly onUpdateProjectScript: (
    scriptId: string,
    input: NewProjectScriptInput,
  ) => Promise<ProjectScriptActionResult>;
  readonly onDeleteProjectScript: (scriptId: string) => Promise<ProjectScriptActionResult>;
  readonly contextWindow: ContextWindowSnapshot | null;
  readonly onOpenUsageDetails: () => void;
  readonly isWorking: boolean;
  readonly hasPendingApproval: boolean;
  readonly hasError: boolean;
  readonly activeSubagentCount: number;
  readonly subagentPreviewLines: ReadonlyArray<string>;
  readonly activeTerminalCount: number;
  readonly terminalPreviewLines: ReadonlyArray<string>;
  readonly activeSideChatCount: number;
  readonly sideChatPreviewLines: ReadonlyArray<string>;
  readonly hasMessagesOrRuns: boolean;
  readonly canOperateThread: boolean;
  readonly latestMergeBackRunId?: RunId | undefined;
  readonly onOpenFind?: (() => void) | undefined;
  readonly onOpenTerminal: () => void;
  readonly onOpenSideChat?: (() => void) | undefined;
}

export const V2SessionHeaderBridge = memo(function V2SessionHeaderBridge(
  props: V2SessionHeaderBridgeProps,
) {
  const gt = useGT();
  const layout = useWorkspaceLayoutStore((state) => state.layout);
  const updateMetadata = useAtomCommand(threadEnvironment.updateMetadata, { reportFailure: false });
  const mergeBack = useAtomCommand(threadEnvironment.mergeBack, { reportFailure: false });
  const deleteThread = useAtomCommand(threadEnvironment.delete, { reportFailure: false });
  const switchRef = useAtomCommand(vcsEnvironment.switchRef, { reportFailure: false });

  const status: V2SessionStatus = props.hasPendingApproval
    ? "approval"
    : props.hasError
      ? "error"
      : props.isWorking
        ? "running"
        : "idle";

  const panelEntry = Object.values(layout.panels).find(
    (panel) =>
      panel.kind === "session" &&
      panel.threadId === props.threadId &&
      panel.environmentId === props.environmentId,
  );
  const floatingGroup = layout.floats.find((group) =>
    group.tabs.some(
      (tab) =>
        tab.kind === "session" &&
        tab.threadId === props.threadId &&
        tab.environmentId === props.environmentId,
    ),
  );
  const floatingTab = floatingGroup?.tabs.find(
    (tab) =>
      tab.kind === "session" &&
      tab.threadId === props.threadId &&
      tab.environmentId === props.environmentId,
  );
  const panelId = panelEntry?.id ?? floatingTab?.id ?? null;
  const isDocked = floatingGroup === undefined;

  const branchMenu: V2BranchMenuState | null =
    props.isDraft || !props.isGitRepo || !props.branch
      ? null
      : {
          mode: props.worktreePath ? "worktree" : "local",
          path: props.worktreePath ?? props.gitCwd ?? undefined,
          onCopyPath: () => {
            const targetPath = props.worktreePath ?? props.gitCwd;
            if (!targetPath || !navigator.clipboard?.writeText) return;
            void navigator.clipboard.writeText(targetPath);
          },
          dirty: {
            files: props.dirtyFilesCount,
            added: props.dirtyAdded,
            removed: props.dirtyRemoved,
          },
          onOpenDiff: props.onOpenDiff,
          branches: [props.branch],
          onSwitchBranch: (nextBranch) => {
            if (props.onSwitchBranch) {
              props.onSwitchBranch(nextBranch);
              return;
            }
            if (!props.gitCwd) return;
            void switchRef({
              environmentId: props.environmentId,
              input: { cwd: props.gitCwd, refName: nextBranch },
            });
          },
          onMoveToWorktree: props.onMoveToWorktree,
          canCommit: props.dirtyFilesCount > 0 && props.onCommit !== undefined,
          onCommit: () => props.onCommit?.(),
          pushCount: props.pushCount,
          onPush: () => props.onPush?.(),
          ...(props.prNumber !== undefined
            ? {
                pr: {
                  number: props.prNumber,
                  ciState: props.prCiState ?? "pending",
                },
                onOpenPr: props.onOpenPr,
              }
            : {}),
        };

  const badges: V2LiveBadge[] = [
    {
      kind: "subagents",
      count: props.activeSubagentCount,
      previewLines: props.subagentPreviewLines,
      onOpen: () => {
        useWorkspaceLayoutStore.getState().openPanel({
          kind: "workspace-inspector",
          environmentId: props.environmentId,
          threadId: props.threadId,
        });
      },
    },
    {
      kind: "processes",
      count: props.activeTerminalCount,
      previewLines: props.terminalPreviewLines,
      onOpen: props.onOpenTerminal,
    },
    {
      kind: "sidechats",
      count: props.activeSideChatCount,
      previewLines: props.sideChatPreviewLines,
      onOpen: () => props.onOpenSideChat?.(),
    },
  ];

  const contextPct =
    props.contextWindow?.maxTokens != null && props.contextWindow.maxTokens > 0
      ? Math.round((props.contextWindow.usedTokens / props.contextWindow.maxTokens) * 100)
      : null;

  const usageFootnoteText =
    contextPct !== null ? gt("Context {pct}% ·", { pct: contextPct }) : gt("Context ·");

  const handleRenameTitle = props.isServerThread
    ? (nextTitle: string) => {
        void updateMetadata({
          environmentId: props.environmentId,
          input: {
            threadId: props.threadId,
            title: nextTitle,
          },
        });
      }
    : undefined;

  const handleMergeBack =
    props.isSideChat && props.parentThreadId && props.latestMergeBackRunId
      ? () => {
          void mergeBack({
            environmentId: props.environmentId,
            input: {
              sourceThreadId: props.threadId,
              targetThreadId: props.parentThreadId!,
              runId: props.latestMergeBackRunId!,
            },
          });
        }
      : undefined;

  const handleToggleFloat = () => {
    const store = useWorkspaceLayoutStore.getState();
    if (!isDocked && floatingGroup) {
      store.dockFloatingGroupToTree(floatingGroup.id, store.layout.activeGroupId, "center");
      return;
    }
    if (panelId) {
      store.tearOffPanelToFloat(panelId);
    }
  };

  const handlePark = () => {
    const store = useWorkspaceLayoutStore.getState();
    if (!panelId) return;
    if (props.isSideChat) {
      void executeV2SideChatClose(
        {
          panelId,
          layout: store.layout,
          environmentId: props.environmentId,
          threadId: props.isServerThread ? props.threadId : null,
          parentThreadId: props.parentThreadId ?? null,
          isSideChat: true,
          canOperateOrchestration: props.canOperateThread,
          hasMessagesOrRuns: props.hasMessagesOrRuns,
        },
        {
          applyLayout: (nextLayout) => useWorkspaceLayoutStore.setState({ layout: nextLayout }),
          deleteThread: (request) =>
            deleteThread({
              environmentId: request.environmentId as EnvironmentId,
              input: {
                threadId: request.input.threadId as ThreadId,
                onlyIfUnused: request.input.onlyIfUnused,
              },
            }),
        },
      );
      return;
    }
    store.closeOrRestoreLastPanel(panelId);
  };

  return (
    <V2SessionHeader
      status={status}
      title={props.title}
      isDraft={props.isDraft}
      draftProjectName={props.draftProjectName}
      onSwitchDraftProject={props.onSwitchDraftProject}
      onRenameTitle={handleRenameTitle}
      isSideChat={props.isSideChat}
      parentTitle={props.parentTitle}
      onNavigateToParent={props.onNavigateToParent}
      onMergeBack={handleMergeBack}
      branch={props.branch ?? undefined}
      prNumber={props.prNumber}
      branchMenu={branchMenu}
      slots={{
        openInEditor: {
          label: gt("Editor"),
          onOpen: () => undefined,
          menuSlot:
            props.showOpenInPicker && props.gitCwd ? (
              <div className="p-1">
                <OpenInPicker
                  environmentId={props.environmentId}
                  keybindings={props.keybindings}
                  availableEditors={props.availableEditors}
                  openInCwd={props.gitCwd}
                />
              </div>
            ) : undefined,
        },
        projectScripts: {
          summary:
            props.projectScripts.length > 0
              ? gt("{count} scripts", { count: props.projectScripts.length })
              : gt("Project scripts"),
          onOpen: () => undefined,
          menuSlot:
            props.projectScripts.length > 0 ? (
              <div className="p-1">
                <ProjectScriptsControl
                  environmentId={props.environmentId}
                  scripts={props.projectScripts}
                  preferredScriptId={props.preferredScriptId}
                  onRunScript={props.onRunProjectScript}
                  onAddScript={props.onAddProjectScript}
                  onUpdateScript={props.onUpdateProjectScript}
                  onDeleteScript={props.onDeleteProjectScript}
                />
              </div>
            ) : undefined,
        },
        threadUtilities: {
          onOpen: () => undefined,
          flyoutSlot: props.threadRef ? (
            <div className="flex max-h-80 w-72 flex-col gap-1 overflow-y-auto p-1">
              <ThreadDetailsNote threadRef={props.threadRef} />
              <ThreadServersPanel environmentId={props.environmentId} threadId={props.threadId} />
              <ThreadAutomationsPanel
                environmentId={props.environmentId}
                threadId={props.threadId}
              />
              <ThreadUsageSummary threadRef={props.threadRef} />
            </div>
          ) : undefined,
        },
        usageFootnote: {
          text: usageFootnoteText,
          onOpen: props.onOpenUsageDetails,
        },
      }}
      badges={badges}
      showFloatToggle={panelId !== null}
      isDocked={isDocked}
      onToggleFloat={handleToggleFloat}
      canClose={panelId !== null}
      onPark={handlePark}
      onFind={props.onOpenFind}
    />
  );
});

export interface V2ComposerRibbonsBridgeProps {
  readonly environmentId: EnvironmentId;
  readonly isDraft: boolean;
  readonly envMode: "local" | "worktree";
  readonly branchLabel: string;
  readonly machineLabel?: string | undefined;
  readonly prNumber?: number | undefined;
  readonly onSwitchMachine?: (() => void) | undefined;
  readonly onToggleIsolation: () => void;
  readonly projection: ThreadStructure | null | undefined;
  readonly onExpandTaskList: () => void;
  readonly cooldownReason?: string | null | undefined;
  readonly onSwitchFallback?: (() => void) | undefined;
  readonly activePendingApproval: ThreadPendingApproval | null;
  readonly onRespondToProviderApproval: (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
  ) => void;
}

export const V2ComposerRibbonsBridge = memo(function V2ComposerRibbonsBridge({
  environmentId,
  isDraft,
  envMode,
  branchLabel,
  machineLabel,
  prNumber,
  onSwitchMachine,
  onToggleIsolation,
  projection,
  onExpandTaskList,
  cooldownReason,
  onSwitchFallback,
  activePendingApproval,
  onRespondToProviderApproval,
}: V2ComposerRibbonsBridgeProps) {
  const gt = useGT();
  const [cooldownSnoozed, setCooldownSnoozed] = useState(false);
  const { activeControlPlaneApproval, resolveControlPlaneApproval } =
    useV2ControlPlaneApprovals(environmentId);

  const taskProgress: V2TaskProgress | null = (() => {
    if (!projection) return null;
    const plans = new Map(projection.plans.map((plan) => [plan.id, plan]));
    const tasks = deriveThreadTasks(
      projection.turnItems.map((item) => {
        const plan = item.type === "todo_list" ? plans.get(item.planId) : undefined;
        return {
          id: item.id,
          runId: item.runId,
          providerThreadId: item.providerThreadId ?? null,
          type: item.type,
          at: item.startedAt ? DateTime.toEpochMillis(item.startedAt) : Number.NaN,
          ...(item.type === "todo_list"
            ? {
                steps: item.steps.map((step) => {
                  const timed =
                    plan?.kind === "todo_list"
                      ? plan.steps.find(
                          (entry) =>
                            entry.id === step.id &&
                            entry.text === step.text &&
                            entry.status === step.status,
                        )
                      : undefined;
                  return timed ?? step;
                }),
              }
            : {}),
        };
      }),
    );
    if (tasks.length === 0) return null;
    const done = tasks.filter((task) => task.status === "completed").length;
    const current =
      tasks.find((task) => task.status === "running") ??
      tasks.find((task) => task.status !== "completed") ??
      tasks[tasks.length - 1];
    return {
      done,
      total: tasks.length,
      currentStepLabel: current?.text ?? "",
      allDone: done >= tasks.length,
      onExpand: onExpandTaskList,
    };
  })();

  const cooldown: V2QuotaCooldown | null =
    cooldownReason && !cooldownSnoozed
      ? {
          reason: cooldownReason,
          onSwitchFallback,
          onSnooze: () => setCooldownSnoozed(true),
        }
      : null;

  const controlPlaneApproval: V2ControlPlaneApproval | null = activeControlPlaneApproval
    ? {
        requestId: activeControlPlaneApproval.requestId,
        summary: activeControlPlaneApproval.summary ?? activeControlPlaneApproval.actionLabel,
        ttlSeconds: Math.ceil(activeControlPlaneApproval.remainingMs / 1000),
        onApprove: () =>
          void resolveControlPlaneApproval(activeControlPlaneApproval.requestId, "approve"),
        onReject: () =>
          void resolveControlPlaneApproval(activeControlPlaneApproval.requestId, "reject"),
      }
    : null;

  const providerApproval: V2ProviderApproval | null = (() => {
    if (!activePendingApproval) return null;
    const supportsAcceptForSession = activePendingApproval.options
      ? activePendingApproval.options.some((opt) => opt.decision === "acceptForSession")
      : true;
    const view = buildProviderRuntimeApprovalView({
      requestId: activePendingApproval.requestId,
      supportsAcceptForSession,
      options: activePendingApproval.options,
      environmentId,
      label:
        activePendingApproval.detail ??
        activePendingApproval.reason ??
        gt("Approve provider action"),
    });
    return {
      requestId: String(view.requestId),
      summary: view.label ?? gt("Approve provider action"),
      supportsAcceptForSession: view.supportsAcceptForSession,
      alwaysAllowScopeLabel: gt("Allow for this session"),
      onApprove: () => onRespondToProviderApproval(activePendingApproval.requestId, "accept"),
      onDecline: () => onRespondToProviderApproval(activePendingApproval.requestId, "decline"),
      ...(view.supportsAcceptForSession
        ? {
            onAlwaysAllow: () =>
              onRespondToProviderApproval(activePendingApproval.requestId, "acceptForSession"),
          }
        : {}),
    };
  })();

  return (
    <>
      <V2DraftIsolationStrip
        machineLabel={machineLabel}
        onSwitchMachine={onSwitchMachine}
        isolation={
          envMode === "worktree"
            ? {
                kind: "worktree",
                base: branchLabel,
                prNumber,
                onSwitchBase: onToggleIsolation,
              }
            : {
                kind: "local",
                branch: branchLabel,
                onSwitchBranch: onToggleIsolation,
              }
        }
        collapsed={!isDraft}
      />
      <V2PinnedComposerRibbons
        taskProgress={taskProgress}
        cooldown={cooldown}
        controlPlaneApproval={controlPlaneApproval}
        providerApproval={providerApproval}
      />
    </>
  );
});
