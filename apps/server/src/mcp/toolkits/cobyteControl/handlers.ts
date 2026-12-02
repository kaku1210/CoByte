import {
  CommandId,
  isCoordinatorEligibleThread,
  isSubCoordinatorEligibleThread,
  isTaskChildLineage,
  MessageId,
  OrchestratorMcpFailure,
  ProviderInstanceId,
  resolveThreadCoordinatorStrategy,
  type ModelSelection,
  type ModelTargetOrigin,
  type ThreadCoordinatorMode,
} from "@cobyte/contracts";
import {
  isReviewOnlyModelTarget,
  resolveCoordinatorDelegationTarget,
  resolveCoordinatorModels,
  resolveReviewOnlyInstanceIds,
} from "@cobyte/shared/coordinator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  appendCoordinatorRouteDecision,
  evaluateCoordinatorReviewAction,
  verifyStageHandoffFiles,
} from "../../../orchestration-v2/coordinatorRouting.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as HostControlService from "../../../plugins/HostControlService.ts";
import * as PluginControlPlane from "../../../plugins/PluginControlPlane.ts";
import type { ControlPlaneApprovalRequest } from "../../../plugins/PluginApprovalStore.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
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
          message: "cobyte_coordinator_route requires an active main thread session.",
        });
      }
      if (caller.caller.activeRunId === null) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message:
            "cobyte_coordinator_route is restricted to an active coordinator turn (inactive threads cannot mutate routing).",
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
      const isL0Coordinator = isCoordinatorEligibleThread(thread);
      const isL1SubCoordinator = isSubCoordinatorEligibleThread(thread);
      if ((!isL0Coordinator && !isL1SubCoordinator) || thread.coordinatorMode?.enabled !== true) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message:
            "cobyte_coordinator_route is only available in an active coordinator main thread or opted-in L1 sub-coordinator branch.",
        });
      }
      if (isL1SubCoordinator && params.action === "record_review") {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message:
            "Independent plan/delivery review recording is restricted to the L0 main coordinator thread.",
        });
      }
      const activeRun = ThreadManagementService.latestActiveRun(records);
      if (activeRun === undefined || activeRun.id !== caller.caller.activeRunId) {
        return yield* new OrchestratorMcpFailure({
          code: "parent_not_active",
          message: "cobyte_coordinator_route requires a live active run on the main thread.",
        });
      }
      const mode: ThreadCoordinatorMode = thread.coordinatorMode;
      const currentPolicyVersion = mode.policyVersion ?? 1;
      if (
        params.expectedPolicyVersion !== undefined &&
        params.expectedPolicyVersion !== currentPolicyVersion
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `Coordinator policy version changed (expected ${params.expectedPolicyVersion}, current ${currentPolicyVersion}). Re-read thread policy before mutating routes.`,
        });
      }
      const activeStrategy = resolveThreadCoordinatorStrategy(mode);
      const relayPermitted =
        activeStrategy === "auto" ||
        activeStrategy === "model_relay" ||
        activeStrategy === "split_and_relay";
      const now = yield* DateTime.now;
      const taskId = mode.activeTaskId ?? activeRun.coordinatorTaskId ?? `task:${activeRun.id}`;
      const stableRequestKey =
        params.clientRequestId?.trim() ||
        `${activeRun.id}:${params.action}:${params.stageId?.trim() || params.route || params.reviewPhase || "default"}`;
      const commandId = CommandId.make(`coord-route:${threadId}:${stableRequestKey}`);

      if (params.action === "select_route") {
        if (params.route === undefined) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "select_route requires a route.",
          });
        }
        if (
          !relayPermitted &&
          (params.route === "model_relay" || params.route === "split_and_relay")
        ) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `Route "${params.route}" is not allowed under strategy "${activeStrategy}". Keep the main session on its selected model and delegate subtasks via delegate_task.`,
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
            ...(params.budgetConstraint === undefined
              ? {}
              : { budgetConstraint: params.budgetConstraint }),
            ...(params.deadlineConstraint === undefined
              ? {}
              : { deadlineConstraint: params.deadlineConstraint }),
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
        if (params.action === "handoff_stage" && thread.interactionMode === "plan") {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              'Cannot hand off an implementation stage while thread interactionMode is "plan" (plan-only authorization). Deliver the plan and wait for user approval before starting implementation.',
          });
        }
        if (!relayPermitted) {
          const hasActiveStageToReturn =
            params.action === "return_to_main" &&
            mode.stageModelSelection !== null &&
            mode.stageModelSelection !== undefined;
          if (!hasActiveStageToReturn) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: `${params.action} is not allowed under strategy "${activeStrategy}". Keep the main session on its selected model and use delegate_task for background split, or switch to Auto, Model relay, or Split + relay.`,
            });
          }
        }
        const prompt = params.prompt?.trim();
        if (!prompt) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `${params.action} requires a non-empty stage handoff prompt.`,
          });
        }
        if (params.referencedFiles && params.referencedFiles.length > 0) {
          let effectiveWorkspaceCwd: string | null = thread.worktreePath;
          if (!effectiveWorkspaceCwd) {
            const projectServiceOption = yield* Effect.serviceOption(ProjectService.ProjectService);
            if (Option.isSome(projectServiceOption)) {
              const project = yield* projectServiceOption.value
                .getById(thread.projectId)
                .pipe(Effect.orElseSucceed(() => Option.none()));
              if (Option.isSome(project)) {
                effectiveWorkspaceCwd = project.value.workspaceRoot;
              }
            }
          }
          const check = verifyStageHandoffFiles({
            workspaceCwd: effectiveWorkspaceCwd,
            referencedFiles: params.referencedFiles,
          });
          if (!check.ok) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: `Stage handoff aborted because referenced files are missing, not regular files, or outside the workspace root: ${check.missingFiles.join(", ")}`,
            });
          }
        }
        const residentMain = mode.residentMainModelSelection ?? thread.modelSelection;
        let targetSelection: ModelSelection;
        let expectedTargetSource: ModelTargetOrigin;
        if (params.action === "return_to_main") {
          targetSelection = residentMain;
          expectedTargetSource = "follow_current";
        } else {
          const hasInstanceId =
            params.providerInstanceId !== undefined && params.providerInstanceId.trim().length > 0;
          const hasModel = params.model !== undefined && params.model.trim().length > 0;
          if (hasInstanceId !== hasModel) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message:
                "handoff_stage requires either both providerInstanceId and model, or neither to resolve the configured coordinator tier.",
            });
          }
          const settingsOption = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
          const providerRegistryOption = yield* Effect.serviceOption(
            ProviderRegistry.ProviderRegistry,
          );
          if (Option.isNone(settingsOption) || Option.isNone(providerRegistryOption)) {
            return yield* new OrchestratorMcpFailure({
              code: "orchestration_error",
              message:
                "Unable to validate stage handoff target because server settings or provider registry is unavailable.",
            });
          }
          const settings = yield* settingsOption.value.getSettings.pipe(
            Effect.mapError(
              () =>
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "Unable to read server settings to validate stage handoff target.",
                }),
            ),
          );
          const providers = yield* providerRegistryOption.value.getProviders.pipe(
            Effect.mapError(
              () =>
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "Unable to read provider catalog to validate stage handoff target.",
                }),
            ),
          );
          const adapterRegistryOption = yield* Effect.serviceOption(
            ProviderAdapterRegistry.ProviderAdapterRegistryV2,
          );
          const orchestrationCapableInstanceIds = Option.isSome(adapterRegistryOption)
            ? yield* adapterRegistryOption.value.list().pipe(
                Effect.map((ids) => new Set(ids)),
                Effect.orElseSucceed(() => undefined),
              )
            : undefined;
          const extraReviewOnly = new Set(mode.reviewSettings?.reviewOnlyInstanceIds ?? []);

          if (hasInstanceId && hasModel) {
            const explicitSelection: ModelSelection = {
              instanceId: ProviderInstanceId.make(params.providerInstanceId!.trim()),
              model: params.model!.trim(),
            };
            const validated = resolveCoordinatorModels({
              settings,
              providers,
              projectId: thread.projectId,
              templateId: mode.templateId,
              tierModelOverrides: { L1: explicitSelection },
              rootModelSelection: residentMain,
              orchestrationCapableInstanceIds,
              allowReviewOnly: false,
              extraReviewOnlyInstanceIds: extraReviewOnly,
            });
            const l1Tier = validated.tiers.L1;
            if (l1Tier.source === "unavailable" || l1Tier.modelSelection === null) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message:
                  l1Tier.fallbackReason ??
                  `Model "${explicitSelection.instanceId}/${explicitSelection.model}" is not eligible for routine stage handoff.`,
              });
            }
            const reviewOnlyIds = resolveReviewOnlyInstanceIds(settings, extraReviewOnly);
            if (isReviewOnlyModelTarget(settings, l1Tier.modelSelection, reviewOnlyIds)) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: `Model "${l1Tier.modelSelection.instanceId}/${l1Tier.modelSelection.model}" is reserved for independent review and cannot run a routine stage handoff.`,
              });
            }
            targetSelection = l1Tier.modelSelection;
            expectedTargetSource = "stage_relay";
          } else {
            const resolved = resolveCoordinatorDelegationTarget({
              coordinatorMode: mode,
              settings,
              providers,
              projectId: thread.projectId,
              rootModelSelection: residentMain,
              callerTier: isL1SubCoordinator ? "L1" : "L0",
              role: "execution",
              orchestrationCapableInstanceIds,
            });
            if (!resolved.ok) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: resolved.reason,
              });
            }
            if (resolved.mode === "coordinator_resolved") {
              targetSelection = resolved.modelSelection;
              expectedTargetSource = resolved.expectedSource;
            } else {
              targetSelection = residentMain;
              expectedTargetSource = "follow_current";
            }
          }
        }

        const stageId =
          params.stageId?.trim() ||
          (params.action === "return_to_main" ? "main-verification" : `stage-${activeRun.id}`);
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
        // Dispatch the queued stage turn FIRST using deterministic IDs so a rejected dispatch
        // never leaves phantom stage metadata persisted on the thread.
        yield* threadManagement
          .dispatch({
            type: "message.dispatch",
            createdBy: "agent",
            creationSource: "mcp",
            commandId: CommandId.make(`${commandId}:dispatch`),
            threadId,
            messageId: MessageId.make(`stage:${stableRequestKey}`),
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
        const reviewStatus = params.reviewStatus;
        if (!phase || !artifactVersion || !reviewStatus) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              "record_review requires explicit reviewPhase, artifactVersion, and reviewStatus.",
          });
        }
        const hasReviewerModel =
          params.providerInstanceId !== undefined &&
          params.providerInstanceId.trim().length > 0 &&
          params.model !== undefined &&
          params.model.trim().length > 0;
        const hasReviewRunId =
          params.reviewRunId !== undefined && params.reviewRunId.trim().length > 0;
        if (reviewStatus === "passed" && !hasReviewerModel && !hasReviewRunId) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              "Recording a passed review requires attributable reviewer evidence (providerInstanceId + model or reviewRunId).",
          });
        }
        const evaluated = evaluateCoordinatorReviewAction({
          mode: { ...mode, activeTaskId: taskId },
          taskId,
          kind: phase,
          artifactVersion,
          status: reviewStatus,
          verdictSummary: params.summary ?? `${phase} review (${reviewStatus}).`,
          blockingFindings: params.findings,
          missingEvidence: params.missingEvidence,
          reviewerModelSelection: hasReviewerModel
            ? {
                instanceId: ProviderInstanceId.make(params.providerInstanceId!.trim()),
                model: params.model!.trim(),
              }
            : undefined,
          reviewRunId: hasReviewRunId ? params.reviewRunId!.trim() : undefined,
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
              : `Recorded ${phase} review (${evaluated.record?.status ?? reviewStatus}) for artifact "${artifactVersion}".`,
        };
      }

      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `Unsupported coordinator route action "${String(params.action)}".`,
      });
    }),
  ),
});
