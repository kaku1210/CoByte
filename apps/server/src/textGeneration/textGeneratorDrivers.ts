import type { TextGeneratorKind, TextGeneratorModel } from "@cobyte/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  type HttpClientResponse,
} from "effect/http";

/** Where a text generator is reached, with its key already read from wherever settings keep it. */
export interface TextGeneratorConnection {
  readonly baseUrl: string;
  readonly apiKey: string;
  /** Names the generator in errors, such as its label or host. */
  readonly label: string;
}

/** Observed token usage returned by a text-only model API response (exclusive channels). */
export interface TextGeneratorObservedUsage {
  readonly uncachedInputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheCreationTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly reportedCostUsd: number | null;
}

/** Observed result of a single isolated text-only inference request. */
export interface TextGeneratorObservedResult {
  readonly text: string;
  readonly observedModel: string | null;
  readonly providerRequestId: string | null;
  readonly usage: TextGeneratorObservedUsage | null;
  readonly finishReason: string | null;
}

const ObservedUsageSchema = Schema.Struct({
  uncachedInputTokens: Schema.Number,
  cachedInputTokens: Schema.Number,
  cacheCreationTokens: Schema.Number,
  outputTokens: Schema.Number,
  reasoningTokens: Schema.Number,
  reportedCostUsd: Schema.NullOr(Schema.Number),
});

/** Why a model API call failed, worded for the person who configured it. Preserves any billed transport observations. */
export class TextGeneratorRequestError extends Schema.TaggedError<TextGeneratorRequestError>()(
  "TextGeneratorRequestError",
  {
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
    httpStatus: Schema.optional(Schema.Number),
    observedModel: Schema.optional(Schema.NullOr(Schema.String)),
    providerRequestId: Schema.optional(Schema.NullOr(Schema.String)),
    usage: Schema.optional(Schema.NullOr(ObservedUsageSchema)),
  },
) {}

export interface TextGeneratorDriver {
  readonly kind: TextGeneratorKind;
  readonly generate: (
    connection: TextGeneratorConnection,
    model: string,
    prompt: string,
  ) => Effect.Effect<string, TextGeneratorRequestError, HttpClient.HttpClient>;
  /**
   * Executes one fresh, isolated, tool-less inference request with retries disabled and returns
   * host-observed model, request ID, and usage fields without fabricating unavailable metadata.
   */
  readonly generateObserved: (
    connection: TextGeneratorConnection,
    model: string,
    prompt: string,
  ) => Effect.Effect<TextGeneratorObservedResult, TextGeneratorRequestError, HttpClient.HttpClient>;
  readonly listModels: (
    connection: TextGeneratorConnection,
  ) => Effect.Effect<
    ReadonlyArray<TextGeneratorModel>,
    TextGeneratorRequestError,
    HttpClient.HttpClient
  >;
}

const GENERATE_TIMEOUT = "2 minutes";
const LIST_MODELS_TIMEOUT = "25 seconds";
const MAX_MODEL_PAGES = 10;

const ApiErrorBody = Schema.Struct({
  error: Schema.Struct({ message: Schema.String }),
});
const decodeApiErrorBody = Schema.decodeUnknownOption(ApiErrorBody);

const describeStatus = (label: string, status: number, message: string | undefined) => {
  const reason =
    status === 401 || status === 403
      ? "rejected the API key"
      : status === 404
        ? "couldn't find that model or endpoint"
        : status === 429
          ? "is rate-limiting requests"
          : `returned HTTP ${status}`;
  const detail = message?.trim().slice(0, 300);
  return `${label} ${reason}${detail ? `: ${detail}` : "."}`;
};

const endpoint = (connection: TextGeneratorConnection, path: string) =>
  `${connection.baseUrl.replace(/\/+$/, "")}${path}`;

interface ExtractedRawObservedMeta {
  readonly observedModel: string | null;
  readonly providerRequestId: string | null;
  readonly usage: TextGeneratorObservedUsage | null;
}

