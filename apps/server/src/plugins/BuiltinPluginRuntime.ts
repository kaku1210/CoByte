import * as Effect from "effect/Effect";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  PluginRpcError,
} from "@cobyte/contracts";
import * as PluginKernel from "@cobyte/plugin-kernel";

import { BUILTIN_METHODS, BUILTIN_PLUGIN_MANIFESTS } from "./BuiltinPluginManifests.ts";
import {
  DINGTALK_PLUGIN_ID,
  FEISHU_PLUGIN_ID,
  QQ_OFFICIAL_PLUGIN_ID,
  TELEGRAM_PLUGIN_ID,
  WECOM_PLUGIN_ID,
} from "./channels/BotTransportPlugins.ts";
import type { LegacyImportCategory, LegacySourceBrand } from "@cobyte/plugin-sdk/legacyImporter";
import type { ProviderMappingDecision } from "@cobyte/shared/portableConfigSync";
import type * as Keybindings from "../keybindings.ts";
import type * as ServerSettingsModule from "../serverSettings.ts";
import { loadLegacyImporter } from "./LegacyWorkspaceImporter.ts";
import * as PortableConfigSyncService from "./PortableConfigSyncService.ts";
import * as QuickLocalUpdateBridge from "./QuickLocalUpdateBridge.ts";
import {
  CONTROL_PLANE_PLUGIN_ID,
  type ControlPlaneActor,
  type PluginControlPlaneService,
} from "./PluginControlPlane.ts";

/** Offline configuration/read-only methods allowed for host UI clients while a bot channel plugin is disabled. */
const HOST_OFFLINE_CHANNEL_METHODS: ReadonlySet<string> = new Set([
  "status",
  "setSecrets",
  "clearSecrets",
  "setTokenSecret",
  "clearTokenSecret",
  "detectLocalConfig",
  "importLocalConfig",
]);

function mapChannelErr(pluginId: string) {
  return Effect.mapError(
    (err: { readonly message: string }) =>
      new PluginRpcError({
        code: "invoke_failed",
        pluginId,
        message: err.message,
      }),
  );
}

/** Registers built-in first-party CoByte plugins and RPC methods into PluginKernel once. */
export const ensureBuiltinPluginsRegistered = Effect.fn(
  "BuiltinPluginRuntime.ensureBuiltinPluginsRegistered",
)(function* (kernel: PluginKernel.PluginKernelService) {
  const existing = yield* kernel.listDescriptors();
  if (existing.length > 0) return;

  const installed = yield* kernel.revisions.installRevision({
    manifests: BUILTIN_PLUGIN_MANIFESTS,
  });
  for (const spec of BUILTIN_METHODS) {
    yield* kernel.broker.registerMethod({
      pluginId: spec.pluginId,
      method: spec.method,
      revision: installed.rev,
      methodMinScopes: spec.minScopes,
      manifestScopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
    });
  }
});

