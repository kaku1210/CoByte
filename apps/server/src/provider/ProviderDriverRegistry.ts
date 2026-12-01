import type { ProviderDriverKind } from "@cobyte/contracts";
import type { AnyProviderDriver } from "@cobyte/provider-core/server/driver";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SubscriptionRef from "effect/SubscriptionRef";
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

/** Optional first-party driver IDs have matching official.provider-<kind> packages. */
export const OFFICIAL_PLUGIN_DRIVER_IDS = [
  "cursor",
  "opencode",
  "grok",
  "kiro",
  "muse",
  "pi",
  "fx",
] as const;

/** Usage aggregation takes the first duplicate source, including when plugins are reinstalled. */
const usageOrder = [
  "claudeAgent",
  "codex",
  "grok",
  "pi",
  "opencode",
  "muse",
  "antigravity",
  "cursor",
  "acpRegistry",
];
const usagePriority = (kind: string) => {
  const index = usageOrder.indexOf(kind);
  return index < 0 ? usageOrder.length : index;
};

const CORE_DRIVER_ID_SET = new Set<string>(CORE_BUILT_IN_PROVIDER_DRIVER_IDS);

export function isCoreProviderDriverKind(kind: string): boolean {
  return CORE_DRIVER_ID_SET.has(kind);
}

export interface RegisteredProviderDriverEntry {
  readonly driver: AnyProviderDriver<BuiltInDriversEnv>;
  readonly source: "core" | "plugin";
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
      source: "core",
      includeInUsage: usageDriverKinds.has(driver.driverKind),
    }));

    const entriesRef =
      yield* SubscriptionRef.make<ReadonlyArray<RegisteredProviderDriverEntry>>(initialEntries);

    const listEntries: ProviderDriverRegistryService["listEntries"] = () =>
      SubscriptionRef.get(entriesRef);

    const list: ProviderDriverRegistryService["list"] = () =>
      SubscriptionRef.get(entriesRef).pipe(Effect.map((entries) => entries.map((e) => e.driver)));

    const listUsageDrivers: ProviderDriverRegistryService["listUsageDrivers"] = () =>
      SubscriptionRef.get(entriesRef).pipe(
        Effect.map((entries) =>
          entries
            .filter((entry) => entry.includeInUsage)
            .sort(
              (left, right) =>
                usagePriority(left.driver.driverKind) - usagePriority(right.driver.driverKind),
            )
            .map(
              (entry) =>
                entry.driver as AnyProviderDriver<BuiltInDriversEnv, BuiltInUsageReadersEnv>,
            ),
        ),
      );

    const get: ProviderDriverRegistryService["get"] = (kind) =>
      SubscriptionRef.get(entriesRef).pipe(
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
      yield* SubscriptionRef.update(entriesRef, (current) => {
        const filtered = current.filter((item) => item.driver.driverKind !== driver.driverKind);
        const next = [...filtered, entry];
        return next;
      });

      let unregistered = false;
      return Effect.fn("ProviderDriverRegistry.unregister")(function* () {
        if (unregistered) return;
        unregistered = true;
        yield* SubscriptionRef.update(entriesRef, (current) => {
          const next = current.filter((item) => item !== entry);
          return next;
        });
      });
    });

    const registerScoped: ProviderDriverRegistryService["registerScoped"] = (driver, regOptions) =>
      Effect.acquireRelease(register(driver, regOptions), (unregister) => unregister()).pipe(
        Effect.asVoid,
      );

    const subscribeChanges: ProviderDriverRegistryService["subscribeChanges"] = () =>
      SubscriptionRef.changes(entriesRef).pipe(
        Stream.map((entries) => entries.map((entry) => entry.driver.driverKind)),
      );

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
