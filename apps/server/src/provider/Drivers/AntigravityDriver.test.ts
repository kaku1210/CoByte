// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
  type AntigravitySettings,
} from "@cobyte/contracts";
import * as HostProcess from "@cobyte/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { HttpClient } from "effect/http";

import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as AntigravityInstallation from "../AntigravityInstallation.ts";
import {
  ANTIGRAVITY_AUTH_STDOUT_PREFIX,
  ANTIGRAVITY_STANDBY_MCP_CONFIG_FILENAME,
  canRebindAntigravityThreadEnvironment,
  resolveAntigravityInstanceDirectories,
} from "../antigravityAuthSupport.ts";
import { makeTurnInput } from "../../orchestration-v2/Adapters/AcpAdapterV2.testkit.ts";
import * as ProviderEventLoggers from "@cobyte/provider-core/server/ProviderEventLoggers";
import * as McpProviderSessions from "@cobyte/provider-core/server/McpProviderSessions";
import * as ModelManifest from "../ModelManifest.ts";
import * as IdAllocator from "@cobyte/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@cobyte/provider-core/server/ProviderAdapter";
import { knownProviderFailureMessage } from "@cobyte/provider-core/server/failure";
import { resolveProviderCompatibility } from "../providerCompatibility.ts";
import { AntigravityDriver } from "./AntigravityDriver.ts";
import * as ProviderHostLive from "../ProviderHostLive.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";

const hostPlatform = HostProcess.Platform.defaultValue();
const windowsHost = hostPlatform === "win32";
const decodeRequest = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      method: Schema.optional(Schema.String),
      params: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    }),
  ),
);
const blockedCredentialKeys = new Set([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_GENAI_USE_VERTEXAI",
]);

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

const makeHarness = Effect.fn("makeAntigravityDriverHarness")(function* (
  options: {
    readonly config?: Partial<AntigravitySettings>;
    readonly enabled?: boolean;
    /** Extra instance variables, such as ones a parent T3 turn already exported. */
    readonly environment?: ReadonlyArray<{ readonly name: string; readonly value: string }>;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const nodePath = yield* HostProcess.ExecutablePath;
  const baseEnv = yield* HostProcess.Environment;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-antigravity-driver-" });
  const instanceId = ProviderInstanceId.make(path.basename(root));
  const mockAgentPath = yield* path.fromFileUrl(
    new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
  );
  const requestLog = path.join(root, "requests.jsonl");
  const directories = yield* resolveAntigravityInstanceDirectories(config.stateDir, instanceId);
  const profileDirectory = directories.profile;
  const instancePath = `${path.join(root, "instance-bin")}:${baseEnv.PATH ?? ""}`;

  const agentExecutables = new Set<string>();
  const makeExecutable = Effect.fn("AntigravityDriverTest.makeExecutable")(function* (
    name: string,
    options: {
      readonly loginRequired?: boolean;
      /** `data` of the agent's "Internal error" response to `session/new`. */
      readonly newSessionErrorData?: unknown;
      readonly initialMode?: string;
      readonly agentVersion?: string;
    } = {},
  ) {
    const directory = path.join(root, name);
    const executablePath = path.join(directory, "agy");
    yield* fs.makeDirectory(directory, { recursive: true });
    const authorizationUrl =
      "https://accounts.google.com/o/oauth2/v2/auth?response_type=code&redirect_uri=http%3A%2F%2F127.0.0.1%3A51234%2F&state=fixture-state";
    yield* fs.writeFileString(
      executablePath,
      [
        "#!/bin/sh",
        ...(options.loginRequired
          ? [`printf '%s\\n' ${shellQuote(ANTIGRAVITY_AUTH_STDOUT_PREFIX + authorizationUrl)}`]
          : []),
        ...(options.newSessionErrorData === undefined
          ? []
          : [
              `export COBYTE_ACP_NEW_SESSION_ERROR_DATA=${shellQuote(JSON.stringify(options.newSessionErrorData))}`,
            ]),
        ...(options.initialMode === undefined
          ? []
          : [`export COBYTE_ACP_INITIAL_MODE=${shellQuote(options.initialMode)}`]),
        `export COBYTE_ACP_AGENT_VERSION=${shellQuote(options.agentVersion ?? "1.5.12")}`,
        `exec ${shellQuote(nodePath)} ${shellQuote(mockAgentPath)} "$@"`,
        "",
      ].join("\n"),
    );
    yield* fs.chmod(executablePath, 0o755);
    agentExecutables.add(executablePath);
    return {
      executablePath,
      source: "managed",
      version: name,
      managedVersionDirectory: directory,
    } satisfies AntigravityInstallation.AntigravityExecutable;
  });

  const first = yield* makeExecutable("runtime 'one");
  const second = yield* makeExecutable("runtime two");
  const signedOut = yield* makeExecutable("runtime signed-out", { loginRequired: true });
  const controls: {
    selected: AntigravityInstallation.AntigravityExecutable;
    failResolution: boolean;
    beforeAcquire: Effect.Effect<void>;
  } = { selected: first, failResolution: false, beforeAcquire: Effect.void };
  const acquisitions: Array<{ binaryPath: string | undefined; path: string | undefined }> = [];
  const releases: Array<string | null> = [];
  const launches: Array<{
    command: string;
    args: ReadonlyArray<string>;
    cwd: string | undefined;
    extendEnv: boolean | undefined;
    environment: Record<string, string | undefined>;
    profileDirectory: string | undefined;
    forceFileStorage: string | undefined;
    credentialKeys: ReadonlyArray<string>;
    geminiApiKey: string | undefined;
    tempDirectory: string | undefined;
    handle: ChildProcessSpawner.ChildProcessHandle;
  }> = [];

  const layerInstallation = Layer.mock(AntigravityInstallation.AntigravityInstallation)({
    managedDirectory: root,
    compatibility: (version) =>
      Effect.succeed(
        resolveProviderCompatibility(
          ModelManifest.BUNDLED_MODEL_MANIFEST.compatibility,
          ProviderDriverKind.make("antigravity"),
          version,
        ),
      ),
    resolve: () =>
      Effect.gen(function* () {
        if (controls.failResolution) {
          return yield* new AntigravityInstallation.AntigravityInstallationError({
            operation: "resolve",
            detail: "Fixture resolution failed.",
          });
        }
        return controls.selected;
      }),
    acquire: (binaryPath, environment) =>
      Effect.gen(function* () {
        acquisitions.push({ binaryPath, path: environment?.PATH });
        yield* controls.beforeAcquire;
        if (controls.failResolution) {
          return yield* new AntigravityInstallation.AntigravityInstallationError({
            operation: "resolve",
            detail: "Fixture resolution failed.",
          });
        }
        const selected = controls.selected;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            releases.push(selected.version);
          }),
        );
        return selected;
      }),
  });
  const observedSpawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (command._tag !== "StandardCommand")
        return yield* Effect.die("Unexpected process pipeline.");
      const handle = yield* spawner.spawn(command);
      const environment = command.options.env ?? {};
      const env = (name: string) => {
        const value = environment[name];
        return Redacted.isRedacted(value) ? Redacted.value(value) : value;
      };
      launches.push({
        command: command.command,
        args: command.args.map(String),
        cwd: command.options.cwd,
        extendEnv: command.options.extendEnv,
        environment: Object.fromEntries(Object.keys(environment).map((name) => [name, env(name)])),
        profileDirectory: env("GEMINI_HOME"),
        forceFileStorage: env("AGY_ACP_FORCE_FILE_STORAGE"),
        credentialKeys: Object.keys(environment).filter((key) =>
          blockedCredentialKeys.has(key.toUpperCase()),
        ),
        geminiApiKey: env("GEMINI_API_KEY"),
        tempDirectory: agentExecutables.has(command.command) ? env("TMPDIR") : undefined,
        handle,
      });
      return handle;
    }),
  );
  const instance = yield* AntigravityDriver.create({
    instanceId,
    displayName: "Google test account",
    enabled: options.enabled ?? true,
    config: { ...AntigravityDriver.defaultConfig(), ...options.config },
    environment: [
      { name: "PATH", value: instancePath },
      { name: "COBYTE_ACP_ANTIGRAVITY", value: "1" },
      { name: "COBYTE_ACP_REQUEST_LOG_PATH", value: requestLog },
      { name: "GEMINI_API_KEY", value: "must-not-be-used" },
      { name: "google_api_key", value: "must-not-be-used" },
      { name: "GOOGLE_APPLICATION_CREDENTIALS", value: "/must-not-be-used.json" },
      { name: "GOOGLE_GENAI_USE_VERTEXAI", value: "true" },
      { name: "GEMINI_HOME", value: "/must-not-be-used" },
      { name: "BROWSER", value: "must-not-run" },
      ...(options.environment ?? []),
    ].map((variable) => ({ ...variable, sensitive: false })),
  }).pipe(
    Effect.provide(layerInstallation),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, observedSpawner),
  );
  const refresh = instance.refreshModels;
  if (!refresh) return yield* Effect.die("Antigravity does not expose model refresh.");
  const readRequests = Effect.gen(function* () {
    if (!(yield* fs.exists(requestLog))) return [];
    const text = yield* fs.readFileString(requestLog);
    return yield* Effect.forEach(text.split(/\r?\n/u).filter(Boolean), (line) =>
      decodeRequest(line),
    );
  });
  const assertClosed = Effect.gen(function* () {
    for (const launch of launches) {
      yield* launch.handle.exitCode.pipe(Effect.ignore);
      expect(yield* launch.handle.isRunning).toBe(false);
      if (launch.cwd) expect(yield* fs.exists(launch.cwd)).toBe(false);
      if (launch.tempDirectory) expect(yield* fs.exists(launch.tempDirectory)).toBe(false);
    }
  });
  return {
    instance,
    refresh,
    makeExecutable,
    fs,
    path,
    profileDirectory,
    directories,
    instancePath,
    first,
    second,
    signedOut,
    controls,
    acquisitions,
    releases,
    launches,
    readRequests,
    assertClosed,
  };
});

