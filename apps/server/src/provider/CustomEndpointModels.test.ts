import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ClaudeSettings, CodexSettings } from "@cobyte/contracts";
import { createModelCapabilities } from "@cobyte/shared/model";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";

import { checkClaudeProviderStatus } from "./ClaudeProvider.ts";
import { checkCodexProviderStatus } from "./CodexProvider.ts";
import {
  fetchCustomEndpointModels,
  parseCustomModelsResponse,
  resolveCustomModelsEndpointUrl,
} from "./CustomEndpointModels.ts";

const decodeClaudeSettings = Schema.decodeEffect(ClaudeSettings);
const decodeCodexSettings = Schema.decodeEffect(CodexSettings);

function makeFakeClaudeVersionSpawner(versionOutput = "2.1.100 (Claude Code)\n") {
  return ChildProcessSpawner.make(() =>
    Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(901_000_001),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.make(new TextEncoder().encode(versionOutput)),
        stderr: Stream.empty,
        all: Stream.make(new TextEncoder().encode(versionOutput)),
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    ),
  );
}

const refuseHttpRequests = HttpClient.make(() =>
  Effect.die("must not call /v1/models for official endpoints"),
);

it("normalizes custom endpoint URLs and skips official hosts", () => {
  assert.equal(
    resolveCustomModelsEndpointUrl("https://api.didyou.eat", ["api.anthropic.com"]),
    "https://api.didyou.eat/v1/models",
  );
  assert.equal(
    resolveCustomModelsEndpointUrl("https://api.didyou.eat/", ["api.anthropic.com"]),
    "https://api.didyou.eat/v1/models",
  );
  assert.equal(
    resolveCustomModelsEndpointUrl("https://api.didyou.eat/v1", ["api.anthropic.com"]),
    "https://api.didyou.eat/v1/models",
  );
  assert.equal(
    resolveCustomModelsEndpointUrl("https://api.didyou.eat/v1/", ["api.anthropic.com"]),
    "https://api.didyou.eat/v1/models",
  );
  assert.equal(
    resolveCustomModelsEndpointUrl("https://api.didyou.eat/v1/models", ["api.anthropic.com"]),
    "https://api.didyou.eat/v1/models",
  );
  assert.equal(
    resolveCustomModelsEndpointUrl("https://proxy.example/anthropic", ["api.anthropic.com"]),
    "https://proxy.example/anthropic/v1/models",
  );
  assert.equal(
    resolveCustomModelsEndpointUrl("https://api.anthropic.com", ["api.anthropic.com"]),
    undefined,
  );
  assert.equal(
    resolveCustomModelsEndpointUrl("https://API.OPENAI.COM/v1", ["api.openai.com", "chatgpt.com"]),
    undefined,
  );
  assert.equal(
    resolveCustomModelsEndpointUrl("ftp://api.didyou.eat", ["api.anthropic.com"]),
    undefined,
  );
  assert.equal(resolveCustomModelsEndpointUrl("not a url", ["api.anthropic.com"]), undefined);
});

