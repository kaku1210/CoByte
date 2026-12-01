import * as Schema from "effect/Schema";

const IdentityPublishableKeyPrefix = Schema.Literals(["pk_test", "pk_live", "unknown"]);

export class IdentityPublishableKeyDecodeError extends Schema.TaggedError<IdentityPublishableKeyDecodeError>()(
  "IdentityPublishableKeyDecodeError",
  {
    keyPrefix: IdentityPublishableKeyPrefix,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to decode identity publishable key (${this.keyPrefix}).`;
  }
}

export class IdentityPublishableKeyFrontendApiError extends Schema.TaggedError<IdentityPublishableKeyFrontendApiError>()(
  "IdentityPublishableKeyFrontendApiError",
  {
    keyPrefix: IdentityPublishableKeyPrefix,
    frontendApi: Schema.String,
    reason: Schema.Literals(["empty", "contains-path", "invalid-url"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Invalid identity frontend API decoded from publishable key (${this.keyPrefix}; ${this.reason}).`;
  }
}

function parseIdentityFrontendApi(publishableKey: string): {
  readonly hostname: string;
  readonly url: string;
} {
  const keyPrefix = publishableKey.startsWith("pk_test_")
    ? "pk_test"
    : publishableKey.startsWith("pk_live_")
      ? "pk_live"
      : "unknown";
  const encodedFrontendApi = publishableKey.split("_").slice(2).join("_");
  let frontendApi: string;
  try {
    frontendApi = globalThis.atob(encodedFrontendApi).replace(/\$$/u, "");
  } catch (cause) {
    throw new IdentityPublishableKeyDecodeError({ keyPrefix, cause });
  }

  if (frontendApi.length === 0) {
    throw new IdentityPublishableKeyFrontendApiError({
      keyPrefix,
      frontendApi,
      reason: "empty",
    });
  }
  if (frontendApi.includes("/")) {
    throw new IdentityPublishableKeyFrontendApiError({
      keyPrefix,
      frontendApi,
      reason: "contains-path",
    });
  }

  const url = `https://${frontendApi}`;
  try {
    return { hostname: new URL(url).hostname, url };
  } catch (cause) {
    throw new IdentityPublishableKeyFrontendApiError({
      keyPrefix,
      frontendApi,
      reason: "invalid-url",
      cause,
    });
  }
}

export function identityFrontendApiUrlFromPublishableKey(publishableKey: string): string {
  return parseIdentityFrontendApi(publishableKey).url;
}

export function identityFrontendApiHostnameFromPublishableKey(publishableKey: string): string {
  return parseIdentityFrontendApi(publishableKey).hostname;
}

export function relayIdentityTokenOptions(template: string) {
  return {
    template,
    skipCache: true,
  } as const;
}
