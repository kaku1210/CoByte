import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../../config.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import { type BotsThreadBridge } from "../BotChannelRouter.ts";
import { NAPCAT_PLUGIN_ID, QQ_OFFICIAL_PLUGIN_ID } from "./BotTransportPlugins.ts";
import { makeOfflineQqFeishuNapcat } from "./OfflineQqFeishuNapcat.ts";

const testLayer = ServerSecretStore.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "cobyte-offline-channel-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.effect(
  "imports QQ settings and manages Feishu and NapCat credentials before transport installation",
  () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore.ServerSecretStore;
      const files = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const customDir = yield* files.makeTempDirectoryScoped({ prefix: "qq-offline-setup-" });
      yield* files.writeFileString(
        path.join(customDir, "qq-official.credentials.json"),
        JSON.stringify({
          appId: "123456",
          clientSecret: "test-qq-credential",
        }),
      );
      const configs = new Map<string, Readonly<Record<string, unknown>>>();
      let sharedBridge: BotsThreadBridge | undefined;
      const makeSetup = () =>
        makeOfflineQqFeishuNapcat(
          {
            secretStore,
            getThreadBridge: () => sharedBridge,
            applyImportedConfig: ({ pluginId, patch }) =>
              Effect.sync(() => {
                configs.set(pluginId, patch);
              }),
          },
          (id) => configs.get(id) ?? {},
        );
      const { qqOfficial, feishu, napcat } = makeSetup();

      expect(yield* qqOfficial.detectLocalConfig({ customDir })).toMatchObject({
        found: true,
        hasClientSecret: true,
      });
      expect(yield* qqOfficial.getStatus()).toMatchObject({
        enabled: false,
        secretConfigured: false,
      });
      expect(yield* qqOfficial.importLocalConfig({ customDir })).toMatchObject({
        imported: true,
        appId: "123456",
      });
      expect(configs.get(QQ_OFFICIAL_PLUGIN_ID)).toMatchObject({
        appId: "123456",
        transportMode: "websocket",
      });
      expect(yield* makeSetup().qqOfficial.getStatus()).toMatchObject({
        secretConfigured: true,
        connectionState: "disconnected",
      });

      yield* feishu.setSecrets({ appSecret: "test-app" });
      expect(yield* feishu.setSecrets({ encryptKey: "test-key" })).toEqual({
        configured: true,
        verificationTokenConfigured: false,
        encryptKeyConfigured: true,
      });
      expect(yield* makeSetup().feishu.getStatus()).toMatchObject({
        enabled: false,
        secretConfigured: true,
        encryptKeyConfigured: true,
      });
      yield* feishu.clearSecrets();
      expect(yield* feishu.getStatus()).toMatchObject({
        secretConfigured: false,
        encryptKeyConfigured: false,
      });

      yield* napcat.setTokenSecret("test-napcat");
      expect(yield* makeSetup().napcat.hasConfiguredSecret()).toBe(true);
      configs.set(NAPCAT_PLUGIN_ID, { tokenSecretRef: "cobyte.feishu.app_secret" });
      expect((yield* Effect.flip(napcat.setTokenSecret("test-invalid"))).message).toContain(
        "denied",
      );
      configs.delete(NAPCAT_PLUGIN_ID);
      sharedBridge = {
        listThreads: () => Effect.succeed([]),
        sendAndWait: () => Effect.die("Unexpected dispatch"),
      };
      expect(napcat.getThreadBridge()).toBe(sharedBridge);
      expect(yield* napcat.getStatus()).toMatchObject({
        threadBridgeReady: true,
        secretConfigured: true,
      });
      yield* napcat.clearTokenSecret();
      expect(yield* napcat.hasConfiguredSecret()).toBe(false);
    }).pipe(Effect.provide(testLayer)),
);