/** Sends a request and decodes a 2xx JSON body alongside response headers; preserves verifiable raw accounting metadata on decode or HTTP errors. */
const sendJsonWithMeta = Effect.fn("TextGenerator.sendJsonWithMeta")(function* <
  S extends Schema.Top,
>(
  label: string,
  request: HttpClientRequest.HttpClientRequest,
  schema: S,
  extractRawMeta?: (body: unknown, headerRequestId: string | null) => ExtractedRawObservedMeta,
) {
  const http = yield* HttpClient.HttpClient;
  const response: HttpClientResponse.HttpClientResponse = yield* http.execute(request).pipe(
    // A redirect could carry the key to another origin.
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.mapError(
      (cause) =>
        new TextGeneratorRequestError({
          detail: `Couldn't reach ${label}. Check the base URL and your connection.`,
          cause,
        }),
    ),
  );
  const headerRequestId =
    response.headers["x-request-id"] ??
    response.headers["request-id"] ??
    response.headers["openai-request-id"] ??
    null;
  const body = yield* response.json.pipe(Effect.orElseSucceed((): unknown => undefined));
  const rawMeta = extractRawMeta
    ? extractRawMeta(body, headerRequestId)
    : { observedModel: null, providerRequestId: headerRequestId, usage: null };
  if (response.status < 200 || response.status >= 300) {
    const message = decodeApiErrorBody(body).pipe((option) =>
      option._tag === "Some" ? option.value.error.message : undefined,
    );
    return yield* new TextGeneratorRequestError({
      detail: describeStatus(label, response.status, message),
      httpStatus: response.status,
      ...(rawMeta.observedModel ? { observedModel: rawMeta.observedModel } : {}),
      ...(rawMeta.providerRequestId ? { providerRequestId: rawMeta.providerRequestId } : {}),
      ...(rawMeta.usage ? { usage: rawMeta.usage } : {}),
    });
  }
  const decoded = yield* Schema.decodeUnknownEffect(schema)(body).pipe(
    Effect.mapError(
      (cause) =>
        new TextGeneratorRequestError({
          detail: `${label} returned a reply CoByte couldn't read.`,
          cause,
          httpStatus: response.status,
          ...(rawMeta.observedModel ? { observedModel: rawMeta.observedModel } : {}),
          ...(rawMeta.providerRequestId ? { providerRequestId: rawMeta.providerRequestId } : {}),
          ...(rawMeta.usage ? { usage: rawMeta.usage } : {}),
        }),
    ),
  );
  return { data: decoded, headerRequestId };
});

/** Sends a request and decodes a 2xx JSON body; anything else becomes a readable error. */
const sendJson = Effect.fn("TextGenerator.sendJson")(function* <S extends Schema.Top>(
  label: string,
  request: HttpClientRequest.HttpClientRequest,
  schema: S,
) {
  const { data } = yield* sendJsonWithMeta(label, request, schema);
  return data;
});

const withTimeout =
  (label: string, duration: typeof GENERATE_TIMEOUT | typeof LIST_MODELS_TIMEOUT) =>
  <A, R>(effect: Effect.Effect<A, TextGeneratorRequestError, R>) =>
    effect.pipe(
      Effect.timeoutOrElse({
        duration,
        orElse: () =>
          Effect.fail(
            new TextGeneratorRequestError({ detail: `${label} took too long to respond.` }),
          ),
      }),
    );

const sortModels = (models: Iterable<TextGeneratorModel>) =>
  [...models].sort((left, right) => left.id.localeCompare(right.id));

const readModel = (entry: { readonly id: string; readonly name?: string | undefined }) => {
  const id = entry.id.trim();
  return id ? { id, name: entry.name?.trim() || id } : undefined;
};

const nonNegInt = (value: number | null | undefined): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;

const ChatCompletion = Schema.Struct({
  id: Schema.optional(Schema.NullOr(Schema.String)),
  model: Schema.optional(Schema.NullOr(Schema.String)),
  usage: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        prompt_tokens: Schema.optional(Schema.NullOr(Schema.Number)),
        completion_tokens: Schema.optional(Schema.NullOr(Schema.Number)),
        cost: Schema.optional(Schema.NullOr(Schema.Number)),
        prompt_tokens_details: Schema.optional(
          Schema.NullOr(
            Schema.Struct({
              cached_tokens: Schema.optional(Schema.NullOr(Schema.Number)),
            }),
          ),
        ),
        completion_tokens_details: Schema.optional(
          Schema.NullOr(
            Schema.Struct({
              reasoning_tokens: Schema.optional(Schema.NullOr(Schema.Number)),
            }),
          ),
        ),
      }),
    ),
  ),
  choices: Schema.Array(
    Schema.Struct({
      finish_reason: Schema.NullOr(Schema.String),
      message: Schema.Struct({
        content: Schema.NullOr(Schema.String),
        tool_calls: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
      }),
    }),
  ),
});
const OpenAIModelList = Schema.Struct({
  data: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.optional(Schema.String) })),
});

