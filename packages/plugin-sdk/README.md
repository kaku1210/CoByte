# @cobyte-dev/plugin-sdk

Typed manifest schemas, signed registry helpers, CacheGuard contracts, RPC bridge types, and server plugin definitions for building [CoByte](https://github.com/kaku1210/CoByte) plugins.

## Installation

```bash
npm install @cobyte-dev/plugin-sdk effect
# or
pnpm add @cobyte-dev/plugin-sdk effect
```

> `effect` (`^4.1.5`) is declared as a `peerDependency` so your plugin shares a single Effect runtime instance with the CoByte host (`HostModuleRegistry`).

## Subpath Exports

| Subpath                                 | Contents                                                                                                                                                         |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@cobyte-dev/plugin-sdk`                | Barrel re-export of `manifest`, `registry`, `bridge`, `cacheGuard`, and `server`                                                                                 |
| `@cobyte-dev/plugin-sdk/manifest`       | `CoBytePluginManifest`, `decodePluginManifest`, `PluginRuntimeDescriptor`, hook and contribution schemas                                                         |
| `@cobyte-dev/plugin-sdk/registry`       | `PluginRegistryDocument`, `SignedPluginRegistryEnvelope`, `isApiVersionCompatible`, `resolveHostPlatform`, `selectRegistryAssetForPlatform`                      |
| `@cobyte-dev/plugin-sdk/bridge`         | `RpcNamespace`, `isValidRpcNamespace`, `RpcRequest`, `RpcResponse`, `StreamFrame`, `HookInvocation`, `HookDecision`, `PluginScopeBrokerService`                  |
| `@cobyte-dev/plugin-sdk/cacheGuard`     | `AdapterCacheProfile`, `computeProfileKey`, `OpenPrepareContribution`, `OpenContribution`, `TurnContextContribution`, `CompactContribution`, `CacheImpactReport` |
| `@cobyte-dev/plugin-sdk/server`         | `defineServerPlugin`, `CoByteServerPlugin`, `PluginServerContext`, `PluginKvStore`, `PluginScheduleHandle`                                                       |
| `@cobyte-dev/plugin-sdk/legacyImporter` | Read-only legacy workspace migration runtime types                                                                                                               |

## Quick Start

```ts
import * as Effect from "effect/Effect";
import { defineServerPlugin } from "@cobyte-dev/plugin-sdk/server";
import type { CoBytePluginManifest } from "@cobyte-dev/plugin-sdk/manifest";

const manifest: CoBytePluginManifest = {
  id: "community.hello-cobyte",
  name: "Hello CoByte",
  version: "0.1.0",
  apiVersion: "1.0.0",
  minApiVersion: "1.0.0",
  execution: "trusted-worker",
  trust: "local-dev",
  entry: { server: "./src/index.ts" },
  permissions: {
    rpcScopes: ["orchestration:read"],
    storage: "kv",
    hooks: [{ name: "agent.turn.before", onError: "pass", timeoutMs: 150 }],
  },
};

export default defineServerPlugin({
  manifest,
  activate: (ctx) =>
    ctx.hooks.register("agent.turn.before", () =>
      Effect.succeed({
        verdict: "pass",
        contribution: { appendContext: "[hello-cobyte] Plugin active." },
      }),
    ),
});
```

## Documentation

- [CoByte Plugin Developer Guide](https://github.com/kaku1210/CoByte/blob/develop/docs/cobyte/plugin-developer-guide.md)
- [Minimal Community Plugin Template (`examples/plugins/hello-cobyte`)](https://github.com/kaku1210/CoByte/tree/develop/examples/plugins/hello-cobyte)
- [Declarative UI Protocol (`@cobyte-dev/plugin-ui-renderer`)](https://github.com/kaku1210/CoByte/tree/develop/packages/plugin-ui-renderer)

## License

MIT
