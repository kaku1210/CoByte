import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

type Json = unknown;
type JsonObject = { [key: string]: Json };

const isNullSchema = (value: Json) =>
  Predicate.isObject(value) && value.type === "null" && Object.keys(value).length === 1;

const isBareAnyOf = (value: Json): value is { anyOf: Array<Json> } =>
  Predicate.isObject(value) && Array.isArray(value.anyOf) && Object.keys(value).length === 1;

// A `Schema.fromJsonString` fallback. Advertised beside object shapes, it invites stringified input.
const isJsonStringSchema = (value: Json) =>
  Predicate.isObject(value) &&
  value.type === "string" &&
  value.contentMediaType === "application/json";

const SAFE_INTEGER_BOUNDS: Record<string, number> = {
  maximum: Number.MAX_SAFE_INTEGER,
  minimum: Number.MIN_SAFE_INTEGER,
};

// Gemini rejects function declarations whose enums hold anything but strings.
const isNonStringEnum = (key: string, value: Json) =>
  key === "enum" && Array.isArray(value) && value.some((item) => typeof item !== "string");

const tagValuesOf = (branch: JsonObject, key: string): ReadonlyArray<string> | undefined => {
  const property = Predicate.isObject(branch.properties) ? branch.properties[key] : undefined;
  if (
    !Predicate.isObject(property) ||
    !Array.isArray(property.enum) ||
    property.enum.length === 0 ||
    !property.enum.every((item): item is string => typeof item === "string")
  ) {
    return undefined;
  }
  return property.enum;
};

/** One object for a tagged union of objects: each property once, the tag listing every value. */
const mergeTaggedObjects = (branches: ReadonlyArray<Json>): JsonObject | undefined => {
  if (branches.length < 2) return undefined;
  const objects = branches.filter(
    (branch): branch is JsonObject & { properties: JsonObject } =>
      Predicate.isObject(branch) &&
      branch.type === "object" &&
      Predicate.isObject(branch.properties),
  );
  if (objects.length !== branches.length) return undefined;
  const tag = Object.keys(objects[0]!.properties).find((key) => {
    const valueLists = objects.map((object) => tagValuesOf(object, key));
    if (!valueLists.every((values): values is ReadonlyArray<string> => values !== undefined)) {
      return false;
    }
    const allValues = valueLists.flat();
    return new Set(allValues).size === allValues.length;
  });
  if (tag === undefined) return undefined;
  const properties: JsonObject = {
    [tag]: {
      type: "string",
      enum: objects.flatMap((object) => tagValuesOf(object, tag) ?? []),
    },
  };
  for (const object of objects) {
    for (const [name, property] of Object.entries(object.properties)) {
      if (name === tag) continue;
      const seen = properties[name];
      if (seen === undefined) properties[name] = property;
      else if (JSON.stringify(seen) !== JSON.stringify(property)) {
        const options = Predicate.isObject(seen) && isBareAnyOf(seen) ? seen.anyOf : [seen];
        if (!options.some((option) => JSON.stringify(option) === JSON.stringify(property)))
          properties[name] = { anyOf: [...options, property] };
      }
    }
  }
  for (const [name, property] of Object.entries(properties)) {
    if (Predicate.isObject(property) && Array.isArray(property.anyOf)) {
      const merged = mergeSimpleUnion(property.anyOf);
      if (merged !== undefined) {
        const { anyOf: _anyOf, ...rest } = property;
        properties[name] = { ...merged, ...rest };
      }
    }
  }
  const [first = [], ...others] = objects.map((object) =>
    Array.isArray(object.required) ? object.required : [],
  );
  const requiredByAll = first.filter(
    (name) => name !== tag && others.every((required) => required.includes(name)),
  );
  return { type: "object", properties, required: [tag, ...requiredByAll] };
};

const isSimpleNumericBranch = (value: Json, type: "integer" | "number"): value is JsonObject =>
  Predicate.isObject(value) &&
  value.type === type &&
  Object.keys(value).every((key) => key === "type" || key === "minimum" || key === "maximum");

const isKeyValueArrayBranch = (value: Json): boolean =>
  Predicate.isObject(value) &&
  value.type === "array" &&
  Predicate.isObject(value.items) &&
  value.items.type === "object" &&
  Predicate.isObject(value.items.properties) &&
  "id" in value.items.properties &&
  "value" in value.items.properties;

const isRecordObjectBranch = (value: Json): boolean =>
  Predicate.isObject(value) &&
  value.type === "object" &&
  value.additionalProperties !== undefined &&
  value.properties === undefined;