const layerDeps = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-antigravity-driver-config-",
}).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.provideMerge(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("Unexpected quota request")),
    ),
  ),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(
    Layer.mock(BackgroundPolicy.BackgroundPolicy)({
      shouldRunScopeWork: () => Effect.succeed(false),
    }),
  ),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
  Layer.provideMerge(ModelManifest.layerTest),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
);
const layerTest = ProviderHostLive.layer.pipe(
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(layerDeps),
);

it.layer(layerTest)("AntigravityDriver", (it) => {
  it.effect.skipIf(windowsHost)(
    "refreshes the selected executable and limits form capabilities to chat",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.refresh();
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(snapshot.status).toBe("ready");
        expect(snapshot.auth.status).toBe("authenticated");
        expect(snapshot.models.map((model) => model.slug)).toEqual([
          "gemini-test-low",
          "gemini-test-high",
        ]);
        expect(snapshot.models[0]?.aliases).toContain(ANTIGRAVITY_DEFAULT_MODEL);
        expect(snapshot.models.every((model) => model.isLegacy !== true)).toBe(true);
        expect(snapshot.slashCommands.map((command) => command.name)).toEqual(["plan", "logout"]);
        expect(snapshot.supportsTextGeneration).toBe(true);
        h.controls.selected = h.second;
        yield* h.refresh();

        expect(h.acquisitions).toEqual([
          { binaryPath: "", path: h.instancePath },
          { binaryPath: "", path: h.instancePath },
        ]);
        const agentLaunches = h.launches.filter((launch) => launch.tempDirectory !== undefined);
        expect(agentLaunches.map((launch) => launch.command)).toEqual([
          h.first.executablePath,
          h.second.executablePath,
        ]);
        for (const launch of agentLaunches) {
          expect(launch.args).toEqual([
            "acp",
            "--gemini-dir",
            h.profileDirectory,
            "--app-data-dir",
            "antigravity-acp",
          ]);
          expect(launch.profileDirectory).toBe(h.profileDirectory);
          expect(launch.forceFileStorage).toBe("1");
          expect(launch.extendEnv).toBe(false);
        }
        for (const launch of h.launches) expect(launch.credentialKeys).toEqual([]);
        expect(h.releases).toEqual([h.first.version, h.second.version]);
        const requests = yield* h.readRequests;
        expect(requests.map((request) => request.method)).toEqual([
          "initialize",
          "auth/login",
          "session/new",
          "initialize",
          "auth/login",
          "session/new",
        ]);
        expect(
          requests
            .filter((request) => request.method === "auth/login")
            .map((request) => request.params?.methodId),
        ).toEqual(["oauth-personal", "oauth-personal"]);
        expect(
          requests
            .filter((request) => request.method === "session/new")
            .map((request) => request.params?.mcpServers),
        ).toEqual([[], []]);
        yield* h.assertClosed;
        yield* h.instance.textGeneration
          .generateThreadTitle({
            cwd: h.profileDirectory,
            message: "Name this thread",
            modelSelection: { instanceId: h.instance.instanceId, model: "gemini-test-low" },
          })
          .pipe(Effect.ignore);
        const workspace = yield* h.fs.makeTempDirectoryScoped({ prefix: "t3-ag-chat-" });
        const threadId = ThreadId.make("thread-antigravity-capabilities");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: workspace,
        });
        const modelSelection = { instanceId: h.instance.instanceId, model: "gemini-test-low" };
        const session = yield* h.instance.orchestrationAdapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-capabilities"),
          modelSelection,
          runtimePolicy,
        });
        yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });

        const helper = {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          session: { notices: {}, compaction: {} },
        };
        expect(
          (yield* h.readRequests)
            .filter((request) => request.method === "initialize")
            .map((request) => request.params?.clientCapabilities),
        ).toEqual([
          // Two model refreshes, then thread title generation.
          helper,
          helper,
          helper,
          {
            fs: { readTextFile: true, writeTextFile: false },
            terminal: false,
            session: { notices: {}, compaction: {} },
            elicitation: { form: {} },
          },
        ]);

        // The agy CLI rejects `yolo` and `auto_edit`; it stays in `default` and T3 answers its requests.
        h.controls.selected = yield* h.makeExecutable("runtime cli", { initialMode: "auto_edit" });
        for (const runtimeMode of ["full-access", "auto-accept-edits"] as const) {
          const requestsBefore = (yield* h.readRequests).length;
          const cliThreadId = ThreadId.make(`thread-antigravity-cli-${runtimeMode}`);
          const cliPolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode,
            interactionMode: "default",
            cwd: workspace,
          });
          const cliSession = yield* h.instance.orchestrationAdapter.openSession({
            threadId: cliThreadId,
            providerSessionId: ProviderSessionId.make(`provider-session-cli-${runtimeMode}`),
            modelSelection,
            runtimePolicy: cliPolicy,
          });
          yield* cliSession.ensureThread({
            threadId: cliThreadId,
            modelSelection,
            runtimePolicy: cliPolicy,
          });
          expect(h.launches.at(-1)?.args).toEqual([
            "acp",
            "--gemini-dir",
            h.profileDirectory,
            "--app-data-dir",
            "antigravity-acp",
          ]);
          expect(
            (yield* h.readRequests)
              .slice(requestsBefore)
              .filter(
                (request) =>
                  request.method === "session/set_config_option" &&
                  request.params?.configId === "mode",
              )
              .map((request) => request.params?.value),
          ).toEqual(["default"]);
        }
      }),
  );

  it.effect.skipIf(windowsHost)(
    "gives a thread session its own CoByte thread and MCP fallback environment",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          environment: [
            { name: "COBYTE_THREAD_ID", value: "thread-antigravity-ambient" },
            { name: "COBYTE_ACP_MCP_ENDPOINT", value: "http://127.0.0.1:9/ambient" },
            { name: "COBYTE_ACP_MCP_AUTHORIZATION", value: "Bearer ambient-token" },
            { name: "COBYTE_ACP_MCP_NODE", value: "/ambient/node" },
            { name: "COBYTE_ACP_MCP_ENTRYPOINT", value: "/ambient/entrypoint.mjs" },
          ],
        });
        yield* h.refresh();
        const endpoint = "http://127.0.0.1:43126/mcp";
        const threadId = ThreadId.make("thread-antigravity-process-environment");
        yield* (yield* McpProviderSessions.McpProviderSessions).set({
          environmentId: EnvironmentId.make("environment-antigravity-process-environment"),
          threadId,
          providerSessionId: "mcp-session-antigravity-process-environment",
          providerInstanceId: h.instance.instanceId,
          endpoint,
          authorizationHeader: "Bearer antigravity-thread-token",
          browserToolsAvailable: false,
        });
        // Running from source, the fallback entrypoint is this process's script.
        const entrypoint = h.path.resolve(process.argv[1]!);
        yield* Effect.scoped(
          Effect.gen(function* () {
            const workspace = yield* h.fs.makeTempDirectoryScoped({ prefix: "t3-ag-environment-" });
            const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: workspace,
            });
            const modelSelection = { instanceId: h.instance.instanceId, model: "gemini-test-low" };
            const session = yield* h.instance.orchestrationAdapter.openSession({
              threadId,
              providerSessionId: ProviderSessionId.make(
                "provider-session-antigravity-process-environment",
              ),
              modelSelection,
              runtimePolicy,
            });
            yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
          }),
        );

        // Gemini Enterprise can strip the native MCP servers, and the documented `acp-mcp-call`
        // fallback reads these from the shell.
        const agentLaunches = h.launches.filter(
          (launch) => launch.command === h.first.executablePath,
        );
        expect(agentLaunches).toHaveLength(2);
        expect(agentLaunches[1]?.environment).toMatchObject({
          COBYTE_THREAD_ID: threadId,
          COBYTE_ACP_MCP_ENDPOINT: endpoint,
          COBYTE_ACP_MCP_AUTHORIZATION: "Bearer antigravity-thread-token",
          COBYTE_ACP_MCP_NODE: process.execPath,
          COBYTE_ACP_MCP_ENTRYPOINT: entrypoint,
        });
        // Model refresh and sign-in launches are not part of a thread.
        expect(agentLaunches[0]?.environment).toMatchObject({
          COBYTE_THREAD_ID: "thread-antigravity-ambient",
          COBYTE_ACP_MCP_ENDPOINT: "http://127.0.0.1:9/ambient",
          COBYTE_ACP_MCP_AUTHORIZATION: "Bearer ambient-token",
          COBYTE_ACP_MCP_NODE: "/ambient/node",
          COBYTE_ACP_MCP_ENTRYPOINT: "/ambient/entrypoint.mjs",
        });
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "refuses to open a session on a PATH executable older than 1.5",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const old = yield* h.makeExecutable("runtime old", { agentVersion: "1.4.5" });
        h.controls.selected = { ...old, source: "path", version: null };
        const threadId = ThreadId.make("thread-antigravity-old-runtime");
        const modelSelection = { instanceId: h.instance.instanceId, model: "gemini-test-low" };
        const error = yield* Effect.scoped(
          Effect.gen(function* () {
            const workspace = yield* h.fs.makeTempDirectoryScoped({ prefix: "t3-ag-old-runtime-" });
            const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: workspace,
            });
            const session = yield* h.instance.orchestrationAdapter.openSession({
              threadId,
              providerSessionId: ProviderSessionId.make("provider-session-antigravity-old-runtime"),
              modelSelection,
              runtimePolicy,
            });
            yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
          }),
        ).pipe(Effect.flip);
        const message = `Antigravity 1.4.5 does not work with this CoByte release. Update the Antigravity executable at ${old.executablePath} to >=1.5.12 <2, then retry.`;
        expect(knownProviderFailureMessage(error)).toBe(message);
        expect((yield* h.refresh().pipe(Effect.flip)).detail).toBe(message);
        const methods = (yield* h.readRequests).map((request) => request.method);
        expect(methods).toContain("initialize");
        expect(methods).not.toContain("session/new");
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "closes refresh processes and clears account metadata when Google sign-in is required",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.refresh();
        h.controls.selected = h.signedOut;
        const error = yield* h.refresh().pipe(Effect.flip);
        expect(error.detail).toContain("Sign in to Antigravity");
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(snapshot.auth.status).toBe("unauthenticated");
        expect(snapshot.models).toEqual([]);
        expect(snapshot.slashCommands).toEqual([]);
        expect(snapshot.supportsTextGeneration).toBe(false);
        expect(h.acquisitions).toHaveLength(2);
        expect(h.releases).toEqual([h.first.version, h.signedOut.version]);
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)("keeps the previous catalog when executable resolution fails", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      yield* h.refresh();
      const before = yield* h.instance.snapshot.getSnapshot;
      h.controls.failResolution = true;
      const error = yield* h.refresh().pipe(Effect.flip);
      expect(error.detail).toBe("Fixture resolution failed.");
      const after = yield* h.instance.snapshot.getSnapshot;
      expect(after.models).toEqual(before.models);
      expect(after.auth).toEqual(before.auth);
      expect(h.acquisitions).toHaveLength(2);
      expect(h.releases).toEqual([h.first.version]);
      yield* h.assertClosed;
    }),
  );

  it.effect.skipIf(windowsHost)(
    "reports the missing SOCKS dependency when session creation fails and keeps the catalog",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.refresh();
        const before = yield* h.instance.snapshot.getSnapshot;
        h.controls.selected = yield* h.makeExecutable("runtime socks", {
          newSessionErrorData: { details: "python-socks is required to use a SOCKS proxy" },
        });
        const error = yield* h.refresh().pipe(Effect.flip);
        expect(error.detail).toBe(
          "Could not refresh Antigravity models. The previous model list is unchanged. Antigravity reported: python-socks is required to use a SOCKS proxy",
        );
        const after = yield* h.instance.snapshot.getSnapshot;
        expect(after.models).toEqual(before.models);
        expect(after.auth).toEqual(before.auth);
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "never copies unrecognized agent error details into the refresh error",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.refresh();
        const before = yield* h.instance.snapshot.getSnapshot;
        const generic =
          "Could not refresh Antigravity models. The previous model list is unchanged.";
        const secret = "https://accounts.example.test/o/oauth2?code=sk-secret-123";
        h.controls.selected = yield* h.makeExecutable("runtime socks with extra", {
          newSessionErrorData: {
            details: `Traceback (most recent call last):\n  proxy ${secret}\npython-socks is required to use a SOCKS proxy`,
          },
        });
        const known = yield* h.refresh().pipe(Effect.flip);
        expect(known.detail).toBe(
          `${generic} Antigravity reported: python-socks is required to use a SOCKS proxy`,
        );

        for (const [name, data] of [
          ["runtime unknown details", { details: `Token refresh failed for ${secret}` }],
          ["runtime object details", { details: { stack: "secret frame", env: { HOME: "/" } } }],
          ["runtime no details", ["python-socks is required to use a SOCKS proxy"]],
        ] as const) {
          h.controls.selected = yield* h.makeExecutable(name, { newSessionErrorData: data });
          const error = yield* h.refresh().pipe(Effect.flip);
          expect(error.detail).toBe(generic);
        }
        const after = yield* h.instance.snapshot.getSnapshot;
        expect(after.models).toEqual(before.models);
        expect(after.auth).toEqual(before.auth);
        expect(JSON.stringify(after)).not.toContain("sk-secret-123");
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "removes runtime temp directories left by a previous server on create",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const config = yield* ServerConfig.ServerConfig;
        const instanceId = ProviderInstanceId.make("antigravity-orphan-sweep");
        const directories = yield* resolveAntigravityInstanceDirectories(
          config.stateDir,
          instanceId,
        );
        const legacyRoot = path.join(directories.profile, "antigravity-acp", "tmp");
        for (const root of [directories.runtimeTemp, legacyRoot]) {
          const orphan = path.join(root, "run-orphan", "_MEI123", "google3");
          yield* fs.makeDirectory(orphan, { recursive: true });
          yield* fs.writeFileString(path.join(orphan, "payload.bin"), "stale");
        }
        yield* AntigravityDriver.create({
          instanceId,
          displayName: "Sweep",
          enabled: false,
          config: AntigravityDriver.defaultConfig(),
          environment: [],
        }).pipe(
          Effect.provide(
            Layer.mock(AntigravityInstallation.AntigravityInstallation)({
              managedDirectory: config.stateDir,
              resolve: () => Effect.die("unused"),
              acquire: () => Effect.die("unused"),
            }),
          ),
        );
        expect(yield* fs.exists(directories.runtimeTemp)).toBe(false);
        expect(yield* fs.exists(legacyRoot)).toBe(false);
      }),
  );
});

