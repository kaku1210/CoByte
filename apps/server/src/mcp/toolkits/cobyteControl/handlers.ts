import {
  CommandId,
  isCoordinatorEligibleThread,
  isTaskChildLineage,
  MessageId,
  OrchestratorMcpFailure,
  ProviderInstanceId,
  resolveThreadCoordinatorStrategy,
  type ModelSelection,
  type ModelTargetOrigin,
  type ThreadCoordinatorMode,
} from "@cobyte/contracts";
import { isReviewOnlyModelTarget } from "@cobyte/shared/coordinator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  appendCoordinatorRouteDecision,
  evaluateCoordinatorReviewAction,
  verifyStageHandoffFiles,
} from "../../../orchestration-v2/coordinatorRouting.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as HostControlService from "../../../plugins/HostControlService.ts";
import * as PluginControlPlane from "../../../plugins/PluginControlPlane.ts";
import type { ControlPlaneApprovalRequest } from "../../../plugins/PluginApprovalStore.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { assertLiveCaller, readCaller, type Caller } from "../../threadAccess.ts";
import { CoByteControlToolkit } from "./tools.ts";

function toConfigDiagnostic(d: PluginControlPlane.ConfigDiagnostic) {
  return {
    filePath: d.filePath,
    message: d.message,
    observedAt: d.observedAt,
    ...(d.pluginId !== undefined ? { pluginId: d.pluginId } : {}),
  };
}

function toApprovalSummary(req: ControlPlaneApprovalRequest) {
  return {
    requestId: req.requestId,
    kind: req.kind,
    pluginId: req.pluginId,
    riskLevel: req.riskLevel,
    reasons: [...req.reasons],
    summary: req.summary,
    diffPreview: req.diffPreview,
    status: req.status,
    createdAt: req.createdAt,
    expiresAt: req.expiresAt,
    ...(req.resolvedAt !== undefined ? { resolvedAt: req.resolvedAt } : {}),
    ...(req.resolutionNote !== undefined ? { resolutionNote: req.resolutionNote } : {}),
  };
}

function classifyMcpActor(caller: Caller): PluginControlPlane.ControlPlaneActor {
  const { scope } = caller;
  if (scope.client?.linked === true) {
    return {
      kind: "mcp-non-main",
      reason: "linked-environment-caller",
      actorId: `linked:${scope.client.sessionId}`,
    };
  }
  if (scope.thread === undefined || caller.caller === undefined) {
    return {
      kind: "mcp-non-main",
      reason: "external-non-thread-client",
      actorId: `client:${scope.client?.sessionId ?? "unknown"}`,
    };
  }
  if (scope.thread.subagent === true || isTaskChildLineage(caller.caller.lineage)) {
    return {
      kind: "mcp-non-main",
      reason: "delegated-subagent-thread",
      actorId: `subagent:${scope.thread.threadId}`,
    };
  }
  return {
    kind: "mcp-main-thread",
    threadId: scope.thread.threadId,
    providerInstanceId: scope.thread.providerInstanceId,
  };
}

function mapControlPlaneError(error: PluginControlPlane.ControlPlaneError): OrchestratorMcpFailure {
  if (error.code === "main_session_required" || error.code === "host_client_required") {
    return new OrchestratorMcpFailure({
      code: "capability_denied",
      message: `[${error.code}] ${error.message}`,
    });
  }
  if (
    error.code === "invalid_config" ||
    error.code === "plugin_not_found" ||
    error.code === "stale_config" ||
    error.code === "plugin_disabled"
  ) {
    return new OrchestratorMcpFailure({
      code: "invalid_request",
      message: `[${error.code}] ${error.message}`,
    });
  }
  return new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: `[${error.code}] ${error.message}`,
  });
}