/** Collapses redundant primitive/range unions and dual array-or-record map unions. */
const mergeSimpleUnion = (branches: ReadonlyArray<Json>): JsonObject | undefined => {
  if (branches.length < 2) return undefined;
  for (const numericType of ["integer", "number"] as const) {
    if (branches.every((branch) => isSimpleNumericBranch(branch, numericType))) {
      const numericBranches = branches as ReadonlyArray<JsonObject>;
      const mins = numericBranches
        .map((branch) => branch.minimum)
        .filter((value): value is number => typeof value === "number");
      const maxs = numericBranches
        .map((branch) => branch.maximum)
        .filter((value): value is number => typeof value === "number");
      return {
        type: numericType,
        ...(mins.length === numericBranches.length ? { minimum: Math.min(...mins) } : {}),
        ...(maxs.length === numericBranches.length ? { maximum: Math.max(...maxs) } : {}),
      };
    }
  }
  if (
    branches.every((branch) => Predicate.isObject(branch) && branch.type === "string") &&
    branches.some(
      (branch) =>
        Predicate.isObject(branch) &&
        Object.keys(branch).every((key) => key === "type" || key === "description"),
    )
  ) {
    return { type: "string" };
  }
  if (
    branches.length === 2 &&
    branches.some(isKeyValueArrayBranch) &&
    branches.some(isRecordObjectBranch)
  ) {
    return { type: "object" };
  }
  return undefined;
};

const compact = (schema: Json, optional: boolean): Json => {
  if (Array.isArray(schema)) return schema.map((item) => compact(item, false));
  if (!Predicate.isObject(schema)) return schema;
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  let result: JsonObject = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === "additionalProperties" && value === true) continue;
    if (SAFE_INTEGER_BOUNDS[key] === value) continue;
    if (isNonStringEnum(key, value)) continue;
    result[key] =
      key === "properties" && Predicate.isObject(value)
        ? Object.fromEntries(
            Object.entries(value).map(([name, property]) => [
              name,
              compact(property, !required.has(name)),
            ]),
          )
        : compact(value, false);
  }
  if (Array.isArray(result.anyOf)) {
    const branches = result.anyOf
      .flatMap((branch) => (isBareAnyOf(branch) ? branch.anyOf : [branch]))
      .filter((branch) => !(optional && isNullSchema(branch)) && !isJsonStringSchema(branch));
    const { anyOf: _anyOf, ...rest } = result;
    const only =
      branches.length === 1
        ? branches[0]
        : (mergeTaggedObjects(branches) ?? mergeSimpleUnion(branches));
    result = Predicate.isObject(only) ? { ...only, ...rest } : { ...rest, anyOf: branches };
  }
  return result;
};

const REVIEW_MODE_HINT = "('auto'|'off'|'single_turn'|'deep')";

const MODEL_SELECTION_COMPACT: JsonObject = {
  type: "object",
  description: "{model,provider?,instanceId?,options?}",
};

const PROJECT_SCRIPTS_COMPACT: JsonObject = {
  type: "array",
  items: { type: "object" },
  description:
    "[{id,name,command,icon,runOnWorktreeCreate,runOnSettle?,stopOnSettle?,async?,previewUrl?,autoOpenPreview?}]",
};

const COMPACT_ADVERTISED_SCHEMAS: Readonly<Record<string, JsonObject>> = {
  // The full 46-field flat schema exceeds ACP clients' eager per-tool size cap; runtime still
  // validates every flat and `payload` field against CoByteCoordinatorRouteFlatParams.
  cobyte_coordinator_route: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: [
          "select_route",
          "record_review",
          "dispatch_review",
          "update_review_policy",
          "get_review_state",
        ],
      },
      payload: {
        type: "object",
        description: "Action fields (also accepted top-level).",
      },
    },
    required: ["action"],
  },
};

const COMPACT_ADVERTISED_PROPERTIES: Readonly<
  Record<string, Readonly<Record<string, JsonObject>>>
