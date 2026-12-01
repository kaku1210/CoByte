import * as Effect from "effect/Effect";

import { BotChannelError } from "../BotChannelRouter.ts";
import type { DingTalkChannelService } from "./DingTalkChannelService.ts";
import type { TelegramChannelService } from "./TelegramChannelService.ts";
import type { WeComChannelService } from "./WeComChannelService.ts";
import { createSecretSlot, type OfficialChannelBaseDeps } from "./OfficialChannelCommon.ts";
import {
  normalizeDingTalkConfig,
  normalizeTelegramConfig,
  normalizeWeComConfig,
  validateTelegramToken,
  validateWeComEncodingKey,
} from "./BotChannelSetupConfig.ts";

type OfflineMethods = "getConfig" | "getStatus" | "setSecrets" | "clearSecrets";

/** Keeps local setup available without constructing the optional vendor transports. */
export function makeOfflineDingtalkTelegramWecom(
  deps: Pick<OfficialChannelBaseDeps, "secretStore">,
  getChannelConfig: (pluginId: string) => Readonly<Record<string, unknown>>,
) {
  const dingtalkId = "builtin.channel-dingtalk";
  const telegramId = "builtin.channel-telegram";
  const wecomId = "builtin.channel-wecom";
  const dingConfig = () => normalizeDingTalkConfig(getChannelConfig(dingtalkId));
  const tgConfig = () => normalizeTelegramConfig(getChannelConfig(telegramId));
  const wecomConfig = () => normalizeWeComConfig(getChannelConfig(wecomId));
  const slot = (pluginId: string, namespace: string, initialRef: string) =>
    createSecretSlot({ pluginId, namespace, initialRef, secretStore: deps.secretStore });
  const dingSecret = () => slot(dingtalkId, "cobyte.dingtalk", dingConfig().clientSecretRef);
  const tgSecret = () => slot(telegramId, "cobyte.telegram", tgConfig().botTokenRef);
  const wecomSecrets = () => {
    const config = wecomConfig();
    return {
      corp: slot(wecomId, "cobyte.wecom", config.corpSecretRef),
      callback: slot(wecomId, "cobyte.wecom", config.callbackTokenRef),
      aes: slot(wecomId, "cobyte.wecom", config.encodingAesKeyRef),
    };
  };
  const offlineStatus = (allowedUserIds: ReadonlyArray<string>) => ({
    enabled: false,
    secretStoreAvailable: deps.secretStore !== undefined,
    allowlistConfigured: allowedUserIds.length > 0,
    activePairing: null,
    recentActivity: [],
  });

  const dingtalk: Pick<DingTalkChannelService, OfflineMethods> = {
    getConfig: dingConfig,
    getStatus: Effect.fn("DingTalkSetup.status")(function* () {
      const config = dingConfig();
      return {
        pluginId: dingtalkId,
        ...config,
        ...offlineStatus(config.allowedUserIds),
        connectionState: "disconnected",
        secretConfigured: (yield* dingSecret().hydrate()) !== undefined,
      } as const;
    }),
    setSecrets: ({ clientSecret }) =>
      clientSecret?.trim()
        ? dingSecret().setSecret(clientSecret)
        : Effect.fail(new BotChannelError({ message: "clientSecret must be a non-empty string." })),
    clearSecrets: () => dingSecret().clearSecret(),
  };

  const telegram: Pick<TelegramChannelService, OfflineMethods> = {
    getConfig: tgConfig,
    getStatus: Effect.fn("TelegramSetup.status")(function* () {
      const config = tgConfig();
      return {
        pluginId: telegramId,
        ...config,
        ...offlineStatus(config.allowedUserIds),
        connectionState: "disconnected",
        secretConfigured: (yield* tgSecret().hydrate()) !== undefined,
      } as const;
    }),
    setSecrets: ({ botToken }) =>
      botToken?.trim()
        ? tgSecret().setSecret(botToken, validateTelegramToken)
        : Effect.fail(new BotChannelError({ message: "botToken must be a non-empty string." })),
    clearSecrets: () => tgSecret().clearSecret(),
  };

  const readWecomSetup = Effect.fn("WeComSetup.readSecrets")(function* () {
    const { corp, callback, aes } = wecomSecrets();
    const [corpSecret, callbackToken, aesKey] = yield* Effect.all([
      corp.hydrate(),
      callback.hydrate(),
      aes.hydrate(),
    ]);
    return {
      configured: corpSecret !== undefined,
      callbackReady: callbackToken !== undefined && aesKey !== undefined,
    };
  });

  const wecom: Pick<WeComChannelService, OfflineMethods> = {
    getConfig: wecomConfig,
    getStatus: Effect.fn("WeComSetup.status")(function* () {
      const config = wecomConfig();
      const { configured, callbackReady } = yield* readWecomSetup();
      return {
        pluginId: wecomId,
        ...config,
        ...offlineStatus(config.allowedUserIds),
        secretConfigured: configured,
        callbackReady,
      } as const;
    }),
    setSecrets: Effect.fn("WeComSetup.setSecrets")(function* ({
      corpSecret,
      callbackToken,
      encodingAesKey,
    }) {
      const { corp, callback, aes } = wecomSecrets();
      if (!corpSecret?.trim() && !callbackToken?.trim() && !encodingAesKey?.trim()) {
        return yield* new BotChannelError({
          message: "Provide at least one WeCom secret (corpSecret, callbackToken, encodingAesKey).",
        });
      }
      if (encodingAesKey?.trim()) yield* aes.setSecret(encodingAesKey, validateWeComEncodingKey);
      if (corpSecret?.trim()) yield* corp.setSecret(corpSecret);
      if (callbackToken?.trim()) yield* callback.setSecret(callbackToken);
      return yield* readWecomSetup();
    }),
    clearSecrets: Effect.fn("WeComSetup.clearSecrets")(function* () {
      const { corp, callback, aes } = wecomSecrets();
      yield* corp.clearSecret();
      yield* callback.clearSecret();
      yield* aes.clearSecret();
      return { configured: false as const };
    }),
  };

  return { dingtalk, telegram, wecom };
}