/** Dispatches authorized builtin plugin & control-plane RPC calls with live enabled/config checks. */
export const invokeBuiltinPluginMethod = Effect.fn(
  "BuiltinPluginRuntime.invokeBuiltinPluginMethod",
)(function* (input: {
  readonly kernel: PluginKernel.PluginKernelService;
  readonly controlPlane?: PluginControlPlaneService | undefined;
  readonly serverSettings?: ServerSettingsModule.ServerSettingsService["Service"] | undefined;
  readonly keybindings?: Keybindings.Keybindings["Service"] | undefined;
  readonly targetStateDir: string;
  readonly pluginId: string;
  readonly method: string;
  readonly payload: unknown;
  readonly hostActorId?: string | undefined;
  readonly callerKind?: "host-client" | "mcp" | undefined;
}): Effect.fn.Return<unknown, PluginRpcError> {
  const callerKind = input.callerKind ?? "host-client";

  if (input.pluginId === CONTROL_PLANE_PLUGIN_ID) {
    if (callerKind !== "host-client") {
      return yield* new PluginRpcError({
        code: "unauthorized",
        pluginId: input.pluginId,
        message: `Method "${input.pluginId}.${input.method}" requires an authenticated local host UI client.`,
      });
    }
    if (!input.controlPlane) {
      return yield* new PluginRpcError({
        code: "invoke_failed",
        pluginId: input.pluginId,
        message: "CoByte PluginControlPlane is unavailable.",
      });
    }
    const actor: ControlPlaneActor = {
      kind: "host-client",
      actorId: input.hostActorId ?? "host-session",
    };
    const body = (input.payload ?? {}) as Record<string, unknown>;

    if (input.method === "getState") {
      return yield* input.controlPlane.getState();
    }
    if (input.method === "listApprovals") {
      return yield* input.controlPlane.approvals.listApprovals();
    }
    if (input.method === "quickLocalUpdateStatus") {
      return yield* QuickLocalUpdateBridge.getQuickLocalUpdateStatus(input.controlPlane.stateDir);
    }
    if (input.method === "quickLocalUpdateTrigger") {
      const action =
        body.action === "check" ? "check" : body.action === "install" ? "install" : null;
      if (!action) {
        return yield* new PluginRpcError({
          code: "invoke_failed",
          pluginId: input.pluginId,
          message: 'quickLocalUpdateTrigger requires action "check" or "install".',
        });
      }
      return yield* QuickLocalUpdateBridge.triggerQuickLocalUpdate(input.controlPlane.stateDir, {
        action,
        requestedBy: input.hostActorId ?? "host-session",
        targetVersion: typeof body.targetVersion === "string" ? body.targetVersion : undefined,
      }).pipe(
        Effect.mapError(
          (err) =>
            new PluginRpcError({
              code: "invoke_failed",
              pluginId: input.pluginId,
              message: err.message,
            }),
        ),
      );
    }
    if (
      input.method === "configSyncStatus" ||
      input.method === "configSyncConfigure" ||
      input.method === "configSyncPreviewExport" ||
      input.method === "configSyncExportBundle" ||
      input.method === "configSyncInspectBundle" ||
      input.method === "configSyncPush" ||
      input.method === "configSyncPullInspect" ||
      input.method === "configSyncApplyImport"
    ) {
      const syncDeps: PortableConfigSyncService.PortableConfigSyncDependencies = {
        stateDir: input.controlPlane.stateDir,
        controlPlane: input.controlPlane,
        serverSettings: input.serverSettings,
        keybindings: input.keybindings,
      };
      const mapSyncError = Effect.mapError(
        (err: { readonly message: string }) =>
          new PluginRpcError({
            code: "invoke_failed",
            pluginId: input.pluginId,
            message: err.message,
          }),
      );
      if (input.method === "configSyncStatus") {
        return yield* PortableConfigSyncService.getPortableConfigSyncStatus(syncDeps).pipe(
          mapSyncError,
        );
      }
      if (input.method === "configSyncConfigure") {
        return yield* PortableConfigSyncService.configurePortableConfigSync(syncDeps, {
          repoDir: typeof body.repoDir === "string" ? body.repoDir : undefined,
          remoteUrl: typeof body.remoteUrl === "string" ? body.remoteUrl : undefined,
          branch: typeof body.branch === "string" ? body.branch : undefined,
        }).pipe(mapSyncError);
      }
      if (input.method === "configSyncPreviewExport") {
        return yield* PortableConfigSyncService.previewPortableConfigExport(syncDeps).pipe(
          mapSyncError,
        );
      }
      if (input.method === "configSyncExportBundle") {
        const clientSettings =
          body.clientSettings &&
          typeof body.clientSettings === "object" &&
          !Array.isArray(body.clientSettings)
            ? (body.clientSettings as Readonly<Record<string, unknown>>)
            : undefined;
        return yield* PortableConfigSyncService.exportPortableConfigBundle(syncDeps, {
          clientSettings,
        }).pipe(mapSyncError);
      }
      if (input.method === "configSyncInspectBundle") {
        return yield* PortableConfigSyncService.inspectPortableConfigBundle(syncDeps, {
          bundle: body.bundle,
          bundleJson: typeof body.bundleJson === "string" ? body.bundleJson : undefined,
          filePath: typeof body.filePath === "string" ? body.filePath : undefined,
        }).pipe(mapSyncError);
      }
      if (input.method === "configSyncPush") {
        return yield* PortableConfigSyncService.pushPortableConfigSync(syncDeps, {
          commitMessage: typeof body.commitMessage === "string" ? body.commitMessage : undefined,
          pushRemote: body.pushRemote === true,
          actor: input.hostActorId ?? "host-session",
        }).pipe(mapSyncError);
      }
      if (input.method === "configSyncPullInspect") {
        return yield* PortableConfigSyncService.pullInspectPortableConfigSync(syncDeps, {
          pullRemote: body.pullRemote === true,
        }).pipe(mapSyncError);
      }
      const sections =
        body.sections && typeof body.sections === "object" && !Array.isArray(body.sections)
          ? (body.sections as {
              readonly settings?: boolean | undefined;
              readonly clientSettings?: boolean | undefined;
              readonly plugins?: boolean | undefined;
              readonly keybindings?: boolean | undefined;
              readonly themes?: boolean | undefined;
            })
          : undefined;
      const providerMappings =
        body.providerMappings &&
        typeof body.providerMappings === "object" &&
        !Array.isArray(body.providerMappings)
          ? (body.providerMappings as Readonly<Record<string, ProviderMappingDecision>>)
          : undefined;
      return yield* PortableConfigSyncService.applyPortableConfigSyncImport(syncDeps, {
        bundle: body.bundle,
        bundleJson: typeof body.bundleJson === "string" ? body.bundleJson : undefined,
        filePath: typeof body.filePath === "string" ? body.filePath : undefined,
        sections,
        providerMappings,
        actor: input.hostActorId ?? "host-session",
      }).pipe(mapSyncError);
    }
    if (input.method === "setEnabled") {
      if (typeof body.pluginId !== "string" || typeof body.enabled !== "boolean") {
        return yield* new PluginRpcError({
          code: "invoke_failed",
          pluginId: input.pluginId,
          message: "setEnabled requires string pluginId and boolean enabled.",
        });
      }
      return yield* input.controlPlane
        .setPluginEnabled({
          pluginId: body.pluginId,
          enabled: body.enabled,
          expectedMtimeMs:
            typeof body.expectedMtimeMs === "number" ? body.expectedMtimeMs : undefined,
          actor,
        })
        .pipe(
          Effect.mapError(
            (err) =>
              new PluginRpcError({
                code: err.code === "plugin_not_found" ? "plugin_not_found" : "invoke_failed",
                pluginId: err.pluginId ?? input.pluginId,
                message: err.message,
              }),
          ),
        );
    }
    if (input.method === "patchConfig") {
      if (
        typeof body.pluginId !== "string" ||
        !body.patch ||
        typeof body.patch !== "object" ||
        Array.isArray(body.patch)
      ) {
        return yield* new PluginRpcError({
          code: "invoke_failed",
          pluginId: input.pluginId,
          message: "patchConfig requires string pluginId and object patch.",
        });
      }
      return yield* input.controlPlane
        .patchPluginConfig({
          pluginId: body.pluginId,
          patch: body.patch as Readonly<Record<string, unknown>>,
          expectedMtimeMs:
            typeof body.expectedMtimeMs === "number" ? body.expectedMtimeMs : undefined,
          actor,
        })
        .pipe(
          Effect.mapError(
            (err) =>
              new PluginRpcError({
                code: err.code === "plugin_not_found" ? "plugin_not_found" : "invoke_failed",
                pluginId: err.pluginId ?? input.pluginId,
                message: err.message,
              }),
          ),
        );
    }
    if (input.method === "installCatalogPlugin") {
      if (typeof body.pluginId !== "string")
        return yield* new PluginRpcError({
          code: "invoke_failed",
          pluginId: input.pluginId,
          message: "Expected a plugin ID.",
        });
      return yield* input.controlPlane
        .installCatalogPlugin({ pluginId: body.pluginId, actor })
        .pipe(
          Effect.mapError(
            (err) =>
              new PluginRpcError({
                code: "invoke_failed",
                pluginId: input.pluginId,
                message: err.message,
              }),
          ),
        );
    }
    if (input.method === "getRegistryCatalog") {
      return yield* input.controlPlane.getRegistryCatalog();
    }
    if (input.method === "revertBundled") {
      if (typeof body.pluginId !== "string") {
        return yield* new PluginRpcError({
          code: "invoke_failed",
          pluginId: input.pluginId,
          message: "revertBundled requires string pluginId.",
        });
      }
      return yield* input.controlPlane
        .revertBundledPlugin({
          pluginId: body.pluginId,
          actor,
        })
        .pipe(
          Effect.mapError(
            (err) =>
              new PluginRpcError({
                code: err.code === "plugin_not_found" ? "plugin_not_found" : "invoke_failed",
                pluginId: err.pluginId ?? input.pluginId,
                message: err.message,
              }),
          ),
        );
    }
    if (input.method === "uninstallPlugin") {
      if (typeof body.pluginId !== "string") {
        return yield* new PluginRpcError({
          code: "invoke_failed",
          pluginId: input.pluginId,
          message: "uninstallPlugin requires string pluginId.",
        });
      }
      return yield* input.controlPlane
        .uninstallPlugin({
          pluginId: body.pluginId,
          deleteData: body.deleteData === true,
          actor,
        })
        .pipe(
          Effect.mapError(
            (err) =>
              new PluginRpcError({
                code: err.code === "plugin_not_found" ? "plugin_not_found" : "invoke_failed",
                pluginId: err.pluginId ?? input.pluginId,
                message: err.message,
              }),
          ),
        );
    }
    if (input.method === "resolveApproval") {
      if (
        typeof body.requestId !== "string" ||
        (body.decision !== "approve" && body.decision !== "reject")
      ) {
        return yield* new PluginRpcError({
          code: "invoke_failed",
          pluginId: input.pluginId,
          message: 'resolveApproval requires string requestId and decision "approve" | "reject".',
        });
      }
      return yield* input.controlPlane
        .resolveApproval({
          requestId: body.requestId,
          decision: body.decision,
          actor,
          note: typeof body.note === "string" ? body.note : undefined,
        })
        .pipe(
          Effect.mapError(
            (err) =>
              new PluginRpcError({
                code: "invoke_failed",
                pluginId: err.pluginId ?? input.pluginId,
                message: err.message,
              }),
          ),
        );
    }
    return null;
  }

  // Enforce strict MCP allowlist for all 6 bot channel plugins (status only).
  if (
    callerKind === "mcp" &&
    PluginKernel.isBotChannelPluginId(input.pluginId) &&
    input.method !== "status"
  ) {
    return yield* new PluginRpcError({
      code: "unauthorized",
      pluginId: input.pluginId,
      message: `Method "${input.pluginId}.${input.method}" requires a local CoByte host UI client.`,
    });
  }

  // Enforce runtime enabled state for business plugins, while allowing host-client offline setup/status on disabled channels.
  if (input.controlPlane) {
    const enabled = yield* input.controlPlane.isPluginEnabled(input.pluginId);
    const allowedOfflineHostSetup =
      callerKind === "host-client" &&
      PluginKernel.isBotChannelPluginId(input.pluginId) &&
      HOST_OFFLINE_CHANNEL_METHODS.has(input.method);
    if (!enabled && !allowedOfflineHostSetup) {
      return yield* new PluginRpcError({
        code: "invoke_failed",
        pluginId: input.pluginId,
        message: `Plugin "${input.pluginId}" is currently disabled.`,
      });
    }
  }

  const pluginConfig = input.controlPlane
    ? yield* input.controlPlane.getPluginConfig(input.pluginId)
    : PluginKernel.getDefaultPluginConfig(input.pluginId);

  if (input.pluginId === "builtin.egress-guard") {
    if (input.method === "status") {
      const events = input.kernel.egress.getEvents();
      return {
        policy: input.kernel.egress.getPolicy(),
        blockedCount: events.filter((e) => e.verdict === "egress-denied").length,
        allowedCount: events.filter(
          (e) => e.verdict === "whitelist" || e.verdict === "loopback-allowed",
        ).length,
        disclosures: PluginKernel.EGRESS_HONEST_DISCLOSURES,
      };
    }
    if (input.method === "runProof") {
      return input.kernel.egress.generateEgressProof({ runDetachedProbes: true });
    }
  }

  if (input.pluginId === "builtin.token-optimizer") {
    const configSummary = {
      cacheGuardActive: Boolean(pluginConfig.cacheGuardActive ?? true),
      steadyStateTargetPct: Number(pluginConfig.steadyStateTargetPct ?? 90),
      xrayHonestyMode: String(pluginConfig.xrayHonestyMode ?? "strict-no-fabrication"),
      showStatusBarMetrics: Boolean(pluginConfig.showStatusBarMetrics ?? true),
      watchdogEnabled: Boolean(pluginConfig.watchdogEnabled ?? true),
      watchdogWarnAfterSec: Number(pluginConfig.watchdogWarnAfterSec ?? 45),
      watchdogCriticalAfterSec: Number(pluginConfig.watchdogCriticalAfterSec ?? 120),
    };
    if (input.method === "status") {
      return {
        tracks: ["stateless-api", "stateful-cli", "stateful-acp"],
        ...configSummary,
        hostOverview: input.controlPlane?.tokenOptimizer.current?.getOverview() ?? null,
      };
    }
    if (input.method === "threadSummary") {
      const body = (input.payload ?? {}) as { readonly threadId?: unknown };
      const threadId = typeof body.threadId === "string" ? body.threadId.trim() : "";
      if (!threadId) {
        return yield* new PluginRpcError({
          code: "invoke_failed",
          pluginId: input.pluginId,
          message: "threadSummary requires a non-empty string threadId.",
        });
      }
      return {
        threadId,
        config: configSummary,
        summary: input.controlPlane?.tokenOptimizer.current?.getThreadSummary(threadId) ?? null,
      };
    }
  }

  if (input.pluginId === "builtin.bots-core") {
    const body = (input.payload ?? {}) as Record<string, unknown>;
    const botsCore = input.controlPlane?.botsCore;

    if (input.method === "status") {
      const summary = botsCore?.getSummary() ?? {
        botCount: 0,
        activeBotCount: 0,
        boundThreadCount: 0,
        pendingDecisionGates: 0,
        botsDir: "",
      };
      return {
        channels: [...PluginKernel.BOT_CHANNEL_PLUGIN_IDS],
        soulPrefixGuard: Boolean(pluginConfig.soulPrefixGuard ?? true),
        memoryMode: String(pluginConfig.memoryMode ?? "append-only"),
        autoReplyEnabled: Boolean(pluginConfig.autoReplyEnabled ?? true),
        replyMaxChars: Number(pluginConfig.replyMaxChars ?? 1500),
        turnWaitTimeoutSec: Number(pluginConfig.turnWaitTimeoutSec ?? 120),
        decisionGateSurfaces: ["web", "desktop-tray", "mobile-readonly"],
        ...summary,
      };
    }

    if (input.method === "listChannels") {
      if (!input.controlPlane) {
        return { channels: [] };
      }
      const channels = yield* input.controlPlane.listChannelCatalog();
      return { channels };
    }

    if (!botsCore) {
      return yield* new PluginRpcError({
        code: "invoke_failed",
        pluginId: input.pluginId,
        message: "CoByte BotsCoreService is unavailable.",
      });
    }

    if (input.method === "getState") {
      return {
        ...botsCore.getState(),
        config: {
          soulPrefixGuard: Boolean(pluginConfig.soulPrefixGuard ?? true),
          memoryMode: String(pluginConfig.memoryMode ?? "append-only"),
          autoReplyEnabled: Boolean(pluginConfig.autoReplyEnabled ?? true),
          replyMaxChars: Number(pluginConfig.replyMaxChars ?? 1500),
          turnWaitTimeoutSec: Number(pluginConfig.turnWaitTimeoutSec ?? 120),
        },
      };
    }

    if (input.method === "listThreads") {
      const bridge = input.controlPlane?.napcat.getThreadBridge();
      const threads = bridge ? yield* bridge.listThreads() : [];
      return {
        bridgeReady: bridge !== undefined,
        threads,
      };
    }

    if (input.method === "appendMemory") {
      if (typeof body.botId !== "string" || typeof body.entry !== "string") {
        return yield* new PluginRpcError({
          code: "invoke_failed",
          pluginId: input.pluginId,
          message: "appendMemory requires string botId and string entry.",
        });
      }
      return yield* botsCore
        .appendMemory({
          botId: body.botId,
          entry: body.entry,
          source: typeof body.source === "string" ? body.source : input.hostActorId,
        })
        .pipe(mapChannelErr(input.pluginId));
    }

    if (input.method === "openGate") {
      if (typeof body.title !== "string" || typeof body.summary !== "string") {
        return yield* new PluginRpcError({
          code: "invoke_failed",
          pluginId: input.pluginId,
          message: "openGate requires string title and string summary.",
        });
      }
      return yield* botsCore
        .openGate({
          botId: typeof body.botId === "string" ? body.botId : undefined,
          threadId: typeof body.threadId === "string" ? body.threadId : undefined,
          title: body.title,
          summary: body.summary,
          createdBy: input.hostActorId ?? "host-session",
        })
        .pipe(mapChannelErr(input.pluginId));
    }

    if (callerKind !== "host-client") {
      return yield* new PluginRpcError({
        code: "unauthorized",
        pluginId: input.pluginId,
        message: `Method "${input.pluginId}.${input.method}" requires a local CoByte host UI client.`,
      });
    }

    if (input.method === "upsertBot") {
      if (typeof body.id !== "string" || typeof body.name !== "string") {
        return yield* new PluginRpcError({
          code: "invoke_failed",
          pluginId: input.pluginId,
          message: "upsertBot requires string id and string name.",
        });
      }
      return yield* botsCore
        .upsertBot({
          id: body.id,
          name: body.name,
          enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
          boundProjectId:
            body.boundProjectId === null
              ? null
              : typeof body.boundProjectId === "string"
                ? body.boundProjectId
                : undefined,
          boundThreadId:
            body.boundThreadId === null
              ? null
              : typeof body.boundThreadId === "string"
                ? body.boundThreadId
                : undefined,
          soulMarkdown: typeof body.soulMarkdown === "string" ? body.soulMarkdown : undefined,
        })
        .pipe(mapChannelErr(input.pluginId));
    }

    if (input.method === "deleteBot") {
      if (typeof body.botId !== "string") {
        return yield* new PluginRpcError({
          code: "invoke_failed",
          pluginId: input.pluginId,
          message: "deleteBot requires string botId.",
        });
      }
      return yield* botsCore.deleteBot(body.botId).pipe(mapChannelErr(input.pluginId));
    }

    if (input.method === "updateSoul") {
      if (typeof body.botId !== "string" || typeof body.soulMarkdown !== "string") {
        return yield* new PluginRpcError({
          code: "invoke_failed",
          pluginId: input.pluginId,
          message: "updateSoul requires string botId and string soulMarkdown.",
        });
      }
      return yield* botsCore
        .updateSoul({
          botId: body.botId,
          soulMarkdown: body.soulMarkdown,
        })
        .pipe(mapChannelErr(input.pluginId));
    }

    if (input.method === "resolveGate") {
      if (
        typeof body.gateId !== "string" ||
        (body.decision !== "approved" && body.decision !== "rejected")
      ) {
        return yield* new PluginRpcError({
          code: "invoke_failed",
          pluginId: input.pluginId,
          message: 'resolveGate requires string gateId and decision "approved" | "rejected".',
        });
      }
      return yield* botsCore
        .resolveGate({
          gateId: body.gateId,
          decision: body.decision,
          resolvedBy: input.hostActorId ?? "host-session",
          resolvedVia: "control-center",
          note: typeof body.note === "string" ? body.note : undefined,
        })
        .pipe(mapChannelErr(input.pluginId));
    }
  }

  // Official Bot Channels dispatch
  const body = (input.payload ?? {}) as Record<string, unknown>;
  const official = input.controlPlane?.officialChannels;

  if (input.pluginId === QQ_OFFICIAL_PLUGIN_ID) {
    if (!official) {
      return yield* new PluginRpcError({
        code: "invoke_failed",
        pluginId: input.pluginId,
        message: "QQ Official channel service is unavailable.",
      });
    }
    const ch = official.qqOfficial;
    if (input.method === "status") return yield* ch.getStatus();
    if (input.method === "testConnection") return yield* ch.testConnection();
    if (input.method === "setSecrets") {
      return yield* ch
        .setSecrets({
          clientSecret: typeof body.clientSecret === "string" ? body.clientSecret : undefined,
        })
        .pipe(mapChannelErr(input.pluginId));
    }
    if (input.method === "clearSecrets") {
      return yield* ch.clearSecrets().pipe(mapChannelErr(input.pluginId));
    }
    if (input.method === "detectLocalConfig") {
      return yield* ch
        .detectLocalConfig({
          customDir: typeof body.customDir === "string" ? body.customDir : undefined,
        })
        .pipe(mapChannelErr(input.pluginId));
    }
    if (input.method === "importLocalConfig") {
      return yield* ch
        .importLocalConfig({
          customDir: typeof body.customDir === "string" ? body.customDir : undefined,
        })
        .pipe(mapChannelErr(input.pluginId));
    }
    if (input.method === "connect") {
      return yield* ch.connect().pipe(mapChannelErr(input.pluginId));
    }
    if (input.method === "disconnect") {
      return yield* ch.disconnect();
    }
    if (input.method === "startPairing") {
      const scope = body.scope === "group" ? "group" : "private";
      return yield* ch.startPairing(scope).pipe(mapChannelErr(input.pluginId));
    }
    if (input.method === "simulateInbound") {
      if (
        (body.chatType !== "private" && body.chatType !== "group") ||
        typeof body.userId !== "string" ||
        typeof body.text !== "string"
      ) {
        return yield* new PluginRpcError({
          code: "invoke_failed",
          pluginId: input.pluginId,
          message: "simulateInbound requires chatType, userId, and text.",
        });
      }
      return yield* ch
        .simulateInbound({
          chatType: body.chatType,
          userId: body.userId,
          groupId: typeof body.groupId === "string" ? body.groupId : undefined,
          text: body.text,
          mentionedBot: typeof body.mentionedBot === "boolean" ? body.mentionedBot : undefined,
          botId: typeof body.botId === "string" ? body.botId : undefined,
          waitForDispatch:
            typeof body.waitForDispatch === "boolean" ? body.waitForDispatch : undefined,
        })
        .pipe(mapChannelErr(input.pluginId));
    }
    if (input.method === "sendReply") {
      if (
        (body.chatType !== "private" && body.chatType !== "group") ||
        typeof body.targetId !== "string" ||
        typeof body.text !== "string"
      ) {
        return yield* new PluginRpcError({
          code: "invoke_failed",
          pluginId: input.pluginId,
          message: "sendReply requires chatType, targetId, and text.",
        });
      }
      return yield* ch.sendReply({
        chatType: body.chatType,
        targetId: body.targetId,
        text: body.text,
      });
    }
  }

  if (input.pluginId === FEISHU_PLUGIN_ID) {
    if (!official) {
      return yield* new PluginRpcError({
        code: "invoke_failed",
        pluginId: input.pluginId,
        message: "Feishu channel service is unavailable.",
      });
    }
    const ch = official.feishu;
    if (input.method === "status") return yield* ch.getStatus();
    if (input.method === "testConnection") return yield* ch.testConnection();
    if (input.method === "setSecrets") {
      return yield* ch
        .setSecrets({
          appSecret: typeof body.appSecret === "string" ? body.appSecret : undefined,
          verificationToken:
            typeof body.verificationToken === "string" ? body.verificationToken : undefined,
          encryptKey: typeof body.encryptKey === "string" ? body.encryptKey : undefined,
        })
        .pipe(mapChannelErr(input.pluginId));
    }
    if (input.method === "clearSecrets") {
      return yield* ch.clearSecrets().pipe(mapChannelErr(input.pluginId));
    }
    if (input.method === "connect") {
      return yield* ch.connect().pipe(mapChannelErr(input.pluginId));
    }
    if (input.method === "disconnect") return yield* ch.disconnect();
    if (input.method === "startPairing") {
      const scope = body.scope === "group" ? "group" : "private";
      return yield* ch.startPairing(scope).pipe(mapChannelErr(input.pluginId));
    }
    if (input.method === "simulateInbound") {
      if (
        (body.chatType !== "private" && body.chatType !== "group") ||
        typeof body.userId !== "string" ||
        typeof body.text !== "string"
      ) {
        return yield* new PluginRpcError({
          code: "invoke_failed",
          pluginId: input.pluginId,
          message: "simulateInbound requires chatType, userId, and text.",
        });
      }
      return yield* ch
        .simulateInbound({
          chatType: body.chatType,
          userId: body.userId,
          groupId: typeof body.groupId === "string" ? body.groupId : undefined,
          text: body.text,
          mentionedBot: typeof body.mentionedBot === "boolean" ? body.mentionedBot : undefined,
          botId: typeof body.botId === "string" ? body.botId : undefined,
          waitForDispatch:
            typeof body.waitForDispatch === "boolean" ? body.waitForDispatch : undefined,
        })
        .pipe(mapChannelErr(input.pluginId));
    }
    if (input.method === "sendReply") {
      if (
        (body.chatType !== "private" && body.chatType !== "group") ||
        typeof body.targetId !== "string" ||
        typeof body.text !== "string"
      ) {
        return yield* new PluginRpcError({
          code: "invoke_failed",
          pluginId: input.pluginId,
          message: "sendReply requires chatType, targetId, and text.",
        });
      }
      return yield* ch.sendReply({
        chatType: body.chatType,
        targetId: body.targetId,
        text: body.text,
      });
    }
  }

  if (input.pluginId === DINGTALK_PLUGIN_ID) {
    if (!official) {
      return yield* new PluginRpcError({
        code: "invoke_failed",
        pluginId: input.pluginId,
        message: "DingTalk channel service is unavailable.",
      });
    }
    const ch = official.dingtalk;
    if (input.method === "status") return yield* ch.getStatus();
    if (input.method === "testConnection") return yield* ch.testConnection();
    if (input.method === "setSecrets") {
      return yield* ch
        .setSecrets({
          clientSecret: typeof body.clientSecret === "string" ? body.clientSecret : undefined,
        })
        .pipe(mapChannelErr(input.pluginId));
    }
    if (input.method === "clearSecrets") {
      return yield* ch.clearSecrets().pipe(mapChannelErr(input.pluginId));
    }
    if (input.method === "connect") {
      return yield* ch.connect().pipe(mapChannelErr(input.pluginId));
    }
    if (input.method === "disconnect") return yield* ch.disconnect();
    if (input.method === "startPairing") {
      const scope = body.scope === "group" ? "group" : "private";
      return yield* ch.startPairing(scope).pipe(mapChannelErr(input.pluginId));
    }
    if (input.method === "simulateInbound") {
      if (
        (body.chatType !== "private" && body.chatType !== "group") ||
        typeof body.userId !== "string" ||
        typeof body.text !== "string"
      ) {
        return yield* new PluginRpcError({
          code: "invoke_failed",
          pluginId: input.pluginId,
          message: "simulateInbound requires chatType, userId, and text.",
        });
      }
      return yield* ch
        .simulateInbound({
          chatType: body.chatType,
          userId: body.userId,
          groupId: typeof body.groupId === "string" ? body.groupId : undefined,
          text: body.text,
          mentionedBot: typeof body.mentionedBot === "boolean" ? body.mentionedBot : undefined,
          botId: typeof body.botId === "string" ? body.botId : undefined,
          waitForDispatch:
            typeof body.waitForDispatch === "boolean" ? body.waitForDispatch : undefined,
        })
        .pipe(mapChannelErr(input.pluginId));
    }
    if (input.method === "sendReply") {
      if (
        (body.chatType !== "private" && body.chatType !== "group") ||
        typeof body.targetId !== "string" ||
        typeof body.text !== "string"
      ) {
        return yield* new PluginRpcError({
          code: "invoke_failed",
          pluginId: input.pluginId,
          message: "sendReply requires chatType, targetId, and text.",
        });
      }
      return yield* ch.sendReply({
        chatType: body.chatType,
        targetId: body.targetId,
        text: body.text,
      });
    }
  }

  if (input.pluginId === TELEGRAM_PLUGIN_ID) {
    if (!official) {
      return yield* new PluginRpcError({
        code: "invoke_failed",
        pluginId: input.pluginId,
        message: "Telegram channel service is unavailable.",
      });
    }
    const ch = official.telegram;
    if (input.method === "status") return yield* ch.getStatus();
    if (input.method === "testConnection") return yield* ch.testConnection();
    if (input.method === "setSecrets") {
      return yield* ch
        .setSecrets({
          botToken: typeof body.botToken === "string" ? body.botToken : undefined,
        })
        .pipe(mapChannelErr(input.pluginId));
    }
    if (input.method === "clearSecrets") {
      return yield* ch.clearSecrets().pipe(mapChannelErr(input.pluginId));
    }
    if (input.method === "connect") {
      return yield* ch.connect().pipe(mapChannelErr(input.pluginId));
    }
    if (input.method === "disconnect") return yield* ch.disconnect();
    if (input.method === "startPairing") {
      const scope = body.scope === "group" ? "group" : "private";
      return yield* ch.startPairing(scope).pipe(mapChannelErr(input.pluginId));
    }
    if (input.method === "simulateInbound") {
      if (
        (body.chatType !== "private" && body.chatType !== "group") ||
        typeof body.userId !== "string" ||
        typeof body.text !== "string"
      ) {
        return yield* new PluginRpcError({
          code: "invoke_failed",
          pluginId: input.pluginId,
          message: "simulateInbound requires chatType, userId, and text.",
        });
      }
      return yield* ch
        .simulateInbound({
          chatType: body.chatType,
          userId: body.userId,
          groupId: typeof body.groupId === "string" ? body.groupId : undefined,
          text: body.text,
          mentionedBot: typeof body.mentionedBot === "boolean" ? body.mentionedBot : undefined,
          botId: typeof body.botId === "string" ? body.botId : undefined,
          waitForDispatch:
            typeof body.waitForDispatch === "boolean" ? body.waitForDispatch : undefined,
        })
        .pipe(mapChannelErr(input.pluginId));
    }
    if (input.method === "sendReply") {
      if (
        (body.chatType !== "private" && body.chatType !== "group") ||
        typeof body.targetId !== "string" ||
        typeof body.text !== "string"
      ) {
        return yield* new PluginRpcError({
          code: "invoke_failed",
          pluginId: input.pluginId,
          message: "sendReply requires chatType, targetId, and text.",
        });
      }
      return yield* ch.sendReply({
        chatType: body.chatType,
        targetId: body.targetId,
        text: body.text,
      });
    }
  }

  if (input.pluginId === WECOM_PLUGIN_ID) {
    if (!official) {
      return yield* new PluginRpcError({
        code: "invoke_failed",
        pluginId: input.pluginId,
        message: "WeCom channel service is unavailable.",
      });
    }
    const ch = official.wecom;
    if (input.method === "status") return yield* ch.getStatus();
    if (input.method === "testConnection") return yield* ch.testConnection();
    if (input.method === "setSecrets") {
      return yield* ch
        .setSecrets({
          corpSecret: typeof body.corpSecret === "string" ? body.corpSecret : undefined,
          callbackToken: typeof body.callbackToken === "string" ? body.callbackToken : undefined,
          encodingAesKey: typeof body.encodingAesKey === "string" ? body.encodingAesKey : undefined,
        })
        .pipe(mapChannelErr(input.pluginId));
    }
    if (input.method === "clearSecrets") {
      return yield* ch.clearSecrets().pipe(mapChannelErr(input.pluginId));
    }
    if (input.method === "startPairing") {
      return yield* ch.startPairing("private").pipe(mapChannelErr(input.pluginId));
    }
    if (input.method === "simulateInbound") {
      if (typeof body.userId !== "string" || typeof body.text !== "string") {
        return yield* new PluginRpcError({
          code: "invoke_failed",
          pluginId: input.pluginId,
          message: "simulateInbound requires userId and text.",
        });
      }
      return yield* ch
        .simulateInbound({
          userId: body.userId,
          text: body.text,
          botId: typeof body.botId === "string" ? body.botId : undefined,
          waitForDispatch:
            typeof body.waitForDispatch === "boolean" ? body.waitForDispatch : undefined,
        })
        .pipe(mapChannelErr(input.pluginId));
    }
    if (input.method === "sendReply") {
      if (typeof body.targetId !== "string" || typeof body.text !== "string") {
        return yield* new PluginRpcError({
          code: "invoke_failed",
          pluginId: input.pluginId,
          message: "sendReply requires targetId and text.",
        });
      }
      return yield* ch.sendReply({
        targetId: body.targetId,
        text: body.text,
      });
    }
  }

  if (input.pluginId === "community.napcat-qq") {
    const napcat = input.controlPlane?.napcat;

    if (input.method === "status") {
      if (napcat) {
        return yield* napcat.getStatus();
      }
      return {
        endpointMode: String(pluginConfig.endpointMode ?? "loopback-only"),
        oneBotBaseUrl: String(pluginConfig.oneBotBaseUrl ?? "http://127.0.0.1:3000"),
        allowedHosts: Array.isArray(pluginConfig.allowedHosts)
          ? pluginConfig.allowedHosts
          : ["127.0.0.1", "localhost", "::1"],
        webhookRoute: String(
          pluginConfig.webhookRoute ?? "/api/plugins/community.napcat-qq/onebot/event",
        ),
        webhookAuthMode: String(pluginConfig.webhookAuthMode ?? "onebot-hmac"),
        rateLimitPerMin: Number(pluginConfig.rateLimitPerMin ?? 50),
        tokenSecretRef: String(pluginConfig.tokenSecretRef ?? "cobyte.napcat.webhook_token"),
        secretConfigured: false,
        secretStoreAvailable: false,
        allowedUserIds: Array.isArray(pluginConfig.allowedUserIds)
          ? pluginConfig.allowedUserIds
          : [],
        allowedGroupIds: Array.isArray(pluginConfig.allowedGroupIds)
          ? pluginConfig.allowedGroupIds
          : [],
        requireAtInGroup: Boolean(pluginConfig.requireAtInGroup ?? true),
        allowlistConfigured: false,
        threadBridgeReady: false,
        recentActivity: [],
      };
    }

    if (!napcat) {
      return yield* new PluginRpcError({
        code: "invoke_failed",
        pluginId: input.pluginId,
        message: "CoByte NapCatChannelService is unavailable.",
      });
    }

    if (input.method === "testConnection") {
      return yield* napcat.testConnection();
    }

    if (input.method === "setTokenSecret") {
      if (typeof body.token !== "string") {
        return yield* new PluginRpcError({
          code: "invoke_failed",
          pluginId: input.pluginId,
          message: "setTokenSecret requires a non-empty string token.",
        });
      }
      return yield* napcat.setTokenSecret(body.token).pipe(mapChannelErr(input.pluginId));
    }

    if (input.method === "clearTokenSecret") {
      return yield* napcat.clearTokenSecret().pipe(mapChannelErr(input.pluginId));
    }

    if (input.method === "simulateInbound") {
      if (
        (body.chatType !== "private" && body.chatType !== "group") ||
        typeof body.userId !== "string" ||
        typeof body.text !== "string"
      ) {
        return yield* new PluginRpcError({
          code: "invoke_failed",
          pluginId: input.pluginId,
          message:
            'simulateInbound requires chatType ("private" | "group"), string userId, and string text.',
        });
      }
      return yield* napcat
        .simulateInbound({
          chatType: body.chatType,
          userId: body.userId,
          groupId: typeof body.groupId === "string" ? body.groupId : undefined,
          text: body.text,
          mentionedBot: typeof body.mentionedBot === "boolean" ? body.mentionedBot : undefined,
          botId: typeof body.botId === "string" ? body.botId : undefined,
          waitForDispatch:
            typeof body.waitForDispatch === "boolean" ? body.waitForDispatch : undefined,
        })
        .pipe(mapChannelErr(input.pluginId));
    }

    if (input.method === "sendReply") {
      if (
        (body.chatType !== "private" && body.chatType !== "group") ||
        typeof body.targetId !== "string" ||
        typeof body.text !== "string"
      ) {
        return yield* new PluginRpcError({
          code: "invoke_failed",
          pluginId: input.pluginId,
          message:
            'sendReply requires chatType ("private" | "group"), string targetId, and string text.',
        });
      }
      return yield* napcat.sendReply({
        chatType: body.chatType,
        targetId: body.targetId,
        text: body.text,
      });
    }
  }

  if (input.pluginId === "builtin.legacy-importer") {
    const {
      discoverLegacySourcesReadOnly,
      hasLegacyImportReceipt,
      runLegacyReadOnlyImport,
      scanLegacySourceReadOnly,
    } = yield* loadLegacyImporter(input.controlPlane).pipe(
      Effect.mapError(
        (error) =>
          new PluginRpcError({
            code: "invoke_failed",
            pluginId: input.pluginId,
            message: error.message,
          }),
      ),
    );
    const legacyBody = (input.payload ?? {}) as {
      readonly customSourceDir?: string | undefined;
      readonly sourceBaseDir?: string | undefined;
      readonly sourceBrand?: LegacySourceBrand | undefined;
      readonly categories?: ReadonlyArray<LegacyImportCategory> | undefined;
      readonly overwrite?: boolean | undefined;
      readonly deferLockedStateDb?: boolean | undefined;
    };
    if (input.method === "scan") {
      const discovered = discoverLegacySourcesReadOnly();
      const custom = legacyBody.customSourceDir
        ? [scanLegacySourceReadOnly({ baseDir: legacyBody.customSourceDir, brand: "custom" })]
        : [];
      return {
        targetStateDir: input.targetStateDir,
        hasImportReceipt: hasLegacyImportReceipt(input.targetStateDir),
        sources: [...discovered, ...custom],
      };
    }
    if (input.method === "import") {
      if (
        !legacyBody.sourceBaseDir ||
        !Array.isArray(legacyBody.categories) ||
        legacyBody.categories.length === 0
      ) {
        return { error: "sourceBaseDir and non-empty categories are required." };
      }
      const { sourceBaseDir, categories } = legacyBody;
      return yield* Effect.tryPromise({
        try: () =>
          runLegacyReadOnlyImport({
            sourceBaseDir,
            sourceBrand: legacyBody.sourceBrand,
            targetStateDir: input.targetStateDir,
            categories,
            overwrite: legacyBody.overwrite ?? true,
            deferLockedStateDb:
              legacyBody.deferLockedStateDb ?? Boolean(pluginConfig.deferLockedStateDb ?? true),
          }),
        catch: (cause) =>
          new PluginRpcError({
            code: "invoke_failed",
            pluginId: input.pluginId,
            message: cause instanceof Error ? cause.message : String(cause),
          }),
      });
    }
  }

  return null;
});
