import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as PluginKernel from "@cobyte/plugin-kernel";
import { BotChannelError } from "../BotChannelRouter.ts";
import {
  OFFICIAL_WEBHOOK_SECURITY_HEADERS,
  type OfficialChannelBaseDeps,
} from "./OfficialChannelCommon.ts";
import {
  botTransports,
  type BotTransportKey,
  transportForChannel,
  NAPCAT_PLUGIN_ID,
  QQ_OFFICIAL_PLUGIN_ID,
  FEISHU_PLUGIN_ID,
  DINGTALK_PLUGIN_ID,
  TELEGRAM_PLUGIN_ID,
  WECOM_PLUGIN_ID,
} from "./BotTransportPlugins.ts";
import { loadBotTransport, type BotChannelServices } from "./BotTransportRuntime.ts";
import { makeOfflineQqFeishuNapcat } from "./OfflineQqFeishuNapcat.ts";
import { makeOfflineDingtalkTelegramWecom } from "./OfflineDingtalkTelegramWecom.ts";

export interface BotChannelCatalogEntry {
  readonly pluginId: string;
  readonly transportPluginId: string;
  readonly name: string;
  readonly official: boolean;
  readonly defaultEnabled: boolean;
  readonly enabled: boolean;
  readonly transportMode: "websocket" | "long-polling" | "webhook" | "loopback-webhook";
  readonly zeroPublicIp: boolean;
  readonly secretConfigured: boolean;
  readonly allowlistConfigured: boolean;
  readonly connectionState: "disconnected" | "connecting" | "connected" | "error" | "webhook-ready";
  readonly consoleUrl: string;
  readonly supportsLocalImport: boolean;
  readonly riskNotice?: string | undefined;
}

interface ChannelState {
  readonly enabledByPlugin: Readonly<Record<string, boolean>>;
  readonly configByPlugin: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly botsConfig: Readonly<Record<string, unknown>>;
  readonly roots: ReadonlyMap<string, string>;
}

export interface OfficialBotChannelsManager extends BotChannelServices {
  readonly isActive: (channel: string) => boolean;
  readonly syncAll: (
    input: ChannelState,
  ) => Effect.Effect<Array<{ pluginId: string; message: string }>>;
  readonly listChannelCatalog: () => Effect.Effect<ReadonlyArray<BotChannelCatalogEntry>>;
}