> = {
  // Deeply nested config and verbose field metadata push these tools over ACP clients' ~1.3 KB
  // eager tool budget; runtime decoding still validates the complete Effect Schema.
  delegate_task: {
    target: {
      type: "object",
      description: "{providerInstanceId?,model?,options?,environmentId?,projectId?}",
    },
    role: { type: "string" },
    isolation: { type: "string", enum: ["shared", "worktree"] },
    mode: { type: "string", enum: ["async", "wait"] },
    timeoutMs: { type: "number" },
    plannedPaths: { type: "array", items: { type: "string" } },
    runtimeMode: { type: "string" },
    interactionMode: { type: "string" },
  },
  schedule_task: {
    schedule: {
      type: "object",
      description:
        "{type:'interval',everyMs(>=60000)} | {type:'fixed_time',timeOfDay,weekdays?(0=Sun..6)} | {type:'once',runAt} | {type:'webhook',signature?,dedupe?,filters?,maxDeliveryAgeMinutes?}",
    },
    enabled: { type: "boolean" },
    bindToCurrentThread: { type: "boolean", description: "Post here vs new thread (def true)." },
    freshSession: { type: "boolean", description: "Fresh session per run." },
  },
  cobyte_thread_launch: {
    delegatedFrom: { type: "object" },
    workflowRun: { type: "object" },
    scratch: { type: "boolean" },
    modelSelection: MODEL_SELECTION_COMPACT,
    coordinator: {
      type: "object",
      description: "{enabled?,strategy?,templateId?,planReview?,deliveryReview?}",
    },
    workspaceStrategy: {
      type: "object",
      description:
        "{type:'root'|'worktree'|'existing_worktree',branch?,worktreePath?,baseRef?,startFromOrigin?,repositories?:[{path}]}",
    },
    message: { type: "string" },
    attachments: { type: "array", items: { type: "object" } },
    outputSchema: { type: "object" },
  },
  cobyte_thread_configure: {
    modelSelection: MODEL_SELECTION_COMPACT,
    coordinator: {
      type: "object",
      description: `{enabled?,strategy?('off'|'auto'|'background_split'),templateId?,tierModelOverrides?,planReview?${REVIEW_MODE_HINT},deliveryReview?${REVIEW_MODE_HINT},reviewScope?('task'|'thread')}`,
    },
  },
  create_threads: {
    "threads.coordinator": {
      type: "object",
      description: `{enabled?,strategy?,templateId?,tierModelOverrides?,planReview?${REVIEW_MODE_HINT},deliveryReview?${REVIEW_MODE_HINT},reviewScope?}`,
    },
  },
  cobyte_project_update: {
    defaultModelSelection: MODEL_SELECTION_COMPACT,
    projectIcon: {
      type: "object",
      description: "{kind:'lucide'|'emoji'|'monogram',name?,color?,emoji?,text?}",
    },
    scripts: PROJECT_SCRIPTS_COMPACT,
    trackedFolders: {
      type: "array",
      items: { type: "object" },
      description: "[{path,name}] (replaces list).",
    },
  },
  cobyte_project_create: {
    defaultModelSelection: MODEL_SELECTION_COMPACT,
    scripts: PROJECT_SCRIPTS_COMPACT,
    trackedFolders: {
      type: "array",
      items: { type: "object" },
      description: "[{path,name}]",
    },
  },
  preview_open: {
    url: { type: "string", description: "First page URL (http(s) or bare host). Omit for blank." },
    open: { type: "boolean", description: "Show preview (def true)." },
    show: { type: "boolean", description: "Alias for open." },
    reuseExistingTab: { type: "boolean", description: "Reuse tab (def true; false=new)." },
    profileId: { type: "string", description: "Profile id/name from preview_status." },
    target: {
      type: "object",
      description: "{kind:'environment-port',port,protocol?:'http'|'https',path?}",
    },
  },
  preview_navigate: {
    url: { type: "string", description: "Website URL (http(s) or bare host)." },
    target: {
      type: "object",
      description:
        "{kind:'url',url} | {kind:'environment-port',port,protocol?:'http'|'https',path?}",
    },
  },
  request_secret: {
    url: { type: "string", description: "Sign-in/setup page button URL." },
    delivery: {
      type: "string",
      enum: ["secretRef", "file"],
      description: "secretRef (def) or file.",
    },
    fields: {
      type: "array",
      items: { type: "object" },
      description:
        "Multi-field card [{name,label,placeholder?,secret?}] (1-8, delivery:'file'; returns files).",
    },
    timeoutMs: { type: "integer" },
  },
  cobyte_worktree_coordinate: {
    action: {
      type: "string",
      enum: ["inspect", "declare_plan", "reserve_paths", "release_paths", "write_file"],
    },
  },
  cobyte_thread_send: {
    reportKind: {
      type: "string",
      enum: ["interim", "final"],
      description: "Child report: interim (progress) or final (deduped).",
    },
    freshContext: { type: "boolean", description: "New session like /clear. Never steers." },
    outputSchema: {
      type: "object",
      description:
        "JSON Schema for structured `output` (read via `cobyte_thread_wait`). Never steers.",
    },
  },
};

