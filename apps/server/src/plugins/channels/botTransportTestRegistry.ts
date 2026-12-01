// @effect-diagnostics nodeBuiltinImport:off -- Integration tests exercise locally signed distribution archives.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterAll, beforeAll } from "@effect/vitest";
import type { PluginControlPlaneService } from "../PluginControlPlane.ts";
import { transportForChannel } from "./BotTransportPlugins.ts";

/** Builds real transports and pins an ephemeral test key for one isolated suite. */
export function makeBotTransportTestRegistry() {
  let directory: string;
  beforeAll(() => {
    directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "signed-bot-transports-"));
    const scripts = NodePath.resolve(import.meta.dirname, "../../../../../scripts");
    NodeChildProcess.execFileSync(process.execPath, [
      NodePath.join(scripts, "build-bot-channel-plugins.mjs"),
      directory,
    ]);
    NodeChildProcess.execFileSync(process.execPath, [
      NodePath.join(scripts, "sign-plugin-catalog.ts"),
      directory,
      "https://unit.invalid/plugins/",
      "--local-test",
    ]);
  }, 60_000);
  afterAll(() => {
    if (directory) NodeFS.rmSync(directory, { recursive: true, force: true });
  });
  return {
    options: () => ({ registryDir: directory, archiveMirrorDir: directory }),
    install: (cp: PluginControlPlaneService, channel: string) =>
      cp.installCatalogPlugin({
        pluginId: transportForChannel(channel)!.plugin,
        actor: { kind: "host-client", actorId: "test-host" },
      }),
  };
}
