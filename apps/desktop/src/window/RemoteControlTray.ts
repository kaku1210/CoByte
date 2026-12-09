import {
  RemoteControlStatus,
  remoteControlEndpoint,
  type RemoteControlAction,
} from "@cobyte/contracts";
import { Menu, Tray, dialog, nativeImage, type MenuItemConstructorOptions } from "electron";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { msg } from "gt-i18n";

import * as DesktopAssets from "../app/DesktopAssets.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as DesktopLocalEnvironmentAuth from "../backend/DesktopLocalEnvironmentAuth.ts";
import { m } from "../i18n/messages.ts";

/** Resolve live devices on menu open. The tray has no idle polling or cached transport credential. */
export const installRemoteControlTray = Effect.gen(function* () {
  const assets = yield* DesktopAssets.DesktopAssets;
  const pool = yield* DesktopBackendPool.DesktopBackendPool;
  const auth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth;
  const icons = yield* assets.iconPaths;
  const icon = Option.getOrNull(Option.orElse(icons.png, () => icons.ico));
  if (!icon) {
    yield* Effect.logWarning("Remote device tray icon unavailable.");
    return Effect.void;
  }
  const tray = new Tray(nativeImage.createFromPath(icon).resize({ width: 20, height: 20 }));
  let destroyed = false;
  const destroyTray = Effect.sync(() => {
    if (destroyed) return;
    destroyed = true;
    if (!tray.isDestroyed()) {
      tray.destroy();
    }
  });
  yield* Effect.addFinalizer(() => destroyTray);
  tray.setToolTip(m(msg("CoByte remote access")));
  const client = yield* HttpClient.HttpClient;
  const run = Effect.runPromiseWith(yield* Effect.context<never>());
  const request = Effect.fn("desktop.remoteControl.request")(function* (
    action: RemoteControlAction,
  ) {
    const primary = yield* pool.primary;
    const config = yield* primary.currentConfig;
    if (Option.isNone(config))
      return yield* new DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuthBackendNotConfiguredError();
    const url = yield* Effect.try({
      try: () => remoteControlEndpoint(config.value.httpBaseUrl),
      catch: () =>
        new DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuthBackendNotConfiguredError(),
    });
    const token = yield* auth.getBearerToken;
    const req = yield* HttpClientRequest.post(url).pipe(
      HttpClientRequest.bearerToken(token),
      HttpClientRequest.bodyJson(action),
    );
    return yield* client
      .execute(req)
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(RemoteControlStatus)),
      );
  }, Effect.timeout("5 seconds"));
  const fail = () => {
    if (!tray.isDestroyed())
      void dialog.showMessageBox({
        type: "error",
        message: m(msg("Remote access request failed.")),
      });
  };
  const act = (action: RemoteControlAction) => {
    void run(request(action)).catch(fail);
  };
  let opening = false;
  const openMenu = async () => {
    if (opening || tray.isDestroyed()) return;
    opening = true;
    try {
      const status = await run(request({ action: "status" }));
      if (tray.isDestroyed()) return;
      const now = await run(Clock.currentTimeMillis);
      const items: MenuItemConstructorOptions[] = [
        {
          label: m(msg("Pause remote access")),
          enabled: status.enabled,
          click: () => act({ action: "pause" }),
        },
      ];
      if (status.enabled && status.relay?.configured) {
        const relayLabel =
          status.relay.state === "connected"
            ? m(msg("Relay connected"))
            : status.relay.state === "reconnecting"
              ? m(msg("Relay reconnecting"))
              : m(msg("Relay disconnected"));
        items.push({
          label: status.relay.url ? `${relayLabel} · ${status.relay.url}` : relayLabel,
          enabled: false,
        });
      }
      for (const device of status.devices) {
        const activity =
          device.state === "pending"
            ? m(msg("Pending"))
            : device.streaming
              ? m(msg("Live stream"))
              : now - device.lastSeen <= 30_000
                ? m(msg("Recently active"))
                : new Intl.DateTimeFormat(undefined, { timeStyle: "short" }).format(
                    device.lastSeen,
                  );
        items.push({
          label: `${m(msg("Disconnect device"))} · ${device.deviceId} · ${activity}`,
          click: () => act({ action: "kick", deviceId: device.deviceId }),
        });
      }
      if (!status.devices.length)
        items.push({ label: m(msg("No remote devices")), enabled: false });
      tray.popUpContextMenu(Menu.buildFromTemplate(items));
    } catch {
      fail();
    } finally {
      opening = false;
    }
  };
  tray.on("click", () => void openMenu());
  tray.on("right-click", () => void openMenu());
  return destroyTray;
});