function formatMutationOutcome(outcome: PluginControlPlane.ControlPlaneMutationOutcome) {
  if (outcome.status === "approval_required") {
    return {
      status: "approval_required" as const,
      pluginId: outcome.request.pluginId,
      applied: false,
      approval: toApprovalSummary(outcome.request),
      message: `Human review required in CoByte Control Center before applying this privileged change (requestId: ${outcome.request.requestId}, expiresAt: ${outcome.request.expiresAt}).`,
    };
  }
  return {
    status: "applied" as const,
    pluginId: outcome.pluginId,
    applied: true,
    enabled: outcome.enabled,
    pluginStatus: outcome.pluginStatus,
    config: { ...outcome.config },
    activeRevision: outcome.activeRevision,
    mtimeMs: outcome.mtimeMs,
  };
}

function formatHostOutcome(outcome: HostControlService.HostControlOutcome) {
  return {
    status: outcome.status,
    applied: outcome.applied,
    ...(outcome.data !== undefined ? { data: outcome.data } : {}),
    ...(outcome.approval !== undefined ? { approval: toApprovalSummary(outcome.approval) } : {}),
    ...(outcome.message !== undefined ? { message: outcome.message } : {}),
  };
}

const runAuthorizedMutation = Effect.fn("cobyteControl.runAuthorizedMutation")(function* <A, E, R>(
  work: (actor: PluginControlPlane.ControlPlaneActor) => Effect.Effect<A, E, R>,
) {
  const caller = yield* readCaller();
  yield* assertLiveCaller(caller);
  if (caller.scope.client?.linked === true || caller.caller?.linkOrigin !== undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message:
        "Linked remote environments cannot modify local CoByte host or plugin configuration.",
    });
  }
  return yield* work(classifyMcpActor(caller));
});

const READ_ONLY_ACTOR: PluginControlPlane.ControlPlaneActor = {
  kind: "mcp-non-main",
  reason: "read-only-query",
  actorId: "mcp:read-only",
};