function extractOpenAiObservedUsage(
  usage: (typeof ChatCompletion.Type)["usage"],
): TextGeneratorObservedUsage | null {
  if (!usage) return null;
  const hasAny =
    typeof usage.prompt_tokens === "number" ||
    typeof usage.completion_tokens === "number" ||
    typeof usage.cost === "number";
  if (!hasAny) return null;
  const cached = nonNegInt(usage.prompt_tokens_details?.cached_tokens);
  const grossPrompt = nonNegInt(usage.prompt_tokens);
  const uncachedInputTokens = Math.max(0, grossPrompt - cached);
  const outputTokens = nonNegInt(usage.completion_tokens);
  const reasoningTokens = nonNegInt(usage.completion_tokens_details?.reasoning_tokens);
  const reportedCostUsd =
    typeof usage.cost === "number" && Number.isFinite(usage.cost) && usage.cost >= 0
      ? usage.cost
      : null;
  return {
    uncachedInputTokens,
    cachedInputTokens: cached,
    cacheCreationTokens: 0,
    outputTokens,
    reasoningTokens,
    reportedCostUsd,
  };
}

function extractRawRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readTrimmedString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function readOptionalFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function extractRawOpenAiMeta(
  body: unknown,
  headerRequestId: string | null,
): ExtractedRawObservedMeta {
  const obj = extractRawRecord(body);
  if (!obj) {
    return { observedModel: null, providerRequestId: headerRequestId, usage: null };
  }
  const observedModel = readTrimmedString(obj.model);
  const providerRequestId = readTrimmedString(obj.id) ?? headerRequestId;
  const rawUsage = extractRawRecord(obj.usage);
  if (!rawUsage) {
    return { observedModel, providerRequestId, usage: null };
  }
  const promptDetails = extractRawRecord(rawUsage.prompt_tokens_details);
  const completionDetails = extractRawRecord(rawUsage.completion_tokens_details);
  const usage = extractOpenAiObservedUsage({
    prompt_tokens: readOptionalFiniteNumber(rawUsage.prompt_tokens),
    completion_tokens: readOptionalFiniteNumber(rawUsage.completion_tokens),
    cost: readOptionalFiniteNumber(rawUsage.cost),
    prompt_tokens_details: promptDetails
      ? { cached_tokens: readOptionalFiniteNumber(promptDetails.cached_tokens) }
      : undefined,
    completion_tokens_details: completionDetails
      ? { reasoning_tokens: readOptionalFiniteNumber(completionDetails.reasoning_tokens) }
      : undefined,
  });
  return { observedModel, providerRequestId, usage };
}

function extractRawAnthropicMeta(
  body: unknown,
  headerRequestId: string | null,
): ExtractedRawObservedMeta {
  const obj = extractRawRecord(body);
  if (!obj) {
    return { observedModel: null, providerRequestId: headerRequestId, usage: null };
  }
  const observedModel = readTrimmedString(obj.model);
  const providerRequestId = readTrimmedString(obj.id) ?? headerRequestId;
  const rawUsage = extractRawRecord(obj.usage);
  if (!rawUsage) {
    return { observedModel, providerRequestId, usage: null };
  }
  const usage = extractAnthropicObservedUsage({
    input_tokens: readOptionalFiniteNumber(rawUsage.input_tokens),
    output_tokens: readOptionalFiniteNumber(rawUsage.output_tokens),
    cache_read_input_tokens: readOptionalFiniteNumber(rawUsage.cache_read_input_tokens),
    cache_creation_input_tokens: readOptionalFiniteNumber(rawUsage.cache_creation_input_tokens),
  });
  return { observedModel, providerRequestId, usage };
}

