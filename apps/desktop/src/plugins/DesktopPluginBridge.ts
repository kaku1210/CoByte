import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import {
  DesktopIpc,
  type DesktopIpcInvokeEvent,
  type DesktopIpcRegistrationError,
} from "../ipc/DesktopIpc.ts";

/** Bundled desktop-main capability plugin IDs shipped with CoByte Desktop. */
export const BUNDLED_DESKTOP_PLUGIN_IDS = ["official.preview", "official.snapshot"] as const;
export type BundledDesktopPluginId = (typeof BUNDLED_DESKTOP_PLUGIN_IDS)[number];

export interface PluginWebPreferencesLike {
  readonly sandbox?: boolean | undefined;
  readonly contextIsolation?: boolean | undefined;
  readonly nodeIntegration?: boolean | undefined;
  readonly partition?: string | undefined;
}

export interface PluginSessionLike {
  setProxy(config: {
    readonly proxyRules: string;
    readonly proxyBypassRules?: string | undefined;
  }): Promise<void>;
}

export interface ManagedPluginViewHandle {
  readonly pluginId: string;
  readonly viewId: string;
  readonly partition: string;
  readonly destroy: () => void;
}

export class DesktopPluginSecurityError extends Schema.TaggedError<DesktopPluginSecurityError>()(
  "DesktopPluginSecurityError",
  {
    pluginId: Schema.String,
    code: Schema.Literals([
      "unsafe_web_preferences",
      "invalid_channel_namespace",
      "egress_proxy_setup_failed",
    ]),
    message: Schema.String,
  },
) {}

export class DesktopPluginDisabledError extends Schema.TaggedError<DesktopPluginDisabledError>()(
  "DesktopPluginDisabledError",
  {
    pluginId: Schema.String,
    capability: Schema.String,
    message: Schema.String,
  },
) {}

const SAFE_PARTITION_SEGMENT_RE = /[^a-zA-Z0-9._-]/g;

/** Builds an isolated Electron persistent session partition identifier for a desktop plugin. */
export function buildPluginSessionPartition(pluginId: string): string {
  const safe = pluginId.replace(SAFE_PARTITION_SEGMENT_RE, "_");
  return `persist:cobyte-plugin-${safe}`;
}

/**
 * Enforces Electron security baselines for every plugin-created WebContentsView / BrowserWindow:
 * `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`.
 */
export function assertSafePluginWebPreferences(
  pluginId: string,
  prefs: PluginWebPreferencesLike,
): Effect.Effect<void, DesktopPluginSecurityError> {
  if (prefs.sandbox !== true) {
    return Effect.fail(
      new DesktopPluginSecurityError({
        pluginId,
        code: "unsafe_web_preferences",
        message: `Plugin "${pluginId}" WebPreferences must explicitly set sandbox: true.`,
      }),
    );
  }
  if (prefs.contextIsolation !== true) {
    return Effect.fail(
      new DesktopPluginSecurityError({
        pluginId,
        code: "unsafe_web_preferences",
        message: `Plugin "${pluginId}" WebPreferences must explicitly set contextIsolation: true.`,
      }),
    );
  }
  if (prefs.nodeIntegration !== false) {
    return Effect.fail(
      new DesktopPluginSecurityError({
        pluginId,
        code: "unsafe_web_preferences",
        message: `Plugin "${pluginId}" WebPreferences must explicitly set nodeIntegration: false.`,
      }),
    );
  }
  return Effect.void;
}

export interface DesktopPluginBridgeService {
  /** Registers a Scope-bound plugin IPC handler reusing DesktopIpc's trusted sender guard. */
  readonly registerPluginChannel: <E, R>(input: {
    readonly pluginId: string;
    readonly channel: string;
    readonly handler: (raw: unknown, event?: DesktopIpcInvokeEvent) => Effect.Effect<unknown, E, R>;
  }) => Effect.Effect<
    void,
    DesktopPluginSecurityError | DesktopIpcRegistrationError,
    R | Scope.Scope
  >;
  /**
   * Registers a managed plugin WebContentsView / BrowserWindow, enforcing WebPreferences safety,
   * applying EgressGuard proxy to its isolated session partition, and destroying it on Scope close.
   */
  readonly registerManagedView: (input: {
    readonly pluginId: string;
    readonly viewId: string;
    readonly webPreferences: PluginWebPreferencesLike;
    readonly session: PluginSessionLike;
    readonly destroy: () => void;
  }) => Effect.Effect<ManagedPluginViewHandle, DesktopPluginSecurityError, Scope.Scope>;
  /** Lists currently active managed plugin views. */
  readonly listManagedViews: () => Effect.Effect<ReadonlyArray<ManagedPluginViewHandle>>;
  /** Updates live enabled state for bundled desktop capability plugins (`official.preview`, `official.snapshot`). */
  readonly setBundledCapabilityEnabled: (
    pluginId: BundledDesktopPluginId,
    enabled: boolean,
  ) => Effect.Effect<void>;
  /** Checks whether a bundled desktop capability plugin is currently enabled (default true). */
  readonly isBundledCapabilityEnabled: (pluginId: BundledDesktopPluginId) => Effect.Effect<boolean>;
  /** Guard helper for preview/snapshot handlers; fails with typed `DesktopPluginDisabledError` when disabled. */
  readonly assertBundledCapabilityEnabled: (
    pluginId: BundledDesktopPluginId,
    capability: string,
  ) => Effect.Effect<void, DesktopPluginDisabledError>;
}