/** The configuration and approval namespaces exist before a signed transport is installed. */
export const makeOfficialBotChannelsManager = Effect.fn("OfficialBotChannelsManager.make")(
  function* (deps: OfficialChannelBaseDeps) {
    const parent = yield* Scope.Scope;
    let configs: ChannelState["configByPlugin"] = {};
    const getConfig = (id: string) => configs[id] ?? PluginKernel.getDefaultPluginConfig(id);
    const offline = {
      ...makeOfflineDingtalkTelegramWecom(deps, getConfig),
      ...makeOfflineQqFeishuNapcat(deps, getConfig),
    };
    type Running = {
      root: string;
      scope: Scope.Closeable;
      service: BotChannelServices[keyof BotChannelServices];
    };
    const active = new Map<string, Running>();
    const isActive = (channel: string) => active.has(channel);
    function facade<K extends BotTransportKey>(key: K): BotChannelServices[K] {
      const { channel, plugin } = botTransports[key];
      // Some methods (getConfig and NapCat's thread bridge getters/setters) return synchronously.
      // Network methods join the transport scope so disabling also interrupts in-flight requests.
      return new Proxy(offline[key], {
        get(target, method) {
          return (...args: unknown[]) => {
            const running = active.get(channel);
            const member = Reflect.get(running?.service ?? target, method);
            if (typeof member !== "function") {
              if (method === "handleWebhook") {
                return Effect.succeed({
                  status: 503,
                  body: { ok: false, error: "plugin_disabled" },
                  headers: OFFICIAL_WEBHOOK_SECURITY_HEADERS,
                });
              }
              return Effect.fail(
                new BotChannelError({
                  message: "Install and enable " + plugin + " to use " + String(method) + ".",
                }),
              );
            }
            if (
              !running ||
              method === "getConfig" ||
              method === "setThreadBridge" ||
              method === "getThreadBridge"
            ) {
              return member(...args);
            }
            const operation: Effect.Effect<unknown, BotChannelError> = member(...args);
            return Effect.forkIn(operation, running.scope).pipe(Effect.flatMap(Fiber.join));
          };
        },
      }) as unknown as BotChannelServices[K];
    }
    const qqOfficial = facade("qqOfficial");
    const feishu = facade("feishu");
    const dingtalk = facade("dingtalk");
    const telegram = facade("telegram");
    const wecom = facade("wecom");
    const napcat = facade("napcat");

    const syncAll: OfficialBotChannelsManager["syncAll"] = Effect.fn(
      "OfficialBotChannelsManager.syncAll",
    )(function* (input) {
      configs = input.configByPlugin;
      const errors: Array<{ pluginId: string; message: string }> = [];
      for (const { channel, plugin } of Object.values(botTransports)) {
        const root = input.enabledByPlugin[channel] === true ? input.roots.get(plugin) : undefined;
        let running = active.get(channel);
        if (running && running.root !== root) {
          active.delete(channel);
          yield* Scope.close(running.scope, Exit.void);
          running = undefined;
        }
        if (!root) continue;
        if (!running) {
          const scope = yield* Scope.fork(parent, "sequential");
          const loaded = yield* loadBotTransport(root, channel, deps).pipe(
            Effect.provideService(Scope.Scope, scope),
            Effect.result,
          );
          if (Result.isFailure(loaded)) {
            yield* Scope.close(scope, Exit.void);
            errors.push({ pluginId: plugin, message: loaded.failure.message });
            continue;
          }
          const service = loaded.success;
          if ("disconnect" in service)
            yield* Scope.addFinalizer(scope, service.disconnect().pipe(Effect.asVoid));
          running = { root, scope, service };
        }
        const service = running.service;
        if ("setThreadBridge" in service) {
          service.setThreadBridge(deps.getThreadBridge());
          yield* service.syncConfig({
            napcatConfig: getConfig(channel),
            botsConfig: input.botsConfig,
          });
        } else {
          yield* service.syncConfig({
            enabled: true,
            channelConfig: getConfig(channel),
            botsConfig: input.botsConfig,
          });
        }
        active.set(channel, running);
      }
      return errors;
    });

    const listChannelCatalog: OfficialBotChannelsManager["listChannelCatalog"] = Effect.fn(
      "OfficialBotChannelsManager.listChannelCatalog",
    )(function* () {
      const [qqSt, feishuSt, dtSt, tgSt, wecomSt, ncSt] = yield* Effect.all([
        qqOfficial.getStatus(),
        feishu.getStatus(),
        dingtalk.getStatus(),
        telegram.getStatus(),
        wecom.getStatus(),
        napcat.getStatus(),
      ]);

      return [
        {
          pluginId: QQ_OFFICIAL_PLUGIN_ID,
          transportPluginId: transportForChannel(QQ_OFFICIAL_PLUGIN_ID)!.plugin,
          name: "QQ Official Bot",
          official: true,
          defaultEnabled: false,
          enabled: isActive(QQ_OFFICIAL_PLUGIN_ID),
          transportMode: qqSt.transportMode,
          zeroPublicIp: qqSt.transportMode === "websocket",
          secretConfigured: qqSt.secretConfigured,
          allowlistConfigured: qqSt.allowlistConfigured,
          connectionState:
            qqSt.transportMode === "webhook"
              ? qqSt.enabled && qqSt.secretConfigured
                ? "webhook-ready"
                : "disconnected"
              : qqSt.connectionState,
          consoleUrl: "https://q.qq.com/",
          supportsLocalImport: true,
        },
        {
          pluginId: FEISHU_PLUGIN_ID,
          transportPluginId: transportForChannel(FEISHU_PLUGIN_ID)!.plugin,
          name: "Feishu / Lark Official Bot",
          official: true,
          defaultEnabled: false,
          enabled: isActive(FEISHU_PLUGIN_ID),
          transportMode: feishuSt.transportMode,
          zeroPublicIp: feishuSt.transportMode === "websocket",
          secretConfigured: feishuSt.secretConfigured,
          allowlistConfigured: feishuSt.allowlistConfigured,
          connectionState:
            feishuSt.transportMode === "webhook"
              ? feishuSt.enabled && feishuSt.verificationTokenConfigured
                ? "webhook-ready"
                : "disconnected"
              : feishuSt.connectionState,
          consoleUrl:
            feishuSt.domain === "lark"
              ? "https://open.larksuite.com/app"
              : "https://open.feishu.cn/app",
          supportsLocalImport: false,
        },
        {
          pluginId: DINGTALK_PLUGIN_ID,
          transportPluginId: transportForChannel(DINGTALK_PLUGIN_ID)!.plugin,
          name: "DingTalk Official Bot",
          official: true,
          defaultEnabled: false,
          enabled: isActive(DINGTALK_PLUGIN_ID),
          transportMode: "websocket",
          zeroPublicIp: true,
          secretConfigured: dtSt.secretConfigured,
          allowlistConfigured: dtSt.allowlistConfigured,
          connectionState: dtSt.connectionState,
          consoleUrl: "https://open-dev.dingtalk.com/",
          supportsLocalImport: false,
        },
        {
          pluginId: TELEGRAM_PLUGIN_ID,
          transportPluginId: transportForChannel(TELEGRAM_PLUGIN_ID)!.plugin,
          name: "Telegram Official Bot",
          official: true,
          defaultEnabled: false,
          enabled: isActive(TELEGRAM_PLUGIN_ID),
          transportMode: "long-polling",
          zeroPublicIp: true,
          secretConfigured: tgSt.secretConfigured,
          allowlistConfigured: tgSt.allowlistConfigured,
          connectionState: tgSt.connectionState,
          consoleUrl: "https://t.me/BotFather",
          supportsLocalImport: false,
        },
        {
          pluginId: WECOM_PLUGIN_ID,
          transportPluginId: transportForChannel(WECOM_PLUGIN_ID)!.plugin,
          name: "WeCom Official App",
          official: true,
          defaultEnabled: false,
          enabled: isActive(WECOM_PLUGIN_ID),
          transportMode: "webhook",
          zeroPublicIp: false,
          secretConfigured: wecomSt.secretConfigured,
          allowlistConfigured: wecomSt.allowlistConfigured,
          connectionState:
            wecomSt.enabled && wecomSt.secretConfigured && wecomSt.callbackReady
              ? "webhook-ready"
              : "disconnected",
          consoleUrl: "https://work.weixin.qq.com/wework_admin/frame#apps",
          supportsLocalImport: false,
        },
        {
          pluginId: NAPCAT_PLUGIN_ID,
          transportPluginId: transportForChannel(NAPCAT_PLUGIN_ID)!.plugin,
          name: "NapCatQQ OneBot v11 (Community)",
          official: false,
          defaultEnabled: false,
          enabled: isActive(NAPCAT_PLUGIN_ID),
          transportMode: "loopback-webhook",
          zeroPublicIp: true,
          secretConfigured: ncSt.secretConfigured,
          allowlistConfigured: ncSt.allowlistConfigured,
          connectionState:
            isActive(NAPCAT_PLUGIN_ID) && ncSt.secretConfigured ? "webhook-ready" : "disconnected",
          consoleUrl: "https://napneko.github.io/",
          supportsLocalImport: false,
          riskNotice:
            "Unofficial OneBot v11 community protocol carries QQ account risk-control/ban exposure. Disabled by default; prefer official channels above.",
        },
      ] satisfies ReadonlyArray<BotChannelCatalogEntry>;
    });

    return {
      napcat,
      isActive,
      qqOfficial,
      feishu,
      dingtalk,
      telegram,
      wecom,
      syncAll,
      listChannelCatalog,
    } satisfies OfficialBotChannelsManager;
  },
);
