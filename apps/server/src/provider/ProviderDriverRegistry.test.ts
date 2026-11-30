import { describe, expect, it } from "@effect/vitest";
import { ProviderDriverKind } from "@cobyte/contracts";
import type { AnyProviderDriver } from "@cobyte/provider-core/server/driver";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";

import {
  CORE_BUILT_IN_PROVIDER_DRIVER_IDS,
  isCoreProviderDriverKind,
  makeProviderDriverRegistry,
  TRANSITIONAL_BUILT_IN_PROVIDER_DRIVER_IDS,
} from "./ProviderDriverRegistry.ts";
import type { BuiltInDriversEnv } from "./builtInDrivers.ts";

describe("ProviderDriverRegistry (Wave 2c)", () => {
  it.effect(
    "classifies the 4 core built-in drivers vs 7 transitional drivers and preserves all 11 out of the box",
    () =>
      Effect.gen(function* () {
        const registry = yield* makeProviderDriverRegistry();
        const entries = yield* registry.listEntries();

        const coreIds = entries
          .filter((e) => e.source === "core")
          .map((e) => e.driver.driverKind)
          .sort();
        const transitionalIds = entries
          .filter((e) => e.source === "transitional")
          .map((e) => e.driver.driverKind)
          .sort();

        expect(coreIds).toEqual([...CORE_BUILT_IN_PROVIDER_DRIVER_IDS].sort());
        expect(transitionalIds).toEqual([...TRANSITIONAL_BUILT_IN_PROVIDER_DRIVER_IDS].sort());
        expect(isCoreProviderDriverKind("acpRegistry")).toBe(true);
        expect(isCoreProviderDriverKind("acp")).toBe(false);
        expect(isCoreProviderDriverKind("cursor")).toBe(false);
        expect((yield* registry.list()).length).toBe(11);
      }),
  );

  it.effect(
    "supports runtime plugin driver registration and Scope-bound cleanup without touching builtInDrivers.ts",
    () =>
      Effect.gen(function* () {
        const registry = yield* makeProviderDriverRegistry();
        const fakeKind = ProviderDriverKind.make("pluginDemo");
        const fakeDriver = {
          driverKind: fakeKind,
          metadata: {
            kind: fakeKind,
            displayName: "Plugin Demo Driver",
            hasDefaultInstance: false,
          },
        } as unknown as AnyProviderDriver<BuiltInDriversEnv>;

        const pluginScope = yield* Scope.make();
        yield* registry
          .registerScoped(fakeDriver, {
            pluginId: "community.provider-demo",
            revision: 3,
            includeInUsage: true,
          })
          .pipe(Scope.provide(pluginScope));

        expect(yield* registry.get(fakeKind)).toBe(fakeDriver);
        expect((yield* registry.listUsageDrivers()).some((d) => d.driverKind === fakeKind)).toBe(
          true,
        );

        // Closing the plugin revision scope removes the driver cleanly.
        yield* Scope.close(pluginScope, Exit.void);
        expect(yield* registry.get(fakeKind)).toBeUndefined();
        expect((yield* registry.listUsageDrivers()).some((d) => d.driverKind === fakeKind)).toBe(
          false,
        );
      }),
  );
});
