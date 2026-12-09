import * as McpProviderSessions from "@cobyte/provider-core/server/McpProviderSessions";
import {
  AntigravitySettings,
  ProviderDriverKind,
  ProviderSetupError,
  RuntimeMode,
  settingsSecretLiteral,
} from "@cobyte/contracts";
import { writeFileStringAtomically } from "@cobyte/shared/atomicWrite";
import * as HostProcess from "@cobyte/shared/HostProcess";
import { resolveSelfInvocation } from "@cobyte/shared/nodeRuntime";
import {
  NodeRuntimeUnavailableError,
  nodeRuntimeUnavailableMessage,
} from "@cobyte/shared/nodeRuntime";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { HttpClient } from "effect/http";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as AcpErrors from "effect-acp/errors";

import * as ProviderHost from "@cobyte/provider-core/server/ProviderHost";
import {
  isAntigravityTextGenerationAvailable,
  makeAntigravityTextGeneration,
} from "../../textGeneration/AntigravityTextGeneration.ts";
import { makeAntigravityAuth, type AntigravityAuth } from "../AntigravityAuth.ts";
import * as AntigravityInstallation from "../AntigravityInstallation.ts";
import { brokenRuntimeError } from "../providerCompatibility.ts";
import * as AntigravityUsage from "./AntigravityUsage.ts";
import {
  antigravityAuthConfigIssue,
  antigravityAuthLabel,
  antigravityAuthUsesBrowser,
  buildAntigravityAcpSpawnInput,
  buildAntigravityStandbyEnvironment,
  canRebindAntigravityThreadEnvironment,
  isAntigravitySignInRequiredError,
  prepareAntigravityProfile,
  prepareAntigravityStandbyMcpLauncher,
  rebindAntigravityStandbyMcpTarget,
  resolveAntigravityInstanceDirectories,
  type AntigravityAuthConfig,
} from "../antigravityAuthSupport.ts";
import {
  antigravityModelOptions,
  antigravitySessionMeta,
  antigravitySessionMode,
  antigravityThinkingConfig,
  makeAntigravityAcpRuntime,
  type AntigravityAcpRuntimeInput,
} from "../acp/AntigravityAcpSupport.ts";
import type * as AcpSessionRuntime from "@cobyte/provider-acp/server/AcpSessionRuntime";
import type { ServerProviderDraft } from "@cobyte/provider-core/server/snapshotProbe";
import {
  removeAntigravitySessionFiles,
  retireAntigravityRuntimeTempDirs,
} from "../acp/AntigravitySessionFiles.ts";
import * as IdAllocator from "@cobyte/provider-core/server/IdAllocator";
import * as ProviderContinuationRequests from "@cobyte/provider-core/server/ProviderContinuationRequests";
import {
  makeAntigravityAdapterV2,
  type AntigravityAdapterV2RuntimeInput,
} from "../../orchestration-v2/Adapters/AntigravityAdapterV2.ts";
import { makeAcpNativeLoggerFactory } from "@cobyte/provider-acp/server/nativeLogging";
import { ProviderDriverError } from "../Errors.ts";
import { makeAntigravityProvider } from "../AntigravityProvider.ts";
import { readAntigravityKeyringToken } from "../antigravityKeyring.ts";
import { makeAntigravityUsageProbe } from "../antigravityUsageLimits.ts";
import * as ProviderEventLoggers from "@cobyte/provider-core/server/ProviderEventLoggers";
import * as ModelCatalog from "@cobyte/provider-core/server/ModelCatalog";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@cobyte/provider-core/server/driver";
import { mergeProviderInstanceEnvironment } from "@cobyte/provider-core/server/instanceEnvironment";
import { withInstanceIdentity } from "@cobyte/provider-core/server/instanceIdentity";
import { discoverAntigravitySkills, resolveAntigravityUserHome } from "./AntigravitySkills.ts";

const DRIVER = ProviderDriverKind.make("antigravity");
const decodeSettings = Schema.decodeSync(AntigravitySettings);
const isNodeRuntimeUnavailableError = Schema.is(NodeRuntimeUnavailableError);
const isAcpRequestError = Schema.is(AcpErrors.AcpRequestError);
const isProviderSetupError = Schema.is(ProviderSetupError);
const isAcpErrorDetails = Schema.is(Schema.Struct({ details: Schema.String }));
const RememberedRuntimeModes = Schema.fromJsonString(
  Schema.Struct({ authMethod: Schema.String, modes: Schema.Array(RuntimeMode) }),
);
const decodeRememberedRuntimeModes = Schema.decodeUnknownOption(RememberedRuntimeModes);
const encodeRememberedRuntimeModes = Schema.encodeSync(RememberedRuntimeModes);
const REFRESH_FAILED =
  "Could not refresh Antigravity models. The previous model list is unchanged.";
const PYTHON_SOCKS_REQUIRED = "python-socks is required to use a SOCKS proxy";
const DEFAULT_STANDBY_IDLE_TTL = Duration.minutes(10);
const MAX_STANDBY_POOL_SIZE = 4;
const DEFAULT_STANDBY_CLIENT_CAPABILITIES: NonNullable<
  AntigravityAdapterV2RuntimeInput["clientCapabilities"]
> = {
  fs: { readTextFile: true, writeTextFile: false },
  terminal: false,
  elicitation: { form: {} },
};

function readEnvCaseInsensitive(env: NodeJS.ProcessEnv, key: string): string | undefined {
  if (env[key] !== undefined) return env[key];
  const upper = key.toUpperCase();
  for (const [candidate, value] of Object.entries(env)) {
    if (candidate.toUpperCase() === upper && value !== undefined) return value;
  }
  return undefined;
}

function resolveAntigravityStandbyPoolSize(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): number {
  const raw =
    readEnvCaseInsensitive(env, "COBYTE_ANTIGRAVITY_STANDBY_POOL_SIZE") ??
    process.env.COBYTE_ANTIGRAVITY_STANDBY_POOL_SIZE;
  if (raw !== undefined && raw.trim().length > 0) {
    const parsed = Number.parseInt(raw.trim(), 10);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.min(parsed, MAX_STANDBY_POOL_SIZE);
    }
  }
  if (env.VITEST !== undefined || process.env.VITEST !== undefined) {
    return 0;
  }
  return platform === "win32" ? 1 : 0;
}

