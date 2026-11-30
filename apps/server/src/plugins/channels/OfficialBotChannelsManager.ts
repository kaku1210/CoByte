import * as Effect from "effect/Effect";

import * as PluginKernel from "@cobyte/plugin-kernel";
import { NAPCAT_PLUGIN_ID, type NapCatChannelService } from "../NapCatChannelService.ts";
import {
  DINGTALK_PLUGIN_ID,
  makeDingTalkChannelService,
  type DingTalkChannelService,
} from "./DingTalkChannelService.ts";
import {
  FEISHU_PLUGIN_ID,
  makeFeishuChannelService,
  type FeishuChannelService,
} from "./FeishuChannelService.ts";
import type { OfficialChannelBaseDeps } from "./OfficialChannelCommon.ts";
import {
  makeQqOfficialChannelService,
  QQ_OFFICIAL_PLUGIN_ID,
  type QqOfficialChannelService,
} from "./QqOfficialChannelService.ts";
import {
  makeTelegramChannelService,
  TELEGRAM_PLUGIN_ID,
  type TelegramChannelService,
} from "./TelegramChannelService.ts";
import {
  makeWeComChannelService,
  WECOM_PLUGIN_ID,
  type WeComChannelService,
} from "./WeComChannelService.ts";

export interface BotChannelCatalogEntry {
  readonly pluginId: string;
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

export interface OfficialBotChannelsManager {
  readonly qqOfficial: QqOfficialChannelService;
  readonly feishu: FeishuChannelService;
  readonly dingtalk: DingTalkChannelService;
  readonly telegram: TelegramChannelService;
  readonly wecom: WeComChannelService;
  readonly syncAll: (input: {
    readonly enabledByPlugin: Readonly<Record<string, boolean>>;
    readonly configByPlugin: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
    readonly botsConfig: Readonly<Record<string, unknown>>;
  }) => Effect.Effect<void>;
  readonly listChannelCatalog: (input: {
    readonly enabledByPlugin: Readonly<Record<string, boolean>>;
    readonly napcat: NapCatChannelService;
  }) => Effect.Effect<ReadonlyArray<BotChannelCatalogEntry>>;
}

/** Coordinates all 5 official zero-ban bot channels and builds the unified Bot Channel catalog. */
export const makeOfficialBotChannelsManager = Effect.fn("OfficialBotChannelsManager.make")(
  function* (deps: OfficialChannelBaseDeps) {
    const qqOfficial = yield* makeQqOfficialChannelService(deps);
    const feishu = yield* makeFeishuChannelService(deps);
    const dingtalk = yield* makeDingTalkChannelService(deps);
    const telegram = yield* makeTelegramChannelService(deps);
    const wecom = yield* makeWeComChannelService(deps);

    const syncAll: OfficialBotChannelsManager["syncAll"] = Effect.fn(
      "OfficialBotChannelsManager.syncAll",
    )(function* (input) {
      yield* qqOfficial.syncConfig({
        enabled: input.enabledByPlugin[QQ_OFFICIAL_PLUGIN_ID] === true,
        channelConfig:
          input.configByPlugin[QQ_OFFICIAL_PLUGIN_ID] ??
          PluginKernel.getDefaultPluginConfig(QQ_OFFICIAL_PLUGIN_ID),
        botsConfig: input.botsConfig,
      });
      yield* feishu.syncConfig({
        enabled: input.enabledByPlugin[FEISHU_PLUGIN_ID] === true,
        channelConfig:
          input.configByPlugin[FEISHU_PLUGIN_ID] ??
          PluginKernel.getDefaultPluginConfig(FEISHU_PLUGIN_ID),
        botsConfig: input.botsConfig,
      });
      yield* dingtalk.syncConfig({
        enabled: input.enabledByPlugin[DINGTALK_PLUGIN_ID] === true,
        channelConfig:
          input.configByPlugin[DINGTALK_PLUGIN_ID] ??
          PluginKernel.getDefaultPluginConfig(DINGTALK_PLUGIN_ID),
        botsConfig: input.botsConfig,
      });
      yield* telegram.syncConfig({
        enabled: input.enabledByPlugin[TELEGRAM_PLUGIN_ID] === true,
        channelConfig:
          input.configByPlugin[TELEGRAM_PLUGIN_ID] ??
          PluginKernel.getDefaultPluginConfig(TELEGRAM_PLUGIN_ID),
        botsConfig: input.botsConfig,
      });
      yield* wecom.syncConfig({
        enabled: input.enabledByPlugin[WECOM_PLUGIN_ID] === true,
        channelConfig:
          input.configByPlugin[WECOM_PLUGIN_ID] ??
          PluginKernel.getDefaultPluginConfig(WECOM_PLUGIN_ID),
        botsConfig: input.botsConfig,
      });
    });

    const listChannelCatalog: OfficialBotChannelsManager["listChannelCatalog"] = Effect.fn(
      "OfficialBotChannelsManager.listChannelCatalog",
    )(function* (input) {
      const [qqSt, feishuSt, dtSt, tgSt, wecomSt, ncSt] = yield* Effect.all([
        qqOfficial.getStatus(),
        feishu.getStatus(),
        dingtalk.getStatus(),
        telegram.getStatus(),
        wecom.getStatus(),
        input.napcat.getStatus(),
      ]);

      return [
        {
          pluginId: QQ_OFFICIAL_PLUGIN_ID,
          name: "QQ Official Bot",
          official: true,
          defaultEnabled: false,
          enabled: input.enabledByPlugin[QQ_OFFICIAL_PLUGIN_ID] === true,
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
          name: "Feishu / Lark Official Bot",
          official: true,
          defaultEnabled: false,
          enabled: input.enabledByPlugin[FEISHU_PLUGIN_ID] === true,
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
          name: "DingTalk Official Bot",
          official: true,
          defaultEnabled: false,
          enabled: input.enabledByPlugin[DINGTALK_PLUGIN_ID] === true,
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
          name: "Telegram Official Bot",
          official: true,
          defaultEnabled: false,
          enabled: input.enabledByPlugin[TELEGRAM_PLUGIN_ID] === true,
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
          name: "WeCom Official App",
          official: true,
          defaultEnabled: false,
          enabled: input.enabledByPlugin[WECOM_PLUGIN_ID] === true,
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
          name: "NapCatQQ OneBot v11 (Community)",
          official: false,
          defaultEnabled: false,
          enabled: input.enabledByPlugin[NAPCAT_PLUGIN_ID] === true,
          transportMode: "loopback-webhook",
          zeroPublicIp: true,
          secretConfigured: ncSt.secretConfigured,
          allowlistConfigured: ncSt.allowlistConfigured,
          connectionState:
            input.enabledByPlugin[NAPCAT_PLUGIN_ID] === true && ncSt.secretConfigured
              ? "webhook-ready"
              : "disconnected",
          consoleUrl: "https://napneko.github.io/",
          supportsLocalImport: false,
          riskNotice:
            "Unofficial OneBot v11 community protocol carries QQ account risk-control/ban exposure. Disabled by default; prefer official channels above.",
        },
      ] satisfies ReadonlyArray<BotChannelCatalogEntry>;
    });

    return {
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
