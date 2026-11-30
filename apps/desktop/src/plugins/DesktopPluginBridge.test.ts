import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

class TestIpcRejectError extends Schema.TaggedError<TestIpcRejectError>()("TestIpcRejectError", {
  message: Schema.String,
}) {}

import {
  DesktopIpc,
  make as makeDesktopIpc,
  type DesktopIpcHandleListener,
  type DesktopIpcMain,
} from "../ipc/DesktopIpc.ts";
import { buildPluginSessionPartition, makeDesktopPluginBridge } from "./DesktopPluginBridge.ts";

function makeFakeIpcMain() {
  const handlers = new Map<string, DesktopIpcHandleListener>();
  const ipcMain: DesktopIpcMain = {
    handle(channel, listener) {
      handlers.set(channel, listener);
    },
    removeHandler(channel) {
      handlers.delete(channel);
    },
    on() {},
    removeAllListeners() {},
  };
  return { ipcMain, handlers };
}

describe("DesktopPluginBridge (Wave 2c)", () => {
  it.effect(
    "enforces plugin IPC namespace, trusted sender guard, and Scope-bound handler cleanup",
    () =>
      Effect.gen(function* () {
        const { ipcMain, handlers } = makeFakeIpcMain();
        const desktopIpc = makeDesktopIpc(ipcMain, (event) =>
          Effect.succeed(event.sender.id === 42),
        );

        const bridge = yield* makeDesktopPluginBridge({
          egressProxyRules: "http=127.0.0.1:41999;https=127.0.0.1:41999",
        }).pipe(Effect.provideService(DesktopIpc, desktopIpc));

        // Wrong channel namespace rejected.
        const badNsErr = yield* bridge
          .registerPluginChannel({
            pluginId: "official.preview",
            channel: "preview:hijack",
            handler: () => Effect.succeed("nope"),
          })
          .pipe(Effect.flip);
        expect(badNsErr._tag).toBe("DesktopPluginSecurityError");
        if (badNsErr._tag === "DesktopPluginSecurityError") {
          expect(badNsErr.code).toBe("invalid_channel_namespace");
        }

        // Valid channel registers in child Scope, blocks untrusted sender, allows trusted sender, and cleans up on close.
        const pluginScope = yield* Scope.make();
        yield* bridge
          .registerPluginChannel({
            pluginId: "official.preview",
            channel: "cobyte:plugin:official.preview:ping",
            handler: (raw) => Effect.succeed({ pong: raw }),
          })
          .pipe(Scope.provide(pluginScope));

        const listener = handlers.get("cobyte:plugin:official.preview:ping");
        expect(listener).toBeDefined();

        const trustedRes = yield* Effect.promise(() =>
          Promise.resolve(listener!({ sender: { id: 42 } }, "hello")),
        );
        expect(trustedRes).toEqual({ pong: "hello" });

        const untrustedErr = yield* Effect.tryPromise({
          try: () => Promise.resolve(listener!({ sender: { id: 99 } }, "evil")).then(() => "ok"),
          catch: (cause) => new TestIpcRejectError({ message: String(cause) }),
        }).pipe(Effect.flip);
        expect(untrustedErr.message).toContain("not the app window");

        yield* Scope.close(pluginScope, Exit.void);
        expect(handlers.has("cobyte:plugin:official.preview:ping")).toBe(false);
      }),
  );

  it.effect(
    "enforces sandbox/contextIsolation/nodeIntegration=false, applies EgressGuard proxy to isolated session, destroys view on Scope close, and gates official.preview/snapshot",
    () =>
      Effect.gen(function* () {
        const { ipcMain } = makeFakeIpcMain();
        const desktopIpc = makeDesktopIpc(ipcMain, () => Effect.succeed(true));
        const bridge = yield* makeDesktopPluginBridge({
          egressProxyRules: "http=127.0.0.1:41999;https=127.0.0.1:41999",
        }).pipe(Effect.provideService(DesktopIpc, desktopIpc));

        const proxyCalls: Array<{
          readonly proxyRules: string;
          readonly proxyBypassRules?: string | undefined;
        }> = [];
        const fakeSession = {
          setProxy: async (cfg: {
            readonly proxyRules: string;
            readonly proxyBypassRules?: string | undefined;
          }) => {
            proxyCalls.push(cfg);
          },
        };

        // Unsafe WebPreferences rejected!
        const unsafeErr = yield* bridge
          .registerManagedView({
            pluginId: "official.preview",
            viewId: "v-unsafe",
            webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: true },
            session: fakeSession,
            destroy: () => {},
          })
          .pipe(Effect.flip);
        expect(unsafeErr.code).toBe("unsafe_web_preferences");

        // Safe WebPreferences succeed, apply EgressGuard proxy, and destroy on Scope close!
        let destroyed = false;
        const viewScope = yield* Scope.make();
        const handle = yield* bridge
          .registerManagedView({
            pluginId: "official.preview",
            viewId: "v-1",
            webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
            session: fakeSession,
            destroy: () => {
              destroyed = true;
            },
          })
          .pipe(Scope.provide(viewScope));

        expect(handle.partition).toBe(buildPluginSessionPartition("official.preview"));
        expect(proxyCalls).toEqual([
          { proxyRules: "http=127.0.0.1:41999;https=127.0.0.1:41999", proxyBypassRules: "" },
        ]);
        expect((yield* bridge.listManagedViews()).length).toBe(1);

        yield* Scope.close(viewScope, Exit.void);
        expect(destroyed).toBe(true);
        expect((yield* bridge.listManagedViews()).length).toBe(0);

        // Bundled desktop capabilities default ON, and cleanly gate with DesktopPluginDisabledError when OFF.
        expect(yield* bridge.isBundledCapabilityEnabled("official.preview")).toBe(true);
        expect(yield* bridge.isBundledCapabilityEnabled("official.snapshot")).toBe(true);
        yield* bridge.assertBundledCapabilityEnabled("official.preview", "preview:open");

        yield* bridge.setBundledCapabilityEnabled("official.snapshot", false);
        const disabledErr = yield* bridge
          .assertBundledCapabilityEnabled("official.snapshot", "snapshot:capture")
          .pipe(Effect.flip);
        expect(disabledErr._tag).toBe("DesktopPluginDisabledError");
        expect(disabledErr.pluginId).toBe("official.snapshot");
      }),
  );
});
