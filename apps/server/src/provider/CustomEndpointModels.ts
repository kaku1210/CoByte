import type { ModelCapabilities, ServerProviderModel } from "@cobyte/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { HttpClient, HttpClientRequest } from "effect/http";

export interface CustomEndpointDiscoveredModel {
  readonly slug: string;
  readonly name?: string | undefined;
}

const CUSTOM_ENDPOINT_MODELS_TIMEOUT = Duration.seconds(6);
const MAX_DISCOVERED_MODELS = 500;

/**
 * Resolves a custom API endpoint base URL into its `/v1/models` discovery URL,
 * returning `undefined` for missing, non-HTTP(S), or official first-party endpoints.
 */
export function resolveCustomModelsEndpointUrl(
  baseUrl: string | undefined,
  excludedHosts: ReadonlyArray<string>,
): string | undefined {
  const trimmed = baseUrl?.trim();
  if (!trimmed) return undefined;
  const parsed = URL.parse(trimmed);
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
    return undefined;
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!hostname) return undefined;
  if (excludedHosts.some((excluded) => excluded.toLowerCase() === hostname)) {
    return undefined;
  }

  const normalizedPath = parsed.pathname.replace(/\/+$/u, "");
  if (normalizedPath.endsWith("/models")) {
    parsed.pathname = normalizedPath;
  } else if (normalizedPath.endsWith("/v1")) {
    parsed.pathname = `${normalizedPath}/models`;
  } else {
    parsed.pathname = `${normalizedPath}/v1/models`;
  }
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

function readTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Tolerantly parses OpenAI (`{ data: [...] }`), Anthropic (`{ data: [...] }`),
 * catalog (`{ models: [...] }`), or bare-array `/v1/models` responses.
 */
export function parseCustomModelsResponse(
  raw: unknown,
): ReadonlyArray<CustomEndpointDiscoveredModel> | undefined {
  let items: ReadonlyArray<unknown> | undefined;
  if (Array.isArray(raw)) {
    items = raw;
  } else if (raw !== null && typeof raw === "object") {
    const record = raw as Record<string, unknown>;
    if (Array.isArray(record.data)) {
      items = record.data;
    } else if (Array.isArray(record.models)) {
      items = record.models;
    }
  }
  if (!items || items.length === 0) return undefined;

  const seen = new Set<string>();
  const models: Array<CustomEndpointDiscoveredModel> = [];
  for (const item of items) {
    if (models.length >= MAX_DISCOVERED_MODELS) break;
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const slug = readTrimmedString(record.id) ?? readTrimmedString(record.slug);
    if (!slug || slug.toLowerCase() === "default" || seen.has(slug)) continue;
    seen.add(slug);
    const displayName =
      readTrimmedString(record.display_name) ??
      readTrimmedString(record.displayName) ??
      readTrimmedString(record.name);
    models.push(displayName && displayName !== slug ? { slug, name: displayName } : { slug });
  }
  return models.length > 0 ? models : undefined;
}

/**
 * Fetches `/v1/models` from a user-configured custom API endpoint.
 * Returns `undefined` on any failure, timeout, or empty payload so callers fall back safely.
 */
export const fetchCustomEndpointModels = Effect.fn("CustomEndpointModels.fetch")(function* (input: {
  readonly baseUrl: string | undefined;
  readonly excludedHosts: ReadonlyArray<string>;
  readonly authToken?: string | undefined;
  readonly protocol: "anthropic" | "openai";
  readonly timeout?: Duration.Input | undefined;
}): Effect.fn.Return<ReadonlyArray<CustomEndpointDiscoveredModel> | undefined> {
  const url = resolveCustomModelsEndpointUrl(input.baseUrl, input.excludedHosts);
  if (!url) return undefined;
  const httpOption = yield* Effect.serviceOption(HttpClient.HttpClient);
  if (Option.isNone(httpOption)) return undefined;

  let request = HttpClientRequest.get(url).pipe(
    HttpClientRequest.setHeader("Accept", "application/json"),
  );
  const token = input.authToken?.trim();
  if (token) {
    request = request.pipe(HttpClientRequest.bearerToken(token));
    if (input.protocol === "anthropic") {
      request = request.pipe(
        HttpClientRequest.setHeader("x-api-key", token),
        HttpClientRequest.setHeader("anthropic-version", "2023-06-01"),
      );
    }
  } else if (input.protocol === "anthropic") {
    request = request.pipe(HttpClientRequest.setHeader("anthropic-version", "2023-06-01"));
  }

  return yield* httpOption.value.execute(request).pipe(
    Effect.flatMap((response) =>
      response.status === 200
        ? response.json.pipe(Effect.map(parseCustomModelsResponse))
        : Effect.logDebug("Custom API endpoint /v1/models returned non-200 status.", {
            url,
            status: response.status,
          }).pipe(Effect.as(undefined)),
    ),
    Effect.timeout(input.timeout ?? CUSTOM_ENDPOINT_MODELS_TIMEOUT),
    Effect.catchCause(() =>
      Effect.logDebug("Custom API endpoint /v1/models discovery unavailable; using fallback.", {
        url,
      }).pipe(Effect.as(undefined)),
    ),
  );
});

/**
 * Maps discovered `/v1/models` entries into `ServerProviderModel` records, inheriting capabilities
 * (such as reasoning effort levels) from any matching built-in catalog model.
 */
export function mergeDiscoveredCustomEndpointModels(input: {
  readonly discovered: ReadonlyArray<CustomEndpointDiscoveredModel>;
  readonly matchKnownModel: (slug: string) => ServerProviderModel | undefined;
  readonly defaultCapabilities: ModelCapabilities | null;
}): ReadonlyArray<ServerProviderModel> {
  return input.discovered.map((entry): ServerProviderModel => {
    const known = input.matchKnownModel(entry.slug);
    if (known) {
      return {
        ...known,
        slug: entry.slug,
        name: entry.name ?? known.name,
        isCustom: false,
      };
    }
    return {
      slug: entry.slug,
      name: entry.name ?? entry.slug,
      isCustom: false,
      capabilities: input.defaultCapabilities,
    };
  });
}
