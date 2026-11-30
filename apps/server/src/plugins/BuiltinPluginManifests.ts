import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@cobyte/contracts";
import type { CoBytePluginManifest } from "@cobyte/plugin-kernel";

export const BUILTIN_PLUGIN_MANIFESTS: ReadonlyArray<CoBytePluginManifest> = [
  {
    id: "builtin.remote-gateway",
    name: "CoByte Remote Gateway",
    version: "0.1.0",
    apiVersion: "0.1",
    execution: "trusted-worker",
    trust: "builtin",
    permissions: {
      rpcScopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      storage: "none",
      hooks: [],
    },
    contributes: {},
  },
  {
    id: "builtin.egress-guard",
    name: "CoByte Egress Guard",
    version: "0.1.0",
    apiVersion: "0.1",
    execution: "trusted-worker",
    trust: "builtin",
    permissions: {
      rpcScopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      networkHosts: ["**"],
      secretNamespaces: ["cobyte.egress"],
      storage: "kv",
      hooks: [{ name: "egress.request.before", onError: "deny", timeoutMs: 2_000 }],
    },
    contributes: {
      panels: [
        {
          id: "egress-guard",
          titleI18n: "Egress Guard",
          icon: "shield",
          mode: "declarative",
          defaultArea: "right",
        },
      ],
      statusBarItems: [{ id: "egress-shield", align: "right", priority: 10 }],
    },
  },
  {
    id: "builtin.token-optimizer",
    name: "CoByte Token Optimizer & X-Ray",
    version: "0.1.0",
    apiVersion: "0.1",
    execution: "trusted-worker",
    trust: "builtin",
    permissions: {
      rpcScopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      storage: "isolated-sqlite",
      hooks: [
        { name: "agent.open.before", onError: "pass", timeoutMs: 2_000 },
        { name: "agent.turn.before", onError: "pass", timeoutMs: 500 },
        { name: "agent.compact.before", onError: "pass", timeoutMs: 2_000 },
        { name: "agent.tool.after", onError: "pass", timeoutMs: 500 },
      ],
    },
    contributes: {
      statusBarItems: [{ id: "ttft-tps-cache", align: "right", priority: 20 }],
      timelineRenderers: [{ id: "xray-bill", matchType: "plugin-card" }],
    },
  },
  {
    id: "builtin.bots-core",
    name: "CoByte Bots Core",
    version: "0.1.0",
    apiVersion: "0.1",
    execution: "trusted-worker",
    trust: "builtin",
    permissions: {
      rpcScopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      storage: "isolated-sqlite",
      hooks: [
        { name: "agent.open.before", onError: "pass", timeoutMs: 2_000 },
        { name: "agent.turn.before", onError: "pass", timeoutMs: 300 },
        { name: "agent.compact.before", onError: "pass", timeoutMs: 2_000 },
      ],
    },
    contributes: {
      panels: [
        {
          id: "bots-manager",
          titleI18n: "Bots Manager",
          icon: "bot",
          mode: "declarative",
          defaultArea: "right",
        },
      ],
      timelineRenderers: [{ id: "decision-gate-card", matchType: "plugin-card" }],
    },
  },
  {
    id: "builtin.channel-qq-official",
    name: "QQ Official Bot Channel",
    version: "0.1.0",
    apiVersion: "0.1",
    execution: "trusted-worker",
    trust: "builtin",
    permissions: {
      rpcScopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      secretNamespaces: ["cobyte.qq_official"],
      networkHosts: ["bots.qq.com", "api.sgroup.qq.com", "sandbox.api.sgroup.qq.com"],
      storage: "kv",
      hooks: [{ name: "egress.request.before", onError: "deny", timeoutMs: 2_000 }],
    },
    contributes: {
      settingsSection: {
        id: "qq-official",
        titleI18n: "QQ Official Bot",
        group: "plugins",
        icon: "message-square",
      },
    },
  },
  {
    id: "builtin.channel-feishu",
    name: "Feishu / Lark Official Bot Channel",
    version: "0.1.0",
    apiVersion: "0.1",
    execution: "trusted-worker",
    trust: "builtin",
    permissions: {
      rpcScopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      secretNamespaces: ["cobyte.feishu"],
      networkHosts: [
        "open.feishu.cn",
        "open.larksuite.com",
        "msg-frontier.feishu.cn",
        "msg-frontier.larksuite.com",
      ],
      storage: "kv",
      hooks: [{ name: "egress.request.before", onError: "deny", timeoutMs: 2_000 }],
    },
    contributes: {
      settingsSection: {
        id: "feishu-official",
        titleI18n: "Feishu / Lark Bot",
        group: "plugins",
        icon: "message-square",
      },
    },
  },
  {
    id: "builtin.channel-dingtalk",
    name: "DingTalk Official Bot Channel",
    version: "0.1.0",
    apiVersion: "0.1",
    execution: "trusted-worker",
    trust: "builtin",
    permissions: {
      rpcScopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      secretNamespaces: ["cobyte.dingtalk"],
      networkHosts: ["api.dingtalk.com", "oapi.dingtalk.com", "wss-open-connection.dingtalk.com"],
      storage: "kv",
      hooks: [{ name: "egress.request.before", onError: "deny", timeoutMs: 2_000 }],
    },
    contributes: {
      settingsSection: {
        id: "dingtalk-official",
        titleI18n: "DingTalk Bot",
        group: "plugins",
        icon: "message-square",
      },
    },
  },
  {
    id: "builtin.channel-telegram",
    name: "Telegram Official Bot Channel",
    version: "0.1.0",
    apiVersion: "0.1",
    execution: "trusted-worker",
    trust: "builtin",
    permissions: {
      rpcScopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      secretNamespaces: ["cobyte.telegram"],
      networkHosts: ["api.telegram.org"],
      storage: "kv",
      hooks: [{ name: "egress.request.before", onError: "deny", timeoutMs: 2_000 }],
    },
    contributes: {
      settingsSection: {
        id: "telegram-official",
        titleI18n: "Telegram Bot",
        group: "plugins",
        icon: "message-square",
      },
    },
  },
  {
    id: "builtin.channel-wecom",
    name: "WeCom Official App Channel",
    version: "0.1.0",
    apiVersion: "0.1",
    execution: "trusted-worker",
    trust: "builtin",
    permissions: {
      rpcScopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      secretNamespaces: ["cobyte.wecom"],
      networkHosts: ["qyapi.weixin.qq.com"],
      storage: "kv",
      hooks: [{ name: "egress.request.before", onError: "deny", timeoutMs: 2_000 }],
    },
    contributes: {
      settingsSection: {
        id: "wecom-official",
        titleI18n: "WeCom Official App",
        group: "plugins",
        icon: "message-square",
      },
    },
  },
  {
    id: "community.napcat-qq",
    name: "NapCatQQ OneBot v11 Channel",
    version: "0.1.0",
    apiVersion: "0.1",
    execution: "trusted-worker",
    trust: "local-dev",
    permissions: {
      rpcScopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      secretNamespaces: ["cobyte.napcat"],
      networkHosts: ["127.0.0.1", "localhost", "::1"],
      storage: "kv",
      hooks: [{ name: "egress.request.before", onError: "deny", timeoutMs: 2_000 }],
    },
    contributes: {
      settingsSection: {
        id: "napcat-qq",
        titleI18n: "NapCatQQ Channel",
        group: "plugins",
        icon: "message-square",
      },
      statusBarItems: [{ id: "napcat-status", align: "right", priority: 40 }],
    },
  },
  {
    id: "builtin.legacy-importer",
    name: "CoByte / CoByte Read-Only Importer",
    version: "0.1.0",
    apiVersion: "0.1",
    execution: "trusted-worker",
    trust: "builtin",
    permissions: {
      rpcScopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      storage: "none",
    },
    contributes: {
      settingsSection: {
        id: "legacy-import",
        titleI18n: "Import from CoByte / Plus",
        group: "plugins",
        icon: "download",
      },
    },
  },
];