function resolveAntigravityStandbyIdleTtl(env: NodeJS.ProcessEnv): Duration.Duration {
  const raw =
    readEnvCaseInsensitive(env, "COBYTE_ANTIGRAVITY_STANDBY_IDLE_TTL_MS") ??
    process.env.COBYTE_ANTIGRAVITY_STANDBY_IDLE_TTL_MS;
  if (raw !== undefined && raw.trim().length > 0) {
    const parsed = Number.parseInt(raw.trim(), 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Duration.millis(parsed);
    }
  }
  return DEFAULT_STANDBY_IDLE_TTL;
}

function effectiveAntigravityClientCapabilities(
  input: Pick<AntigravityAdapterV2RuntimeInput, "clientCapabilities" | "clientFileReads">,
): NonNullable<AntigravityAdapterV2RuntimeInput["clientCapabilities"]> {
  return {
    ...input.clientCapabilities,
    fs: {
      readTextFile: input.clientFileReads === true,
      writeTextFile: false,
    },
    terminal: false,
  };
}

function clientCapabilitiesKey(
  capabilities: NonNullable<AntigravityAdapterV2RuntimeInput["clientCapabilities"]>,
): string {
  return JSON.stringify(capabilities);
}

// Keep upstream diagnostics in cause; only recognized, fixed text reaches clients.
function refreshFailureDetail(cause: unknown) {
  return isAcpRequestError(cause) &&
    cause.operation === "receive-response" &&
    isAcpErrorDetails(cause.data) &&
    cause.data.details.includes(PYTHON_SOCKS_REQUIRED)
    ? `${REFRESH_FAILED} Antigravity reported: ${PYTHON_SOCKS_REQUIRED}`
    : REFRESH_FAILED;
}

export type AntigravityDriverEnv =
  | AntigravityInstallation.AntigravityInstallation
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | Digest.Digest
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | ModelCatalog.ModelCatalog
  | Path.Path
  | ProviderEventLoggers.ProviderEventLoggers;

export const AntigravityDriver: ProviderDriver<
  AntigravitySettings,
  AntigravityDriverEnv,
  AntigravityUsage.AntigravityUsage