export const layer = McpToolAccess.toLayer(CoByteControlToolkit, {
  cobyte_config_read: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const controlPlane = yield* PluginControlPlane.PluginControlPlane;
      const state = yield* controlPlane.getState();
      return {
        pluginConfigPath: state.pluginConfigPath,
        pluginsDir: state.pluginsDir,
        mtimeMs: state.mtimeMs,
        activeRevision: state.activeRevision,
        plugins: state.plugins.map((p) => ({
          id: p.id,
          name: p.name,
          version: p.version,
          revision: p.revision,
          execution: p.execution,
          trust: p.trust,
          status: p.status,
          enabled: p.enabled,
          approved: p.approved,
          config: { ...p.config },
          ...(p.sourcePath !== undefined ? { sourcePath: p.sourcePath } : {}),
        })),
        egressPolicy: {
          mode: state.egressPolicy.mode,
          allowedHosts: [...state.egressPolicy.allowedHosts],
          allowLoopbackHosts: [...state.egressPolicy.allowLoopbackHosts],
          deniedDomains: [...state.egressPolicy.deniedDomains],
          allowUdp: state.egressPolicy.allowUdp,
        },
        ...(state.lastConfigDiagnostic !== undefined
          ? { lastConfigDiagnostic: toConfigDiagnostic(state.lastConfigDiagnostic) }
          : {}),
        ...(state.lastReloadDiagnostic !== undefined
          ? { lastReloadDiagnostic: state.lastReloadDiagnostic }
          : {}),
        approvals: state.approvals.map(toApprovalSummary),
      };
    }),
  ),
  cobyte_plugin_set_enabled: McpToolAccess.writes(({ pluginId, enabled, expectedMtimeMs }) =>
    runAuthorizedMutation((actor) =>
      Effect.gen(function* () {
        const controlPlane = yield* PluginControlPlane.PluginControlPlane;
        const outcome = yield* controlPlane
          .setPluginEnabled({ pluginId, enabled, expectedMtimeMs, actor })
          .pipe(Effect.mapError(mapControlPlaneError));
        return formatMutationOutcome(outcome);
      }),
    ),
  ),
  cobyte_plugin_config_patch: McpToolAccess.writes(({ pluginId, patch, expectedMtimeMs }) =>
    runAuthorizedMutation((actor) =>
      Effect.gen(function* () {
        const controlPlane = yield* PluginControlPlane.PluginControlPlane;
        const outcome = yield* controlPlane
          .patchPluginConfig({ pluginId, patch, expectedMtimeMs, actor })
          .pipe(Effect.mapError(mapControlPlaneError));
        return formatMutationOutcome(outcome);
      }),
    ),
  ),
  cobyte_plugins_reload: McpToolAccess.writes(() =>
    runAuthorizedMutation(() =>
      Effect.gen(function* () {
        const controlPlane = yield* PluginControlPlane.PluginControlPlane;
        const outcome = yield* controlPlane.reloadFromDisk({ reason: "mcp-reload" });
        return {
          status: outcome.status,
          previousRevision: outcome.previousRevision,
          activeRevision: outcome.activeRevision,
          mtimeMs: outcome.mtimeMs,
          pluginCount: outcome.plugins.length,
          ...(outcome.configDiagnostic !== undefined
            ? { configDiagnostic: toConfigDiagnostic(outcome.configDiagnostic) }
            : {}),
          ...(outcome.reloadDiagnostic !== undefined
            ? { reloadDiagnostic: outcome.reloadDiagnostic }
            : {}),
        };
      }),
    ),
  ),
  cobyte_capabilities_catalog: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const hostControl = yield* HostControlService.HostControlService;
      const catalog = yield* hostControl.getCapabilitiesCatalog();
      return {
        ...catalog,
        tools: catalog.tools.map((tool) => ({
          ...tool,
          actions: [...tool.actions],
        })),
      };
    }),
  ),
  cobyte_settings_control: McpToolAccess.either(
    (params) => params.action === "read",
    McpToolAccess.reads(() =>
      Effect.gen(function* () {
        const hostControl = yield* HostControlService.HostControlService;
        const bundle = yield* hostControl
          .readSettingsBundle()
          .pipe(Effect.mapError(mapControlPlaneError));
        return {
          status: "ok" as const,
          applied: false,
          data: bundle,
        };
      }),
    ),
    McpToolAccess.writes((params) =>
      runAuthorizedMutation((actor) =>
        Effect.gen(function* () {
          const hostControl = yield* HostControlService.HostControlService;
          if (params.action === "patch_settings") {
            if (!params.patch) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: 'cobyte_settings_control action "patch_settings" requires "patch" object.',
              });
            }
            const outcome = yield* hostControl
              .patchServerSettings({ patch: params.patch, actor })
              .pipe(Effect.mapError(mapControlPlaneError));
            return formatHostOutcome(outcome);
          }
          if (params.action === "upsert_keybinding") {
            if (!params.rule) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message:
                  'cobyte_settings_control action "upsert_keybinding" requires "rule" object.',
              });
            }
            const outcome = yield* hostControl
              .upsertKeybinding({ rule: params.rule, actor })
              .pipe(Effect.mapError(mapControlPlaneError));
            return formatHostOutcome(outcome);
          }
          if (params.action === "remove_keybinding") {
            if (!params.rule) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message:
                  'cobyte_settings_control action "remove_keybinding" requires "rule" object.',
              });
            }
            const outcome = yield* hostControl
              .removeKeybinding({ rule: params.rule, actor })
              .pipe(Effect.mapError(mapControlPlaneError));
            return formatHostOutcome(outcome);
          }
          if (params.action === "update_provider") {
            if (!params.mutation) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message:
                  'cobyte_settings_control action "update_provider" requires "mutation" object.',
              });
            }
            const outcome = yield* hostControl
              .updateProviderInstance({
                mutation: params.mutation,
                ...(params.patch !== undefined ? { patch: params.patch } : {}),
                actor,
              })
              .pipe(Effect.mapError(mapControlPlaneError));
            return formatHostOutcome(outcome);
          }
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `Unsupported settings control action "${params.action}".`,
          });
        }),
      ),
    ),
  ),
  cobyte_plugin_action: McpToolAccess.either(
    (params) => params.action === "egress_audit" || params.action === "legacy_scan",
    McpToolAccess.reads((params) =>
      Effect.gen(function* () {
        const hostControl = yield* HostControlService.HostControlService;
        const outcome = yield* hostControl
          .runPluginAction({
            action: params.action,
            actor: READ_ONLY_ACTOR,
            customSourceDir: params.customSourceDir,
            limit: params.limit,
          })
          .pipe(Effect.mapError(mapControlPlaneError));
        return formatHostOutcome(outcome);
      }),
    ),
    McpToolAccess.writes((params) =>
      runAuthorizedMutation((actor) =>
        Effect.gen(function* () {
          const hostControl = yield* HostControlService.HostControlService;
          const outcome = yield* hostControl
            .runPluginAction({
              action: params.action,
              actor,
              pluginId: params.pluginId,
              method: params.method,
              payload: params.payload,
              customSourceDir: params.customSourceDir,
              sourceBaseDir: params.sourceBaseDir,
              sourceBrand: params.sourceBrand,
              categories: params.categories,
              overwrite: params.overwrite,
              deferLockedStateDb: params.deferLockedStateDb,
              displayName: params.displayName,
              description: params.description,
              limit: params.limit,
            })
            .pipe(Effect.mapError(mapControlPlaneError));
          return formatHostOutcome(outcome);
        }),
      ),
    ),
  ),
  cobyte_ui_control: McpToolAccess.writes((params) =>
    runAuthorizedMutation((actor) =>
      Effect.gen(function* () {
        const hostControl = yield* HostControlService.HostControlService;
        const outcome = yield* hostControl
          .runUiControl({
            action: params.action,
            actor,
            tab: params.tab,
            pluginId: params.pluginId,
            node: params.node,
            path: params.path,
            message: params.message,
            level: params.level,
          })
          .pipe(Effect.mapError(mapControlPlaneError));
        return formatHostOutcome(outcome);
      }),
    ),
  ),
  cobyte_system_control: McpToolAccess.either(
    (params) => params.action === "status",
    McpToolAccess.reads(() =>
      Effect.gen(function* () {
        const hostControl = yield* HostControlService.HostControlService;
        const outcome = yield* hostControl
          .runSystemControl({ action: "status", actor: READ_ONLY_ACTOR })
          .pipe(Effect.mapError(mapControlPlaneError));
        return formatHostOutcome(outcome);
      }),
    ),
    McpToolAccess.writes((params) =>
      runAuthorizedMutation((actor) =>
        Effect.gen(function* () {
          const hostControl = yield* HostControlService.HostControlService;
          const outcome = yield* hostControl
            .runSystemControl({
              action: params.action,
              actor,
              payload: params.payload,
            })
            .pipe(Effect.mapError(mapControlPlaneError));
          return formatHostOutcome(outcome);
        }),
      ),
    ),
  ),
  cobyte_coordinator_route: McpToolAccess.writes((params) =>
    Effect.gen(function* () {
      const caller = yield* readCaller();
      yield* assertLiveCaller(caller);
      if (caller.scope.thread === undefined || caller.caller === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "cobyte_coordinator_route requires an active thread session.",
        });
      }
      const threadId = caller.scope.thread.threadId;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const records = yield* threadManagement.getThreadRecords(threadId, ["runs"]).pipe(
        Effect.mapError(
          (error) =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: `Unable to load coordinator thread ${threadId}: ${String(error)}`,
            }),
        ),
      );
      const thread = records.thread;
      if (!isCoordinatorEligibleThread(thread) || thread.coordinatorMode?.enabled !== true) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message:
            "cobyte_coordinator_route is only available in an active coordinator main thread.",
        });
      }
      const mode: ThreadCoordinatorMode = thread.coordinatorMode;
      const activeStrategy = resolveThreadCoordinatorStrategy(mode);
      const now = yield* DateTime.now;
      const activeRun = ThreadManagementService.latestActiveRun(records);
      const taskId =
        mode.activeTaskId ??
        activeRun?.coordinatorTaskId ??
        (activeRun !== undefined ? `task:${activeRun.id}` : `task:${threadId}`);
      const commandId = CommandId.make(
        `coord-route:${threadId}:${params.action}:${DateTime.toEpochMillis(now)}`,
      );

      if (params.action === "select_route") {
        if (params.route === undefined) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "select_route requires a route.",
          });
        }
        if (
          activeStrategy === "background_split" &&
          (params.route === "model_relay" || params.route === "split_and_relay")
        ) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `Route "${params.route}" is not allowed under strategy "background_split". Keep the main session on its selected model and delegate subtasks via delegate_task.`,
          });
        }
        const updatedMode: ThreadCoordinatorMode = {
          ...appendCoordinatorRouteDecision({
            mode: { ...mode, activeTaskId: taskId },
            taskId,
            route: params.route,
            rationale: params.rationale ?? `Selected ${params.route} route.`,
            source: "model_auto",
            stageId: params.stageId,
            planAuthorizedOnly: thread.interactionMode === "plan",
            now,
          }),
          source: "model_auto",
        };
        yield* threadManagement
          .dispatch({
            type: "thread.coordinator-mode.set",
            commandId,
            threadId,
            coordinatorMode: updatedMode,
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: `Unable to record route selection: ${String(error)}`,
                }),
            ),
          );
        return {
          status: "applied" as const,
          applied: true,
          data: {
            taskId,
            route: updatedMode.activeRoute,
            policyVersion: updatedMode.policyVersion ?? 1,
          },
          message: `Recorded coordinator route "${params.route}" for task ${taskId}.`,
        };
      }

      if (params.action === "handoff_stage" || params.action === "return_to_main") {
        if (
          params.action === "handoff_stage" &&
          activeStrategy !== "auto" &&
          activeStrategy !== "model_relay" &&
          activeStrategy !== "split_and_relay"
        ) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `Stage handoff is not allowed under strategy "${activeStrategy}". Keep the main session on its selected model and use delegate_task for background split, or switch to Auto, Model relay, or Split + relay.`,
          });
        }
        const prompt = params.prompt?.trim();
        if (!prompt) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `${params.action} requires a non-empty stage handoff prompt.`,
          });
        }
        if (params.referencedFiles && params.referencedFiles.length > 0) {
          const check = verifyStageHandoffFiles({
            workspaceCwd: thread.worktreePath,
            referencedFiles: params.referencedFiles,
          });
          if (!check.ok) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: `Stage handoff aborted because referenced files do not exist: ${check.missingFiles.join(", ")}`,
            });
          }
        }
        const residentMain = mode.residentMainModelSelection ?? thread.modelSelection;
        let targetSelection: ModelSelection;
        let expectedTargetSource: ModelTargetOrigin;
        if (params.action === "return_to_main") {
          targetSelection = residentMain;
          expectedTargetSource = "follow_current";
        } else if (params.providerInstanceId && params.model) {
          const instanceId = ProviderInstanceId.make(params.providerInstanceId);
          const settingsOption = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
          if (Option.isSome(settingsOption)) {
            const settings = yield* settingsOption.value.getSettings.pipe(
              Effect.orElseSucceed(() => undefined),
            );
            if (
              settings !== undefined &&
              isReviewOnlyModelTarget(
                settings,
                { instanceId, model: params.model },
                new Set(mode.reviewSettings?.reviewOnlyInstanceIds ?? []),
              )
            ) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: `Model "${instanceId}/${params.model}" is reserved for independent review and cannot run a routine stage handoff.`,
              });
            }
          }
          targetSelection = { instanceId, model: params.model };
          expectedTargetSource = "stage_relay";
        } else {
          const pinnedStage =
            mode.tierModelOverrides?.L1 ?? mode.tierModelOverrides?.L2 ?? residentMain;
          targetSelection = pinnedStage;
          expectedTargetSource =
            mode.tierModelOverrides?.L1 != null || mode.tierModelOverrides?.L2 != null
              ? "thread_override"
              : "follow_current";
        }

        const stageId =
          params.stageId ??
          (params.action === "return_to_main"
            ? "main-verification"
            : `stage-${DateTime.toEpochMillis(now)}`);
        const route =
          params.route ??
          (mode.activeRoute === "split_and_relay" ? "split_and_relay" : "model_relay");
        const updatedMode: ThreadCoordinatorMode = {
          ...appendCoordinatorRouteDecision({
            mode: {
              ...mode,
              activeTaskId: taskId,
              residentMainModelSelection: residentMain,
            },
            taskId,
            route,
            rationale:
              params.rationale ??
              (params.action === "return_to_main"
                ? "Returning stage deliverable to resident main-chat model."
                : `Handing off stage "${stageId}" to ${targetSelection.instanceId}/${targetSelection.model}.`),
            source: "model_auto",
            stageId,
            handoffModelSelection: targetSelection,
            now,
          }),
          stageModelSelection: params.action === "return_to_main" ? null : targetSelection,
          source: "model_auto",
        };
        yield* threadManagement
          .dispatch({
            type: "thread.coordinator-mode.set",
            commandId: CommandId.make(`${commandId}:mode`),
            threadId,
            coordinatorMode: updatedMode,
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: `Unable to update stage relay state: ${String(error)}`,
                }),
            ),
          );
        yield* threadManagement
          .dispatch({
            type: "message.dispatch",
            createdBy: "agent",
            creationSource: "mcp",
            commandId: CommandId.make(`${commandId}:dispatch`),
            threadId,
            messageId: MessageId.make(`stage:${DateTime.toEpochMillis(now)}`),
            text: prompt,
            attachments: [],
            modelSelection: targetSelection,
            coordinatorTaskId: taskId,
            coordinatorStageId: stageId,
            coordinatorRoute: route,
            coordinatorStepKind: params.action === "return_to_main" ? "verify" : "relay",
            expectedTarget: targetSelection,
            expectedTargetSource,
            dispatchMode: { type: "queue_after_active" },
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: `Unable to dispatch stage handoff turn: ${String(error)}`,
                }),
            ),
          );
        return {
          status: "applied" as const,
          applied: true,
          data: {
            taskId,
            stageId,
            route,
            targetSelection,
            residentMainModelSelection: residentMain,
          },
          message:
            params.action === "return_to_main"
              ? `Queued return handoff to resident main-chat model ${residentMain.instanceId}/${residentMain.model}.`
              : `Queued stage "${stageId}" handoff to ${targetSelection.instanceId}/${targetSelection.model} (resident main-chat model unchanged).`,
        };
      }

      if (params.action === "record_review") {
        const phase = params.reviewPhase;
        const artifactVersion = params.artifactVersion?.trim();
        if (!phase || !artifactVersion) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "record_review requires reviewPhase and artifactVersion.",
          });
        }
        const evaluated = evaluateCoordinatorReviewAction({
          mode: { ...mode, activeTaskId: taskId },
          taskId,
          kind: phase,
          artifactVersion,
          status: params.reviewStatus ?? "passed",
          verdictSummary: params.summary ?? `${phase} review completed.`,
          blockingFindings: params.findings,
          reviewerModelSelection:
            params.providerInstanceId && params.model
              ? {
                  instanceId: ProviderInstanceId.make(params.providerInstanceId),
                  model: params.model,
                }
              : undefined,
          interactionMode: thread.interactionMode,
          forceRerun: params.forceRerun,
          now,
        });
        yield* threadManagement
          .dispatch({
            type: "thread.coordinator-mode.set",
            commandId,
            threadId,
            coordinatorMode: { ...evaluated.updatedMode, source: "model_auto" },
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: `Unable to record review state: ${String(error)}`,
                }),
            ),
          );
        return {
          status: "applied" as const,
          applied: true,
          data: {
            taskId,
            skipped: evaluated.skipped,
            reused: evaluated.reused,
            effectiveMode: evaluated.effectiveMode,
            stopAfterPlanDelivery: evaluated.stopAfterPlanDelivery,
            record: evaluated.record,
          },
          message: evaluated.skipped
            ? `Skipped ${phase} review (mode is off).`
            : evaluated.reused
              ? `Reused passed ${phase} review for unchanged artifact version "${artifactVersion}".`
              : `Recorded ${phase} review (${evaluated.record?.status ?? "passed"}) for artifact "${artifactVersion}".`,
        };
      }

      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `Unsupported coordinator route action "${String(params.action)}".`,
      });
    }),
  ),
});
