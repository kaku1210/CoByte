// @effect-diagnostics nodeBuiltinImport:off -- Only catalog-authenticated official drivers may use Node and their private dependencies.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeVM from "node:vm";
import type * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import type { AnyProviderDriver } from "@cobyte/provider-core/server/driver";
import type { BuiltInDriversEnv, BuiltInUsageReadersEnv } from "./builtInDrivers.ts";
import { providerEffectModule } from "./providerEffectModules.ts";

type Driver = AnyProviderDriver<BuiltInDriversEnv, BuiltInUsageReadersEnv>;

interface PluginDriverHost {
  readonly stateDir: string;
  readonly worker: string;
  readonly command: string;
  readonly executable: boolean;
  readonly registerProcess?: ((pid: number) => () => void) | undefined;
  readonly scope: Scope.Scope;
  readonly memo: Layer.MemoMap;
}

/** Load a versioned driver with the same Effect modules as its host, including in SEA/ASAR builds. */
export function loadOfficialProviderDriver(
  root: string,
  kind: string,
  host: PluginDriverHost,
): Driver {
  const path = NodePath.join(root, "dist", "driver.cjs");
  const localRequire = NodeModule.createRequire(path);
  const code = NodeFS.readFileSync(path, "utf8");
  const module: { exports: { driver?: Driver; makeDriver?: (host: PluginDriverHost) => Driver } } =
    { exports: {} };
  const load = NodeVM.compileFunction(
    code,
    ["exports", "require", "module", "__filename", "__dirname", "__pluginUrl"],
    { filename: path, importModuleDynamically: NodeVM.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER },
  );
  load(
    module.exports,
    (id: string) =>
      id === "effect" || id.startsWith("effect/") ? providerEffectModule(id) : localRequire(id),
    module,
    path,
    NodePath.dirname(path),
    NodeURL.pathToFileURL(path).href,
  );
  const driver = module.exports.makeDriver?.(host) ?? module.exports.driver;
  if (driver?.driverKind !== kind || typeof driver.create !== "function") {
    throw new Error(`Official plugin for '${kind}' exported an incompatible driver.`);
  }
  return driver;
}