it("parses OpenAI, Anthropic, catalog, and array /v1/models payloads tolerantly", () => {
  assert.deepEqual(
    parseCustomModelsResponse({
      object: "list",
      data: [
        { id: "claude-sonnet-4-6", display_name: "Claude Sonnet 4.6" },
        { id: "colab-35b" },
        { id: "colab-35b" },
        { id: "default" },
        { id: "   " },
        { id: "colab-flash-next", name: "colab-flash-next" },
      ],
    }),
    [
      { slug: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
      { slug: "colab-35b" },
      { slug: "colab-flash-next" },
    ],
  );

  assert.deepEqual(
    parseCustomModelsResponse({
      models: [{ slug: "custom-a", displayName: "Custom A" }],
    }),
    [{ slug: "custom-a", name: "Custom A" }],
  );

  assert.deepEqual(parseCustomModelsResponse([{ id: "bare-1" }]), [{ slug: "bare-1" }]);
  assert.equal(parseCustomModelsResponse({ data: [] }), undefined);
  assert.equal(parseCustomModelsResponse("invalid"), undefined);
});

it.effect("sends protocol-appropriate auth headers and falls back cleanly on errors", () =>
  Effect.gen(function* () {
    const captured: Array<{
      readonly url: string;
      readonly authorization: string | undefined;
      readonly apiKey: string | undefined;
      readonly anthropicVersion: string | undefined;
    }> = [];
    const client = HttpClient.make((request) => {
      captured.push({
        url: request.url,
        authorization: request.headers.authorization,
        apiKey: request.headers["x-api-key"],
        anthropicVersion: request.headers["anthropic-version"],
      });
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json({ object: "list", data: [{ id: "colab-35b" }] }),
        ),
      );
    });

    const anthropicModels = yield* fetchCustomEndpointModels({
      baseUrl: "https://api.didyou.eat",
      excludedHosts: ["api.anthropic.com"],
      authToken: "sk-relay-secret",
      protocol: "anthropic",
    }).pipe(Effect.provideService(HttpClient.HttpClient, client));
    assert.deepEqual(anthropicModels, [{ slug: "colab-35b" }]);

    const openaiModels = yield* fetchCustomEndpointModels({
      baseUrl: "https://relay.example/v1",
      excludedHosts: ["api.openai.com"],
      authToken: "sk-openai-relay",
      protocol: "openai",
    }).pipe(Effect.provideService(HttpClient.HttpClient, client));
    assert.deepEqual(openaiModels, [{ slug: "colab-35b" }]);

    assert.deepEqual(captured, [
      {
        url: "https://api.didyou.eat/v1/models",
        authorization: "Bearer sk-relay-secret",
        apiKey: "sk-relay-secret",
        anthropicVersion: "2023-06-01",
      },
      {
        url: "https://relay.example/v1/models",
        authorization: "Bearer sk-openai-relay",
        apiKey: undefined,
        anthropicVersion: undefined,
      },
    ]);

    const failingClient = HttpClient.make((request) =>
      Effect.fail(
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({
            request,
            cause: new Error("connection refused"),
          }),
        }),
      ),
    );
    const failed = yield* fetchCustomEndpointModels({
      baseUrl: "https://api.didyou.eat",
      excludedHosts: ["api.anthropic.com"],
      protocol: "anthropic",
    }).pipe(Effect.provideService(HttpClient.HttpClient, failingClient));
    assert.equal(failed, undefined);
  }),
);