const applyCompactOverrides = (
  schema: Json,
  overrides: Readonly<Record<string, JsonObject>>,
  prefix = "",
): Json => {
  if (!Predicate.isObject(schema)) return schema;
  if (schema.type === "array" && Predicate.isObject(schema.items)) {
    return {
      ...schema,
      items: applyCompactOverrides(schema.items, overrides, prefix),
    };
  }
  if (!Predicate.isObject(schema.properties)) return schema;
  const nextProperties: JsonObject = {};
  for (const [name, property] of Object.entries(schema.properties)) {
    const path = prefix.length === 0 ? name : `${prefix}.${name}`;
    const override = overrides[path];
    nextProperties[name] =
      override !== undefined ? override : applyCompactOverrides(property, overrides, path);
  }
  return { ...schema, properties: nextProperties };
};

/**
 * The input schema T3 advertises for a tool. Drops JSON noise that every thread pays for:
 * `additionalProperties: true`, safe-integer bounds, nested `anyOf`, JSON-string fallbacks, and
 * the `null` branch of optional properties. A tagged union of objects becomes one object.
 * Decoding still uses the full schema, so each tag's own required fields still apply.
 */
export const advertisedJsonSchema = (tool: Tool.Any) => {
  const schemaOverride = COMPACT_ADVERTISED_SCHEMAS[tool.name];
  if (schemaOverride !== undefined) {
    return schemaOverride as ReturnType<typeof Tool.getJsonSchema>;
  }
  const compacted = compact(Tool.getJsonSchema(tool), false);
  const overrides = COMPACT_ADVERTISED_PROPERTIES[tool.name];
  return (
    overrides === undefined ? compacted : applyCompactOverrides(compacted, overrides)
  ) as ReturnType<typeof Tool.getJsonSchema>;
};

/** Top-level argument names accepted at runtime, including fields folded into a compact schema. */
const acceptedToolArgumentNames = (tool: Tool.Any): ReadonlySet<string> => {
  const accepted = new Set<string>();
  const addProperties = (schema: Json) => {
    if (Predicate.isObject(schema) && Predicate.isObject(schema.properties)) {
      for (const key of Object.keys(schema.properties)) accepted.add(key);
    }
  };
  addProperties(compact(Tool.getJsonSchema(tool), false));
  addProperties(advertisedJsonSchema(tool));
  return accepted;
};

const MAX_NAMED_ARGUMENTS = 5;
const MAX_ARGUMENT_NAME_CHARS = 64;

const cutArgumentName = (text: string) => {
  if (text.length <= MAX_ARGUMENT_NAME_CHARS) return text;
  const last = text.charCodeAt(MAX_ARGUMENT_NAME_CHARS - 1);
  return `${text.slice(0, last >= 0xd800 && last <= 0xdbff ? MAX_ARGUMENT_NAME_CHARS - 1 : MAX_ARGUMENT_NAME_CHARS)}…`;
};

/**
 * Decodes toolkit inputs against the full Effect Schema while permitting every top-level key
 * declared in the raw schema, even when `COMPACT_ADVERTISED_SCHEMAS` advertises a smaller shape.
 */
export const decodeToolkitWithAcceptedArguments = <Tools extends Record<string, Tool.Any>>(
  toolkit: Toolkit.Toolkit<Tools>,
): Toolkit.Toolkit<Tools> =>
  Toolkit.make(
    ...Object.values(toolkit.tools).map((tool) => {
      const accepted = acceptedToolArgumentNames(tool);
      const acceptedText = [...accepted].join(", ") || "none";
      const guard = Schema.Record(Schema.String, Schema.Unknown).check(
        Schema.makeFilter((input) => {
          const unknown = Object.keys(input).filter((key) => !accepted.has(key));
          if (unknown.length === 0) return undefined;
          const named = unknown
            .slice(0, MAX_NAMED_ARGUMENTS)
            .map((key) => JSON.stringify(cutArgumentName(key)));
          const more =
            unknown.length > named.length ? ` and ${unknown.length - named.length} more` : "";
          return `Unknown argument${unknown.length === 1 ? "" : "s"} ${named.join(", ")}${more}. Accepted arguments: ${acceptedText}.`;
        }),
      );
      return tool.setParameters(
        guard.pipe(Schema.decodeTo(Schema.toCodecJson(tool.parametersSchema))),
      );
    }),
  ) as unknown as Toolkit.Toolkit<Tools>;
