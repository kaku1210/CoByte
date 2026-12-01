import { applyStandaloneIdentityConfig } from "./standaloneIdentityConfig.ts";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import {
  hostedAppUrlConfig,
  makeCloudCliOAuthConfig,
  makeRelayUrlConfig,
  resolveRelayClientTracingConfig,
} from "./publicConfig.ts";

const provideEnv = (env: Readonly<Record<string, string>>) =>
  Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })));

it.effect("rejects an insecure runtime relay URL override", () =>
  makeRelayUrlConfig("https://embedded.example.test").pipe(
    provideEnv({ COBYTE_RELAY_URL: "http://runtime.example.test" }),
    Effect.flip,
  ),
);

it.effect("rejects malformed or insecure hosted app URLs", () =>
  Effect.gen(function* () {
    for (const value of [
      "app.cobyte.didyou.eat",
      "http://app.cobyte.didyou.eat",
      "https://app.cobyte.didyou.eat/nested",
      "https://app.cobyte.didyou.eat?alias=true",
    ]) {
      const result = yield* hostedAppUrlConfig.pipe(
        provideEnv({ COBYTE_HOSTED_APP_URL: value }),
        Effect.result,
      );
      assert.isTrue(Result.isFailure(result), value);
    }
  }),
);

it.effect(
  "uses existing standalone CLI identity settings with explicit overrides taking precedence",
  () =>
    Effect.gen(function* () {
      const env: Record<string, string> = {
        COBYTE_CLERK_PUBLISHABLE_KEY: "pk_test_" + btoa("identity.example.test$"),
        COBYTE_CLERK_CLI_OAUTH_CLIENT_ID: "previous-client",
        COBYTE_IDENTITY_CLI_OAUTH_CLIENT_ID: "current-client",
      };
      applyStandaloneIdentityConfig(env);
      const result = yield* makeCloudCliOAuthConfig().pipe(provideEnv(env));
      assert.equal(result.tokenEndpoint, "https://identity.example.test/oauth/token");
      assert.equal(result.clientId, "current-client");
    }),
);

it.effect("derives direct Clerk OAuth endpoints from statically injected public config", () =>
  Effect.gen(function* () {
    const config = yield* makeCloudCliOAuthConfig({
      identityPublishableKeyFallback: "pk_test_Y2xlcmsuZXhhbXBsZS50ZXN0JA==",
      identityCliOAuthClientIdFallback: "oauth_client_embedded",
    }).pipe(provideEnv({}));

    assert.deepEqual(config, {
      tokenEndpoint: "https://clerk.example.test/oauth/token",
      deviceAuthorizationEndpoint: "https://clerk.example.test/oauth/device_authorization",
      clientId: "oauth_client_embedded",
      loopbackPort: 34338,
      redirectUri: "http://127.0.0.1:34338/callback",
      scopes: ["openid", "profile", "email", "offline_access"],
    });
  }),
);

it("product opt-out disables relay tracing with either built-in or runtime credentials", () => {
  const fallback = {
    tracesUrl: "https://embedded.example.test/v1/traces",
    tracesDataset: "embedded-dataset",
    tracesToken: "embedded-token",
  };
  const env = {
    COBYTE_TELEMETRY_ENABLED: "false",
    COBYTE_OTEL_SDK_DISABLED: "false",
  };

  assert.equal(resolveRelayClientTracingConfig(env, fallback), null);
  assert.equal(
    resolveRelayClientTracingConfig(
      {
        ...env,
        COBYTE_RELAY_CLIENT_OTLP_TRACES_URL: "https://runtime.example.test/v1/traces",
        COBYTE_RELAY_CLIENT_OTLP_TRACES_DATASET: "runtime-dataset",
        COBYTE_RELAY_CLIENT_OTLP_TRACES_TOKEN: "runtime-token",
      },
      fallback,
    ),
    null,
  );
});
