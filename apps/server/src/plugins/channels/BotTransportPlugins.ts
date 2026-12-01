export const NAPCAT_PLUGIN_ID = "community.napcat-qq";
export const QQ_OFFICIAL_PLUGIN_ID = "builtin.channel-qq-official";
export const FEISHU_PLUGIN_ID = "builtin.channel-feishu";
export const DINGTALK_PLUGIN_ID = "builtin.channel-dingtalk";
export const TELEGRAM_PLUGIN_ID = "builtin.channel-telegram";
export const WECOM_PLUGIN_ID = "builtin.channel-wecom";

/** Stable configuration and approval IDs survive removal or replacement of an executable transport. */
export const botTransports = {
  qqOfficial: { channel: QQ_OFFICIAL_PLUGIN_ID, plugin: "official.transport-qq-official" },
  feishu: { channel: FEISHU_PLUGIN_ID, plugin: "official.transport-feishu" },
  dingtalk: { channel: DINGTALK_PLUGIN_ID, plugin: "official.transport-dingtalk" },
  telegram: { channel: TELEGRAM_PLUGIN_ID, plugin: "official.transport-telegram" },
  wecom: { channel: WECOM_PLUGIN_ID, plugin: "official.transport-wecom" },
  napcat: { channel: NAPCAT_PLUGIN_ID, plugin: "official.transport-napcat-qq" },
} as const;

export type BotTransportKey = keyof typeof botTransports;

export function transportForChannel(pluginId: string) {
  return Object.values(botTransports).find((entry) => entry.channel === pluginId);
}
