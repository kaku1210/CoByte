import { expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import { Tool } from "effect/ai";

import { advertisedJsonSchema } from "./advertisedJsonSchema.ts";
import { AttachmentToolkit } from "./toolkits/attachment/tools.ts";
import { CoByteControlToolkit } from "./toolkits/cobyteControl/tools.ts";
import { EnvironmentToolkit } from "./toolkits/environment/tools.ts";
import { HtmlToolkit } from "./toolkits/html/tools.ts";
import { IssuesToolkit } from "./toolkits/issues/tools.ts";
import { MessageToolkit } from "./toolkits/message/tools.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import { PreviewToolkit } from "./toolkits/preview/tools.ts";
import { PreviewControlsToolkit } from "./toolkits/previewControls/tools.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import { PullRequestsToolkit } from "./toolkits/pullRequests/tools.ts";
import { ThemeToolkit } from "./toolkits/theme/tools.ts";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";
import { WorktreeToolkit } from "./toolkits/worktree/tools.ts";

it("drops JSON noise, merges tagged unions, and keeps null where it is required", () => {
  const Every = Schema.Struct({ ms: Schema.Int });
  const tool = Tool.make("example", {
    parameters: Schema.Struct({
      threadId: Schema.optional(Schema.NullOr(Schema.String)),
      beforeRunId: Schema.NullOr(Schema.String),
      limit: Schema.optional(Schema.Int),
      every: Schema.Union([Every, Schema.fromJsonString(Every)]),
      target: Schema.optional(
        Schema.NullOr(
          Schema.Union([
            Schema.Struct({ kind: Schema.Literal("url"), url: Schema.String }),
            Schema.Struct({ kind: Schema.Literal("number"), number: Schema.Int }),
          ]),
        ),
      ),
    }),
  });

  expect(advertisedJsonSchema(tool)).toEqual({
    type: "object",
    properties: {
      threadId: { type: "string" },
      beforeRunId: { anyOf: [{ type: "string" }, { type: "null" }] },
      limit: { type: "integer" },
      every: { type: "object", properties: { ms: { type: "integer" } }, required: ["ms"] },
      target: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["url", "number"] },
          url: { type: "string" },
          number: { type: "integer" },
        },
        required: ["kind"],
      },
    },
    required: ["beforeRunId", "every"],
  });
});

it("advertises only string enum values, which Gemini requires", () => {
  const enumValues: Array<unknown> = [];
  const collect = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(collect);
    if (typeof node !== "object" || node === null) return;
    for (const [key, value] of Object.entries(node)) {
      if (key === "enum" && Array.isArray(value)) enumValues.push(...value);
      else collect(value);
    }
  };
  collect(advertisedJsonSchema(ThemeToolkit.tools.cobyte_theme_set));

  expect(enumValues.filter((value) => typeof value !== "string")).toEqual([]);
});

it("merges multi-value disjoint tagged unions and redundant primitive/range unions", () => {
  const tool = Tool.make("filter_example", {
    parameters: Schema.Struct({
      filter: Schema.Union([
        Schema.Struct({
          op: Schema.Literals(["equals", "startsWith"]),
          path: Schema.String,
          value: Schema.String,
        }),
        Schema.Struct({
          op: Schema.Literal("exists"),
          path: Schema.String,
        }),
      ]),
      sizeBytes: Schema.Union([
        Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10 })),
        Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 })),
      ]),
      mimeType: Schema.Union([Schema.Literals(["image/png", "image/jpeg"]), Schema.String]),
    }),
  });

  expect(advertisedJsonSchema(tool)).toEqual({
    type: "object",
    properties: {
      filter: {
        type: "object",
        properties: {
          op: { type: "string", enum: ["equals", "startsWith", "exists"] },
          path: { type: "string" },
          value: { type: "string" },
        },
        required: ["op", "path"],
      },
      sizeBytes: { type: "integer", minimum: 0, maximum: 50 },
      mimeType: { type: "string" },
    },
    required: ["filter", "sizeBytes", "mimeType"],
  });
});

const ALL_ADVERTISED_TOOLS: ReadonlyArray<Tool.Any> = [
  ...Object.values(PreviewToolkit.tools),
  ...Object.values(OrchestratorToolkit.tools),
  ...Object.values(ThreadToolkit.tools),
  ...Object.values(AttachmentToolkit.tools),
  ...Object.values(ProjectToolkit.tools),
  ...Object.values(EnvironmentToolkit.tools),
  ...Object.values(ThemeToolkit.tools),
  ...Object.values(PreviewControlsToolkit.tools),
  ...Object.values(WorktreeToolkit.tools),
  ...Object.values(PullRequestsToolkit.tools),
  ...Object.values(IssuesToolkit.tools),
  ...Object.values(HtmlToolkit.tools),
  ...Object.values(MessageToolkit.tools),
  ...Object.values(CoByteControlToolkit.tools),
];

const serializeAdvertisedTool = (tool: Tool.Any) =>
  JSON.stringify({
    name: tool.name,
    description: Tool.getDescription(tool),
    parameters: advertisedJsonSchema(tool),
  });

it("keeps every layerTools and CoByteControlToolkit tool <= 1200 B and core routing tools <= 850 B", () => {
  expect(ALL_ADVERTISED_TOOLS.length).toBeGreaterThanOrEqual(100);
  const oversized: Array<string> = [];
  for (const tool of ALL_ADVERTISED_TOOLS) {
    const serialized = serializeAdvertisedTool(tool);
    const bytes = Buffer.byteLength(serialized, "utf8");
    const limit =
      tool.name === "delegate_task" || tool.name === "cobyte_coordinator_route" ? 850 : 1_200;
    if (bytes > limit) {
      oversized.push(`${tool.name} (${bytes} B > ${limit} B)`);
    }
  }
  expect(oversized).toEqual([]);

  for (const tool of [
    OrchestratorToolkit.tools.schedule_task,
    ProjectToolkit.tools.cobyte_thread_launch,
    ThreadToolkit.tools.cobyte_thread_configure,
    CoByteControlToolkit.tools.cobyte_settings_control,
    CoByteControlToolkit.tools.cobyte_coordinator_route,
    OrchestratorToolkit.tools.delegate_task,
  ]) {
    expect(serializeAdvertisedTool(tool), tool.name).not.toContain('"anyOf"');
  }
});

it("advertises allowed review mode values for coordinator deliveryReview across thread tools", () => {
  const reviewEnumHint = "deliveryReview?('auto'|'off'|'single_turn'|'deep')";
  const configureSchema = advertisedJsonSchema(ThreadToolkit.tools.cobyte_thread_configure) as {
    properties?: { coordinator?: { description?: string } };
  };
  const createSchema = advertisedJsonSchema(OrchestratorToolkit.tools.create_threads) as {
    properties?: {
      threads?: { items?: { properties?: { coordinator?: { description?: string } } } };
    };
  };

  expect(configureSchema.properties?.coordinator?.description).toContain(reviewEnumHint);
  expect(createSchema.properties?.threads?.items?.properties?.coordinator?.description).toContain(
    reviewEnumHint,
  );
});
