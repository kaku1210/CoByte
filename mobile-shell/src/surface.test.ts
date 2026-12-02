import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { dispatchSurfaceEvent, type NativeSurfacePlugins } from "./surface.ts";
import type { WidgetSlotPayload } from "./types.ts";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

test("surface events map to generic widget slots", async () => {
  const slots: WidgetSlotPayload[] = [];
  const plugins = {
    surface: { setWidgetSlot: async (slot: WidgetSlotPayload) => void slots.push(slot) },
  } as unknown as NativeSurfacePlugins;
  await dispatchSurfaceEvent(plugins, "surface.liveStatus", { running: 2, pending: 3 });
  await dispatchSurfaceEvent(plugins, "surface.push", {
    title: "Approve?",
    target: { hostId: "h1", requestId: "r1" },
  });
  await dispatchSurfaceEvent(plugins, "surface.notify", { title: "ignored" });
  assert.deepEqual(
    slots.map((slot) => [slot.kind, slot.value, slot.deepLink]),
    [
      ["pendingApprovals", "3", undefined],
      ["quickActions", "", "cobyte://open?host=h1&request=r1"],
    ],
  );
});

test("shell policy: static bundle lock and zero telemetry", () => {
  const config = read("../capacitor.config.ts");
  assert.doesNotMatch(config, /server:\s*\{[^}]*\burl\b/u, "server.url would enable remote code");
  assert.match(config, /appId: "dev\.cobyte\.mobile"/u);
  const pkg = JSON.parse(read("../package.json")) as Record<string, Record<string, string>>;
  const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
  const banned = /firebase|sentry|clerk|expo|react-native|analytics|crashlytics|appcenter|amplitude|mixpanel|live-update|capgo|appflow/iu;
  assert.deepEqual(
    deps.filter((name) => banned.test(name)),
    [],
  );
});
