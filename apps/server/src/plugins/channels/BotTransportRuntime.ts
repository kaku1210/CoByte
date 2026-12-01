// @effect-diagnostics nodeBuiltinImport:off -- Verified local transport packages use the host's Effect runtime.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeVM from "node:vm";
import * as PluginKernel from "@cobyte/plugin-kernel";
import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";
import { SecretStoreSecureError } from "../../auth/ServerSecretStore.ts";
import { assertPluginSecretRefAllowed } from "../../secrets/SecretResolver.ts";
import { providerEffectModule } from "../../provider/providerEffectModules.ts";
import { BUILTIN_PLUGIN_MANIFESTS } from "../BuiltinPluginManifests.ts";
import { BotChannelError } from "../BotChannelRouter.ts";
import type { NapCatChannelService } from "../NapCatChannelService.ts";
import type { OfficialChannelBaseDeps } from "./OfficialChannelCommon.ts";
import type { DingTalkChannelService } from "./DingTalkChannelService.ts";
import type { FeishuChannelService } from "./FeishuChannelService.ts";
import type { QqOfficialChannelService } from "./QqOfficialChannelService.ts";
import type { TelegramChannelService } from "./TelegramChannelService.ts";
import type { WeComChannelService } from "./WeComChannelService.ts";

export interface BotChannelServices {
  readonly qqOfficial: QqOfficialChannelService;
  readonly feishu: FeishuChannelService;
  readonly dingtalk: DingTalkChannelService;
  readonly telegram: TelegramChannelService;
  readonly wecom: WeComChannelService;
  readonly napcat: NapCatChannelService;
}

/** Grants the authenticated channel its existing secret namespace and channel-bound configuration operations. */
function channelHost(channel: string, deps: OfficialChannelBaseDeps) {
  const namespaces =
    BUILTIN_PLUGIN_MANIFESTS.find((m) => m.id === channel)!.permissions.secretNamespaces ?? [];
  const check = (ref: string) =>
    assertPluginSecretRefAllowed({
      pluginId: channel,
      declaredNamespaces: namespaces,
      secretRef: ref,
    }).pipe(
      Effect.mapError(
        (cause) => new SecretStoreSecureError({ resource: "channel credential", cause }),
      ),
    );
  const store = deps.secretStore;
  const bind = deps.bindAllowlist;
  const apply = deps.applyImportedConfig;
  return {
    ...deps,
    kernel: {
      egress: {
        guardedLookupAll: deps.kernel.egress.guardedLookupAll,
        evaluateRequest: (input: Parameters<typeof deps.kernel.egress.evaluateRequest>[0]) =>
          deps.kernel.egress.evaluateRequest({ ...input, pluginId: channel }),
      },
      hooks: { runEgressBefore: deps.kernel.hooks.runEgressBefore },
      revisions: { active: deps.kernel.revisions.active },
    },
    botsCore: {
      getDefaultOrActiveBot: deps.botsCore.getDefaultOrActiveBot,
      getSummary: deps.botsCore.getSummary,
      listGates: deps.botsCore.listGates,
      resolveGate: deps.botsCore.resolveGate,
      appendMemory: deps.botsCore.appendMemory,
    },
    secretStore: store && {
      get: (ref: string) => check(ref).pipe(Effect.andThen(() => store.get(ref))),
      set: (ref: string, value: Uint8Array) =>
        check(ref).pipe(Effect.andThen(() => store.set(ref, value))),
      remove: (ref: string) => check(ref).pipe(Effect.andThen(() => store.remove(ref))),
    },
    getWorkspaceRoots:
      channel === "builtin.channel-qq-official" ? deps.getWorkspaceRoots : undefined,
    bindAllowlist:
      bind && ((input: Parameters<typeof bind>[0]) => bind({ ...input, pluginId: channel })),
    applyImportedConfig:
      channel === "builtin.channel-qq-official" && apply
        ? (input: Parameters<typeof apply>[0]) => apply({ ...input, pluginId: channel })
        : undefined,
  };
}

const hostModules: Readonly<Record<string, unknown>> = {
  "node:crypto": NodeCrypto,
  "node:fs": NodeFS,
  "node:net": NodeNet,
  "node:os": NodeOS,
  "node:path": NodePath,
  "@cobyte/plugin-kernel": {
    getDefaultPluginConfig: PluginKernel.getDefaultPluginConfig,
    isPrivateOrLoopbackIp: PluginKernel.isPrivateOrLoopbackIp,
    createWebhookRouteGuard: PluginKernel.createWebhookRouteGuard,
  },
  "cobyte:channel-secret-policy": { assertPluginSecretRefAllowed },
};

type ChannelFactory = (
  host: ReturnType<typeof channelHost>,
) => Effect.Effect<BotChannelServices[keyof BotChannelServices], never, Scope.Scope>;

function readChannelFactory(root: string, channel: string): ChannelFactory {
  const filename = NodePath.join(root, "dist", "channel.cjs");
  const module: { exports: { makeChannel?: ChannelFactory } } = { exports: {} };
  const load = NodeVM.compileFunction(
    NodeFS.readFileSync(filename, "utf8"),
    ["module", "exports", "require"],
    { filename },
  );
  load(module, module.exports, (id: string) => {
    if (id === "effect" || id.startsWith("effect/")) return providerEffectModule(id);
    if (
      ["node:fs", "node:os", "node:path"].includes(id) &&
      channel !== "builtin.channel-qq-official"
    )
      throw new Error("File access is unavailable for " + channel);
    if (Object.hasOwn(hostModules, id)) return hostModules[id];
    throw new Error("Unsupported channel runtime import " + id);
  });
  if (typeof module.exports.makeChannel !== "function") throw new Error("Missing channel factory");
  return module.exports.makeChannel;
}

export const loadBotTransport = Effect.fn("BotTransportRuntime.load")(function* (
  root: string,
  channel: string,
  deps: OfficialChannelBaseDeps,
) {
  const create = yield* Effect.try({
    try: () => readChannelFactory(root, channel),
    catch: (cause) =>
      new BotChannelError({ message: "Cannot load " + channel + ": " + String(cause) }),
  });
  return yield* create(channelHost(channel, deps));
});