export class DesktopPluginBridge extends Context.Service<
  DesktopPluginBridge,
  DesktopPluginBridgeService
>()("@cobyte/desktop/plugins/DesktopPluginBridge") {}

export const makeDesktopPluginBridge = Effect.fn("desktop.plugins.makeDesktopPluginBridge")(
  function* (options: { readonly egressProxyRules: string }) {
    const ipc = yield* DesktopIpc;
    const viewsRef = yield* Ref.make<ReadonlyArray<ManagedPluginViewHandle>>([]);
    const capabilityEnabledRef = yield* Ref.make<Readonly<Record<BundledDesktopPluginId, boolean>>>(
      {
        "official.preview": true,
        "official.snapshot": true,
      },
    );

    const registerPluginChannel: DesktopPluginBridgeService["registerPluginChannel"] = Effect.fn(
      "desktop.plugins.registerPluginChannel",
    )(function* <E, R>(input: {
      readonly pluginId: string;
      readonly channel: string;
      readonly handler: (
        raw: unknown,
        event?: DesktopIpcInvokeEvent,
      ) => Effect.Effect<unknown, E, R>;
    }) {
      const requiredPrefix = `cobyte:plugin:${input.pluginId}:`;
      if (!input.channel.startsWith(requiredPrefix)) {
        return yield* new DesktopPluginSecurityError({
          pluginId: input.pluginId,
          code: "invalid_channel_namespace",
          message: `Plugin IPC channel "${input.channel}" must start with "${requiredPrefix}".`,
        });
      }
      yield* ipc.handle({
        channel: input.channel,
        handler: input.handler,
      });
    });

    const registerManagedView: DesktopPluginBridgeService["registerManagedView"] = Effect.fn(
      "desktop.plugins.registerManagedView",
    )(function* (input) {
      yield* assertSafePluginWebPreferences(input.pluginId, input.webPreferences);
      const partition =
        input.webPreferences.partition ?? buildPluginSessionPartition(input.pluginId);

      // Force EgressGuard proxy routing on every plugin session before any page loads.
      yield* Effect.tryPromise({
        try: () =>
          input.session.setProxy({
            proxyRules: options.egressProxyRules,
            proxyBypassRules: "",
          }),
        catch: (cause) =>
          new DesktopPluginSecurityError({
            pluginId: input.pluginId,
            code: "egress_proxy_setup_failed",
            message: `Failed configuring EgressGuard proxy on plugin session "${partition}": ${String(cause)}`,
          }),
      });

      const handle: ManagedPluginViewHandle = {
        pluginId: input.pluginId,
        viewId: input.viewId,
        partition,
        destroy: input.destroy,
      };

      yield* Effect.acquireRelease(
        Ref.update(viewsRef, (views) => [...views, handle]).pipe(Effect.as(handle)),
        (acquired) =>
          Ref.update(viewsRef, (views) => views.filter((v) => v !== acquired)).pipe(
            Effect.andThen(
              Effect.sync(() => {
                acquired.destroy();
              }),
            ),
          ),
      );

      return handle;
    });

    const listManagedViews: DesktopPluginBridgeService["listManagedViews"] = () =>
      Ref.get(viewsRef);

    const setBundledCapabilityEnabled: DesktopPluginBridgeService["setBundledCapabilityEnabled"] = (
      pluginId,
      enabled,
    ) =>
      Ref.update(capabilityEnabledRef, (current) => ({
        ...current,
        [pluginId]: enabled,
      }));

    const isBundledCapabilityEnabled: DesktopPluginBridgeService["isBundledCapabilityEnabled"] = (
      pluginId,
    ) => Ref.get(capabilityEnabledRef).pipe(Effect.map((state) => state[pluginId] !== false));

    const assertBundledCapabilityEnabled: DesktopPluginBridgeService["assertBundledCapabilityEnabled"] =
      Effect.fn("desktop.plugins.assertBundledCapabilityEnabled")(function* (pluginId, capability) {
        const enabled = yield* isBundledCapabilityEnabled(pluginId);
        if (!enabled) {
          return yield* new DesktopPluginDisabledError({
            pluginId,
            capability,
            message: `Bundled desktop plugin "${pluginId}" is disabled; "${capability}" is unavailable until re-enabled.`,
          });
        }
      });

    return DesktopPluginBridge.of({
      registerPluginChannel,
      registerManagedView,
      listManagedViews,
      setBundledCapabilityEnabled,
      isBundledCapabilityEnabled,
      assertBundledCapabilityEnabled,
    });
  },
);