const openAICompatible: TextGeneratorDriver = {
  kind: "openaiCompatible",
  generate: (connection, model, prompt) =>
    openAICompatible.generateObserved(connection, model, prompt).pipe(Effect.map((r) => r.text)),
  generateObserved: (connection, model, prompt) => {
    const { label } = connection;
    let request = HttpClientRequest.post(endpoint(connection, "/chat/completions")).pipe(
      // Single user message, no tools, no conversation history, no retries.
      HttpClientRequest.bodyJsonUnsafe({ model, messages: [{ role: "user", content: prompt }] }),
    );
    if (connection.apiKey) request = HttpClientRequest.bearerToken(request, connection.apiKey);
    return sendJsonWithMeta(label, request, ChatCompletion, extractRawOpenAiMeta).pipe(
      Effect.flatMap(({ data: completion, headerRequestId }) => {
        const choice = completion.choices[0];
        const observedModel =
          typeof completion.model === "string" && completion.model.trim().length > 0
            ? completion.model.trim()
            : null;
        const providerRequestId =
          typeof completion.id === "string" && completion.id.trim().length > 0
            ? completion.id.trim()
            : headerRequestId;
        const usage = extractOpenAiObservedUsage(completion.usage);
        const toolCalls = choice?.message.tool_calls;
        if (Array.isArray(toolCalls) && toolCalls.length > 0) {
          return Effect.fail(
            new TextGeneratorRequestError({
              detail: `${label} attempted a tool call during isolated single-pass inference.`,
              observedModel,
              providerRequestId,
              usage,
            }),
          );
        }
        const text = choice?.message.content?.trim();
        if (choice?.finish_reason === "length") {
          return Effect.fail(
            new TextGeneratorRequestError({
              detail: `${label} reached its output limit.`,
              observedModel,
              providerRequestId,
              usage,
            }),
          );
        }
        return text
          ? Effect.succeed({
              text,
              observedModel,
              providerRequestId,
              usage,
              finishReason: choice?.finish_reason ?? null,
            })
          : Effect.fail(
              new TextGeneratorRequestError({
                detail: `${label} returned no text.`,
                observedModel,
                providerRequestId,
                usage,
              }),
            );
      }),
      withTimeout(label, GENERATE_TIMEOUT),
    );
  },
  listModels: (connection) => {
    const { label } = connection;
    let request = HttpClientRequest.get(endpoint(connection, "/models"));
    if (connection.apiKey) request = HttpClientRequest.bearerToken(request, connection.apiKey);
    return sendJson(label, request, OpenAIModelList).pipe(
      Effect.map((list) => sortModels(list.data.flatMap((entry) => readModel(entry) ?? []))),
      withTimeout(label, LIST_MODELS_TIMEOUT),
    );
  },
};

const ANTHROPIC_VERSION = "2023-06-01";
const AnthropicMessage = Schema.Struct({
  id: Schema.optional(Schema.NullOr(Schema.String)),
  model: Schema.optional(Schema.NullOr(Schema.String)),
  stop_reason: Schema.NullOr(Schema.String),
  usage: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        input_tokens: Schema.optional(Schema.NullOr(Schema.Number)),
        output_tokens: Schema.optional(Schema.NullOr(Schema.Number)),
        cache_read_input_tokens: Schema.optional(Schema.NullOr(Schema.Number)),
        cache_creation_input_tokens: Schema.optional(Schema.NullOr(Schema.Number)),
      }),
    ),
  ),
  content: Schema.Array(
    Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) }),
  ),
});
const AnthropicModelPage = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({ id: Schema.String, display_name: Schema.optional(Schema.String) }),
  ),
  has_more: Schema.optional(Schema.Boolean),
  last_id: Schema.optional(Schema.NullOr(Schema.String)),
});