it.effect(
  "replaces built-in Claude models with /v1/models for custom endpoints while inheriting capabilities and preserving customModels",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const configDir = yield* fileSystem.makeTempDirectoryScoped();
      const http = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({
              object: "list",
              data: [
                { id: "claude-sonnet-4-6" },
                { id: "claude-fable-5-2" },
                { id: "colab-35b" },
                { id: "colab-flash-next" },
              ],
            }),
          ),
        ),
      );
      const settings = yield* decodeClaudeSettings({
        binaryPath: "claude",
        customModels: [
          { slug: "colab-35b", name: "Colab 35B Custom" },
          { slug: "manual-only-model", name: "Manual Only" },
        ],
      });

      const provider = yield* checkClaudeProviderStatus(
        settings,
        () =>
          Effect.succeed({
            email: undefined,
            subscriptionType: undefined,
            tokenSource: "apiKey",
            apiKeySource: undefined,
            apiProvider: undefined,
            slashCommands: [],
          }),
        {
          CLAUDE_CONFIG_DIR: configDir,
          ANTHROPIC_BASE_URL: "https://api.didyou.eat",
          ANTHROPIC_AUTH_TOKEN: "relay-token",
        },
      ).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          makeFakeClaudeVersionSpawner(),
        ),
        Effect.provideService(HttpClient.HttpClient, http),
      );

      assert.equal(provider.status, "ready");
      assert.deepEqual(
        provider.models.map((model) => model.slug),
        [
          "claude-sonnet-4-6",
          "claude-fable-5-2",
          "colab-35b",
          "colab-flash-next",
          "manual-only-model",
        ],
      );
      const sonnet = provider.models.find((model) => model.slug === "claude-sonnet-4-6");
      assert.isDefined(sonnet);
      assert.isTrue((sonnet.capabilities?.optionDescriptors?.length ?? 0) > 0);
      assert.equal(sonnet.isCustom, false);

      const colab = provider.models.find((model) => model.slug === "colab-35b");
      assert.equal(colab?.name, "Colab 35B Custom");
      assert.equal(colab?.isCustom, false);

      const manual = provider.models.find((model) => model.slug === "manual-only-model");
      assert.equal(manual?.isCustom, true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "falls back to built-in Claude catalog on /v1/models 404 and skips discovery for official api.anthropic.com",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const configDir = yield* fileSystem.makeTempDirectoryScoped();
      const notFoundHttp = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(request, new Response("not found", { status: 404 })),
        ),
      );
      const settings = yield* decodeClaudeSettings({
        binaryPath: "claude",
        customModels: [{ slug: "manual-keep", name: "Manual Keep" }],
      });

      const fallbackProvider = yield* checkClaudeProviderStatus(
        settings,
        () =>
          Effect.succeed({
            email: undefined,
            subscriptionType: undefined,
            tokenSource: "apiKey",
            apiKeySource: undefined,
            apiProvider: undefined,
            slashCommands: [],
          }),
        {
          CLAUDE_CONFIG_DIR: configDir,
          ANTHROPIC_BASE_URL: "https://api.didyou.eat",
        },
      ).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          makeFakeClaudeVersionSpawner(),
        ),
        Effect.provideService(HttpClient.HttpClient, notFoundHttp),
      );

      assert.isTrue(fallbackProvider.models.some((model) => model.slug === "claude-sonnet-4-6"));
      assert.isTrue(fallbackProvider.models.some((model) => model.slug === "manual-keep"));

      const officialProvider = yield* checkClaudeProviderStatus(
        settings,
        () =>
          Effect.succeed({
            email: undefined,
            subscriptionType: "pro",
            tokenSource: "oauth",
            apiKeySource: undefined,
            apiProvider: undefined,
            slashCommands: [],
          }),
        {
          CLAUDE_CONFIG_DIR: configDir,
          ANTHROPIC_BASE_URL: "https://api.anthropic.com",
        },
      ).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          makeFakeClaudeVersionSpawner(),
        ),
        Effect.provideService(HttpClient.HttpClient, refuseHttpRequests),
      );

      assert.isTrue(officialProvider.models.some((model) => model.slug === "claude-sonnet-4-6"));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "discovers /v1/models for custom Codex endpoints, inherits matching capabilities, and falls back cleanly",
  () =>
    Effect.gen(function* () {
      const knownCapabilities = createModelCapabilities({
        optionDescriptors: [
          {
            type: "select",
            id: "reasoningEffort",
            label: "Reasoning",
            options: [
              { id: "medium", label: "Medium", isDefault: true },
              { id: "high", label: "High" },
            ],
          },
        ],
      });
      const baseSnapshot = {
        version: "0.118.0",
        account: { account: { type: "apiKey" as const }, requiresOpenaiAuth: false },
        models: [
          {
            slug: "gpt-5.4",
            name: "GPT-5.4",
            isCustom: false,
            capabilities: knownCapabilities,
          },
          {
            slug: "gpt-5.4-mini",
            name: "GPT-5.4 Mini",
            isCustom: false,
            capabilities: knownCapabilities,
          },
        ],
        skills: [],
        nativeUsage: false,
        endpoint: "https://relay.example",
        endpointBaseUrl: "https://relay.example/v1",
      };
      const settings = yield* decodeCodexSettings({
        binaryPath: "codex",
        customModels: [{ slug: "codex-manual", name: "Codex Manual" }],
      });

      const relayHttp = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({
              object: "list",
              data: [{ id: "gpt-5.4" }, { id: "colab-35b" }],
            }),
          ),
        ),
      );

      const discovered = yield* checkCodexProviderStatus(
        settings,
        () => Effect.succeed(baseSnapshot),
        { OPENAI_API_KEY: "relay-key" },
      ).pipe(Effect.provideService(HttpClient.HttpClient, relayHttp));

      assert.equal(discovered.status, "ready");
      assert.deepEqual(
        discovered.models.map((model) => model.slug),
        ["gpt-5.4", "colab-35b", "codex-manual"],
      );
      assert.deepEqual(
        discovered.models.find((model) => model.slug === "gpt-5.4")?.capabilities,
        knownCapabilities,
      );
      assert.equal(discovered.models.find((model) => model.slug === "colab-35b")?.isCustom, false);

      const notFoundHttp = HttpClient.make((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 404 }))),
      );
      const fallback = yield* checkCodexProviderStatus(
        settings,
        () => Effect.succeed(baseSnapshot),
        { OPENAI_API_KEY: "relay-key" },
      ).pipe(Effect.provideService(HttpClient.HttpClient, notFoundHttp));

      assert.deepEqual(
        fallback.models.map((model) => model.slug),
        ["gpt-5.4", "gpt-5.4-mini", "codex-manual"],
      );

      const official = yield* checkCodexProviderStatus(
        settings,
        () =>
          Effect.succeed({
            ...baseSnapshot,
            endpoint: undefined,
            endpointBaseUrl: undefined,
          }),
        { OPENAI_BASE_URL: "https://api.openai.com/v1" },
      ).pipe(Effect.provideService(HttpClient.HttpClient, refuseHttpRequests));

      assert.deepEqual(
        official.models.map((model) => model.slug),
        ["gpt-5.4", "gpt-5.4-mini", "codex-manual"],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);