function standardOfficialWsChannelMethods(pluginId: string): ReadonlyArray<{
  readonly pluginId: string;
  readonly method: string;
  readonly minScopes: ReadonlyArray<string>;
}> {
  return [
    { pluginId, method: "status", minScopes: [AuthOrchestrationReadScope] },
    { pluginId, method: "testConnection", minScopes: [AuthOrchestrationReadScope] },
    { pluginId, method: "setSecrets", minScopes: [AuthOrchestrationOperateScope] },
    { pluginId, method: "clearSecrets", minScopes: [AuthOrchestrationOperateScope] },
    { pluginId, method: "connect", minScopes: [AuthOrchestrationOperateScope] },
    { pluginId, method: "disconnect", minScopes: [AuthOrchestrationOperateScope] },
    { pluginId, method: "startPairing", minScopes: [AuthOrchestrationOperateScope] },
    { pluginId, method: "simulateInbound", minScopes: [AuthOrchestrationOperateScope] },
    { pluginId, method: "sendReply", minScopes: [AuthOrchestrationOperateScope] },
  ];
}

export const BUILTIN_METHODS: ReadonlyArray<{
  readonly pluginId: string;
  readonly method: string;
  readonly minScopes: ReadonlyArray<string>;
}> = [
  { pluginId: "builtin.egress-guard", method: "status", minScopes: [AuthOrchestrationReadScope] },
  {
    pluginId: "builtin.egress-guard",
    method: "runProof",
    minScopes: [AuthOrchestrationOperateScope],
  },
  {
    pluginId: "builtin.token-optimizer",
    method: "status",
    minScopes: [AuthOrchestrationReadScope],
  },
  {
    pluginId: "builtin.token-optimizer",
    method: "threadSummary",
    minScopes: [AuthOrchestrationReadScope],
  },
  { pluginId: "builtin.bots-core", method: "status", minScopes: [AuthOrchestrationReadScope] },
  { pluginId: "builtin.bots-core", method: "getState", minScopes: [AuthOrchestrationReadScope] },
  { pluginId: "builtin.bots-core", method: "listThreads", minScopes: [AuthOrchestrationReadScope] },
  {
    pluginId: "builtin.bots-core",
    method: "listChannels",
    minScopes: [AuthOrchestrationReadScope],
  },
  {
    pluginId: "builtin.bots-core",
    method: "upsertBot",
    minScopes: [AuthOrchestrationOperateScope],
  },
  {
    pluginId: "builtin.bots-core",
    method: "deleteBot",
    minScopes: [AuthOrchestrationOperateScope],
  },
  {
    pluginId: "builtin.bots-core",
    method: "updateSoul",
    minScopes: [AuthOrchestrationOperateScope],
  },
  {
    pluginId: "builtin.bots-core",
    method: "appendMemory",
    minScopes: [AuthOrchestrationOperateScope],
  },
  {
    pluginId: "builtin.bots-core",
    method: "openGate",
    minScopes: [AuthOrchestrationOperateScope],
  },
  {
    pluginId: "builtin.bots-core",
    method: "resolveGate",
    minScopes: [AuthOrchestrationOperateScope],
  },
  ...standardOfficialWsChannelMethods("builtin.channel-qq-official"),
  {
    pluginId: "builtin.channel-qq-official",
    method: "detectLocalConfig",
    minScopes: [AuthOrchestrationOperateScope],
  },
  {
    pluginId: "builtin.channel-qq-official",
    method: "importLocalConfig",
    minScopes: [AuthOrchestrationOperateScope],
  },
  ...standardOfficialWsChannelMethods("builtin.channel-feishu"),
  ...standardOfficialWsChannelMethods("builtin.channel-dingtalk"),
  ...standardOfficialWsChannelMethods("builtin.channel-telegram"),
  { pluginId: "builtin.channel-wecom", method: "status", minScopes: [AuthOrchestrationReadScope] },
  {
    pluginId: "builtin.channel-wecom",
    method: "testConnection",
    minScopes: [AuthOrchestrationReadScope],
  },
  {
    pluginId: "builtin.channel-wecom",
    method: "setSecrets",
    minScopes: [AuthOrchestrationOperateScope],
  },
  {
    pluginId: "builtin.channel-wecom",
    method: "clearSecrets",
    minScopes: [AuthOrchestrationOperateScope],
  },
  {
    pluginId: "builtin.channel-wecom",
    method: "startPairing",
    minScopes: [AuthOrchestrationOperateScope],
  },
  {
    pluginId: "builtin.channel-wecom",
    method: "simulateInbound",
    minScopes: [AuthOrchestrationOperateScope],
  },
  {
    pluginId: "builtin.channel-wecom",
    method: "sendReply",
    minScopes: [AuthOrchestrationOperateScope],
  },
  { pluginId: "community.napcat-qq", method: "status", minScopes: [AuthOrchestrationReadScope] },
  {
    pluginId: "community.napcat-qq",
    method: "testConnection",
    minScopes: [AuthOrchestrationReadScope],
  },
  {
    pluginId: "community.napcat-qq",
    method: "setTokenSecret",
    minScopes: [AuthOrchestrationOperateScope],
  },
  {
    pluginId: "community.napcat-qq",
    method: "clearTokenSecret",
    minScopes: [AuthOrchestrationOperateScope],
  },
  {
    pluginId: "community.napcat-qq",
    method: "simulateInbound",
    minScopes: [AuthOrchestrationOperateScope],
  },
  {
    pluginId: "community.napcat-qq",
    method: "sendReply",
    minScopes: [AuthOrchestrationOperateScope],
  },
  { pluginId: "builtin.legacy-importer", method: "scan", minScopes: [AuthOrchestrationReadScope] },
  {
    pluginId: "builtin.legacy-importer",
    method: "import",
    minScopes: [AuthOrchestrationOperateScope],
  },
];
