import type { ProviderDriverKind } from "@cobyte/contracts";
import type { AnyProviderDriver } from "@cobyte/provider-core/server/driver";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import {
  BUILT_IN_DRIVERS,
  BUILT_IN_USAGE_DRIVERS,
  type BuiltInDriversEnv,
  type BuiltInUsageReadersEnv,
} from "./builtInDrivers.ts";

/**
 * The 4 core built-in provider drivers retained in CoByte Core.
 * Exact driver IDs match `ProviderDriverKind` (`claudeAgent` and `acpRegistry`).
 */
export const CORE_BUILT_IN_PROVIDER_DRIVER_IDS = [
  "claudeAgent",
  "codex",
  "antigravity",
  "acpRegistry",
] as const;

/**
 * Transitional built-in drivers kept intact in Wave 1-2 for existing user instances
 * and scheduled for on-demand plugin extraction in Wave 3.
 */
export const TRANSITIONAL_BUILT_IN_PROVIDER_DRIVER_IDS = [
  "cursor",
  "opencode",
  "grok",
  "kiro",
  "muse",
  "pi",
  "fx",
] as const;

const CORE_DRIVER_ID_SET = new Set<string>(CORE_BUILT_IN_PROVIDER_DRIVER_IDS);

export function isCoreProviderDriverKind(kind: string): boolean {
  return CORE_DRIVER_ID_SET.has(kind);
}

export interface RegisteredProviderDriverEntry {
  readonly driver: AnyProviderDriver<BuiltInDriversEnv>;
  readonly source: "core" | "transitional" | "plugin";
  readonly pluginId?: string | undefined;
  readonly revision?: number | undefined;
  readonly includeInUsage: boolean;
}

export interface ProviderDriverRegistryService {
  readonly list: () => Effect.Effect<ReadonlyArray<AnyProviderDriver<BuiltInDriversEnv>>>;
  readonly listEntries: () => Effect.Effect<ReadonlyArray<RegisteredProviderDriverEntry>>;
  readonly listUsageDrivers: () => Effect.Effect<
    ReadonlyArray<AnyProviderDriver<BuiltInDriversEnv, BuiltInUsageReadersEnv>>
  >;
  readonly get: (
    kind: ProviderDriverKind,
  ) => Effect.Effect<AnyProviderDriver<BuiltInDriversEnv> | undefined>;
  readonly register: (
    driver: AnyProviderDriver<BuiltInDriversEnv>,
    options?: {
      readonly pluginId?: string | undefined;
      readonly revision?: number | undefined;
      readonly includeInUsage?: boolean | undefined;
    },
  ) => Effect.Effect<() => Effect.Effect<void>>;
  readonly registerScoped: (
    driver: AnyProviderDriver<BuiltInDriversEnv>,
    options?: {
      readonly pluginId?: string | undefined;
      readonly revision?: number | undefined;
      readonly includeInUsage?: boolean | undefined;
    },
  ) => Effect.Effect<void, never, Scope.Scope>;
  readonly subscribeChanges: () => Stream.Stream<ReadonlyArray<ProviderDriverKind>>;
}

export class ProviderDriverRegistry extends Context.Service<
  ProviderDriverRegistry,
  ProviderDriverRegistryService
>()("cobyte/provider/ProviderDriverRegistry") {}

