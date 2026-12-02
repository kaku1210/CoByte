# Hello CoByte (`community.hello-cobyte`)

Minimal runnable community plugin template demonstrating:

- A schema-validated [`cobyte-plugin.json`](./cobyte-plugin.json) manifest
- A declarative panel built strictly from CoByte's 12 frozen UI primitives (`@cobyte-dev/plugin-ui-renderer/protocol`)
- A CacheGuard-safe `agent.turn.before` hook with scoped KV persistence (`@cobyte-dev/plugin-sdk/server`)
- Scoped RPC handlers (`plugins.community.hello-cobyte.greet` and `plugins.community.hello-cobyte.renderPanel`)
- Standalone Node tests (`tests/plugin.verify.ts`)

## Local Development

1. Install dependencies in a standalone copy of this directory:

   ```bash
   npm install
   npm run typecheck
   npm test
   ```

2. Copy or link the plugin folder into `~/.cobyte/plugins/community.hello-cobyte/` (remember to replace `@cobyte-dev/*` runtime imports with `@cobyte/*` or bundle with esbuild aliases when running directly under CoByte v0.1's `HostModuleRegistry` source hot-reload).
3. Open **CoByte Control Center -> Plugins**, review the declared permissions, and approve + enable `community.hello-cobyte`.

See [Plugin Developer Guide](../../../docs/cobyte/plugin-developer-guide.md) for the complete lifecycle, security model, and signing workflow.
