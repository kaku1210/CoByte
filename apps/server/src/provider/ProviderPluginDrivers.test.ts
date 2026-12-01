import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { ProviderDriverKind } from "@cobyte/contracts";
import * as ServerConfig from "../config.ts";
import { ProviderDriverRegistry } from "./ProviderDriverRegistry.ts";
import * as ProviderPlugins from "./ProviderPluginDrivers.ts";

describe("signed provider lifecycle", () => {
  it.effect("loads a verified payload on enable and removes its driver on disable", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "cobyte-provider-plugin-" });
      yield* fs.makeDirectory(path.join(root, "dist"));
      yield* fs.writeFileString(
        path.join(root, "dist", "driver.cjs"),
        `
        const Effect = require("effect/Effect");
        exports.driver = {driverKind: "fx", metadata: {displayName: "fx"}, create: () => Effect.void};
      `,
      );
      let authenticatedRoot: string | undefined;
      let notify = () => {};
      const makeRegistry = ProviderPlugins.make({
        resolveOfficialPluginRoot: (id) =>
          Effect.succeed(id === "official.provider-fx" ? authenticatedRoot : undefined),
        onPluginsSynced: (listener) => {
          notify = () =>
            listener({
              enabledByPlugin: { "official.provider-fx": authenticatedRoot !== undefined },
            });
          return () => {
            notify = () => {};
          };
        },
      });
      yield* Effect.gen(function* () {
        const registry = yield* ProviderDriverRegistry;
        const kind = ProviderDriverKind.make("fx");
        expect(yield* registry.get(kind)).toBeUndefined();
        const waitForDriver = (enabled: boolean) =>
          registry.subscribeChanges().pipe(
            Stream.filter((kinds) => kinds.includes(kind) === enabled),
            Stream.runHead,
          );
        authenticatedRoot = root;
        notify();
        yield* waitForDriver(true);
        expect((yield* registry.get(kind))?.metadata.displayName).toBe("fx");
        authenticatedRoot = undefined;
        notify();
        yield* waitForDriver(false);
        expect(yield* registry.get(kind)).toBeUndefined();
      }).pipe(
        Effect.provide(
          Layer.effect(ProviderDriverRegistry, makeRegistry).pipe(
            Layer.provide(ServerConfig.layerTest(root, { prefix: "provider-host-" })),
          ),
        ),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