it.layer(layerTest, { excludeTestServices: true })(
  "AntigravityDriver warm standby & cold-spawn serialization",
  (it) => {
    const makeCrossPlatformStandbyHarness = Effect.fn("makeCrossPlatformStandbyHarness")(function* (
      options: {
        readonly standbyPoolSize?: number;
        readonly supportsHttpMcp?: boolean;
        readonly mockScriptPath?: string;
        readonly extraEnv?: ReadonlyArray<{ readonly name: string; readonly value: string }>;
        readonly scope?: Scope.Scope;
        readonly onIsRunning?: (
          launchIndex: number,
          handle: ChildProcessSpawner.ChildProcessHandle,
        ) => ChildProcessSpawner.ChildProcessHandle["isRunning"];
        readonly onWriteFileString?: (filePath: string, data: string) => Effect.Effect<void>;
      } = {},
    ) {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const nodePath = yield* HostProcess.ExecutablePath;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ag-standby-" });
      const instanceId = ProviderInstanceId.make(path.basename(root));
      const mockAgentPath =
        options.mockScriptPath ??
        (yield* path.fromFileUrl(new URL("../../../scripts/acp-mock-agent.ts", import.meta.url)));
      const requestLog = path.join(root, "requests.jsonl");
      const fakeExecutableDir = path.join(root, "bin");
      const fakeExecutablePath = path.join(fakeExecutableDir, windowsHost ? "agy.exe" : "agy");
      yield* fs.makeDirectory(fakeExecutableDir, { recursive: true });
      yield* fs.writeFileString(fakeExecutablePath, "fake-antigravity-binary");
      const selected: AntigravityInstallation.AntigravityExecutable = {
        executablePath: fakeExecutablePath,
        source: "managed",
        version: "1.5.12",
        managedVersionDirectory: fakeExecutableDir,
      };
      const leases: Array<{ readonly index: number; released: boolean }> = [];
      const agentLaunches: Array<{
        readonly environment: Record<string, string | undefined>;
        readonly tempDirectory: string | undefined;
        readonly handle: ChildProcessSpawner.ChildProcessHandle;
      }> = [];
      const layerInstallation = Layer.mock(AntigravityInstallation.AntigravityInstallation)({
        managedDirectory: root,
        compatibility: (version) =>
          Effect.succeed(
            resolveProviderCompatibility(
              ModelManifest.BUNDLED_MODEL_MANIFEST.compatibility,
              ProviderDriverKind.make("antigravity"),
              version,
            ),
          ),
        resolve: () => Effect.succeed(selected),
        acquire: () =>
          Effect.acquireRelease(
            Effect.sync(() => {
              const record = { index: leases.length, released: false };
              leases.push(record);
              return record;
            }),
            (record) =>
              Effect.sync(() => {
                record.released = true;
              }),
          ).pipe(Effect.as(selected)),
      });
      const observedSpawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (command._tag !== "StandardCommand") {
            return yield* Effect.die("Unexpected process pipeline.");
          }
          const isAgentLaunch = command.command === fakeExecutablePath;
          const actualCommand = isAgentLaunch
            ? ChildProcess.make(nodePath, [mockAgentPath, ...command.args], command.options)
            : command;
          const rawHandle = yield* spawner.spawn(actualCommand);
          if (isAgentLaunch) {
            const launchIndex = agentLaunches.length;
            const handle: ChildProcessSpawner.ChildProcessHandle =
              options.onIsRunning === undefined
                ? rawHandle
                : {
                    ...rawHandle,
                    isRunning: options.onIsRunning(launchIndex, rawHandle),
                  };
            const environment = command.options.env ?? {};
            const env = (name: string) => {
              const value = environment[name];
              return Redacted.isRedacted(value) ? Redacted.value(value) : value;
            };
            agentLaunches.push({
              environment: Object.fromEntries(
                Object.keys(environment).map((name) => [name, env(name)]),
              ),
              tempDirectory: windowsHost ? env("TEMP") : env("TMPDIR"),
              handle: rawHandle,
            });
            return handle;
          }
          return rawHandle;
        }),
      );
      const observedFileSystem =
        options.onWriteFileString === undefined
          ? fs
          : FileSystem.FileSystem.of({
              ...fs,
              writeFileString: (filePath, data, writeOptions) =>
                options.onWriteFileString!(filePath, data).pipe(
                  Effect.andThen(fs.writeFileString(filePath, data, writeOptions)),
                ),
            });
      const driverEffect = AntigravityDriver.create({
        instanceId,
        displayName: "Standby test account",
        enabled: true,
        config: AntigravityDriver.defaultConfig(),
        environment: [
          { name: "COBYTE_ACP_ANTIGRAVITY", value: "1" },
          { name: "COBYTE_ACP_AGENT_VERSION", value: "1.5.12" },
          { name: "COBYTE_ACP_AUTH_METHOD_ID", value: "oauth-personal" },
          { name: "COBYTE_ACP_MCP_HTTP", value: options.supportsHttpMcp === false ? "0" : "1" },
          { name: "COBYTE_ACP_REQUEST_LOG_PATH", value: requestLog },
          {
            name: "COBYTE_ANTIGRAVITY_STANDBY_POOL_SIZE",
            value: String(options.standbyPoolSize ?? 1),
          },
          ...(options.extraEnv ?? []),
        ].map((variable) => ({ ...variable, sensitive: false })),
      }).pipe(
        Effect.provide(layerInstallation),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, observedSpawner),
        Effect.provideService(FileSystem.FileSystem, observedFileSystem),
      );
      const instance =
        options.scope === undefined
          ? yield* driverEffect
          : yield* driverEffect.pipe(Effect.provideService(Scope.Scope, options.scope));

      const readRequests = Effect.gen(function* () {
        if (!(yield* fs.exists(requestLog))) return [];
        const text = yield* fs.readFileString(requestLog);
        return yield* Effect.forEach(text.split(/\r?\n/u).filter(Boolean), (line) =>
          decodeRequest(line),
        );
      });

      const waitUntil = (
        predicate: () => boolean,
        label: string,
        timeoutMs = 6_000,
      ): Effect.Effect<void> =>
        Effect.promise(() =>
          expect
            .poll(predicate, {
              timeout: timeoutMs,
              interval: 50,
              message: `Timed out waiting for: ${label}`,
            })
            .toBe(true),
        );

      const countLoggedMethod = (method: string): number => {
        if (!NodeFS.existsSync(requestLog)) return 0;
        const needle = `"method":"${method}"`;
        return NodeFS.readFileSync(requestLog, "utf8")
          .split(/\r?\n/u)
          .filter((line) => line.includes(needle)).length;
      };

      return {
        instance,
        instanceId,
        fs,
        path,
        root,
        leases,
        getActiveLeases: () => leases.filter((record) => !record.released).length,
        agentLaunches,
        readRequests,
        countLoggedMethod,
        waitUntil,
      };
    });

    it.effect(
      "lazily warms a standby after the first session, claims it with rebound thread cwd/MCP/config, replenishes asynchronously, and skips standby when HTTP MCP is unsupported or extra env is present",
      () =>
        Effect.gen(function* () {
          const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
          const h = yield* makeCrossPlatformStandbyHarness({
            standbyPoolSize: 1,
            extraEnv: [
              { name: "COBYTE_THREAD_ID", value: "ambient-must-not-leak" },
              { name: "COBYTE_ACP_MCP_ENDPOINT", value: "http://127.0.0.1:9/ambient" },
              { name: "COBYTE_ACP_MCP_AUTHORIZATION", value: "Bearer ambient-must-not-leak" },
            ],
          });

          // Lazy pool: zero processes spawned at server boot.
          expect(h.agentLaunches).toHaveLength(0);
          // Arbitrary extra thread env keys must disqualify standby rebinding.
          expect(
            canRebindAntigravityThreadEnvironment(
              {
                COBYTE_THREAD_ID: "t-1",
                COBYTE_ACP_MCP_ENDPOINT: "http://127.0.0.1:1/mcp",
                COBYTE_ACP_MCP_AUTHORIZATION: "Bearer tok",
                CUSTOM_USER_SECRET: "must-cold-spawn",
              },
              { command: process.execPath, entrypoint: "/app/index.mjs" },
            ),
          ).toBe(false);

          const ws1 = yield* h.fs.makeTempDirectoryScoped({ prefix: "ag-ws-1-" });
          const ws2 = yield* h.fs.makeTempDirectoryScoped({ prefix: "ag-ws-2-" });
          const thread1 = ThreadId.make("thread-ag-standby-1");
          const thread2 = ThreadId.make("thread-ag-standby-2");
          yield* mcpSessions.set({
            environmentId: EnvironmentId.make("env-standby-1"),
            threadId: thread1,
            providerSessionId: "mcp-standby-1",
            providerInstanceId: h.instanceId,
            endpoint: "http://127.0.0.1:43101/mcp",
            authorizationHeader: "Bearer token-thread-1",
            browserToolsAvailable: false,
          });
          yield* mcpSessions.set({
            environmentId: EnvironmentId.make("env-standby-2"),
            threadId: thread2,
            providerSessionId: "mcp-standby-2",
            providerInstanceId: h.instanceId,
            endpoint: "http://127.0.0.1:43102/mcp",
            authorizationHeader: "Bearer token-thread-2",
            browserToolsAvailable: false,
          });

          const modelSelection = { instanceId: h.instanceId, model: "gemini-test-low" };
          const policy1 = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "approval-required",
            interactionMode: "default",
            cwd: ws1,
          });
          const session1 = yield* h.instance.orchestrationAdapter.openSession({
            threadId: thread1,
            providerSessionId: ProviderSessionId.make("ps-standby-1"),
            modelSelection,
            runtimePolicy: policy1,
          });
          yield* session1.ensureThread({
            threadId: thread1,
            modelSelection,
            runtimePolicy: policy1,
          });

          // First live session triggers background pre-warm of Standby #1.
          yield* h.waitUntil(
            () => h.agentLaunches.length >= 2 && h.countLoggedMethod("auth/login") >= 2,
            "standby #1 prewarmed",
          );

          const standby1 = h.agentLaunches[1]!;
          expect(standby1.environment.COBYTE_THREAD_ID).toBeUndefined();
          expect(standby1.environment.COBYTE_ACP_MCP_ENDPOINT).toBeUndefined();
          expect(standby1.environment.COBYTE_ACP_MCP_AUTHORIZATION).toBeUndefined();
          expect(standby1.tempDirectory).toBeDefined();
          const standby1ConfigPath = h.path.join(
            standby1.tempDirectory!,
            ANTIGRAVITY_STANDBY_MCP_CONFIG_FILENAME,
          );
          expect(standby1.environment.COBYTE_ACP_MCP_CONFIG).toBe(standby1ConfigPath);
          // Zero credentials on disk while parked.
          expect(yield* h.fs.exists(standby1ConfigPath)).toBe(false);
          if (windowsHost) {
            expect(standby1.environment.COBYTE_ACP_MCP_CALL).toBe(
              h.path.join(standby1.tempDirectory!, "acp-mcp-call.cmd"),
            );
            expect(yield* h.fs.exists(standby1.environment.COBYTE_ACP_MCP_CALL!)).toBe(true);
          }

          // Session 2 claims Standby #1 without running initialize/authenticate for Session 2.
          const policy2 = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "approval-required",
            interactionMode: "default",
            cwd: ws2,
          });
          const session2 = yield* h.instance.orchestrationAdapter.openSession({
            threadId: thread2,
            providerSessionId: ProviderSessionId.make("ps-standby-2"),
            modelSelection,
            runtimePolicy: policy2,
          });
          yield* session2.ensureThread({
            threadId: thread2,
            modelSelection,
            runtimePolicy: policy2,
          });

          const reqsAfterClaim = yield* h.readRequests;
          const newSessions = reqsAfterClaim.filter((r) => r.method === "session/new");
          expect(newSessions).toHaveLength(2);
          expect(newSessions[1]?.params?.cwd).toBe(ws2);
          expect(newSessions[1]?.params?.mcpServers).toEqual([
            {
              type: "http",
              name: "cobyte",
              url: "http://127.0.0.1:43102/mcp",
              headers: [{ name: "Authorization", value: "Bearer token-thread-2" }],
            },
          ]);
          // Claiming Session 2 wrote its exact MCP target into Standby #1's runtimeTempDirectory.
          const reboundTarget = JSON.parse(yield* h.fs.readFileString(standby1ConfigPath)) as {
            readonly endpoint: string;
            readonly authorization: string;
            readonly threadId: string;
          };
          expect(reboundTarget).toMatchObject({
            endpoint: "http://127.0.0.1:43102/mcp",
            authorization: "Bearer token-thread-2",
            threadId: thread2,
          });

          // Async replenishment spawns Standby #2 in the background after Standby #1 was claimed.
          yield* h.waitUntil(() => h.agentLaunches.length >= 3, "standby #2 replenished");

          // When mcpCapabilities.http is NOT supported, standby must not be parked or claimed.
          const noHttp = yield* makeCrossPlatformStandbyHarness({
            standbyPoolSize: 1,
            supportsHttpMcp: false,
          });
          const noHttpThread1 = ThreadId.make("thread-ag-no-http-1");
          const noHttpThread2 = ThreadId.make("thread-ag-no-http-2");
          const noHttpModel = { instanceId: noHttp.instanceId, model: "gemini-test-low" };
          const noHttpSession1 = yield* noHttp.instance.orchestrationAdapter.openSession({
            threadId: noHttpThread1,
            providerSessionId: ProviderSessionId.make("ps-no-http-1"),
            modelSelection: noHttpModel,
            runtimePolicy: policy1,
          });
          yield* noHttpSession1.ensureThread({
            threadId: noHttpThread1,
            modelSelection: noHttpModel,
            runtimePolicy: policy1,
          });
          // Wait for background warm attempt to finish and discard non-HTTP standby.
          yield* noHttp.waitUntil(
            () => noHttp.agentLaunches.length >= 2,
            "non-http standby spawned",
          );
          yield* noHttp.agentLaunches[1]!.handle.exitCode.pipe(Effect.ignore);
          const noHttpSession2 = yield* noHttp.instance.orchestrationAdapter.openSession({
            threadId: noHttpThread2,
            providerSessionId: ProviderSessionId.make("ps-no-http-2"),
            modelSelection: noHttpModel,
            runtimePolicy: policy2,
          });
          yield* noHttpSession2.ensureThread({
            threadId: noHttpThread2,
            modelSelection: noHttpModel,
            runtimePolicy: policy2,
          });
          // Session 2 fell back to a fresh cold spawn (launch #3).
          expect(noHttp.agentLaunches.length).toBeGreaterThanOrEqual(3);
        }),
    );

    it.effect("transparently evicts a dead/exited standby and falls back to cold spawn", () =>
      Effect.gen(function* () {
        const h = yield* makeCrossPlatformStandbyHarness({ standbyPoolSize: 1 });
        const ws1 = yield* h.fs.makeTempDirectoryScoped({ prefix: "ag-dead-1-" });
        const ws2 = yield* h.fs.makeTempDirectoryScoped({ prefix: "ag-dead-2-" });
        const modelSelection = { instanceId: h.instanceId, model: "gemini-test-low" };
        const policy1 = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: ws1,
        });
        const thread1 = ThreadId.make("thread-ag-dead-1");
        const session1 = yield* h.instance.orchestrationAdapter.openSession({
          threadId: thread1,
          providerSessionId: ProviderSessionId.make("ps-dead-1"),
          modelSelection,
          runtimePolicy: policy1,
        });
        yield* session1.ensureThread({ threadId: thread1, modelSelection, runtimePolicy: policy1 });

        yield* h.waitUntil(
          () => h.agentLaunches.length >= 2 && h.countLoggedMethod("auth/login") >= 2,
          "standby warmed before kill",
        );

        // Kill the parked standby process externally.
        const deadStandby = h.agentLaunches[1]!;
        yield* deadStandby.handle.kill({ forceKillAfter: "1 second" }).pipe(Effect.ignore);
        yield* deadStandby.handle.exitCode.pipe(Effect.ignore);
        expect(yield* deadStandby.handle.isRunning).toBe(false);

        // Session 2 must transparently fall back to a fresh cold spawn.
        const thread2 = ThreadId.make("thread-ag-dead-2");
        const policy2 = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: ws2,
        });
        const session2 = yield* h.instance.orchestrationAdapter.openSession({
          threadId: thread2,
          providerSessionId: ProviderSessionId.make("ps-dead-2"),
          modelSelection,
          runtimePolicy: policy2,
        });
        yield* session2.ensureThread({ threadId: thread2, modelSelection, runtimePolicy: policy2 });

        expect(h.agentLaunches.length).toBeGreaterThanOrEqual(3);
        const newSessions = (yield* h.readRequests).filter((r) => r.method === "session/new");
        expect(newSessions.map((s) => s.params?.cwd)).toEqual([ws1, ws2]);
        if (deadStandby.tempDirectory) {
          const deadDir = deadStandby.tempDirectory;
          yield* h.waitUntil(() => !NodeFS.existsSync(deadDir), "dead standby temp dir cleaned");
        }
      }),
    );

    it.effect(
      "terminates parked standby processes and removes temp dirs on authFlow logout and driver scope disposal",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "ag-logout-script-" });
          const logoutAgentPath = path.join(tempDir, "logout-acp-agent.mjs");
          const logoutRequestLog = path.join(tempDir, "logout-requests.jsonl");
          yield* fs.writeFileString(
            logoutAgentPath,
            [
              'import * as fs from "node:fs";',
              'import * as readline from "node:readline";',
              "const logPath = process.env.COBYTE_TEST_LOGOUT_LOG;",
              "const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });",
              "const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\\n`);",
              "let nextSession = 0;",
              'rl.on("line", (line) => {',
              "  if (!line.trim()) return;",
              "  const msg = JSON.parse(line);",
              "  if (logPath && msg.method) fs.appendFileSync(logPath, `${JSON.stringify({ method: msg.method })}\\n`);",
              '  if (msg.method === "initialize") {',
              "    send({",
              '      jsonrpc: "2.0",',
              "      id: msg.id,",
              "      result: {",
              "        protocolVersion: 1,",
              '        agentInfo: { name: "logout-mock", version: "1.5.12" },',
              "        agentCapabilities: {",
              "          loadSession: true,",
              "          mcpCapabilities: { http: true },",
              "          sessionCapabilities: { resume: {} },",
              "          auth: { logout: {} },",
              "        },",
              '        authMethods: [{ id: "oauth-personal", name: "OAuth" }],',
              "      },",
              "    });",
              "    return;",
              "  }",
              '  if (msg.method === "authenticate" || msg.method === "logout") {',
              '    send({ jsonrpc: "2.0", id: msg.id, result: {} });',
              "    return;",
              "  }",
              '  if (msg.method === "session/new") {',
              "    send({",
              '      jsonrpc: "2.0",',
              "      id: msg.id,",
              "      result: {",
              "        sessionId: `logout-session-${++nextSession}`,",
              "        configOptions: [",
              "          {",
              '            type: "select",',
              '            id: "model",',
              '            name: "Model",',
              '            category: "model",',
              '            currentValue: "gemini-test-low",',
              '            options: [{ value: "gemini-test-low", name: "Gemini Test Low" }],',
              "          },",
              "        ],",
              "      },",
              "    });",
              "    return;",
              "  }",
              '  if (msg.method === "session/set_config_option") {',
              '    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [] } });',
              "    return;",
              "  }",
              "  if (msg.id !== undefined) {",
              '    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });',
              "  }",
              "});",
              "",
            ].join("\n"),
          );

          // 1. Verify authFlow logout stops parked standby cleanly.
          const hLogout = yield* makeCrossPlatformStandbyHarness({
            standbyPoolSize: 1,
            mockScriptPath: logoutAgentPath,
            extraEnv: [{ name: "COBYTE_TEST_LOGOUT_LOG", value: logoutRequestLog }],
          });
          const ws1 = yield* hLogout.fs.makeTempDirectoryScoped({ prefix: "ag-auth-1-" });
          const model1 = { instanceId: hLogout.instanceId, model: "gemini-test-low" };
          const policy1 = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "approval-required",
            interactionMode: "default",
            cwd: ws1,
          });
          yield* Effect.scoped(
            Effect.gen(function* () {
              const session = yield* hLogout.instance.orchestrationAdapter.openSession({
                threadId: ThreadId.make("thread-ag-logout-1"),
                providerSessionId: ProviderSessionId.make("ps-logout-1"),
                modelSelection: model1,
                runtimePolicy: policy1,
              });
              yield* session.ensureThread({
                threadId: ThreadId.make("thread-ag-logout-1"),
                modelSelection: model1,
                runtimePolicy: policy1,
              });
            }),
          );
          yield* hLogout.waitUntil(() => {
            if (hLogout.agentLaunches.length < 2 || !NodeFS.existsSync(logoutRequestLog)) {
              return false;
            }
            return (
              NodeFS.readFileSync(logoutRequestLog, "utf8")
                .split(/\r?\n/u)
                .filter((line) => line.includes('"authenticate"')).length >= 2
            );
          }, "standby parked before logout");
          const parkedBeforeLogout = hLogout.agentLaunches[1]!;
          expect(yield* parkedBeforeLogout.handle.isRunning).toBe(true);

          yield* hLogout.instance.auth!.logout(Effect.void);
          yield* parkedBeforeLogout.handle.exitCode.pipe(Effect.ignore);
          expect(yield* parkedBeforeLogout.handle.isRunning).toBe(false);
          if (parkedBeforeLogout.tempDirectory) {
            expect(yield* hLogout.fs.exists(parkedBeforeLogout.tempDirectory)).toBe(false);
          }

          // 2. Verify driver scope disposal stops parked standby cleanly.
          const driverScope = yield* Scope.make();
          const hClose = yield* makeCrossPlatformStandbyHarness({
            standbyPoolSize: 1,
            scope: driverScope,
          });
          const model2 = { instanceId: hClose.instanceId, model: "gemini-test-low" };
          yield* Effect.scoped(
            Effect.gen(function* () {
              const session = yield* hClose.instance.orchestrationAdapter.openSession({
                threadId: ThreadId.make("thread-ag-close-1"),
                providerSessionId: ProviderSessionId.make("ps-close-1"),
                modelSelection: model2,
                runtimePolicy: policy1,
              });
              yield* session.ensureThread({
                threadId: ThreadId.make("thread-ag-close-1"),
                modelSelection: model2,
                runtimePolicy: policy1,
              });
            }),
          );
          yield* hClose.waitUntil(
            () => hClose.agentLaunches.length >= 2 && hClose.countLoggedMethod("auth/login") >= 2,
            "standby parked before driver shutdown",
          );
          const parkedBeforeClose = hClose.agentLaunches[1]!;
          expect(yield* parkedBeforeClose.handle.isRunning).toBe(true);

          yield* Scope.close(driverScope, Exit.void);
          yield* parkedBeforeClose.handle.exitCode.pipe(Effect.ignore);
          expect(yield* parkedBeforeClose.handle.isRunning).toBe(false);
          if (parkedBeforeClose.tempDirectory) {
            expect(yield* hClose.fs.exists(parkedBeforeClose.tempDirectory)).toBe(false);
          }
        }),
    );

    it.effect(
      "serializes concurrent cold spawns during initialize without blocking prompts afterward",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "ag-cold-gate-" });
          const scriptPath = path.join(tempDir, "gated-acp-agent.mjs");

          const init1Entered = yield* Deferred.make<void>();
          const init2Entered = yield* Deferred.make<void>();
          let releaseInit1!: () => void;
          let releaseInit2!: () => void;
          const init1Gate = new Promise<void>((resolve) => {
            releaseInit1 = resolve;
          });
          const init2Gate = new Promise<void>((resolve) => {
            releaseInit2 = resolve;
          });
          let initOrdinal = 0;

          const controlServer = yield* Effect.acquireRelease(
            Effect.promise(
              () =>
                new Promise<{ readonly server: NodeHttp.Server; readonly port: number }>(
                  (resolve) => {
                    const server = NodeHttp.createServer((req, res) => {
                      if (req.url === "/init-gate") {
                        const current = ++initOrdinal;
                        const entered = current === 1 ? init1Entered : init2Entered;
                        const release = current === 1 ? init1Gate : init2Gate;
                        Deferred.doneUnsafe(entered, Effect.void);
                        void release.then(() => {
                          res.writeHead(200).end("ok");
                        });
                        return;
                      }
                      res.writeHead(404).end();
                    });
                    server.listen(0, "127.0.0.1", () => {
                      const address = server.address();
                      if (address === null || typeof address === "string") {
                        throw new Error("Expected TCP address");
                      }
                      resolve({ server, port: address.port });
                    });
                  },
                ),
            ),
            ({ server }) =>
              Effect.promise(
                () =>
                  new Promise<void>((resolve) => {
                    server.close(() => resolve());
                  }),
              ),
          );

          yield* fs.writeFileString(
            scriptPath,
            [
              'import * as readline from "node:readline";',
              "const gateUrl = process.env.COBYTE_TEST_INIT_GATE_URL;",
              "const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });",
              "const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\\n`);",
              "let nextSession = 0;",
              'rl.on("line", async (line) => {',
              "  if (!line.trim()) return;",
              "  const msg = JSON.parse(line);",
              '  if (msg.method === "initialize") {',
              "    await fetch(gateUrl);",
              "    send({",
              '      jsonrpc: "2.0",',
              "      id: msg.id,",
              "      result: {",
              "        protocolVersion: 1,",
              '        agentInfo: { name: "gated-mock", version: "1.5.12" },',
              "        agentCapabilities: {",
              "          loadSession: true,",
              "          mcpCapabilities: { http: true },",
              "          sessionCapabilities: { resume: {} },",
              "        },",
              '        authMethods: [{ id: "oauth-personal", name: "OAuth" }],',
              "      },",
              "    });",
              "    return;",
              "  }",
              '  if (msg.method === "authenticate") {',
              '    send({ jsonrpc: "2.0", id: msg.id, result: {} });',
              "    return;",
              "  }",
              '  if (msg.method === "session/new") {',
              "    send({",
              '      jsonrpc: "2.0",',
              "      id: msg.id,",
              "      result: {",
              "        sessionId: `gated-session-${++nextSession}`,",
              "        configOptions: [",
              "          {",
              '            type: "select",',
              '            id: "model",',
              '            name: "Model",',
              '            category: "model",',
              '            currentValue: "gemini-test-low",',
              '            options: [{ value: "gemini-test-low", name: "Gemini Test Low" }],',
              "          },",
              "        ],",
              "      },",
              "    });",
              "    return;",
              "  }",
              '  if (msg.method === "session/set_config_option") {',
              '    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [] } });',
              "    return;",
              "  }",
              '  if (msg.method === "session/prompt") {',
              "    send({",
              '      jsonrpc: "2.0",',
              '      method: "session/update",',
              "      params: {",
              "        sessionId: msg.params.sessionId,",
              "        update: {",
              '          sessionUpdate: "agent_message_chunk",',
              '          content: { type: "text", text: "prompt-not-blocked" },',
              "        },",
              "      },",
              "    });",
              "    send({",
              '      jsonrpc: "2.0",',
              "      id: msg.id,",
              '      result: { stopReason: "end_turn" },',
              "    });",
              "    return;",
              "  }",
              "  if (msg.id !== undefined) {",
              '    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });',
              "  }",
              "});",
              "",
            ].join("\n"),
          );

          const h = yield* makeCrossPlatformStandbyHarness({
            standbyPoolSize: 0,
            mockScriptPath: scriptPath,
            extraEnv: [
              {
                name: "COBYTE_TEST_INIT_GATE_URL",
                value: `http://127.0.0.1:${controlServer.port}/init-gate`,
              },
            ],
          });

          const ws1 = yield* h.fs.makeTempDirectoryScoped({ prefix: "ag-gate-ws1-" });
          const ws2 = yield* h.fs.makeTempDirectoryScoped({ prefix: "ag-gate-ws2-" });
          const modelSelection = { instanceId: h.instanceId, model: "gemini-test-low" };
          const policy1 = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "approval-required",
            interactionMode: "default",
            cwd: ws1,
          });
          const policy2 = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "approval-required",
            interactionMode: "default",
            cwd: ws2,
          });
          const thread1 = ThreadId.make("thread-ag-cold-1");
          const thread2 = ThreadId.make("thread-ag-cold-2");

          // Start Session 1 (openSession spawns & initializes runtime) and wait until it enters initialize().
          const session1Fiber = yield* Effect.gen(function* () {
            const session = yield* h.instance.orchestrationAdapter.openSession({
              threadId: thread1,
              providerSessionId: ProviderSessionId.make("ps-cold-1"),
              modelSelection,
              runtimePolicy: policy1,
            });
            const providerThread = yield* session.ensureThread({
              threadId: thread1,
              modelSelection,
              runtimePolicy: policy1,
            });
            return { session, providerThread };
          }).pipe(Effect.forkScoped);
          yield* Deferred.await(init1Entered);

          // Start Session 2 concurrently: coldStartGate must prevent a second simultaneous spawn.
          const session2Started = yield* Deferred.make<void>();
          const session2Fiber = yield* Effect.gen(function* () {
            yield* Deferred.succeed(session2Started, undefined);
            const session = yield* h.instance.orchestrationAdapter.openSession({
              threadId: thread2,
              providerSessionId: ProviderSessionId.make("ps-cold-2"),
              modelSelection,
              runtimePolicy: policy2,
            });
            const providerThread = yield* session.ensureThread({
              threadId: thread2,
              modelSelection,
              runtimePolicy: policy2,
            });
            return { session, providerThread };
          }).pipe(Effect.forkScoped);
          yield* Deferred.await(session2Started);
          expect(yield* Deferred.isDone(init2Entered)).toBe(false);
          expect(h.agentLaunches).toHaveLength(1);

          // Release Session 1's initialize(): Session 1 finishes startup and Session 2 enters initialize().
          releaseInit1();
          const { session: session1, providerThread: providerThread1 } =
            yield* Fiber.join(session1Fiber);
          yield* Deferred.await(init2Entered);
          expect(h.agentLaunches).toHaveLength(2);

          // While Session 2 is STILL blocked in initialize(), Session 1's prompt must run and finish freely!
          const turn1Fiber = yield* session1
            .startTurn(
              makeTurnInput({
                threadId: thread1,
                providerThread: providerThread1,
                instanceId: h.instanceId,
                now: yield* DateTime.now,
                messageText: "run while session 2 initializes",
                modelSelection,
                runtimePolicy: policy1,
              }),
            )
            .pipe(Effect.forkScoped);
          const turn1Events = Array.from(
            yield* session1.events.pipe(
              Stream.takeUntil((event) => event.type === "turn.terminal"),
              Stream.runCollect,
            ),
          );
          yield* Fiber.join(turn1Fiber);
          expect(
            turn1Events.some(
              (event) =>
                event.type === "message.updated" &&
                event.message.role === "assistant" &&
                event.message.text.includes("prompt-not-blocked"),
            ),
          ).toBe(true);

          // Release Session 2's initialize() and verify Session 2 also finishes cleanly.
          releaseInit2();
          yield* Fiber.join(session2Fiber);
        }),
    );

    it.effect(
      "expires idle standbys cleanly without self-interrupting, releasing leases and temp dirs across repeated replenish cycles",
      () =>
        Effect.gen(function* () {
          const h = yield* makeCrossPlatformStandbyHarness({
            standbyPoolSize: 1,
            extraEnv: [{ name: "COBYTE_ANTIGRAVITY_STANDBY_IDLE_TTL_MS", value: "300" }],
          });
          const ws = yield* h.fs.makeTempDirectoryScoped({ prefix: "ag-ttl-ws-" });
          const modelSelection = { instanceId: h.instanceId, model: "gemini-test-low" };
          const policy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "approval-required",
            interactionMode: "default",
            cwd: ws,
          });

          for (const cycle of [1, 2] as const) {
            const expectedStandbyLaunchIndex = cycle * 2 - 1;
            const threadId = ThreadId.make(`thread-ag-ttl-${cycle}`);
            yield* Effect.scoped(
              Effect.gen(function* () {
                const session = yield* h.instance.orchestrationAdapter.openSession({
                  threadId,
                  providerSessionId: ProviderSessionId.make(`ps-ttl-${cycle}`),
                  modelSelection,
                  runtimePolicy: policy,
                });
                yield* session.ensureThread({ threadId, modelSelection, runtimePolicy: policy });
                yield* h.waitUntil(
                  () =>
                    h.agentLaunches.length >= expectedStandbyLaunchIndex + 1 &&
                    h.countLoggedMethod("auth/login") >= expectedStandbyLaunchIndex + 1,
                  `standby cycle ${cycle} parked`,
                );
              }),
            );

            const standby = h.agentLaunches[expectedStandbyLaunchIndex]!;
            // Wait for idle TTL expiry to kill the child, release its lease, and remove its temp dir.
            yield* standby.handle.exitCode.pipe(Effect.ignore);
            expect(yield* standby.handle.isRunning).toBe(false);
            yield* h.waitUntil(
              () =>
                h.getActiveLeases() === 0 &&
                (standby.tempDirectory === undefined || !NodeFS.existsSync(standby.tempDirectory)),
              `standby cycle ${cycle} lease and temp dir released`,
            );
            expect(h.leases).toHaveLength(expectedStandbyLaunchIndex + 1);
            expect(h.leases.every((record) => record.released)).toBe(true);
          }
        }),
    );

    it.effect.each(["health-check", "mcp-rebind"] as const)(
      "cleans up a dequeued standby with zero leaks when claim is interrupted during %s",
      (interruptStage) =>
        Effect.gen(function* () {
          const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
          let armed = false;
          const paused = yield* Deferred.make<void>();
          const neverRelease = yield* Deferred.make<void>();
          const h = yield* makeCrossPlatformStandbyHarness({
            standbyPoolSize: 1,
            onIsRunning: (launchIndex, rawHandle) =>
              Effect.suspend(() => {
                if (interruptStage === "health-check" && armed && launchIndex === 1) {
                  return Deferred.succeed(paused, undefined).pipe(
                    Effect.andThen(Deferred.await(neverRelease)),
                    Effect.andThen(rawHandle.isRunning),
                  );
                }
                return rawHandle.isRunning;
              }),
            onWriteFileString: (filePath) =>
              Effect.suspend(() => {
                if (
                  interruptStage === "mcp-rebind" &&
                  armed &&
                  filePath.endsWith(ANTIGRAVITY_STANDBY_MCP_CONFIG_FILENAME)
                ) {
                  return Deferred.succeed(paused, undefined).pipe(
                    Effect.andThen(Deferred.await(neverRelease)),
                  );
                }
                return Effect.void;
              }),
          });

          const ws1 = yield* h.fs.makeTempDirectoryScoped({ prefix: "ag-int-1-" });
          const ws2 = yield* h.fs.makeTempDirectoryScoped({ prefix: "ag-int-2-" });
          const modelSelection = { instanceId: h.instanceId, model: "gemini-test-low" };
          const policy1 = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "approval-required",
            interactionMode: "default",
            cwd: ws1,
          });
          const policy2 = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "approval-required",
            interactionMode: "default",
            cwd: ws2,
          });
          const thread1 = ThreadId.make(`thread-ag-int-1-${interruptStage}`);
          const thread2 = ThreadId.make(`thread-ag-int-2-${interruptStage}`);
          yield* mcpSessions.set({
            environmentId: EnvironmentId.make(`env-int-${interruptStage}`),
            threadId: thread2,
            providerSessionId: `mcp-int-${interruptStage}`,
            providerInstanceId: h.instanceId,
            endpoint: "http://127.0.0.1:43201/mcp",
            authorizationHeader: "Bearer token-int-2",
            browserToolsAvailable: false,
          });

          yield* Effect.scoped(
            Effect.gen(function* () {
              const session1 = yield* h.instance.orchestrationAdapter.openSession({
                threadId: thread1,
                providerSessionId: ProviderSessionId.make(`ps-int-1-${interruptStage}`),
                modelSelection,
                runtimePolicy: policy1,
              });
              yield* session1.ensureThread({
                threadId: thread1,
                modelSelection,
                runtimePolicy: policy1,
              });
              yield* h.waitUntil(
                () => h.agentLaunches.length >= 2 && h.countLoggedMethod("auth/login") >= 2,
                "standby parked before interrupt test",
              );
            }),
          );
          expect(h.getActiveLeases()).toBe(1);
          const standby1 = h.agentLaunches[1]!;

          armed = true;
          const claimFiber = yield* Effect.scoped(
            h.instance.orchestrationAdapter.openSession({
              threadId: thread2,
              providerSessionId: ProviderSessionId.make(`ps-int-2-${interruptStage}`),
              modelSelection,
              runtimePolicy: policy2,
            }),
          ).pipe(Effect.forkScoped);

          yield* Deferred.await(paused);
          yield* Fiber.interrupt(claimFiber);

          yield* standby1.handle.exitCode.pipe(Effect.ignore);
          expect(yield* standby1.handle.isRunning).toBe(false);
          yield* h.waitUntil(
            () =>
              h.getActiveLeases() === 0 &&
              (standby1.tempDirectory === undefined || !NodeFS.existsSync(standby1.tempDirectory)),
            `interrupted claim (${interruptStage}) released lease and temp dir`,
          );
          expect(h.leases.every((record) => record.released)).toBe(true);
        }),
    );

    it.effect(
      "races 2 concurrent claims on 1 standby with exactly 1 warm winner, 1 cold fallback, and zero leaks",
      () =>
        Effect.gen(function* () {
          const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
          let gateFirstRebind = false;
          const winnerInRebind = yield* Deferred.make<void>();
          const releaseWinnerRebind = yield* Deferred.make<void>();
          const driverScope = yield* Scope.make();
          const h = yield* makeCrossPlatformStandbyHarness({
            standbyPoolSize: 1,
            scope: driverScope,
            onWriteFileString: (filePath) =>
              Effect.suspend(() => {
                if (gateFirstRebind && filePath.endsWith(ANTIGRAVITY_STANDBY_MCP_CONFIG_FILENAME)) {
                  gateFirstRebind = false;
                  return Deferred.succeed(winnerInRebind, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseWinnerRebind)),
                  );
                }
                return Effect.void;
              }),
          });

          const ws1 = yield* h.fs.makeTempDirectoryScoped({ prefix: "ag-race-1-" });
          const wsA = yield* h.fs.makeTempDirectoryScoped({ prefix: "ag-race-a-" });
          const wsB = yield* h.fs.makeTempDirectoryScoped({ prefix: "ag-race-b-" });
          const modelSelection = { instanceId: h.instanceId, model: "gemini-test-low" };
          const policy1 = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "approval-required",
            interactionMode: "default",
            cwd: ws1,
          });
          const policyA = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "approval-required",
            interactionMode: "default",
            cwd: wsA,
          });
          const policyB = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "approval-required",
            interactionMode: "default",
            cwd: wsB,
          });
          const thread1 = ThreadId.make("thread-ag-race-1");
          const threadA = ThreadId.make("thread-ag-race-a");
          const threadB = ThreadId.make("thread-ag-race-b");
          yield* mcpSessions.set({
            environmentId: EnvironmentId.make("env-race-a"),
            threadId: threadA,
            providerSessionId: "mcp-race-a",
            providerInstanceId: h.instanceId,
            endpoint: "http://127.0.0.1:43301/mcp",
            authorizationHeader: "Bearer token-race-a",
            browserToolsAvailable: false,
          });
          yield* mcpSessions.set({
            environmentId: EnvironmentId.make("env-race-b"),
            threadId: threadB,
            providerSessionId: "mcp-race-b",
            providerInstanceId: h.instanceId,
            endpoint: "http://127.0.0.1:43302/mcp",
            authorizationHeader: "Bearer token-race-b",
            browserToolsAvailable: false,
          });

          yield* Effect.scoped(
            Effect.gen(function* () {
              const session1 = yield* h.instance.orchestrationAdapter.openSession({
                threadId: thread1,
                providerSessionId: ProviderSessionId.make("ps-race-1"),
                modelSelection,
                runtimePolicy: policy1,
              });
              yield* session1.ensureThread({
                threadId: thread1,
                modelSelection,
                runtimePolicy: policy1,
              });
              yield* h.waitUntil(
                () => h.agentLaunches.length >= 2 && h.countLoggedMethod("auth/login") >= 2,
                "standby parked before concurrent claim race",
              );
            }),
          );
          const standby1 = h.agentLaunches[1]!;
          const standby1ConfigPath = h.path.join(
            standby1.tempDirectory!,
            ANTIGRAVITY_STANDBY_MCP_CONFIG_FILENAME,
          );

          gateFirstRebind = true;
          const raceScope = yield* Scope.make();
          const startRaceSession = (
            threadId: ThreadId,
            providerSessionId: string,
            runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
          ) =>
            Effect.gen(function* () {
              const session = yield* h.instance.orchestrationAdapter.openSession({
                threadId,
                providerSessionId: ProviderSessionId.make(providerSessionId),
                modelSelection,
                runtimePolicy,
              });
              yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
            }).pipe(Effect.provideService(Scope.Scope, raceScope));

          const raceFiber = yield* Effect.all(
            [
              startRaceSession(threadA, "ps-race-a", policyA),
              startRaceSession(threadB, "ps-race-b", policyB),
            ],
            { concurrency: "unbounded" },
          ).pipe(Effect.forkScoped);

          // Winner holds standby #1 mid-rebind while the loser falls back to a cold spawn (launch #3).
          yield* Deferred.await(winnerInRebind);
          yield* h.waitUntil(() => h.agentLaunches.length >= 3, "loser fell back to cold spawn");
          yield* Deferred.succeed(releaseWinnerRebind, undefined);
          yield* Fiber.join(raceFiber);

          // Exactly one racer claimed standby #1; the other used cold launch #3.
          const winnerTarget = JSON.parse(yield* h.fs.readFileString(standby1ConfigPath)) as {
            readonly threadId: string;
          };
          expect([threadA, threadB]).toContain(winnerTarget.threadId);
          const coldFallback = h.agentLaunches[2]!;
          const loserThreadId = winnerTarget.threadId === threadA ? threadB : threadA;
          expect(coldFallback.environment.COBYTE_THREAD_ID).toBe(loserThreadId);

          // Closing both sessions and the driver releases every process, lease, and temp dir.
          yield* Scope.close(raceScope, Exit.void);
          yield* Scope.close(driverScope, Exit.void);
          for (const launch of h.agentLaunches) {
            yield* launch.handle.exitCode.pipe(Effect.ignore);
            expect(yield* launch.handle.isRunning).toBe(false);
          }
          yield* h.waitUntil(() => h.getActiveLeases() === 0, "all race leases released");
          expect(h.leases.every((record) => record.released)).toBe(true);
        }),
    );

    it.effect(
      "immediately releases the installation lease and deletes acp-mcp-target.json on claimed standby crash while keeping session open",
      () =>
        Effect.gen(function* () {
          const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
          const driverScope = yield* Scope.make();
          const h = yield* makeCrossPlatformStandbyHarness({
            standbyPoolSize: 1,
            scope: driverScope,
            extraEnv: [{ name: "COBYTE_ACP_HANG_PROMPT_FOREVER", value: "1" }],
          });

          const ws1 = yield* h.fs.makeTempDirectoryScoped({ prefix: "ag-crash-1-" });
          const ws2 = yield* h.fs.makeTempDirectoryScoped({ prefix: "ag-crash-2-" });
          const modelSelection = { instanceId: h.instanceId, model: "gemini-test-low" };
          const policy1 = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "approval-required",
            interactionMode: "default",
            cwd: ws1,
          });
          const policy2 = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "approval-required",
            interactionMode: "default",
            cwd: ws2,
          });
          const thread1 = ThreadId.make("thread-ag-crash-1");
          const thread2 = ThreadId.make("thread-ag-crash-2");
          yield* mcpSessions.set({
            environmentId: EnvironmentId.make("env-crash-2"),
            threadId: thread2,
            providerSessionId: "mcp-crash-2",
            providerInstanceId: h.instanceId,
            endpoint: "http://127.0.0.1:43402/mcp",
            authorizationHeader: "Bearer token-crash-2",
            browserToolsAvailable: false,
          });

          yield* Effect.scoped(
            Effect.gen(function* () {
              const session1 = yield* h.instance.orchestrationAdapter.openSession({
                threadId: thread1,
                providerSessionId: ProviderSessionId.make("ps-crash-1"),
                modelSelection,
                runtimePolicy: policy1,
              });
              yield* session1.ensureThread({
                threadId: thread1,
                modelSelection,
                runtimePolicy: policy1,
              });
              yield* h.waitUntil(
                () => h.agentLaunches.length >= 2 && h.countLoggedMethod("auth/login") >= 2,
                "standby parked before claimed crash",
              );
            }),
          );
          const standby1 = h.agentLaunches[1]!;
          const standby1Lease = h.leases[1]!;
          const standby1ConfigPath = h.path.join(
            standby1.tempDirectory!,
            ANTIGRAVITY_STANDBY_MCP_CONFIG_FILENAME,
          );

          const session2Scope = yield* Scope.make();
          const session2 = yield* h.instance.orchestrationAdapter
            .openSession({
              threadId: thread2,
              providerSessionId: ProviderSessionId.make("ps-crash-2"),
              modelSelection,
              runtimePolicy: policy2,
            })
            .pipe(Effect.provideService(Scope.Scope, session2Scope));
          const providerThread2 = yield* session2.ensureThread({
            threadId: thread2,
            modelSelection,
            runtimePolicy: policy2,
          });
          expect(standby1Lease.released).toBe(false);
          expect(yield* h.fs.exists(standby1ConfigPath)).toBe(true);

          const terminalEvents: Array<unknown> = [];
          const eventCollector = yield* session2.events.pipe(
            Stream.runForEach((event) =>
              Effect.sync(() => {
                if (event.type === "turn.terminal") {
                  terminalEvents.push(event);
                }
              }),
            ),
            Effect.forkScoped,
          );
          const turnFiber = yield* session2
            .startTurn(
              makeTurnInput({
                threadId: thread2,
                providerThread: providerThread2,
                instanceId: h.instanceId,
                now: yield* DateTime.now,
                messageText: "hang until killed",
                modelSelection,
                runtimePolicy: policy2,
              }),
            )
            .pipe(Effect.forkScoped);
          yield* h.waitUntil(() => h.countLoggedMethod("session/prompt") >= 1, "prompt started");

          // Crash the claimed standby while keeping session2Scope open.
          yield* standby1.handle.kill({ forceKillAfter: "1 second" }).pipe(Effect.ignore);
          yield* standby1.handle.exitCode.pipe(Effect.ignore);
          yield* Fiber.await(turnFiber).pipe(Effect.ignore);

          // Outer standby scope closes immediately: lease released, acp-mcp-target.json deleted,
          // and exactly one termination notification delivered while session2Scope stays open.
          yield* h.waitUntil(
            () =>
              standby1Lease.released &&
              !NodeFS.existsSync(standby1ConfigPath) &&
              !NodeFS.existsSync(standby1.tempDirectory!) &&
              terminalEvents.length === 1,
            "claimed crash released lease, deleted mcp target, and notified once",
          );
          expect(standby1Lease.released).toBe(true);
          expect(NodeFS.existsSync(standby1ConfigPath)).toBe(false);
          expect(terminalEvents).toHaveLength(1);

          // Closing session2Scope later is idempotent and emits no duplicate termination.
          yield* Scope.close(session2Scope, Exit.void);
          yield* Fiber.interrupt(eventCollector).pipe(Effect.ignore);
          expect(terminalEvents).toHaveLength(1);
          yield* Scope.close(driverScope, Exit.void);
          yield* h.waitUntil(() => h.getActiveLeases() === 0, "all crash-test leases released");
        }),
    );
  },
);
