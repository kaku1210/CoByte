import {
  DEFAULT_STREAM_RING_SPEC,
  FROZEN_PRIMITIVE_NAMES,
  type JsonNode,
  type PrimitiveName,
} from "@cobyte-dev/plugin-ui-renderer/protocol";

export interface HelloPanelState {
  readonly greetingCount: number;
  readonly activeTab: "overview" | "logs";
  readonly includeTurnBanner: boolean;
  readonly toneMode: "info" | "success";
  readonly lastRecipient: string;
}

const VALID_PRIMITIVES = new Set<string>(FROZEN_PRIMITIVE_NAMES);

export function assertValidDeclarativeTree(node: JsonNode): void {
  if (!VALID_PRIMITIVES.has(node.t)) {
    throw new Error(`Unsupported declarative UI primitive: ${String(node.t)}`);
  }
  if (node.c) {
    for (const child of node.c) {
      assertValidDeclarativeTree(child);
    }
  }
}

export function collectUsedPrimitives(node: JsonNode): ReadonlySet<PrimitiveName> {
  const used = new Set<PrimitiveName>([node.t]);
  if (node.c) {
    for (const child of node.c) {
      for (const primitive of collectUsedPrimitives(child)) {
        used.add(primitive);
      }
    }
  }
  return used;
}

/** Builds a host-rendered panel strictly using CoByte's 12 frozen declarative UI primitives. */
export function buildHelloPanel(state: HelloPanelState): JsonNode {
  const progressPct = Math.min(100, state.greetingCount * 20);
  const panel: JsonNode = {
    k: "hello-root",
    t: "Stack",
    p: { gap: "md" },
    c: [
      {
        k: "hello-header",
        t: "Row",
        p: { gap: "sm", justify: "between" },
        c: [
          {
            k: "hello-title",
            t: "Text",
            p: { size: "lg", tone: "neutral", i18n: "Hello CoByte" },
          },
          {
            k: "hello-badge",
            t: "Badge",
            p: {
              tone: state.toneMode,
              i18n: "Greetings: {0}",
              i18nArgs: [state.greetingCount],
            },
          },
        ],
      },
      {
        k: "hello-tabs",
        t: "Tabs",
        p: {
          value: state.activeTab,
          options: [
            { value: "overview", labelI18n: "Overview" },
            { value: "logs", labelI18n: "Activity Stream" },
          ],
          on: {
            action: "switchTab",
            ns: "plugins.community.hello-cobyte.renderPanel",
          },
        },
        c:
          state.activeTab === "overview"
            ? [
                {
                  k: "hello-card",
                  t: "Card",
                  p: {
                    titleI18n: "Plugin Status",
                    kpiColumns: 2,
                    kpi: [
                      {
                        labelI18n: "Total Greetings",
                        value: state.greetingCount,
                        progressPct,
                        tone: state.toneMode,
                      },
                      {
                        labelI18n: "Last Recipient",
                        value: state.lastRecipient,
                        detailI18n: "Stored in plugin KV",
                        tone: "info",
                      },
                    ],
                  },
                  c: [
                    {
                      k: "hello-progress",
                      t: "Progress",
                      p: { value: progressPct, tone: state.toneMode },
                    },
                    {
                      k: "hello-controls",
                      t: "Row",
                      p: { gap: "sm", justify: "between" },
                      c: [
                        {
                          k: "hello-toggle",
                          t: "Toggle",
                          p: {
                            labelI18n: "Append Turn Banner",
                            value: state.includeTurnBanner,
                            on: {
                              action: "toggleBanner",
                              ns: "plugins.community.hello-cobyte.renderPanel",
                            },
                          },
                        },
                        {
                          k: "hello-tone-select",
                          t: "Select",
                          p: {
                            value: state.toneMode,
                            options: [
                              { value: "info", labelI18n: "Info Tone" },
                              { value: "success", labelI18n: "Success Tone" },
                            ],
                            on: {
                              action: "selectTone",
                              ns: "plugins.community.hello-cobyte.renderPanel",
                            },
                          },
                        },
                        {
                          k: "hello-greet-button",
                          t: "Button",
                          p: {
                            labelI18n: "Send Greeting",
                            on: {
                              action: "greet",
                              ns: "plugins.community.hello-cobyte.greet",
                            },
                          },
                        },
                      ],
                    },
                  ],
                },
              ]
            : [
                {
                  k: "hello-stream",
                  t: "StreamLog",
                  p: {
                    sinkId: "community.hello-cobyte.activity",
                    capacityHint: DEFAULT_STREAM_RING_SPEC.capacity,
                  },
                },
              ],
      },
    ],
  };

  assertValidDeclarativeTree(panel);
  return panel;
}