> = {
  driverKind: DRIVER,
  metadata: { displayName: "Antigravity", supportsMultipleInstances: true },
  configSchema: AntigravitySettings,
  defaultConfig: () => decodeSettings({}),
  usage: AntigravityUsage.antigravityUsageReader,
  create: Effect.fn("AntigravityDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const digest = yield* Digest.Digest;
    const random = yield* SecureRandom.SecureRandom;
    const fileSystem = yield* FileSystem.FileSystem;
    const httpClient = yield* HttpClient.HttpClient;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const host = yield* ProviderHost.ProviderHost;
    const selfInvocation = yield* resolveSelfInvocation();
    const installation = yield* AntigravityInstallation.AntigravityInstallation;
    const loggers = yield* ProviderEventLoggers.ProviderEventLoggers;
    const modelCatalog = yield* ModelCatalog.ModelCatalog;
    const currentCatalog = modelCatalog.current(DRIVER);
    const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
    const makeNativeLogger = yield* makeAcpNativeLoggerFactory();
    const settings = { ...config, enabled } satisfies AntigravitySettings;
    const auth: AntigravityAuthConfig = {
      authMethod: settings.authMethod,
      // The instance registry has already read a referenced key from its secret provider.
      apiKey: settingsSecretLiteral(settings.apiKey),
      gcpProject: settings.gcpProject,
      gcpLocation: settings.gcpLocation,
    };
    const authConfigIssue = antigravityAuthConfigIssue(auth);
    const processEnvironment = yield* mergeProviderInstanceEnvironment(environment);
    const platform = yield* HostProcess.Platform;
    const driverScope = yield* Effect.scope;
    const coldStartGate = yield* Semaphore.make(1);
    const standbyPoolSize = resolveAntigravityStandbyPoolSize(processEnvironment, platform);
    const standbyIdleTtl = resolveAntigravityStandbyIdleTtl(processEnvironment);
    const userHome = resolveAntigravityUserHome(
      platform,
      processEnvironment,
      yield* HostProcess.HomeDirectory,
    );
    const directories = yield* resolveAntigravityInstanceDirectories(
      host.paths.stateDir,
      instanceId,
    ).pipe(
      Effect.provideService(Digest.Digest, digest),
      Effect.provideService(Path.Path, path),
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER,
            instanceId,
            detail: "Could not resolve the Antigravity profile directory.",
            cause,
          }),
      ),
    );
    const profileDirectory = directories.profile;
    // Only a session reports whether agy offers Auto, so keep the last answer across restarts.
    const runtimeModesPath = path.join(profileDirectory, "t3-runtime-modes.json");
    const rememberedRuntimeModes = yield* fileSystem.readFileString(runtimeModesPath).pipe(
      Effect.map((contents) =>
        decodeRememberedRuntimeModes(contents).pipe(
          Option.filter((saved) => saved.authMethod === auth.authMethod),
          Option.map((saved) => saved.modes),
          Option.getOrUndefined,
        ),
      ),
      Effect.orElseSucceed(() => undefined),
    );
    for (const directory of [
      directories.runtimeTemp,
      path.join(profileDirectory, "antigravity-acp", "tmp"),
    ]) {
      const removeRetired = yield* retireAntigravityRuntimeTempDirs(directory).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
      yield* Effect.forkScoped(removeRetired);
    }
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: DRIVER,
      instanceId,
    });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: DRIVER,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const classifyModels = (draft: ServerProviderDraft) =>
      currentCatalog.pipe(
        Effect.map((catalog) => stampIdentity(ModelCatalog.applyModelCatalog(draft, catalog))),
      );

    const prepareSpawn = Effect.fn("AntigravityDriver.prepareSpawn")(function* (
      cwd: string,
      baseEnv: NodeJS.ProcessEnv,
      transformBaseEnv?: (input: {
        readonly baseEnv: NodeJS.ProcessEnv;
        readonly runtimeTempDirectory: string;
      }) => NodeJS.ProcessEnv,
    ): Effect.fn.Return<
      {
        readonly executable: AntigravityInstallation.AntigravityExecutable;
        readonly runtimeTempDirectory: string;
        readonly spawn: AcpSessionRuntime.AcpSpawnInput;
      },
      AcpErrors.AcpError | ProviderSetupError,
      Scope.Scope
    > {
      if (authConfigIssue !== null) {
        return yield* new ProviderSetupError({
          instanceId,
          operation: "configure",
          detail: authConfigIssue,
        });
      }
      const executable = yield* installation.acquire(settings.binaryPath, processEnvironment).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderSetupError({
              instanceId,
              operation: "resolve",
              detail: cause.detail,
              cause,
            }),
        ),
      );
      const profile = yield* prepareAntigravityProfile({
        profileDirectory,
        baseEnv: processEnvironment,
        auth,
        userHome,
        tempDirectory: directories.runtimeTemp,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.mapError((cause) =>
          isNodeRuntimeUnavailableError(cause.cause)
            ? new ProviderSetupError({
                instanceId,
                operation: "start",
                detail: nodeRuntimeUnavailableMessage("Antigravity sign-in"),
                cause,
              })
            : cause,
        ),
      );
      // Use one directory per process; shared cleanup could delete files another session still reads.
      // Remove after the child dies, best-effort on Windows where handles may outlive the kill;
      // the next driver start sweeps leftovers.
      const runtimeTempDirectory = yield* Effect.acquireRelease(
        fileSystem.makeTempDirectory({ directory: profile.tempDirectory, prefix: "run-" }).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderSetupError({
                instanceId,
                operation: "start",
                detail: "Could not create an Antigravity runtime temp directory.",
                cause,
              }),
          ),
        ),
        (directory) =>
          fileSystem
            .remove(directory, { recursive: true, force: true })
            .pipe(
              Effect.catch(() =>
                Effect.logWarning("Could not remove an Antigravity runtime temp directory."),
              ),
            ),
      );
      const effectiveBaseEnv = transformBaseEnv
        ? transformBaseEnv({ baseEnv, runtimeTempDirectory })
        : baseEnv;
      return {
        executable,
        runtimeTempDirectory,
        spawn: buildAntigravityAcpSpawnInput({
          installation: executable,
          profile,
          cwd,
          baseEnv: effectiveBaseEnv,
          auth,
          runtimeTempDirectory,
        }),
      };
    });

    const checkCompatible = Effect.fn("AntigravityDriver.checkCompatible")(function* (
      initialized: EffectAcpSchema.InitializeResponse,
      executable: AntigravityInstallation.AntigravityExecutable,
    ) {
      // A custom or PATH executable has no version until it answers initialize.
      const version = initialized.agentInfo?.version;
      const advisory = version ? yield* installation.compatibility(version) : undefined;
      const refused =
        version &&
        brokenRuntimeError({
          instanceId,
          name: "Antigravity",
          version,
          advisory,
          action:
            executable.source === "managed"
              ? "Update it in Antigravity setup"
              : `Update the Antigravity executable at ${executable.executablePath}`,
        });
      if (refused) {
        return yield* new AcpErrors.AcpTransportError({ detail: refused.detail, cause: refused });
      }
    });

    const wrapRuntime = (
      runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
      executable: AntigravityInstallation.AntigravityExecutable,
      onAuthorizationUrl: AntigravityAcpRuntimeInput["onAuthorizationUrl"],
      onSignInRequired: Effect.Effect<void>,
    ): AcpSessionRuntime.AcpSessionRuntime["Service"] => ({
      ...runtime,
      setMode: (modeId: string) =>
        runtime.getModeState.pipe(
          Effect.flatMap((modeState) => runtime.setMode(antigravitySessionMode(modeId, modeState))),
        ),
      start: Effect.fn("AntigravityDriver.startCompatible")(
        function* (overrides?: AcpSessionRuntime.AcpSessionBindOptions) {
          const initialized = yield* runtime.initialize();
          yield* checkCompatible(initialized, executable);
          return yield* runtime.start(overrides);
        },
        Effect.tapError((cause): Effect.Effect<void> =>
          onAuthorizationUrl === undefined && isAntigravitySignInRequiredError(cause)
            ? onSignInRequired
            : Effect.void,
        ),
      ),
    });

    const makeRuntime = Effect.fn("AntigravityDriver.makeRuntime")(function* (
      input: AntigravityAdapterV2RuntimeInput,
    ): Effect.fn.Return<
      AcpSessionRuntime.AcpSessionRuntime["Service"],
      AcpErrors.AcpError | ProviderSetupError,
      Scope.Scope
    > {
      // `buildAntigravityAcpSpawnInput` sets `extendEnv: false`, so thread variables only reach the
      // agent's shell through `baseEnv`.
      const { processEnvironment: threadEnvironment, ...runtimeInput } = input;
      const { executable, spawn } = yield* prepareSpawn(
        runtimeInput.cwd,
        threadEnvironment === undefined
          ? processEnvironment
          : { ...processEnvironment, ...threadEnvironment },
      );
      const runtime = yield* makeAntigravityAcpRuntime({
        ...runtimeInput,
        runtimeVersion: executable.version,
        authMethod: auth.authMethod,
        childProcessSpawner: spawner,
        spawn,
      }).pipe(Effect.provideService(SecureRandom.SecureRandom, random));
      return wrapRuntime(
        runtime,
        executable,
        runtimeInput.onAuthorizationUrl,
        Effect.suspend(() => provider.onAuthRequired),
      );
    });

    const makeDisposableRuntime = Effect.fn("AntigravityDriver.makeDisposableRuntime")(function* (
      input: Pick<AntigravityAcpRuntimeInput, "onAuthorizationUrl">,
    ) {
      const cwd = yield* fileSystem
        .makeTempDirectoryScoped({ prefix: "t3-antigravity-setup-" })
        .pipe(
          Effect.mapError(
            () =>
              new ProviderSetupError({
                instanceId,
                operation: "start",
                detail: "Could not create an Antigravity setup workspace.",
              }),
          ),
        );
      let sessionId: string | undefined;
      yield* Effect.addFinalizer(() =>
        removeAntigravitySessionFiles({
          profileDirectory,
          sessionId,
          cwd,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        ),
      );
      const runtime = yield* makeRuntime({
        cwd,
        mcpServers: [],
        ...(input.onAuthorizationUrl ? { onAuthorizationUrl: input.onAuthorizationUrl } : {}),
      });
      return {
        ...runtime,
        start: () =>
          runtime.start().pipe(
            Effect.tap((started) =>
              Effect.sync(() => {
                sessionId = started.sessionId;
              }),
            ),
          ),
      };
    });

    // The agy CLI ignores T3's browser helper during ACP `authenticate`, so Google sign-in runs its
    // remote-friendly `--login`, which stores the sign-in where the ACP process reads it.
    const codeLogin = Effect.fn("AntigravityDriver.codeLogin")(function* (input: {
      readonly onAuthorizationUrl: (url: string) => Effect.Effect<void, AcpErrors.AcpError>;
    }) {
      if (auth.authMethod !== "oauth-personal") return undefined;
      const cwd = yield* fileSystem
        .makeTempDirectoryScoped({ prefix: "t3-antigravity-login-" })
        .pipe(
          Effect.mapError(
            () =>
              new ProviderSetupError({
                instanceId,
                operation: "start",
                detail: "Could not create an Antigravity setup workspace.",
              }),
          ),
        );
      const { spawn } = yield* prepareSpawn(cwd, processEnvironment);
      const failed = (detail: string, cause?: unknown) =>
        new ProviderSetupError({ instanceId, operation: "start", detail, cause });
      // Without a display it prints the link only, instead of opening a browser on this machine.
      const { DISPLAY: _display, WAYLAND_DISPLAY: _wayland, ...env } = spawn.env ?? {};
      const child = yield* spawner
        .spawn(
          ChildProcess.make(spawn.command, [...spawn.args, "--login"], {
            cwd,
            env,
            extendEnv: false,
            shell: false,
          }),
        )
        .pipe(Effect.mapError((cause) => failed("Could not start Antigravity sign-in.", cause)));
      const code = yield* Deferred.make<string>();
      yield* Stream.fromEffect(Deferred.await(code)).pipe(
        Stream.map((response) => `${response}\n`),
        Stream.encodeText,
        Stream.run(child.stdin),
        Effect.ignore,
        Effect.forkScoped,
      );
      const output = yield* child.stdout.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.map((line) => line.trim()),
        Stream.runForEach((line) =>
          line.startsWith("https://accounts.google.com/")
            ? input.onAuthorizationUrl(line)
            : Effect.void,
        ),
        Effect.forkScoped,
      );
      yield* Stream.runDrain(child.stderr).pipe(Effect.ignore, Effect.forkScoped);
      return {
        submit: (response: string) => Deferred.succeed(code, response).pipe(Effect.asVoid),
        completed: Effect.gen(function* () {
          // Stdout closes when the process exits, or this fails first on an unusable link.
          yield* Fiber.join(output).pipe(
            Effect.mapError((cause) =>
              failed("Antigravity returned an invalid Google sign-in link.", cause),
            ),
          );
          const exitCode = yield* child.exitCode.pipe(
            Effect.mapError((cause) => failed("Antigravity sign-in stopped unexpectedly.", cause)),
          );
          if (Number(exitCode) !== 0) {
            return yield* failed(
              "Antigravity could not finish Google sign-in. Start sign-in again.",
            );
          }
        }),
      };
    });

    const publishCatalog = Effect.fn("AntigravityDriver.publishCatalog")(function* (
      started: AcpSessionRuntime.AcpSessionRuntimeStartResult,
      runtime: Pick<
        AcpSessionRuntime.AcpSessionRuntime["Service"],
        "getEvents" | "drainEvents" | "setModel"
      >,
    ) {
      yield* provider.onSessionStarted(started);
      yield* authFlow.onSignedInElsewhere;
      yield* Stream.runForEach(runtime.getEvents(), (event) => {
        if (event._tag === "EventStreamBarrier") {
          return Deferred.succeed(event.acknowledge, undefined).pipe(Effect.asVoid);
        }
        if (event._tag === "ConfigOptionsUpdated") {
          return provider.onConfigOptionsUpdated(event.configOptions);
        }
        return event._tag === "AvailableCommandsUpdated"
          ? provider.onAvailableCommands(event.availableCommands)
          : Effect.void;
      }).pipe(Effect.forkScoped);
      // Thinking levels differ per model and are reported only for the selected one.
      const configOptions = started.sessionSetupResult.configOptions ?? [];
      const current = configOptions.find((option) => option.id === "model")?.currentValue;
      if (antigravityThinkingConfig(configOptions) !== undefined && typeof current === "string") {
        for (const model of [...antigravityModelOptions(configOptions), { value: current }]) {
          yield* runtime.setModel(model.value).pipe(Effect.ignore);
        }
      }
      yield* runtime.drainEvents;
    }, Effect.scoped);

    const authFlow: AntigravityAuth = yield* makeAntigravityAuth({
      instanceId,
      makeRuntime: makeDisposableRuntime,
      // A new sign-in may be another account; drop any in-flight quota read first.
      onAuthenticated: (started, runtime) =>
        Effect.suspend(() => provider.onSignedIn).pipe(
          Effect.andThen(publishCatalog(started, runtime)),
        ),
      onSignedOut: Effect.suspend(() => standbyPool.disposeAll).pipe(
        Effect.andThen(Effect.suspend(() => provider.onSignedOut)),
      ),
      usesBrowser: antigravityAuthUsesBrowser(auth.authMethod),
      codeLogin,
    });

    interface ParkedStandby {
      readonly scope: Scope.Closeable;
      readonly executable: AntigravityInstallation.AntigravityExecutable;
      readonly runtimeTempDirectory: string;
      readonly runtime: AcpSessionRuntime.AcpSessionRuntime["Service"];
      readonly initializeResult: EffectAcpSchema.InitializeResponse;
      readonly capabilitiesKey: string;
      readonly childHandle: ChildProcessSpawner.ChildProcessHandle | undefined;
      readonly closeScopeOnce: (exit?: Exit.Exit<unknown, unknown>) => Effect.Effect<void>;
      idleTimer: Fiber.Fiber<void> | undefined;
      claimed: boolean;
      disposed: boolean;
    }

    const parkedStandbys: Array<ParkedStandby> = [];
    const inFlightStandbyDisposals = new Set<Fiber.Fiber<void>>();
    let warmingStandby:
      | { readonly done: Deferred.Deferred<void>; fiber: Fiber.Fiber<void> | undefined }
      | undefined;
    let standbyClosed = false;
    let lastLiveClientCapabilities = DEFAULT_STANDBY_CLIENT_CAPABILITIES;

    const makeCloseScopeOnce = (scope: Scope.Closeable) => {
      let closeStarted = false;
      const closeDone = Deferred.makeUnsafe<void>();
      return (exit: Exit.Exit<unknown, unknown> = Exit.void): Effect.Effect<void> =>
        Effect.uninterruptible(
          Effect.suspend(() => {
            if (closeStarted) {
              return Deferred.await(closeDone);
            }
            closeStarted = true;
            return Scope.close(scope, exit).pipe(
              Effect.ignore,
              Effect.ensuring(Deferred.succeed(closeDone, undefined).pipe(Effect.asVoid)),
            );
          }),
        );
    };

    const detachParkedStandby = (entry: ParkedStandby): Fiber.Fiber<void> | undefined => {
      entry.disposed = true;
      const index = parkedStandbys.indexOf(entry);
      if (index !== -1) parkedStandbys.splice(index, 1);
      const timer = entry.idleTimer;
      entry.idleTimer = undefined;
      return timer;
    };

    const disposeStandby = (entry: ParkedStandby): Effect.Effect<void> =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          if (entry.disposed) {
            return yield* entry.closeScopeOnce(Exit.void);
          }
          const timer = detachParkedStandby(entry);
          const currentFiber = yield* Effect.fiber;
          if (timer !== undefined && timer !== currentFiber) {
            yield* Fiber.interrupt(timer).pipe(Effect.ignore);
          }
          yield* entry.closeScopeOnce(Exit.void);
        }),
      );

    const disposeStandbyInBackground = (entry: ParkedStandby): Effect.Effect<void> =>
      Effect.suspend(() => {
        if (entry.claimed || entry.disposed) return Effect.void;
        const timer = detachParkedStandby(entry);
        return Effect.uninterruptible(
          Effect.gen(function* () {
            let fiber: Fiber.Fiber<void> | undefined;
            fiber = yield* Effect.uninterruptible(
              (timer !== undefined ? Fiber.interrupt(timer).pipe(Effect.ignore) : Effect.void).pipe(
                Effect.andThen(entry.closeScopeOnce(Exit.void)),
                Effect.ensuring(
                  Effect.sync(() => {
                    if (fiber !== undefined) inFlightStandbyDisposals.delete(fiber);
                  }),
                ),
              ),
            ).pipe(Effect.forkDetach);
            inFlightStandbyDisposals.add(fiber);
          }),
        );
      });

    const disposeAllStandbys: Effect.Effect<void> = Effect.uninterruptible(
      Effect.suspend(() => {
        const currentWarming = warmingStandby;
        warmingStandby = undefined;
        const snapshot = parkedStandbys.splice(0, parkedStandbys.length);
        const pendingDisposals = Array.from(inFlightStandbyDisposals);
        return Effect.gen(function* () {
          if (currentWarming?.fiber !== undefined) {
            yield* Fiber.interrupt(currentWarming.fiber).pipe(Effect.ignore);
          }
          yield* Effect.forEach(snapshot, disposeStandby, {
            discard: true,
            concurrency: "unbounded",
          });
          yield* Effect.forEach(
            pendingDisposals,
            (fiber) => Fiber.await(fiber).pipe(Effect.ignore),
            {
              discard: true,
              concurrency: "unbounded",
            },
          );
        });
      }),
    );

    yield* Scope.addFinalizer(
      driverScope,
      Effect.sync(() => {
        standbyClosed = true;
      }).pipe(Effect.andThen(disposeAllStandbys)),
    );

    const warmOneStandby = Effect.fn("AntigravityDriver.warmOneStandby")(function* (
      capabilities: NonNullable<AntigravityAdapterV2RuntimeInput["clientCapabilities"]>,
    ) {
      if (
        standbyClosed ||
        standbyPoolSize <= 0 ||
        parkedStandbys.length >= standbyPoolSize ||
        authConfigIssue !== null
      ) {
        return;
      }
      const standbyScope = yield* Scope.make();
      const closeScopeOnce = makeCloseScopeOnce(standbyScope);
      let entry: ParkedStandby | undefined;
      let parked = false;
      const stopStandby = Effect.suspend(() =>
        entry !== undefined ? disposeStandby(entry) : closeScopeOnce(Exit.void),
      );
      const warmBody = coldStartGate.withPermits(1)(
        Effect.gen(function* () {
          if (standbyClosed || parkedStandbys.length >= standbyPoolSize) {
            return;
          }
          const { executable, runtimeTempDirectory, spawn } = yield* prepareSpawn(
            profileDirectory,
            processEnvironment,
            ({ baseEnv, runtimeTempDirectory: tempDir }) =>
              buildAntigravityStandbyEnvironment({
                baseEnv,
                selfInvocation,
                runtimeTempDirectory: tempDir,
                platform,
                path,
              }),
          );
          yield* prepareAntigravityStandbyMcpLauncher({
            runtimeTempDirectory,
            platform,
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
          );
          let childHandle: ChildProcessSpawner.ChildProcessHandle | undefined;
          const trackingSpawner = ChildProcessSpawner.make((command) =>
            spawner.spawn(command).pipe(
              Effect.tap((handle) =>
                Effect.sync(() => {
                  childHandle = handle;
                }),
              ),
            ),
          );
          const runtime = yield* makeAntigravityAcpRuntime({
            cwd: runtimeTempDirectory,
            mcpServers: [],
            clientFileReads: true,
            clientCapabilities: capabilities,
            runtimeVersion: executable.version,
            authMethod: auth.authMethod,
            childProcessSpawner: trackingSpawner,
            spawn,
            protocolLogging: { logIncoming: false, logOutgoing: false, logger: () => Effect.void },
            onTermination: () =>
              Effect.suspend(() =>
                entry !== undefined && !entry.claimed
                  ? disposeStandbyInBackground(entry)
                  : Effect.void,
              ),
          }).pipe(Effect.provideService(SecureRandom.SecureRandom, random));
          const initializeResult = yield* runtime.initialize();
          yield* checkCompatible(initializeResult, executable);
          if (initializeResult.agentCapabilities?.mcpCapabilities?.http !== true) {
            return;
          }
          yield* runtime.prewarm?.() ?? Effect.void;
          const connected = yield* runtime.isConnected ?? Effect.succeed(true);
          const running =
            childHandle === undefined
              ? true
              : yield* childHandle.isRunning.pipe(Effect.orElseSucceed(() => false));
          if (!connected || !running || standbyClosed || parkedStandbys.length >= standbyPoolSize) {
            return;
          }
          const created: ParkedStandby = {
            scope: standbyScope,
            executable,
            runtimeTempDirectory,
            runtime,
            initializeResult,
            capabilitiesKey: clientCapabilitiesKey(capabilities),
            childHandle,
            closeScopeOnce,
            idleTimer: undefined,
            claimed: false,
            disposed: false,
          };
          // Fork idleTimer in driverScope (not standbyScope) so TTL expiry can close standbyScope
          // without self-interrupting or deadlocking on its own finalizer.
          yield* Effect.uninterruptible(
            Effect.gen(function* () {
              if (standbyClosed || parkedStandbys.length >= standbyPoolSize) {
                return;
              }
              entry = created;
              created.idleTimer = yield* Effect.sleep(standbyIdleTtl).pipe(
                Effect.andThen(
                  Effect.suspend(() => {
                    created.idleTimer = undefined;
                    return created.claimed || created.disposed
                      ? Effect.void
                      : disposeStandby(created);
                  }),
                ),
                Effect.forkIn(driverScope),
              );
              parkedStandbys.push(created);
              parked = true;
            }),
          );
        }),
      );
      yield* authFlow.withProcess(stopStandby, warmBody).pipe(
        Effect.provideService(Scope.Scope, standbyScope),
        Effect.onExit(() => (parked ? Effect.void : closeScopeOnce(Exit.void))),
        Effect.ignoreCause,
      );
    });

    const scheduleStandbyWarm = (
      capabilities: NonNullable<AntigravityAdapterV2RuntimeInput["clientCapabilities"]>,
    ): Effect.Effect<void> =>
      Effect.suspend(() => {
        if (
          standbyClosed ||
          standbyPoolSize <= 0 ||
          parkedStandbys.length >= standbyPoolSize ||
          warmingStandby !== undefined ||
          authConfigIssue !== null
        ) {
          return Effect.void;
        }
        return Effect.gen(function* () {
          const done = yield* Deferred.make<void>();
          const state: {
            readonly done: Deferred.Deferred<void>;
            fiber: Fiber.Fiber<void> | undefined;
          } = { done, fiber: undefined };
          warmingStandby = state;
          const fiber = yield* warmOneStandby(capabilities).pipe(
            Effect.ignoreCause,
            Effect.ensuring(
              Effect.sync(() => {
                if (warmingStandby === state) warmingStandby = undefined;
              }).pipe(Effect.andThen(Deferred.succeed(done, undefined).pipe(Effect.asVoid))),
            ),
            Effect.forkIn(driverScope),
          );
          state.fiber = fiber;
        });
      });

    const standbyPool = {
      disposeAll: disposeAllStandbys,
      onLiveSessionStarted: Effect.suspend(() => scheduleStandbyWarm(lastLiveClientCapabilities)),
      claim: Effect.fn("AntigravityDriver.standbyPool.claim")(function* (
        input: AntigravityAdapterV2RuntimeInput,
        requestedCapabilities: NonNullable<AntigravityAdapterV2RuntimeInput["clientCapabilities"]>,
        sessionScope: Scope.Scope,
      ) {
        if (
          standbyPoolSize <= 0 ||
          standbyClosed ||
          authConfigIssue !== null ||
          input.onAuthorizationUrl !== undefined ||
          input.clientFileReads !== true ||
          input.protocolLogging?.logIncoming === true ||
          input.protocolLogging?.logOutgoing === true ||
          !canRebindAntigravityThreadEnvironment(input.processEnvironment, selfInvocation)
        ) {
          return undefined;
        }
        const currentExecutable = yield* installation
          .resolve(settings.binaryPath, processEnvironment)
          .pipe(Effect.option);
        if (Option.isNone(currentExecutable)) {
          return undefined;
        }
        const expectedCapabilitiesKey = clientCapabilitiesKey(requestedCapabilities);
        const tryClaimOne = Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            while (parkedStandbys.length > 0) {
              const candidate = parkedStandbys.shift()!;
              if (candidate.disposed || candidate.claimed) continue;
              candidate.claimed = true;
              const timer = candidate.idleTimer;
              candidate.idleTimer = undefined;
              let handedOff = false;
              const cleanupCandidate = Effect.uninterruptible(
                Effect.gen(function* () {
                  candidate.disposed = true;
                  if (timer !== undefined) {
                    yield* Fiber.interrupt(timer).pipe(Effect.ignore);
                  }
                  yield* candidate.closeScopeOnce(Exit.void);
                }),
              );
              const claimedCandidate = yield* Effect.gen(function* () {
                const compatible =
                  candidate.initializeResult.agentCapabilities?.mcpCapabilities?.http === true &&
                  candidate.capabilitiesKey === expectedCapabilitiesKey &&
                  candidate.executable.executablePath === currentExecutable.value.executablePath &&
                  candidate.executable.version === currentExecutable.value.version;
                if (!compatible) {
                  return undefined;
                }
                if (timer !== undefined) {
                  yield* restore(Fiber.interrupt(timer).pipe(Effect.ignore));
                }
                const connected = yield* restore(
                  candidate.runtime.isConnected ?? Effect.succeed(true),
                );
                const alive =
                  connected &&
                  (candidate.childHandle === undefined
                    ? true
                    : yield* restore(
                        candidate.childHandle.isRunning.pipe(Effect.orElseSucceed(() => false)),
                      ));
                if (!alive || standbyClosed) {
                  return undefined;
                }
                yield* restore(
                  rebindAntigravityStandbyMcpTarget({
                    runtimeTempDirectory: candidate.runtimeTempDirectory,
                    threadEnvironment: input.processEnvironment,
                    platform,
                  }).pipe(
                    Effect.provideService(FileSystem.FileSystem, fileSystem),
                    Effect.provideService(Path.Path, path),
                  ),
                );
                let terminationNotified = false;
                const sessionOnTermination = input.onTermination;
                const composedOnTermination = (error: AcpErrors.AcpError): Effect.Effect<void> =>
                  Effect.uninterruptible(
                    Effect.gen(function* () {
                      yield* candidate
                        .closeScopeOnce(Exit.fail(error))
                        .pipe(Effect.forkDetach, Effect.asVoid);
                      if (!terminationNotified) {
                        terminationNotified = true;
                        if (sessionOnTermination !== undefined) {
                          yield* sessionOnTermination(error).pipe(Effect.ignore);
                        }
                      }
                    }),
                  );
                yield* restore(
                  candidate.runtime.bindSessionOptions?.({
                    cwd: input.cwd,
                    resumeSessionId: input.resumeSessionId,
                    additionalDirectories: input.additionalDirectories,
                    extraRoots: input.extraRoots,
                    mcpServers: input.mcpServers,
                    acpMcpServers: input.acpMcpServers,
                    httpMcpServers: input.httpMcpServers,
                    sessionMeta: (initializeResult) =>
                      antigravitySessionMeta(initializeResult, input.sessionSystemPromptAppend),
                    requestLogger: input.requestLogger,
                    protocolLogging: input.protocolLogging,
                    onTermination: composedOnTermination,
                    onIncomingRequest: input.onIncomingRequest,
                    onOutgoingResponse: input.onOutgoingResponse,
                    onOutgoingResponseFailure: input.onOutgoingResponseFailure,
                  }) ?? Effect.void,
                );
                if (standbyClosed) {
                  return undefined;
                }
                yield* Scope.addFinalizerExit(sessionScope, (exit) =>
                  candidate.closeScopeOnce(exit),
                );
                handedOff = true;
                return candidate;
              }).pipe(
                Effect.onExit(() => (handedOff ? Effect.void : cleanupCandidate)),
                Effect.orElseSucceed(() => undefined),
              );
              if (claimedCandidate !== undefined) {
                return claimedCandidate;
              }
            }
            return undefined;
          }),
        );

        const inFlightWarm = warmingStandby;
        let claimed = yield* tryClaimOne;
        if (claimed === undefined && inFlightWarm !== undefined) {
          yield* Deferred.await(inFlightWarm.done);
          claimed = yield* tryClaimOne;
        }
        if (claimed === undefined) {
          return undefined;
        }
        yield* scheduleStandbyWarm(requestedCapabilities);
        return {
          runtime: claimed.runtime,
          executable: claimed.executable,
        };
      }),
    };

    const makeSessionRuntime = Effect.fn("AntigravityDriver.makeSessionRuntime")(function* (
      input: AntigravityAdapterV2RuntimeInput,
    ): Effect.fn.Return<
      AcpSessionRuntime.AcpSessionRuntime["Service"],
      AcpErrors.AcpError | ProviderSetupError,
      Scope.Scope
    > {
      const sessionScope = yield* Effect.scope;
      const requestedCapabilities = effectiveAntigravityClientCapabilities(input);
      if (input.clientFileReads === true) {
        lastLiveClientCapabilities = requestedCapabilities;
      }
      const onSignInRequired = standbyPool.disposeAll.pipe(
        Effect.andThen(Effect.suspend(() => provider.onAuthRequired)),
      );
      const claimed = yield* standbyPool.claim(input, requestedCapabilities, sessionScope);
      if (claimed !== undefined) {
        return wrapRuntime(
          claimed.runtime,
          claimed.executable,
          input.onAuthorizationUrl,
          onSignInRequired,
        );
      }
      // Cold spawn: serialize only spawn + initialize + eager authenticate so concurrent cold
      // launches never unpack multiple 1 GB PyInstaller bundles simultaneously.
      const { processEnvironment: threadEnvironment, ...runtimeInput } = input;
      const coldScope = yield* Scope.fork(sessionScope);
      return yield* coldStartGate
        .withPermits(1)(
          Effect.gen(function* () {
            const { executable, spawn } = yield* prepareSpawn(
              runtimeInput.cwd,
              threadEnvironment === undefined
                ? processEnvironment
                : { ...processEnvironment, ...threadEnvironment },
            ).pipe(Effect.provideService(Scope.Scope, coldScope));
            const runtime = yield* makeAntigravityAcpRuntime({
              ...runtimeInput,
              runtimeVersion: executable.version,
              authMethod: auth.authMethod,
              childProcessSpawner: spawner,
              spawn,
            }).pipe(
              Effect.provideService(SecureRandom.SecureRandom, random),
              Effect.provideService(Scope.Scope, coldScope),
            );
            const initialized = yield* runtime.initialize();
            yield* checkCompatible(initialized, executable);
            if (runtimeInput.onAuthorizationUrl === undefined) {
              yield* runtime.prewarm?.() ?? Effect.void;
            }
            return wrapRuntime(
              runtime,
              executable,
              runtimeInput.onAuthorizationUrl,
              onSignInRequired,
            );
          }),
        )
        .pipe(
          Effect.tapError((cause): Effect.Effect<void> =>
            runtimeInput.onAuthorizationUrl === undefined && isAntigravitySignInRequiredError(cause)
              ? onSignInRequired
              : Effect.void,
          ),
          Effect.onError(() => Scope.close(coldScope, Exit.void).pipe(Effect.ignore)),
        );
    });

    // The probe must not spawn. The agent is a PyInstaller one-file bundle
    // that unpacks about 1 GB per launch, and the health check runs every
    // minute.
    const probe = Effect.gen(function* () {
      yield* modelCatalog.refreshInBackground;
      if (authConfigIssue !== null) {
        return yield* new ProviderSetupError({
          instanceId,
          operation: "configure",
          detail: authConfigIssue,
        });
      }
      const executable = yield* installation.resolve(settings.binaryPath, processEnvironment).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderSetupError({
              instanceId,
              operation: "resolve",
              detail: cause.detail,
              cause,
            }),
        ),
      );
      return {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, audio: true, embeddedContext: true },
          sessionCapabilities: { list: {}, resume: {} },
        },
        authMethods: [{ id: "oauth-personal", name: "Log in with Google" }],
        agentInfo: {
          name: "antigravity-acp",
          title: "Google Antigravity",
          version: executable.version ?? "unknown",
        },
      };
    });

    const readKeyringToken =
      processEnvironment.VITEST !== undefined ? undefined : readAntigravityKeyringToken();
    const usage = yield* makeAntigravityUsageProbe({
      profileDirectory,
      authMethod: auth.authMethod,
      ...(readKeyringToken ? { readKeyringToken } : {}),
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(Digest.Digest, digest),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );
    const provider = yield* makeAntigravityProvider(settings, {
      environment: processEnvironment,
      stampIdentity: classifyModels,
      probe,
      probeUsage: usage.probe,
      clearUsage: usage.clear,
      auth: { type: auth.authMethod, label: antigravityAuthLabel(auth.authMethod) },
      ...(rememberedRuntimeModes ? { rememberedRuntimeModes } : {}),
      rememberRuntimeModes: (modes) =>
        writeFileStringAtomically({
          filePath: runtimeModesPath,
          contents: encodeRememberedRuntimeModes({ authMethod: auth.authMethod, modes }),
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.catch(() => Effect.logWarning("Could not save Antigravity permission modes.")),
        ),
      supportsTextGeneration: isAntigravityTextGenerationAvailable(profileDirectory).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.orElseSucceed(() => false),
      ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER,
            instanceId,
            detail: "Could not prepare the Antigravity provider status.",
            cause,
          }),
      ),
    );
    const defaultModel = currentCatalog.pipe(Effect.map((catalog) => catalog?.defaultChatModel));
    const orchestrationAdapter = yield* makeAntigravityAdapterV2({
      instanceId,
      selfInvocation,
      makeRuntime: makeSessionRuntime,
      withProcess: authFlow.withProcess,
      defaultModel,
      supportsNativeGoals: provider.snapshot.getSnapshot.pipe(
        Effect.map(
          (snapshot) => snapshot.slashCommands?.some((command) => command.name === "goal") === true,
        ),
      ),
      profileDirectory,
      milestoneProgressUpdates: settings.milestoneProgressUpdates,
      onSessionStarted: (started, cwd) =>
        provider
          .onSessionStarted(started, cwd)
          .pipe(
            Effect.andThen(authFlow.onSignedInElsewhere),
            Effect.andThen(standbyPool.onLiveSessionStarted),
          ),
      onSessionEvent: (event, cwd) => {
        if (event._tag === "ConfigOptionsUpdated") {
          return provider.onConfigOptionsUpdated(event.configOptions);
        }
        return event._tag === "AvailableCommandsUpdated"
          ? provider.onAvailableCommands(event.availableCommands, cwd)
          : Effect.void;
      },
      continuationRequests,
      nativeLogging: (threadId) =>
        makeNativeLogger({
          nativeEventLogger: loggers.native,
          provider: DRIVER,
          threadId,
        }),
    });
    const textGeneration = yield* makeAntigravityTextGeneration({
      profileDirectory,
      defaultModel,
      withProcess: authFlow.withProcess,
      makeRuntime: (cwd) =>
        makeRuntime({
          cwd,
          mcpServers: [],
        }),
    });

    const refreshModels = Effect.fn("AntigravityDriver.refreshModels")(
      function* () {
        const processScope = yield* Scope.make();
        yield* Effect.addFinalizer((exit) => Scope.close(processScope, exit));
        yield* authFlow
          .withProcess(
            Scope.close(processScope, Exit.void),
            Effect.gen(function* () {
              const runtime = yield* makeDisposableRuntime({});
              const started = yield* runtime.start();
              yield* publishCatalog(started, runtime);
            }),
          )
          .pipe(Effect.provideService(Scope.Scope, processScope));
      },
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: "90 seconds",
        orElse: () =>
          Effect.fail(
            new ProviderDriverError({
              driver: DRIVER,
              instanceId,
              detail: "Antigravity model refresh timed out. Try again or check Google sign-in.",
            }),
          ),
      }),
      Effect.tapError((cause) =>
        isAntigravitySignInRequiredError(cause) ? provider.onAuthRequired : Effect.void,
      ),
      Effect.mapError((cause) =>
        cause._tag === "ProviderDriverError"
          ? cause
          : new ProviderDriverError({
              driver: DRIVER,
              instanceId,
              detail: isAntigravitySignInRequiredError(cause)
                ? "Sign in to Antigravity in provider settings before refreshing models."
                : cause._tag === "ProviderSetupError" &&
                    (cause.operation === "configure" ||
                      cause.operation === "resolve" ||
                      cause.operation === "start")
                  ? cause.detail
                  : cause._tag === "AcpTransportError" &&
                      isProviderSetupError(cause.cause) &&
                      cause.cause.operation === "runtime"
                    ? cause.cause.detail
                    : refreshFailureDetail(cause),
              cause,
            }),
      ),
    );

    return {
      instanceId,
      driverKind: DRIVER,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot: provider.snapshot,
      snapshotForCwd: (cwd) =>
        !enabled
          ? provider.snapshot.getSnapshot
          : discoverAntigravitySkills({ cwd, userHome, profileDirectory }).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
              Effect.flatMap((skills) => provider.snapshotForCwd(cwd, skills)),
              Effect.mapError(
                (cause) =>
                  new ProviderDriverError({
                    driver: DRIVER,
                    instanceId,
                    detail: "Could not read Antigravity workspace skills.",
                    cause,
                  }),
              ),
            ),
      orchestrationAdapter,
      textGeneration,
      auth: authFlow.controller,
      refreshModels,
    } satisfies ProviderInstance;
  }),
};