export const makeProviderDriverRegistry = Effect.fn("ProviderDriverRegistry.make")(
  function* (options?: {
    readonly initialDrivers?: ReadonlyArray<AnyProviderDriver<BuiltInDriversEnv>> | undefined;
    readonly initialUsageDrivers?:
      | ReadonlyArray<AnyProviderDriver<BuiltInDriversEnv, BuiltInUsageReadersEnv>>
      | undefined;
  }) {
    const initialDrivers = options?.initialDrivers ?? BUILT_IN_DRIVERS;
    const initialUsageDrivers = options?.initialUsageDrivers ?? BUILT_IN_USAGE_DRIVERS;
    const usageDriverKinds = new Set<string>(initialUsageDrivers.map((d) => d.driverKind));

    const initialEntries: Array<RegisteredProviderDriverEntry> = initialDrivers.map((driver) => ({
      driver,
      source: isCoreProviderDriverKind(driver.driverKind) ? "core" : "transitional",
      includeInUsage: usageDriverKinds.has(driver.driverKind),
    }));

    const entriesRef =
      yield* Ref.make<ReadonlyArray<RegisteredProviderDriverEntry>>(initialEntries);
    const changesPubSub = yield* PubSub.unbounded<ReadonlyArray<ProviderDriverKind>>();

    const listEntries: ProviderDriverRegistryService["listEntries"] = () => Ref.get(entriesRef);

    const list: ProviderDriverRegistryService["list"] = () =>
      Ref.get(entriesRef).pipe(Effect.map((entries) => entries.map((e) => e.driver)));

    const listUsageDrivers: ProviderDriverRegistryService["listUsageDrivers"] = () =>
      Ref.get(entriesRef).pipe(
        Effect.map((entries) => {
          const byKind = new Map(entries.map((entry) => [entry.driver.driverKind, entry] as const));
          const ordered: Array<AnyProviderDriver<BuiltInDriversEnv, BuiltInUsageReadersEnv>> = [];
          const seen = new Set<string>();
          for (const builtinUsage of initialUsageDrivers) {
            const match = byKind.get(builtinUsage.driverKind);
            if (match?.includeInUsage) {
              ordered.push(
                match.driver as AnyProviderDriver<BuiltInDriversEnv, BuiltInUsageReadersEnv>,
              );
              seen.add(builtinUsage.driverKind);
            }
          }
          for (const entry of entries) {
            if (entry.includeInUsage && !seen.has(entry.driver.driverKind)) {
              ordered.push(
                entry.driver as AnyProviderDriver<BuiltInDriversEnv, BuiltInUsageReadersEnv>,
              );
              seen.add(entry.driver.driverKind);
            }
          }
          return ordered;
        }),
      );

    const get: ProviderDriverRegistryService["get"] = (kind) =>
      Ref.get(entriesRef).pipe(
        Effect.map((entries) => entries.find((e) => e.driver.driverKind === kind)?.driver),
      );

    const register: ProviderDriverRegistryService["register"] = Effect.fn(
      "ProviderDriverRegistry.register",
    )(function* (driver, regOptions) {
      const entry: RegisteredProviderDriverEntry = {
        driver,
        source: "plugin",
        ...(regOptions?.pluginId ? { pluginId: regOptions.pluginId } : {}),
        ...(regOptions?.revision !== undefined ? { revision: regOptions.revision } : {}),
        includeInUsage: regOptions?.includeInUsage === true,
      };
      const nextKinds = yield* Ref.modify(entriesRef, (current) => {
        const filtered = current.filter((item) => item.driver.driverKind !== driver.driverKind);
        const next = [...filtered, entry];
        return [next.map((item) => item.driver.driverKind), next] as const;
      });
      yield* PubSub.publish(changesPubSub, nextKinds);

      let unregistered = false;
      return Effect.fn("ProviderDriverRegistry.unregister")(function* () {
        if (unregistered) return;
        unregistered = true;
        const remainingKinds = yield* Ref.modify(entriesRef, (current) => {
          const next = current.filter((item) => item !== entry);
          return [next.map((item) => item.driver.driverKind), next] as const;
        });
        yield* PubSub.publish(changesPubSub, remainingKinds);
      });
    });

    const registerScoped: ProviderDriverRegistryService["registerScoped"] = (driver, regOptions) =>
      Effect.acquireRelease(register(driver, regOptions), (unregister) => unregister()).pipe(
        Effect.asVoid,
      );

    const subscribeChanges: ProviderDriverRegistryService["subscribeChanges"] = () =>
      Stream.fromPubSub(changesPubSub);

    return ProviderDriverRegistry.of({
      list,
      listEntries,
      listUsageDrivers,
      get,
      register,
      registerScoped,
      subscribeChanges,
    });
  },
);

export const layer = Layer.effect(ProviderDriverRegistry, makeProviderDriverRegistry());
