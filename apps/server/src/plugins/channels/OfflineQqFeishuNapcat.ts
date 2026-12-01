import * as Effect from "effect/Effect";

import { BotChannelError } from "../BotChannelRouter.ts";
import type { NapCatChannelService } from "../NapCatChannelService.ts";
import {
  FEISHU_PLUGIN_ID,
  NAPCAT_PLUGIN_ID,
  QQ_OFFICIAL_PLUGIN_ID,
} from "./BotTransportPlugins.ts";
import type { FeishuChannelService } from "./FeishuChannelService.ts";
import type { QqOfficialChannelService } from "./QqOfficialChannelService.ts";
import { makeQqLocalSetup } from "./QqOfficialLocalSetup.ts";
import {
  normalizeQqOfficialConfig,
  normalizeFeishuConfig,
  normalizeNapCatConfig,
} from "./QqFeishuNapcatSetupConfig.ts";
import { createSecretSlot, type OfficialChannelBaseDeps } from "./OfficialChannelCommon.ts";

type SetupMethods = "getConfig" | "getStatus" | "setSecrets" | "clearSecrets";

/** Local setup reads the saved host configuration even when a transport is absent or disabled. */
export function makeOfflineQqFeishuNapcat(
  deps: Pick<
    OfficialChannelBaseDeps,
    "secretStore" | "getThreadBridge" | "getWorkspaceRoots" | "applyImportedConfig"
  >,
  getChannelConfig: (pluginId: string) => Readonly<Record<string, unknown>>,
) {
  const qqConfig = () => normalizeQqOfficialConfig(getChannelConfig(QQ_OFFICIAL_PLUGIN_ID));
  const feishuConfig = () => normalizeFeishuConfig(getChannelConfig(FEISHU_PLUGIN_ID));
  const napcatConfig = () => normalizeNapCatConfig(getChannelConfig(NAPCAT_PLUGIN_ID));
  const slot = (pluginId: string, namespace: string, initialRef: string) =>
    createSecretSlot({ pluginId, namespace, initialRef, secretStore: deps.secretStore });
  const qqSecret = () =>
    slot(QQ_OFFICIAL_PLUGIN_ID, "cobyte.qq_official", qqConfig().clientSecretRef);
  const napcatSecret = () => slot(NAPCAT_PLUGIN_ID, "cobyte.napcat", napcatConfig().tokenSecretRef);
  const feishuSecrets = () => {
    const config = feishuConfig();
    return {
      app: slot(FEISHU_PLUGIN_ID, "cobyte.feishu", config.appSecretRef),
      token: slot(FEISHU_PLUGIN_ID, "cobyte.feishu", config.verificationTokenRef),
      key: slot(FEISHU_PLUGIN_ID, "cobyte.feishu", config.encryptKeyRef),
    };
  };

  const offlineStatus = (allowedUserIds: ReadonlyArray<string>) => ({
    enabled: false as const,
    connectionState: "disconnected" as const,
    secretStoreAvailable: deps.secretStore !== undefined,
    allowlistConfigured: allowedUserIds.length > 0,
    activePairing: null,
    recentActivity: [],
  });

  const qqOfficial: Pick<
    QqOfficialChannelService,
    SetupMethods | "detectLocalConfig" | "importLocalConfig"
  > = {
    ...makeQqLocalSetup(deps, (value) => qqSecret().setSecret(value)),
    getConfig: qqConfig,
    getStatus: Effect.fn("QqOfficialSetup.status")(function* () {
      const config = qqConfig();
      return {
        pluginId: QQ_OFFICIAL_PLUGIN_ID,
        ...config,
        ...offlineStatus(config.allowedUserIds),
        secretConfigured: (yield* qqSecret().hydrate()) !== undefined,
      } as const;
    }),
    setSecrets: ({ clientSecret }) =>
      clientSecret?.trim()
        ? qqSecret().setSecret(clientSecret)
        : Effect.fail(new BotChannelError({ message: "clientSecret must be a non-empty string." })),
    clearSecrets: () => qqSecret().clearSecret(),
  };

  const readFeishuSecrets = Effect.fn("FeishuSetup.readSecrets")(function* () {
    const { app, token, key } = feishuSecrets();
    const [appValue, tokenValue, keyValue] = yield* Effect.all([
      app.hydrate(),
      token.hydrate(),
      key.hydrate(),
    ]);
    return {
      configured: appValue !== undefined,
      verificationTokenConfigured: tokenValue !== undefined,
      encryptKeyConfigured: keyValue !== undefined,
    };
  });

  const feishu: Pick<FeishuChannelService, SetupMethods> = {
    getConfig: feishuConfig,
    getStatus: Effect.fn("FeishuSetup.status")(function* () {
      const config = feishuConfig();
      const { configured, verificationTokenConfigured, encryptKeyConfigured } =
        yield* readFeishuSecrets();
      return {
        pluginId: FEISHU_PLUGIN_ID,
        ...config,
        ...offlineStatus(config.allowedUserIds),
        secretConfigured: configured,
        verificationTokenConfigured,
        encryptKeyConfigured,
      } as const;
    }),
    setSecrets: Effect.fn("FeishuSetup.setSecrets")(function* ({
      appSecret,
      verificationToken,
      encryptKey,
    }) {
      if (!appSecret?.trim() && !verificationToken?.trim() && !encryptKey?.trim()) {
        return yield* new BotChannelError({
          message: "Provide at least one secret (appSecret, verificationToken, or encryptKey).",
        });
      }
      const { app, token, key } = feishuSecrets();
      if (appSecret?.trim()) yield* app.setSecret(appSecret);
      if (verificationToken?.trim()) yield* token.setSecret(verificationToken);
      if (encryptKey?.trim()) yield* key.setSecret(encryptKey);
      return yield* readFeishuSecrets();
    }),
    clearSecrets: Effect.fn("FeishuSetup.clearSecrets")(function* () {
      const { app, token, key } = feishuSecrets();
      yield* app.clearSecret();
      yield* token.clearSecret();
      yield* key.clearSecret();
      return { configured: false } as const;
    }),
  };

  const hasConfiguredSecret = Effect.fn("NapCatSetup.hasSecret")(function* () {
    return (yield* napcatSecret().hydrate()) !== undefined;
  });
  const napcat: Pick<
    NapCatChannelService,
    | "getConfig"
    | "getStatus"
    | "hasConfiguredSecret"
    | "setTokenSecret"
    | "clearTokenSecret"
    | "setThreadBridge"
    | "getThreadBridge"
  > = {
    getConfig: napcatConfig,
    setThreadBridge: () => {
      // PluginControlPlane owns the bridge. There is no transport to notify while offline.
    },
    getThreadBridge: deps.getThreadBridge,
    hasConfiguredSecret,
    getStatus: Effect.fn("NapCatSetup.status")(function* () {
      const config = napcatConfig();
      return {
        pluginId: NAPCAT_PLUGIN_ID,
        ...config,
        secretConfigured: yield* hasConfiguredSecret(),
        secretStoreAvailable: deps.secretStore !== undefined,
        allowlistConfigured: config.allowedUserIds.length > 0,
        threadBridgeReady: deps.getThreadBridge() !== undefined,
        recentActivity: [],
      } as const;
    }),
    setTokenSecret: (token) => {
      const value = token.trim();
      return value.length < 1 || value.length > 1024
        ? Effect.fail(
            new BotChannelError({ message: "NapCatQQ token secret must be 1 to 1024 characters." }),
          )
        : napcatSecret().setSecret(value);
    },
    clearTokenSecret: () => napcatSecret().clearSecret(),
  };

  return { qqOfficial, feishu, napcat };
}
