# @cobyte-dev/plugin-ui-renderer

Zero-dependency declarative 12-primitive UI protocol, sandboxed iframe `postMessage` bridge, and signed ESM/WASM lazy UI module contract for [CoByte](https://github.com/kaku1210/CoByte) plugins.

> **Zero `effect` guarantee**: This package has strictly zero runtime dependencies (no `effect` or `@effect/*` imports), making it safe to bundle in lightweight web, desktop, and mobile/PWA surfaces.

## Installation

```bash
npm install @cobyte-dev/plugin-ui-renderer
# or
pnpm add @cobyte-dev/plugin-ui-renderer
```

## Subpath Exports

| Subpath                                         | Contents                                                                                                                                                                       |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `@cobyte-dev/plugin-ui-renderer`                | Barrel re-export of `protocol`, `sandboxBridge`, and `moduleProtocol`                                                                                                          |
| `@cobyte-dev/plugin-ui-renderer/protocol`       | `FROZEN_PRIMITIVE_NAMES`, `JsonNode`, `PrimitiveProps`, `CardKpiItem`, `StreamChunkFrame`, `DEFAULT_STREAM_RING_SPEC`, `AtomSpec`                                              |
| `@cobyte-dev/plugin-ui-renderer/sandboxBridge`  | `SANDBOX_MESSAGE_TYPES`, `SandboxEnvelope`, `isValidSandboxEnvelope`                                                                                                           |
| `@cobyte-dev/plugin-ui-renderer/moduleProtocol` | `UiModuleManifest`, `UiModuleMountContext`, `UiModuleClientExport`, `isSafeUiModuleAssetPath`, `buildPluginClientAssetUrl`, `computeSha256HexWeb`, `verifyUiModuleAssetSha256` |

## The 12 Frozen Declarative UI Primitives

- **Layout & Display (6)**: `Stack`, `Row`, `Card` (with closed `kpi` grid), `Text`, `Badge`, `Tabs`
- **Interaction (4)**: `Button`, `Toggle`, `Select`, `Progress`
- **Host-Native Streaming (2)**: `StreamLog` (4096-item ring buffer + 16ms rAF coalescing), `TerminalView`

Arbitrary `className` and inline `style` props are intentionally excluded so host themes and Tailwind classes stay static and consistent across surfaces.

## Quick Start

```ts
import type { JsonNode } from "@cobyte-dev/plugin-ui-renderer/protocol";

export function buildSummaryPanel(greetingCount: number): JsonNode {
  return {
    t: "Stack",
    p: { gap: "md" },
    c: [
      {
        t: "Card",
        p: {
          titleI18n: "Hello CoByte",
          kpiColumns: 2,
          kpi: [
            { labelI18n: "Greetings", value: greetingCount, tone: "success" },
            { labelI18n: "Status", value: "Active", tone: "info" },
          ],
        },
        c: [
          {
            t: "Button",
            p: {
              labelI18n: "Send Greeting",
              on: { action: "greet", ns: "plugins.community.hello-cobyte.greet" },
            },
          },
        ],
      },
    ],
  };
}
```

## Documentation

- [CoByte Plugin Developer Guide](https://github.com/kaku1210/CoByte/blob/develop/docs/cobyte/plugin-developer-guide.md)
- [Server Plugin SDK (`@cobyte-dev/plugin-sdk`)](https://github.com/kaku1210/CoByte/tree/develop/packages/plugin-sdk)

## License

MIT