function extractAnthropicObservedUsage(
  usage: (typeof AnthropicMessage.Type)["usage"],
): TextGeneratorObservedUsage | null {
  if (!usage) return null;
  const hasAny =
    typeof usage.input_tokens === "number" ||
    typeof usage.output_tokens === "number" ||
    typeof usage.cache_read_input_tokens === "number" ||
    typeof usage.cache_creation_input_tokens === "number";
  if (!hasAny) return null;
  return {
    uncachedInputTokens: nonNegInt(usage.input_tokens),
    cachedInputTokens: nonNegInt(usage.cache_read_input_tokens),
    cacheCreationTokens: nonNegInt(usage.cache_creation_input_tokens),
    outputTokens: nonNegInt(usage.output_tokens),
    reasoningTokens: 0,
    reportedCostUsd: null,
  };
}

const anthropicRequest = (request: HttpClientRequest.HttpClientRequest, apiKey: string) =>
  request.pipe(
    HttpClientRequest.setHeader("x-api-key", apiKey),
    HttpClientRequest.setHeader("anthropic-version", ANTHROPIC_VERSION),
  );

const anthropic: TextGeneratorDriver = {
  kind: "anthropic",
  generate: (connection, model, prompt) =>
    anthropic.generateObserved(connection, model, prompt).pipe(Effect.map((r) => r.text)),
  generateObserved: (connection, model, prompt) => {
    const { label } = connection;
    const request = anthropicRequest(
      HttpClientRequest.post(endpoint(connection, "/messages")).pipe(
        HttpClientRequest.bodyJsonUnsafe({
          model,
          max_tokens: 8192,
          messages: [{ role: "user", content: prompt }],
        }),
      ),
      connection.apiKey,
    );
    return sendJsonWithMeta(label, request, AnthropicMessage, extractRawAnthropicMeta).pipe(
      Effect.flatMap(({ data: message, headerRequestId }) => {
        const observedModel =
          typeof message.model === "string" && message.model.trim().length > 0
            ? message.model.trim()
            : null;
        const providerRequestId =
          typeof message.id === "string" && message.id.trim().length > 0
            ? message.id.trim()
            : headerRequestId;
        const usage = extractAnthropicObservedUsage(message.usage);
        if (
          message.stop_reason === "tool_use" ||
          message.content.some((block) => block.type === "tool_use")
        ) {
          return Effect.fail(
            new TextGeneratorRequestError({
              detail: `${label} attempted tool use during isolated single-pass inference.`,
              observedModel,
              providerRequestId,
              usage,
            }),
          );
        }
        if (message.stop_reason === "max_tokens") {
          return Effect.fail(
            new TextGeneratorRequestError({
              detail: `${label} reached its output limit.`,
              observedModel,
              providerRequestId,
              usage,
            }),
          );
        }
        const text = message.content
          .flatMap((block) => (block.type === "text" && block.text ? [block.text] : []))
          .join("")
          .trim();
        return text
          ? Effect.succeed({
              text,
              observedModel,
              providerRequestId,
              usage,
              finishReason: message.stop_reason,
            })
          : Effect.fail(
              new TextGeneratorRequestError({
                detail: `${label} returned no text.`,
                observedModel,
                providerRequestId,
                usage,
              }),
            );
      }),
      withTimeout(label, GENERATE_TIMEOUT),
    );
  },
  listModels: Effect.fn("TextGenerator.anthropic.listModels")(
    function* (connection) {
      const { label } = connection;
      const models = new Map<string, TextGeneratorModel>();
      let after: string | undefined;
      for (let page = 0; page < MAX_MODEL_PAGES; page++) {
        let request = HttpClientRequest.get(endpoint(connection, "/models")).pipe(
          HttpClientRequest.setUrlParam("limit", "1000"),
        );
        if (after) request = HttpClientRequest.setUrlParam(request, "after_id", after);
        const result = yield* sendJson(
          label,
          anthropicRequest(request, connection.apiKey),
          AnthropicModelPage,
        );
        for (const entry of result.data) {
          const model = readModel({ id: entry.id, name: entry.display_name });
          if (model) models.set(model.id, model);
        }
        if (!result.has_more || !result.last_id || result.last_id === after) break;
        after = result.last_id;
      }
      return sortModels(models.values());
    },
    (effect, connection) => effect.pipe(withTimeout(connection.label, LIST_MODELS_TIMEOUT)),
  ),
};

export const TEXT_GENERATOR_DRIVERS: Readonly<Record<TextGeneratorKind, TextGeneratorDriver>> = {
  openaiCompatible: openAICompatible,
  anthropic,
};
