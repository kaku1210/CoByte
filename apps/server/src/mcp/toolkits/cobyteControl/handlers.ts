import {
  CommandId,
  DEFAULT_COORDINATOR_REVIEW_SETTINGS,
  IsoDateTime,
  isCoordinatorEligibleThread,
  isDeliveredProviderTurn,
  isOrchestrationV2WorkActive,
  isSubCoordinatorEligibleThread,
  isTaskChildLineage,
  MessageId,
  OrchestratorMcpFailure,
  ProviderInstanceId,
  resolveThreadCoordinatorStrategy,
  type CoordinatorReviewStage,
  type ModelObservationSource,
  type ModelSelection,
  type ModelTargetOrigin,
  type ThreadCoordinatorMode,
} from "@cobyte/contracts";
import {
  computeReviewQuestionDigest,
  mapReviewStageToKind,
  parseStructuredReviewVerdict,
} from "@cobyte/shared/aiReview";
import {
  isReviewOnlyModelTarget,
  resolveCoordinatorDelegationTarget,
  resolveCoordinatorModels,
  resolveCoordinatorReviewTarget,
  resolveReviewOnlyInstanceIds,
} from "@cobyte/shared/coordinator";
import { createModelSelection } from "@cobyte/shared/model";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  appendCoordinatorRouteDecision,
  verifyStageHandoffFiles,
} from "../../../orchestration-v2/coordinatorRouting.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as HostControlService from "../../../plugins/HostControlService.ts";
import * as PluginControlPlane from "../../../plugins/PluginControlPlane.ts";
import type { ControlPlaneApprovalRequest } from "../../../plugins/PluginApprovalStore.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import {
  applyReviewPolicyUpdate,
  dispatchAiReview,
  ensureReviewThreadCoordinatorMode,
  recordFullIdentityReviewOutcome,
} from "../../../review/AiReviewRuntimeService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as TextGeneration from "../../../textGeneration/TextGeneration.ts";
import { TextGeneratorRequestError } from "../../../textGeneration/textGeneratorDrivers.ts";
import * as TextGenerators from "../../../textGeneration/TextGenerators.ts";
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
    if (scope.client.access === "read-only") {
      return {
        kind: "mcp-non-main",
        reason: "linked-environment-read-only",
        actorId: `linked:${scope.client.sessionId}`,
      };
    }
    const sender = scope.client.senderThread;
    return {
      kind: "mcp-main-thread",
      threadId: sender
        ? `linked:${sender.environmentId}:${sender.threadId}`
        : `linked:${scope.client.sessionId}`,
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
  if (caller.scope.client?.linked === true && caller.scope.client.access === "read-only") {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Read-only linked environments cannot modify CoByte host or plugin configuration.",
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
    (params) => params.action === "read" || params.action === "read_client_settings",
    McpToolAccess.reads((params) =>
      Effect.gen(function* () {
        const hostControl = yield* HostControlService.HostControlService;
        if (params.action === "read_client_settings") {
          const snap = yield* hostControl
            .readClientSettings()
            .pipe(Effect.mapError(mapControlPlaneError));
          return {
            status: "ok" as const,
            applied: false,
            data: snap,
          };
        }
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
          if (params.action === "patch_client_settings") {
            if (!params.patch) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message:
                  'cobyte_settings_control action "patch_client_settings" requires "patch" object.',
              });
            }
            const outcome = yield* hostControl
              .patchClientSettings({ patch: params.patch, actor })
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
          if (params.action === "set_external_compaction") {
            if (!params.instanceId || !params.externalCompaction) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message:
                  'cobyte_settings_control action "set_external_compaction" requires "instanceId" and "externalCompaction" object.',
              });
            }
            const outcome = yield* hostControl
              .setProviderExternalCompaction({
                instanceId: params.instanceId,
                externalCompaction: params.externalCompaction,
                actor,
              })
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
    (params) =>
      params.action === "egress_audit" ||
      params.action === "legacy_scan" ||
      params.action === "config_sync_status" ||
      params.action === "config_sync_preview_export" ||
      params.action === "config_sync_export_bundle" ||
      params.action === "config_sync_inspect_bundle" ||
      params.action === "config_sync_pull_inspect",
    McpToolAccess.reads((params) =>
      Effect.gen(function* () {
        const hostControl = yield* HostControlService.HostControlService;
        const outcome = yield* hostControl
          .runPluginAction({
            action: params.action,
            actor: READ_ONLY_ACTOR,
            payload: params.payload,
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
    (params) =>
      params.action === "status" ||
      (params.action === "quick_local_update" &&
        (params.payload?.operation === undefined || params.payload?.operation === "status")) ||
      (params.action === "desktop_shell_control" &&
        (params.payload?.operation === undefined || params.payload?.operation === "status")),
    McpToolAccess.reads((params) =>
      Effect.gen(function* () {
        const hostControl = yield* HostControlService.HostControlService;
        const outcome = yield* hostControl
          .runSystemControl({
            action: params.action,
            actor: READ_ONLY_ACTOR,
            payload: params.payload,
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
      const isReviewAction =
        params.action === "get_review_state" ||
        params.action === "update_review_policy" ||
        params.action === "dispatch_review" ||
        params.action === "record_review";
      const isChildThread =
        caller.scope.thread.subagent === true || isTaskChildLineage(caller.caller.lineage);
      if (caller.caller.activeRunId === null) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message:
            "cobyte_coordinator_route is restricted to an active turn session (inactive threads cannot mutate routing or review state).",
        });
      }
      if (isChildThread && params.action === "update_review_policy") {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message:
            "cobyte_coordinator_route review policy updates are restricted to the active main-session turn.",
        });
      }
      const threadId = caller.scope.thread.threadId;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const records = yield* threadManagement
        .getThreadRecords(threadId, ["runs", "subagents"])
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: `Unable to load thread ${threadId}: ${String(error)}`,
              }),
          ),
        );
      const thread = records.thread;
      const isL0Coordinator = isCoordinatorEligibleThread(thread);
      const isL1SubCoordinator = isSubCoordinatorEligibleThread(thread);
      const activeRun = ThreadManagementService.latestActiveRun(records);
      if (activeRun === undefined || activeRun.id !== caller.caller.activeRunId) {
        return yield* new OrchestratorMcpFailure({
          code: "parent_not_active",
          message: "cobyte_coordinator_route requires a live active run on the thread.",
        });
      }

      const now = yield* DateTime.now;
      const nowIso = IsoDateTime.make(DateTime.formatIso(now));
      const stableRequestKey =
        params.clientRequestId?.trim() ||
        `${activeRun.id}:${params.action}:${params.stageId?.trim() || params.route || params.reviewPhase || "default"}`;
      const commandId = CommandId.make(`coord-route:${threadId}:${stableRequestKey}`);

      // Review actions work in BOTH ordinary chat (coordinatorMode?.enabled !== true) and coordinator mode.
      if (isReviewAction) {
        const settingsOption = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
        const providerRegistryOption = yield* Effect.serviceOption(
          ProviderRegistry.ProviderRegistry,
        );
        const adapterRegistryOption = yield* Effect.serviceOption(
          ProviderAdapterRegistry.ProviderAdapterRegistryV2,
        );
        const textGeneratorsOption = yield* Effect.serviceOption(TextGenerators.TextGenerators);
        const textGenerationOption = yield* Effect.serviceOption(TextGeneration.TextGeneration);
        const { mode: reviewModeBase, taskId: reviewTaskId } = ensureReviewThreadCoordinatorMode({
          thread,
          activeRun,
          latestRun: records.runs.at(-1),
          clientLocale: params.clientLocale,
        });

        if (
          params.expectedPolicyVersion !== undefined &&
          params.expectedPolicyVersion !== (reviewModeBase.policyVersion ?? 1)
        ) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `Review policy version changed (expected ${params.expectedPolicyVersion}, current ${reviewModeBase.policyVersion ?? 1}). Re-read thread policy before mutating.`,
          });
        }

        if (params.action === "get_review_state") {
          const settings = Option.isSome(settingsOption)
            ? yield* settingsOption.value.getSettings.pipe(Effect.orElseSucceed(() => undefined))
            : undefined;
          const providers = Option.isSome(providerRegistryOption)
            ? yield* providerRegistryOption.value.getProviders.pipe(Effect.orElseSucceed(() => []))
            : [];
          const orchestrationCapableInstanceIds = Option.isSome(adapterRegistryOption)
            ? yield* adapterRegistryOption.value.list().pipe(
                Effect.map((ids) => new Set(ids)),
                Effect.orElseSucceed(() => undefined),
              )
            : undefined;
          const singlePassBinding = settings
            ? resolveCoordinatorReviewTarget({
                method: "single_turn",
                coordinatorMode: reviewModeBase,
                settings,
                providers,
                projectId: thread.projectId,
                rootModelSelection: thread.modelSelection,
                orchestrationCapableInstanceIds,
              })
            : null;
          const deepBinding = settings
            ? resolveCoordinatorReviewTarget({
                method: "deep",
                coordinatorMode: reviewModeBase,
                settings,
                providers,
                projectId: thread.projectId,
                rootModelSelection: thread.modelSelection,
                orchestrationCapableInstanceIds,
              })
            : null;
          return {
            status: "ok" as const,
            applied: true,
            data: {
              taskId: reviewTaskId,
              coordinatorEnabled: reviewModeBase.enabled,
              policyVersion: reviewModeBase.policyVersion ?? 1,
              reviewSettings: reviewModeBase.reviewSettings ?? DEFAULT_COORDINATOR_REVIEW_SETTINGS,
              latestReview: reviewModeBase.latestReview ?? null,
              reviewReceipts: reviewModeBase.reviewReceipts ?? [],
              singlePassBinding:
                singlePassBinding === null
                  ? null
                  : singlePassBinding.ok
                    ? {
                        ok: true,
                        bindingLabel: singlePassBinding.bindingLabel,
                        bindingRevision: singlePassBinding.bindingRevision,
                        enforcedAccessMode: singlePassBinding.enforcedAccessMode,
                      }
                    : {
                        ok: false,
                        blockedCode: singlePassBinding.blockedCode,
                        reason: singlePassBinding.reason,
                      },
              deepBinding:
                deepBinding === null
                  ? null
                  : deepBinding.ok
                    ? {
                        ok: true,
                        bindingLabel: deepBinding.bindingLabel,
                        bindingRevision: deepBinding.bindingRevision,
                        enforcedAccessMode: deepBinding.enforcedAccessMode,
                      }
                    : {
                        ok: false,
                        blockedCode: deepBinding.blockedCode,
                        reason: deepBinding.reason,
                      },
            },
            message: `Loaded AI Review policy and receipt state for task ${reviewTaskId}.`,
          };
        }

        if (params.action === "update_review_policy") {
          const nextOneTime =
            params.oneTimeOverride === undefined
              ? undefined
              : params.oneTimeOverride === null
                ? null
                : {
                    stage: params.oneTimeOverride.stage,
                    ...(params.oneTimeOverride.method !== undefined
                      ? { method: params.oneTimeOverride.method }
                      : {}),
                    ...(params.oneTimeOverride.artifactScope !== undefined
                      ? { artifactScope: params.oneTimeOverride.artifactScope }
                      : {}),
                    requestedAt: nowIso,
                  };
          const updatedMode = applyReviewPolicyUpdate({
            thread,
            planReview: params.planReview,
            deliveryReview: params.deliveryReview,
            scope: params.reviewScope,
            source: "user_instruction",
            oneTimeOverride: nextOneTime,
            clientLocale: params.clientLocale,
          });
          yield* threadManagement
            .dispatch({
              type: "thread.coordinator-mode.set",
              commandId,
              threadId,
              coordinatorMode: updatedMode,
              ...(params.clientLocale ? { clientLocale: params.clientLocale } : {}),
            })
            .pipe(
              Effect.mapError(
                (error) =>
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: `Unable to update AI Review policy: ${String(error)}`,
                  }),
              ),
            );
          return {
            status: "applied" as const,
            applied: true,
            data: {
              taskId: updatedMode.activeTaskId ?? reviewTaskId,
              reviewSettings: updatedMode.reviewSettings,
              coordinatorEnabled: updatedMode.enabled,
            },
            message: `Updated AI Review policy (At design sign-off: ${updatedMode.reviewSettings?.planReview ?? "auto"}, Before feature delivery: ${updatedMode.reviewSettings?.deliveryReview ?? "auto"}) with zero reviewer calls.`,
          };
        }

        if (params.action === "dispatch_review") {
          const rawPhase = params.reviewPhase;
          if (!rawPhase) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "dispatch_review requires reviewPhase ('plan' | 'design' | 'delivery').",
            });
          }
          const stage: CoordinatorReviewStage = rawPhase === "delivery" ? "delivery" : "design";
          const artifactScope =
            params.artifactScope?.trim() || params.artifactVersion?.trim() || `${stage}-artifact`;
          const question =
            params.question?.trim() ||
            params.summary?.trim() ||
            `Evaluate the ${stage} artifact against its stated acceptance criteria.`;

          if (Option.isNone(settingsOption) || Option.isNone(providerRegistryOption)) {
            return yield* new OrchestratorMcpFailure({
              code: "orchestration_error",
              message:
                "Unable to dispatch review because server settings or provider registry is unavailable.",
            });
          }
          const settings = yield* settingsOption.value.getSettings.pipe(
            Effect.mapError(
              () =>
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "Unable to read server settings for AI Review dispatch.",
                }),
            ),
          );
          const providers = yield* providerRegistryOption.value.getProviders.pipe(
            Effect.mapError(
              () =>
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "Unable to read provider catalog for AI Review dispatch.",
                }),
            ),
          );
          const orchestrationCapableInstanceIds = Option.isSome(adapterRegistryOption)
            ? yield* adapterRegistryOption.value.list().pipe(
                Effect.map((ids) => new Set(ids)),
                Effect.orElseSucceed(() => undefined),
              )
            : undefined;

          let workspaceCwd: string | null = thread.worktreePath;
          if (!workspaceCwd) {
            const projectServiceOption = yield* Effect.serviceOption(ProjectService.ProjectService);
            if (Option.isSome(projectServiceOption)) {
              const project = yield* projectServiceOption.value
                .getById(thread.projectId)
                .pipe(Effect.orElseSucceed(() => Option.none()));
              if (Option.isSome(project)) {
                workspaceCwd = project.value.workspaceRoot;
              }
            }
          }

          const explicitBinding: ModelSelection | null =
            params.providerInstanceId?.trim() && params.model?.trim()
              ? {
                  instanceId: ProviderInstanceId.make(params.providerInstanceId.trim()),
                  model: params.model.trim(),
                }
              : null;

          let persistSeq = 0;
          const outcome = yield* dispatchAiReview({
            thread,
            activeRun,
            latestRun: records.runs.at(-1),
            settings,
            providers,
            orchestrationCapableInstanceIds,
            workspaceCwd,
            stage,
            trigger: params.reviewTrigger,
            requestedMethod: params.reviewMethod,
            explicitBinding,
            artifactScope,
            contentFingerprint: params.artifactVersion?.trim() || undefined,
            question,
            criteria: params.criteria,
            evidence: params.evidence,
            verification: params.verification,
            missingObtainableEvidence: params.missingEvidence,
            limitations: params.limitations,
            dependencyVersions: params.dependencyVersions,
            isSmallVerifiedChange: params.isSmallVerifiedChange,
            hasMaterialRisk: params.hasMaterialRisk,
            packetSelfContained: params.packetSelfContained,
            needsWorkspaceInspection: params.needsWorkspaceInspection,
            userAuthorizedRepair: params.userAuthorizedRepair,
            authorizedRepairScope: params.authorizedRepairScope,
            // Repair authorization is strictly host-owned; MCP callers cannot self-mint grants.
            hostAuthorizedRepairGrant: reviewModeBase.reviewSettings?.authorizedRepairGrant ?? null,
            forceRerun: params.forceRerun,
            clientLocale: params.clientLocale,
            now,
            singlePassTransport:
              Option.isSome(textGeneratorsOption) || Option.isSome(textGenerationOption)
                ? {
                    runIsolated: (req) => {
                      const isTextGenerator = Object.hasOwn(
                        settings.textGenerators,
                        req.instanceId,
                      );
                      if (isTextGenerator && Option.isSome(textGeneratorsOption)) {
                        return textGeneratorsOption.value.generateSinglePassIsolated(req);
                      }
                      if (
                        Option.isSome(textGenerationOption) &&
                        textGenerationOption.value.generateSinglePassReview
                      ) {
                        return textGenerationOption.value
                          .generateSinglePassReview({
                            cwd: workspaceCwd ?? process.cwd(),
                            prompt: req.prompt,
                            modelSelection:
                              req.modelSelection ?? createModelSelection(req.instanceId, req.model),
                            projectId: thread.projectId,
                          })
                          .pipe(
                            Effect.map((result) => ({
                              text: result.text,
                              observedModel: result.observedModel,
                              providerRequestId: null,
                              finishReason: "stop",
                              usage: null,
                            })),
                            Effect.mapError(
                              (error) =>
                                new TextGeneratorRequestError({
                                  detail: error.detail,
                                  cause: error,
                                }),
                            ),
                          );
                      }
                      if (Option.isSome(textGeneratorsOption)) {
                        return textGeneratorsOption.value.generateSinglePassIsolated(req);
                      }
                      return Effect.fail(
                        new TextGeneratorRequestError({
                          detail: `No single-pass review runner is available for "${req.instanceId}".`,
                        }),
                      );
                    },
                  }
                : undefined,
            deepDispatcher: {
              dispatchDeep: Effect.fn("dispatchDeep")(function* (req) {
                const delegateCmdId = CommandId.make(`${commandId}:deep:${req.attemptId}`);
                const dispatched = yield* threadManagement
                  .dispatch({
                    type: "delegated_task.request",
                    createdBy: "agent",
                    creationSource: "mcp",
                    commandId: delegateCmdId,
                    parentThreadId: threadId,
                    parentRunId: activeRun.id,
                    parentNodeId: activeRun.rootNodeId!,
                    task: req.packet,
                    title: `AI Deep Review (${req.stage})`,
                    modelSelection: req.target,
                    runtimeMode: req.runtimeMode,
                    interactionMode: req.interactionMode,
                    sandboxPolicy: req.sandboxPolicy,
                    approvalPolicy: req.approvalPolicy,
                    coordinatorTaskId: req.taskId,
                    coordinatorStepKind: req.stage === "design" ? "review_plan" : "review_delivery",
                    expectedTarget: req.target,
                    expectedTargetSource: "review_only",
                    completionWake: "always",
                  })
                  .pipe(
                    Effect.mapError((error) => ({
                      message: `Unable to dispatch deep review task: ${String(error)}`,
                    })),
                  );
                const taskEvent = dispatched.storedEvents.find(
                  (entry) => entry.event.type === "subagent.updated",
                );
                const subagent =
                  taskEvent && taskEvent.event.type === "subagent.updated"
                    ? taskEvent.event.payload
                    : undefined;
                if (!subagent?.id || !subagent.childThreadId) {
                  return yield* Effect.fail({
                    message:
                      "Deep review delegation did not produce a verified host subagent child projection.",
                  });
                }
                return {
                  reviewRunId: subagent.id,
                  childThreadId: subagent.childThreadId,
                };
              }),
            },
            checkPendingReviewRunLive: (pendingReceipt) =>
              threadManagement.getThreadRecords(threadId, ["subagents"]).pipe(
                Effect.map((fresh) => {
                  const sub = fresh.subagents.find(
                    (candidate) =>
                      candidate.id === pendingReceipt.reviewRunId ||
                      (pendingReceipt.childThreadId != null &&
                        candidate.childThreadId === pendingReceipt.childThreadId),
                  );
                  if (!sub) return "missing" as const;
                  if (isOrchestrationV2WorkActive(sub.status)) {
                    return "live" as const;
                  }
                  return "terminal" as const;
                }),
                Effect.mapError((error) => ({
                  message: `Unable to inspect live pending deep review state: ${String(error)}`,
                })),
              ),
            readLatestMode: () =>
              threadManagement.getThreadRecords(threadId, []).pipe(
                Effect.map((r) => r.thread.coordinatorMode),
                Effect.mapError((error) => ({
                  message: `Unable to read latest thread review state: ${String(error)}`,
                })),
              ),
            persistMode: (nextMode) =>
              threadManagement
                .dispatch({
                  type: "thread.coordinator-mode.set",
                  commandId: CommandId.make(`${commandId}:review:${++persistSeq}`),
                  threadId,
                  coordinatorMode: { ...nextMode, source: "model_auto" },
                })
                .pipe(
                  Effect.asVoid,
                  Effect.mapError((error) => ({
                    message: `Unable to persist AI Review state: ${String(error)}`,
                  })),
                ),
          }).pipe(
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: error.message,
                }),
            ),
          );

          return {
            status: outcome.decision === "blocked" ? ("ok" as const) : ("applied" as const),
            applied: outcome.decision !== "blocked",
            data: {
              decision: outcome.decision,
              taskId: outcome.taskId,
              stage: outcome.stage,
              method: outcome.method,
              trigger: outcome.trigger,
              storedPolicy: outcome.storedPolicy,
              providerCalls: outcome.providerCalls,
              reused: outcome.reused,
              joinedInFlight: outcome.joinedInFlight,
              stopAfterDesignSignOff: outcome.stopAfterDesignSignOff,
              missingEvidence: outcome.missingEvidence,
              blockedCode: outcome.blockedCode ?? null,
              manualHandoffPacket: outcome.manualHandoffPacket ?? null,
              record: outcome.record,
            },
            message: outcome.reason,
          };
        }

        // action === "record_review" (works in BOTH ordinary chat and coordinator mode)
        const rawPhase = params.reviewPhase;
        const artifactVersion = params.artifactVersion?.trim();
        const reviewStatus = params.reviewStatus;
        if (!rawPhase || !artifactVersion || !reviewStatus) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              "record_review requires explicit reviewPhase, artifactVersion, and reviewStatus.",
          });
        }
        const stage: CoordinatorReviewStage = rawPhase === "delivery" ? "delivery" : "design";
        const expectedKind = mapReviewStageToKind(stage);
        const expectedStepKind = stage === "design" ? "review_plan" : "review_delivery";
        const hasReviewerModel =
          params.providerInstanceId !== undefined &&
          params.providerInstanceId.trim().length > 0 &&
          params.model !== undefined &&
          params.model.trim().length > 0;
        const trimmedRunId = params.reviewRunId?.trim() || "";
        const hasReviewRunId = trimmedRunId.length > 0;

        // Verify review execution strictly from host storage: matching pending/dispatched receipt
        // (task, stage, artifactVersion, scope, reviewer) + matching completed review subagent
        // + real child provider turn observations. Arbitrary runs or caller claims NEVER verify.
        const matchedReceipt = hasReviewRunId
          ? ((reviewModeBase.reviewReceipts ?? [])
              .slice()
              .reverse()
              .find(
                (receipt) =>
                  (receipt.reviewRunId === trimmedRunId ||
                    receipt.childThreadId === trimmedRunId) &&
                  receipt.taskId === reviewTaskId &&
                  receipt.kind === expectedKind &&
                  receipt.artifactVersion === artifactVersion &&
                  receipt.provenanceSource !== "caller_unverified" &&
                  (params.artifactScope === undefined ||
                    receipt.identity?.artifactScope === params.artifactScope.trim()) &&
                  (!hasReviewerModel ||
                    (receipt.providerInstanceId === params.providerInstanceId!.trim() &&
                      receipt.model === params.model!.trim())),
              ) ?? null)
          : null;

        const matchedSubagent =
          matchedReceipt !== null
            ? (records.subagents.find(
                (sub) =>
                  (sub.id === matchedReceipt.reviewRunId ||
                    (matchedReceipt.childThreadId != null &&
                      sub.childThreadId === matchedReceipt.childThreadId)) &&
                  sub.coordinatorStepKind === expectedStepKind &&
                  (sub.coordinatorTaskId === undefined || sub.coordinatorTaskId === reviewTaskId) &&
                  (matchedReceipt.providerInstanceId == null ||
                    sub.providerInstanceId === matchedReceipt.providerInstanceId) &&
                  (matchedReceipt.model == null ||
                    sub.model === matchedReceipt.model ||
                    sub.modelSelection?.model === matchedReceipt.model),
              ) ?? null)
            : null;

        let observedModel: string | null = null;
        let observedRawModel: string | null = null;
        let observationSource: ModelObservationSource = "unknown";
        let observedProviderCalls = 0;

        const subagentCompleted = matchedSubagent?.status === "completed";
        if (matchedSubagent !== null && subagentCompleted && matchedSubagent.childThreadId) {
          const childRecords = yield* threadManagement
            .getThreadRecords(matchedSubagent.childThreadId, ["runs", "attempts", "providerTurns"])
            .pipe(
              Effect.mapError(
                (error) =>
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: `Unable to verify completed review child ${matchedSubagent.childThreadId}: ${String(error)}`,
                  }),
              ),
            );
          const deliveredTurns = childRecords.providerTurns.filter((turn) =>
            isDeliveredProviderTurn(turn),
          );
          observedProviderCalls = deliveredTurns.length;
          const latestObservedTurn = [...deliveredTurns]
            .reverse()
            .find((turn) => turn.model !== undefined || turn.observedModelRaw !== undefined);
          const latestObservedAttempt = [...childRecords.attempts]
            .reverse()
            .find(
              (attempt) =>
                attempt.modelEvidence?.observedModel != null ||
                attempt.modelEvidence?.observedRawModel != null,
            );
          if (latestObservedTurn) {
            observedModel = latestObservedTurn.model ?? latestObservedTurn.observedModelRaw ?? null;
            observedRawModel =
              latestObservedTurn.observedModelRaw ?? latestObservedTurn.model ?? null;
            observationSource =
              latestObservedTurn.observationSource ??
              (observedModel !== null ? "provider_turn_receipt" : "unknown");
          } else if (latestObservedAttempt?.modelEvidence) {
            observedModel =
              latestObservedAttempt.modelEvidence.observedModel ??
              latestObservedAttempt.modelEvidence.observedRawModel ??
              null;
            observedRawModel =
              latestObservedAttempt.modelEvidence.observedRawModel ??
              latestObservedAttempt.modelEvidence.observedModel ??
              null;
            observationSource = latestObservedAttempt.modelEvidence.observationSource;
          } else if (matchedSubagent.executedModel) {
            observedModel = matchedSubagent.executedModel;
            observedRawModel = matchedSubagent.executedModel;
            observationSource = "provider_turn_receipt";
          }
        }

        const singlePassReceiptVerified =
          matchedReceipt !== null &&
          matchedReceipt.provenanceSource === "host_single_pass_adapter" &&
          matchedReceipt.status !== "pending" &&
          (reviewStatus !== "passed" ||
            (matchedReceipt.status === "passed" && matchedReceipt.stale !== true));
        const parsedSubagentVerdict =
          matchedSubagent !== null &&
          subagentCompleted &&
          typeof matchedSubagent.result === "string"
            ? parseStructuredReviewVerdict(matchedSubagent.result)
            : null;
        const deepSubagentVerified =
          matchedReceipt !== null &&
          matchedSubagent !== null &&
          subagentCompleted &&
          (reviewStatus !== "passed" ||
            (parsedSubagentVerdict !== null &&
              parsedSubagentVerdict.ok &&
              parsedSubagentVerdict.parsed.verdict === "pass"));
        const hostVerifiedRun = singlePassReceiptVerified || deepSubagentVerified;

        if (isL1SubCoordinator) {
          const terminalBranchSubagent =
            matchedReceipt !== null &&
            matchedSubagent !== null &&
            reviewStatus === "blocked" &&
            !isOrchestrationV2WorkActive(matchedSubagent.status);
          if (
            params.manualHandoff === true ||
            matchedReceipt === null ||
            (!hostVerifiedRun && !terminalBranchSubagent)
          ) {
            return yield* new OrchestratorMcpFailure({
              code: "capability_denied",
              message:
                "L1 sub-coordinators may only finalize host-verified review attempts dispatched on their own thread; manual or unverified milestone sign-off is restricted to the L0 main coordinator.",
            });
          }
        }

        if (reviewStatus === "passed" && params.manualHandoff !== true && !hostVerifiedRun) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              "Recording a formal passed review requires a host-verified completed review attempt matching this task, stage, artifact version, and bound reviewer.",
          });
        }

        const recorded = recordFullIdentityReviewOutcome({
          mode: reviewModeBase,
          taskId: reviewTaskId,
          stage,
          trigger: params.reviewTrigger ?? "policy",
          method: params.reviewMethod,
          artifactScope: params.artifactScope,
          contentFingerprint: artifactVersion,
          questionDigest: params.question
            ? computeReviewQuestionDigest(params.question)
            : undefined,
          resolvedBindingRevision: params.resolvedBindingRevision,
          protocolRevision: params.protocolRevision,
          status: reviewStatus,
          verdictSummary: params.summary ?? `${stage} review (${reviewStatus}).`,
          blockingFindings: params.findings,
          missingEvidence: params.missingEvidence,
          currentDependencyVersions: params.dependencyVersions,
          currentArtifactFingerprint: params.currentArtifactFingerprint,
          requireCurrentArtifactFreshness: true,
          reviewerModelSelection: hasReviewerModel
            ? {
                instanceId: ProviderInstanceId.make(params.providerInstanceId!.trim()),
                model: params.model!.trim(),
              }
            : (matchedReceipt?.resolvedBinding ?? undefined),
          reviewRunId: hasReviewRunId ? trimmedRunId : undefined,
          childThreadId: matchedSubagent?.childThreadId ?? matchedReceipt?.childThreadId ?? null,
          verifiedPendingReceipt: matchedReceipt,
          hostVerifiedRun,
          observedModel,
          observedRawModel,
          observationSource,
          observedProviderCalls,
          manualHandoff: params.manualHandoff,
          // Manual origin verification must come from a trusted host user action, never an MCP caller.
          manualHandoffVerifiedOrigin: false,
          interactionMode: thread.interactionMode,
          forceRerun: params.forceRerun,
          now,
        });
        yield* threadManagement
          .dispatch({
            type: "thread.coordinator-mode.set",
            commandId,
            threadId,
            coordinatorMode: { ...recorded.updatedMode, source: "model_auto" },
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
            taskId: reviewTaskId,
            skipped: recorded.skipped,
            reused: recorded.reused,
            stale: recorded.stale,
            effectiveMode: recorded.effectivePolicy,
            method: recorded.method,
            trigger: recorded.trigger,
            stopAfterPlanDelivery: recorded.stopAfterPlanDelivery,
            record: recorded.record,
          },
          message: recorded.skipped
            ? `Skipped ${stage} review (stored policy is off and trigger is policy).`
            : recorded.reused
              ? `Reused matching ${stage} ${recorded.method} review (${recorded.record?.originalReviewId ?? recorded.record?.reviewId}) with zero additional provider calls.`
              : recorded.stale
                ? `Recorded late ${stage} review for ${artifactVersion} as stale against current artifact.`
                : `Recorded ${stage} review (${recorded.record?.status ?? reviewStatus}) for artifact "${artifactVersion}".`,
        };
      }

      if ((!isL0Coordinator && !isL1SubCoordinator) || thread.coordinatorMode?.enabled !== true) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message:
            "cobyte_coordinator_route routing actions are only available in an active coordinator main thread or opted-in L1 sub-coordinator branch.",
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
      const taskId = mode.activeTaskId ?? activeRun.coordinatorTaskId ?? `task:${activeRun.id}`;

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

      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `Unsupported coordinator route action "${String(params.action)}".`,
      });
    }),
  ),
});
