// @effect-diagnostics nodeBuiltinImport:off -- Reads hostname for enrollment and read-only SQLite migration head.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodeSqlite from "node:sqlite";

import {
  DESKTOP_UPDATE_RESTART_MARKER_FILE,
  DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE,
  DESKTOP_UPDATE_IN_PROGRESS_TTL_MS,
  DesktopUpdateChannelSchema,
  DesktopChannelVisibility,
  InternalDeviceRegistrationRequest,
  InternalDeviceRegistrationResponse,
  desktopUpdaterChannel,
  normalizeDesktopUpdateChannel,
  type DesktopRuntimeInfo,
  type DesktopUpdateActionResult,
  type DesktopUpdateChannel,
  type DesktopUpdateCheckResult,
  type DesktopUpdateState,
  type InternalDeviceEnrollmentInput,
  type InternalDeviceRegistrationState,
} from "@cobyte/contracts";
import { errorTag } from "@cobyte/shared/observability";
import { COBYTE_GITHUB_REPOSITORY } from "@cobyte/shared/cobytePaths";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Electron from "electron";
import { msg } from "gt-i18n";

import * as DesktopBackendManager from "../backend/DesktopBackendManager.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as ElectronUpdater from "../electron/ElectronUpdater.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { m } from "../i18n/messages.ts";
import * as IpcChannels from "../ipc/channels.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopSshEnvironment from "../ssh/DesktopSshEnvironment.ts";
import * as DesktopWslEnvironment from "../wsl/DesktopWslEnvironment.ts";
import {
  normalizeDesktopUpdateReleaseNotes,
  releaseNotesOfOfferedVersion,
} from "./releaseNotes.ts";
import { desktopUpdateChannelOf } from "@cobyte/shared/cliRelease";
import { compareSemverVersions } from "@cobyte/shared/semver";
import {
  createInitialDesktopUpdateState,
  reduceDesktopUpdateStateOnCheckFailure,
  reduceDesktopUpdateStateOnCheckStart,
  reduceDesktopUpdateStateOnDownloadComplete,
  reduceDesktopUpdateStateOnDownloadFailure,
  reduceDesktopUpdateStateOnDownloadLost,
  reduceDesktopUpdateStateOnDownloadProgress,
  reduceDesktopUpdateStateOnDownloadStart,
  reduceDesktopUpdateStateOnInstallFailure,
  reduceDesktopUpdateStateOnNoUpdate,
  reduceDesktopUpdateStateOnUpdateAvailable,
  resolveNotAppliedInstallVersion,
} from "./updateMachine.ts";

const CHANNEL_CHANGE_RETRY_DELAY = Duration.seconds(1);
const CHANNEL_CHANGE_RETRIES = 30;
const AUTO_UPDATE_STARTUP_DELAY = "15 seconds";
const AUTO_UPDATE_POLL_INTERVAL = "4 hours";
const UPDATE_CHECK_WAIT = Duration.seconds(90);

type UpdateAction = "check" | "download" | "install" | "install-recovery" | "channel";

interface DesktopPreparedUpdateInstallResult extends DesktopUpdateActionResult {
  readonly failed: boolean;
}

type AppUpdateYmlConfig = ElectronUpdater.AppUpdateYmlConfig;

const UpdateInfo = Schema.Struct({
  version: Schema.String,
  // Malformed notes must not block update-state decoding; normalizeDesktopUpdateReleaseNotes validates separately.
  releaseNotes: Schema.optional(Schema.Unknown),
  releaseName: Schema.optional(Schema.NullOr(Schema.String)),
  releaseDate: Schema.optional(Schema.String),
  downloadedFile: Schema.optional(Schema.String),
  databaseMigration: Schema.optional(Schema.Unknown),
});

const DownloadProgressInfo = Schema.Struct({
  percent: Schema.Number,
});
export const DESKTOP_UPDATE_INSTALL_RECORD_FILE = "desktop-update-install.json";
const DesktopUpdateInstallRecord = Schema.fromJsonString(
  Schema.Struct({ fromVersion: Schema.String, targetVersion: Schema.String }),
);
const decodeInstallRecord = Schema.decodeUnknownEffect(DesktopUpdateInstallRecord);
const encodeInstallRecord = Schema.encodeEffect(DesktopUpdateInstallRecord);

const decodeUpdateInfo = Schema.decodeUnknownEffect(UpdateInfo);
const decodeDownloadProgressInfo = Schema.decodeUnknownEffect(DownloadProgressInfo);

const decodeChannelManifest = Schema.decodeUnknownOption(
  Schema.Struct({
    channel: Schema.Literals(["beta", "internal"]),
    sourceBranch: Schema.String,
    version: Schema.String,
    buildTimestamp: Schema.String,
    channelVisibility: DesktopChannelVisibility,
    databaseMigration: Schema.optionalKey(
      Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    ),
    releaseNotes: Schema.optionalKey(Schema.NullOr(Schema.String)),
    artifacts: Schema.Array(
      Schema.Struct({
        platform: Schema.String,
        arch: Schema.String,
        url: Schema.String,
        sha256: Schema.String.check(Schema.isPattern(/^[a-fA-F0-9]{64}$/)),
        sha512: Schema.String.check(Schema.isPattern(/^(?:[a-fA-F0-9]{128}|[A-Za-z0-9+/]{86}==)$/)),
        size: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
      }),
    ),
  }),
);

const decodeInternalRegistrationResponse = Schema.decodeUnknownOption(
  InternalDeviceRegistrationResponse,
);
const encodeInternalRegistrationRequestJson = Schema.encodeEffect(
  Schema.fromJsonString(InternalDeviceRegistrationRequest),
);
const encodeInternalRevokeRequestJson = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Struct({ deviceId: Schema.String })),
);

const INTERNAL_REGISTER_TIMEOUT_MS = 15_000;
const INTERNAL_REVOKE_TIMEOUT_MS = 5_000;

/** Injectable fetch used for Internal Release Relay enrollment and revocation HTTP requests. */
export const InternalRelayFetch = Context.Reference<
  (input: string, init?: RequestInit) => Promise<Response>
>("@cobyte/desktop/updates/InternalRelayFetch", {
  defaultValue: () => (input, init) => Electron.net.fetch(input, init),
});

/** Test override for allowing loopback HTTP Internal Release Relay URLs. */
export const InternalRelayLoopbackAllowed = Context.Reference<boolean | undefined>(
  "@cobyte/desktop/updates/InternalRelayLoopbackAllowed",
  {
    defaultValue: () => undefined,
  },
);

export type LocalDatabaseMigrationInspection =
  | { readonly status: "absent" }
  | { readonly status: "ok"; readonly maxMigration: number }
  | { readonly status: "error"; readonly message: string; readonly maxMigration?: number };

export type ManagedDatabaseTarget =
  | { readonly kind: "path"; readonly label: string; readonly path: string }
  | { readonly kind: "error"; readonly label: string; readonly message: string };

export function buildWslStateDatabaseUncPath(
  distro: string,
  linuxBaseDir: string,
  stateSubdir: "userdata" | "dev",
): string {
  const normalizedBase = linuxBaseDir.replace(/\/+$/, "");
  const linuxPath = `${normalizedBase}/${stateSubdir}/statev2.sqlite`;
  return `\\\\wsl.localhost\\${distro}${linuxPath.replaceAll("/", "\\")}`;
}

export function aggregateDatabaseMigrationInspections(
  inspections: ReadonlyArray<LocalDatabaseMigrationInspection>,
): LocalDatabaseMigrationInspection {
  let maxMigration: number | undefined;
  let firstError: string | undefined;
  for (const inspection of inspections) {
    if (inspection.status === "error") {
      firstError ??= inspection.message;
      if (inspection.maxMigration !== undefined) {
        maxMigration =
          maxMigration === undefined
            ? inspection.maxMigration
            : Math.max(maxMigration, inspection.maxMigration);
      }
      continue;
    }
    if (inspection.status === "ok") {
      maxMigration =
        maxMigration === undefined
          ? inspection.maxMigration
          : Math.max(maxMigration, inspection.maxMigration);
    }
  }
  if (firstError !== undefined) {
    return maxMigration === undefined
      ? { status: "error", message: firstError }
      : { status: "error", message: firstError, maxMigration };
  }
  return maxMigration === undefined ? { status: "absent" } : { status: "ok", maxMigration };
}

function parseOptionalDatabaseMigration(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

export function inspectLocalSqliteDatabaseMigration(
  databasePath: string,
): LocalDatabaseMigrationInspection {
  try {
    NodeFS.statSync(databasePath);
  } catch (cause) {
    const code =
      typeof cause === "object" && cause !== null && "code" in cause ? cause.code : undefined;
    if (code === "ENOENT") {
      return { status: "absent" };
    }
    return {
      status: "error",
      message: describeUpdateErrorCause(cause),
    };
  }

  let db: NodeSqlite.DatabaseSync;
  try {
    db = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
  } catch (cause) {
    return {
      status: "error",
      message: describeUpdateErrorCause(cause),
    };
  }

  try {
    db.exec("PRAGMA busy_timeout = 0");
    const hasTable = db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'",
      )
      .get();
    if (hasTable === undefined) {
      return { status: "ok", maxMigration: 0 };
    }
    const row = db.prepare("SELECT MAX(migration_id) AS head FROM effect_sql_migrations").get() as
      | { readonly head?: unknown }
      | undefined;
    if (row?.head === null || row?.head === undefined) {
      return { status: "ok", maxMigration: 0 };
    }
    if (typeof row.head === "number" && Number.isInteger(row.head) && row.head >= 0) {
      return { status: "ok", maxMigration: row.head };
    }
    return {
      status: "error",
      message: "Local effect_sql_migrations table reported an invalid migration_id.",
    };
  } catch (cause) {
    return {
      status: "error",
      message: describeUpdateErrorCause(cause),
    };
  } finally {
    try {
      db.close();
    } catch {
      // Read-only handle has nothing to flush.
    }
  }
}

/** Injectable reader for the local server SQLite database migration state. */
export const LocalDatabaseMigrationReader = Context.Reference<
  (databasePath: string) => LocalDatabaseMigrationInspection
>("@cobyte/desktop/updates/LocalDatabaseMigrationReader", {
  defaultValue: () => inspectLocalSqliteDatabaseMigration,
});

/** Optional override for resolving all managed SQLite database targets (native + WSL). */
export const ManagedDatabaseTargetsResolver = Context.Reference<
  Effect.Effect<ReadonlyArray<ManagedDatabaseTarget>> | undefined
>("@cobyte/desktop/updates/ManagedDatabaseTargetsResolver", {
  defaultValue: () => undefined,
});

/** Optional resolver returning the database migration floor supported by a Stable candidate release. */
export const StableReleaseDatabaseMigrationResolver = Context.Reference<
  (version: string) => number | undefined
>("@cobyte/desktop/updates/StableReleaseDatabaseMigrationResolver", {
  defaultValue: () => () => undefined,
});

const isJsonChannel = (channel: DesktopUpdateChannel): channel is "beta" | "internal" =>
  channel === "beta" || channel === "internal";

const desktopReleaseVersion = /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/;

const isUpdateFeedFailure = Schema.is(ElectronUpdater.ElectronUpdateFeedError);
const updateFeedFailure = (cause: unknown) => (isUpdateFeedFailure(cause) ? cause : undefined);
const isChecksumMismatchCause = (cause: unknown) =>
  cause instanceof Error && "code" in cause && cause.code === "ERR_CHECKSUM_MISMATCH";

const currentIsoTimestamp = DateTime.now.pipe(Effect.map(DateTime.formatIso));

export class DesktopUpdateActionInProgressError extends Schema.TaggedError<DesktopUpdateActionInProgressError>()(
  "DesktopUpdateActionInProgressError",
  {
    action: Schema.Literals(["check", "download", "install", "channel"]),
    requestedChannel: DesktopUpdateChannelSchema,
  },
) {
  override get message(): string {
    return `Cannot change the desktop update channel to ${this.requestedChannel} while an update ${this.action} action is in progress.`;
  }
}

export class DesktopUpdateChannelPersistenceError extends Schema.TaggedError<DesktopUpdateChannelPersistenceError>()(
  "DesktopUpdateChannelPersistenceError",
  {
    channel: DesktopUpdateChannelSchema,
    cause: Schema.instanceOf(DesktopAppSettings.DesktopSettingsWriteError),
  },
) {
  override get message(): string {
    return `Failed to persist the ${this.channel} desktop update channel.`;
  }
}

export class DesktopUpdateChannelSwitchError extends Schema.TaggedError<DesktopUpdateChannelSwitchError>()(
  "DesktopUpdateChannelSwitchError",
  { channel: DesktopUpdateChannelSchema, message: Schema.String },
) {}

export class DesktopInternalDeviceRegistrationError extends Schema.TaggedError<DesktopInternalDeviceRegistrationError>()(
  "DesktopInternalDeviceRegistrationError",
  { message: Schema.String },
) {}

export class DesktopUpdatePollerError extends Schema.TaggedError<DesktopUpdatePollerError>()(
  "DesktopUpdatePollerError",
  {
    poller: Schema.Literals(["startup", "poll"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Desktop update ${this.poller} poller failed.`;
  }
}

export class DesktopUpdateEventHandlingError extends Schema.TaggedError<DesktopUpdateEventHandlingError>()(
  "DesktopUpdateEventHandlingError",
  {
    event: Schema.Literals(["update-available", "download-progress", "update-downloaded"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to handle desktop update ${this.event} event.`;
  }
}

export class DesktopUpdaterReportedError extends Schema.TaggedError<DesktopUpdaterReportedError>()(
  "DesktopUpdaterReportedError",
  {
    operation: Schema.Literals(["check", "download", "install", "channel", "background"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Desktop updater ${this.operation} operation reported an error.`;
  }
}

export class DesktopUpdateUnexpectedActionError extends Schema.TaggedError<DesktopUpdateUnexpectedActionError>()(
  "DesktopUpdateUnexpectedActionError",
  {
    action: Schema.Literals(["download", "install"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Desktop update ${this.action} action failed unexpectedly.`;
  }
}

export const DesktopUpdateSetChannelError = Schema.Union([
  DesktopUpdateActionInProgressError,
  DesktopUpdateChannelPersistenceError,
  DesktopUpdateChannelSwitchError,
]);
export type DesktopUpdateSetChannelError = typeof DesktopUpdateSetChannelError.Type;

export class DesktopUpdates extends Context.Service<
  DesktopUpdates,
  {
    readonly getState: Effect.Effect<DesktopUpdateState>;
    readonly isActionActive: Effect.Effect<boolean>;
    readonly isInstallActive: Effect.Effect<boolean>;
    readonly subscribe: Effect.Effect<
      {
        readonly latest: DesktopUpdateState;
        readonly changes: Stream.Stream<DesktopUpdateState>;
      },
      never,
      Scope.Scope
    >;
    readonly emitState: Effect.Effect<void>;
    readonly disabledReason: Effect.Effect<Option.Option<string>>;
    readonly configure: Effect.Effect<void, never, Scope.Scope>;
    /** `minimumVersion` is a track switch's checked release; nothing older is offered after. */
    readonly setChannel: (
      channel: DesktopUpdateChannel,
      options?: { readonly minimumVersion?: string | undefined },
    ) => Effect.Effect<DesktopUpdateState, DesktopUpdateSetChannelError>;
    /** `allowDowngrade` is for a guarded track switch, which checked that older release. */
    readonly check: (
      reason: string,
      options?: { readonly allowDowngrade?: boolean },
    ) => Effect.Effect<DesktopUpdateCheckResult>;
    readonly download: Effect.Effect<DesktopUpdateActionResult>;
    readonly install: Effect.Effect<DesktopUpdateActionResult>;
    readonly installPrepared: (
      expectedVersion: string,
    ) => Effect.Effect<DesktopPreparedUpdateInstallResult>;
    readonly getInternalDeviceRegistration: Effect.Effect<InternalDeviceRegistrationState>;
    readonly registerInternalDevice: (
      input: InternalDeviceEnrollmentInput,
    ) => Effect.Effect<InternalDeviceRegistrationState, DesktopInternalDeviceRegistrationError>;
    readonly clearInternalDeviceRegistration: (options?: {
      readonly revokeRemote?: boolean | undefined;
    }) => Effect.Effect<InternalDeviceRegistrationState, DesktopInternalDeviceRegistrationError>;
  }
>()("@cobyte/desktop/updates/DesktopUpdates") {}

const {
  logInfo: logUpdaterInfo,
  logWarning: logUpdaterWarning,
  logError: logUpdaterError,
} = DesktopObservability.makeComponentLogger("desktop-updater");

function redactMessage(message: string): string {
  return (message.split(/[\r\n]/, 1)[0] ?? "")
    .replace(/\b(?:https?|file):\/\/[^\s"'<>]+/gi, "[redacted URL]")
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;]+/gi, "[redacted credential]")
    .replace(
      /\b(?:authorization|proxy-authorization|cookie|set-cookie)\s*[:=].*$/gi,
      "[redacted header]",
    )
    .replace(
      /\b[\w-]*(?:token|password|secret|credential|api[_-]?key)[\w-]*\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      "[redacted credential]",
    )
    .slice(0, 512);
}

function summarizeCause(cause: unknown, depth: number): string {
  if (depth >= 3) return "[truncated cause]";
  if (Cause.isCause(cause)) {
    return cause.reasons
      .slice(0, 3)
      .map((reason) =>
        reason._tag === "Fail"
          ? summarizeCause(reason.error, depth + 1)
          : reason._tag === "Die"
            ? summarizeCause(reason.defect, depth + 1)
            : "Interrupted",
      )
      .join("; ");
  }
  if (typeof cause === "string") return redactMessage(cause);
  if (typeof cause !== "object" || cause === null) return errorTag(cause);

  const error = cause as {
    readonly message?: unknown;
    readonly code?: unknown;
    readonly cause?: unknown;
  };
  const code =
    typeof error.code === "string" && /^[A-Z][A-Z0-9_]{0,127}$/.test(error.code)
      ? ` [${error.code}]`
      : "";
  const message = typeof error.message === "string" ? `: ${redactMessage(error.message)}` : "";
  const nested =
    error.cause === undefined ? "" : `; caused by ${summarizeCause(error.cause, depth + 1)}`;
  return `${errorTag(cause)}${code}${message}${nested}`;
}

export function describeUpdateErrorCause(cause: unknown): string {
  try {
    return summarizeCause(cause, 0).slice(0, 1024);
  } catch {
    return "UnknownError";
  }
}

function parseAppUpdateYml(raw: string): Effect.Effect<Option.Option<AppUpdateYmlConfig>> {
  return Effect.succeed(Option.fromNullishOr(ElectronUpdater.parseAppUpdateYmlConfig(raw)));
}

function createBaseUpdateState(
  channel: DesktopUpdateChannel,
  disabledReason: Option.Option<string>,
  environment: DesktopEnvironment.DesktopEnvironment["Service"],
): DesktopUpdateState {
  const enabled = Option.isNone(disabledReason);
  return {
    ...createInitialDesktopUpdateState(environment.appVersion, environment.runtimeInfo, channel),
    enabled,
    status: enabled ? "idle" : "disabled",
    message: Option.getOrNull(disabledReason),
  };
}

function getCanRetryFromState(state: DesktopUpdateState): boolean {
  return state.availableVersion !== null || state.downloadedVersion !== null;
}

function isOffered(state: DesktopUpdateState): boolean {
  return state.status === "available" || state.status === "downloaded";
}

function shouldBroadcastDownloadProgress(
  currentState: DesktopUpdateState,
  nextPercent: number,
): boolean {
  if (currentState.status !== "downloading") {
    return true;
  }

  const currentPercent = currentState.downloadPercent;
  if (currentPercent === null) {
    return true;
  }

  const previousStep = Math.floor(currentPercent / 10);
  const nextStep = Math.floor(nextPercent / 10);
  return nextStep !== previousStep || nextPercent === 100;
}

function getAutoUpdateDisabledReason(args: {
  isDevelopment: boolean;
  isPackaged: boolean;
  platform: NodeJS.Platform;
  appImage?: string | undefined;
  isDebPackage: boolean;
  disabledByEnv: boolean;
  hasUpdateFeedConfig: boolean;
}): string | null {
  if (!args.hasUpdateFeedConfig) {
    return "Automatic updates are not available because no update feed is configured.";
  }
  if (args.isDevelopment || !args.isPackaged) {
    return "Automatic updates are only available in packaged production builds.";
  }
  if (args.disabledByEnv) {
    return "Automatic updates are disabled by the COBYTE_DISABLE_AUTO_UPDATE setting.";
  }
  if (args.platform === "linux" && !args.appImage && !args.isDebPackage) {
    return "Automatic updates on Linux require the AppImage or the .deb package.";
  }
  return null;
}

const trackLabel = (channel: DesktopUpdateChannel) =>
  ({ stable: "Stable", beta: "Beta", internal: "Internal" })[
    normalizeDesktopUpdateChannel(channel)
  ];

// Clients localize `trackMismatch`; this English text serves older renderers and remote reports.
const trackMismatchMessage = (build: DesktopUpdateChannel, saved: DesktopUpdateChannel) =>
  `This ${trackLabel(build)} build can't update from the ${trackLabel(saved)} track on its own. Switch the update track back to ${trackLabel(build)}, or use Review beside Update track to retry the switch to ${trackLabel(saved)}.`;

function isArm64HostRunningIntelBuild(runtimeInfo: DesktopRuntimeInfo): boolean {
  return runtimeInfo.hostArch === "arm64" && runtimeInfo.appArch === "x64";
}

/** @public */
export const make = Effect.gen(function* () {
  const config = yield* DesktopConfig.DesktopConfig;
  const pool = yield* DesktopBackendPool.DesktopBackendPool;
  const sshEnvironment = yield* DesktopSshEnvironment.DesktopSshEnvironment;
  const desktopState = yield* DesktopState.DesktopState;
  const electronUpdater = yield* ElectronUpdater.ElectronUpdater;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const desktopSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const maybeSafeStorage = yield* Effect.serviceOption(ElectronSafeStorage.ElectronSafeStorage);
  const maybeWslEnvironment = yield* Effect.serviceOption(
    DesktopWslEnvironment.DesktopWslEnvironment,
  );
  const relayFetch = yield* InternalRelayFetch;
  const loopbackAllowedOverride = yield* InternalRelayLoopbackAllowed;
  const readLocalDatabaseMigration = yield* LocalDatabaseMigrationReader;
  const customManagedDatabaseTargetsResolver = yield* ManagedDatabaseTargetsResolver;
  const resolveStableReleaseDatabaseMigration = yield* StableReleaseDatabaseMigrationResolver;
  const allowLoopbackInternalRelay = () =>
    ElectronUpdater.isLoopbackInternalRelayAllowed(loopbackAllowedOverride);
  const localDatabasePath = environment.path.join(environment.stateDir, "statev2.sqlite");

  const resolveManagedDatabaseTargets: Effect.Effect<ReadonlyArray<ManagedDatabaseTarget>> =
    customManagedDatabaseTargetsResolver !== undefined
      ? customManagedDatabaseTargetsResolver
      : Effect.gen(function* () {
          const targets: ManagedDatabaseTarget[] = [
            { kind: "path", label: "local", path: localDatabasePath },
          ];
          if (environment.platform !== "win32") {
            return targets;
          }

          const settings = yield* desktopSettings.get;
          const instances = yield* pool.list;
          const runningWslConfigs: Array<{
            readonly distro: string;
            readonly cobyteHome: string | null | undefined;
          }> = [];
          let hasWslPoolInstance = false;
          for (const instance of instances) {
            if (instance.id.startsWith("wsl:")) {
              hasWslPoolInstance = true;
            }
            const currentConfig = yield* instance.currentConfig;
            if (Option.isSome(currentConfig) && currentConfig.value.runningDistro !== undefined) {
              runningWslConfigs.push({
                distro: currentConfig.value.runningDistro,
                cobyteHome: currentConfig.value.wslCoByteHome,
              });
            }
          }

          const wslConfigured =
            settings.wslBackendEnabled || settings.wslOnly || settings.wslDistro !== null;
          const wslRelevant = wslConfigured || runningWslConfigs.length > 0 || hasWslPoolInstance;
          if (!wslRelevant) {
            return targets;
          }

          if (Option.isNone(maybeWslEnvironment)) {
            targets.push({
              kind: "error",
              label: "wsl",
              message: "WSL environment service is unavailable to inspect the WSL database schema.",
            });
            return targets;
          }

          const wslEnv = maybeWslEnvironment.value;

          const distrosToInspect: Array<{
            readonly distro: string;
            readonly cobyteHome?: string | null;
          }> = [];
          const seenDistros = new Set<string>();
          for (const running of runningWslConfigs) {
            const key = running.distro.toLowerCase();
            if (seenDistros.has(key)) continue;
            seenDistros.add(key);
            distrosToInspect.push(
              running.cobyteHome === undefined
                ? { distro: running.distro }
                : { distro: running.distro, cobyteHome: running.cobyteHome },
            );
          }

          // Cold-start `isAvailable` may cache false on timeout, so always probe distros when WSL is configured.
          if (wslConfigured || distrosToInspect.length === 0) {
            const distroProbe = yield* wslEnv.probeDistros.pipe(
              Effect.map((distros) => ({ ok: true as const, distros })),
              Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
            );
            if (!distroProbe.ok) {
              targets.push({
                kind: "error",
                label: "wsl",
                message: `Could not list WSL distributions: ${distroProbe.error.message}`,
              });
            } else {
              const matchedDistro = settings.wslDistro
                ? (distroProbe.distros.find(
                    (installed) =>
                      installed.name.toLowerCase() === settings.wslDistro?.toLowerCase(),
                  )?.name ?? null)
                : (distroProbe.distros.find((installed) => installed.isDefault)?.name ?? null);
              if (matchedDistro !== null && !seenDistros.has(matchedDistro.toLowerCase())) {
                seenDistros.add(matchedDistro.toLowerCase());
                distrosToInspect.push({ distro: matchedDistro });
              }
            }
          }

          for (const entry of distrosToInspect) {
            let cobyteHome: string | null;
            if (entry.cobyteHome !== undefined) {
              cobyteHome = entry.cobyteHome;
            } else {
              const runtimeProbe = yield* wslEnv.probeRuntime(entry.distro);
              if (!runtimeProbe.ok) {
                targets.push({
                  kind: "error",
                  label: `wsl:${entry.distro}`,
                  message: `Could not inspect WSL runtime environment for ${entry.distro}: ${runtimeProbe.reason}`,
                });
                continue;
              }
              cobyteHome = runtimeProbe.cobyteHome;
            }

            let linuxBaseDir: string;
            if (cobyteHome !== null) {
              linuxBaseDir = cobyteHome;
            } else {
              const userHome = yield* wslEnv.getUserHome(entry.distro);
              if (Option.isNone(userHome)) {
                targets.push({
                  kind: "error",
                  label: `wsl:${entry.distro}`,
                  message: `Could not resolve WSL home directory for ${entry.distro}.`,
                });
                continue;
              }
              linuxBaseDir = `${userHome.value.replace(/\/+$/, "")}/.cobyte`;
            }

            const stateSubdir =
              Option.isSome(environment.devServerUrl) && cobyteHome === null ? "dev" : "userdata";
            targets.push({
              kind: "path",
              label: `wsl:${entry.distro}`,
              path: buildWslStateDatabaseUncPath(entry.distro, linuxBaseDir, stateSubdir),
            });
          }

          return targets;
        });

  let latestManagedDatabaseTargets: ReadonlyArray<ManagedDatabaseTarget> = [
    { kind: "path", label: "local", path: localDatabasePath },
  ];

  const inspectManagedDatabaseTargetsSync = (
    targets: ReadonlyArray<ManagedDatabaseTarget>,
  ): LocalDatabaseMigrationInspection =>
    aggregateDatabaseMigrationInspections(
      targets.map((target) =>
        target.kind === "error"
          ? { status: "error", message: target.message }
          : readLocalDatabaseMigration(target.path),
      ),
    );

  const refreshManagedDatabaseTargets = resolveManagedDatabaseTargets.pipe(
    Effect.tap((targets) =>
      Effect.sync(() => {
        latestManagedDatabaseTargets = targets;
      }),
    ),
  );

  const inspectManagedDatabases = refreshManagedDatabaseTargets.pipe(
    Effect.map(inspectManagedDatabaseTargetsSync),
  );

  const versionDatabaseMigrationsRef = yield* Ref.make<ReadonlyMap<string, number | undefined>>(
    new Map(),
  );

  const recordVersionDatabaseMigration = (version: string, migration: number | undefined) =>
    Ref.update(versionDatabaseMigrationsRef, (current) => {
      const next = new Map(current);
      next.set(version, migration);
      return next;
    });

  const evaluateDatabaseMigrationCompatibility = (args: {
    readonly channel: DesktopUpdateChannel;
    readonly targetVersion: string;
    readonly targetDatabaseMigration: number | null | undefined;
    readonly localDatabase: LocalDatabaseMigrationInspection;
  }): string | null => {
    const isDowngrade = compareSemverVersions(args.targetVersion, environment.appVersion) < 0;
    const { localDatabase, targetDatabaseMigration } = args;
    const knownMaxMigration =
      localDatabase.status === "ok"
        ? localDatabase.maxMigration
        : localDatabase.status === "error"
          ? localDatabase.maxMigration
          : undefined;

    if (
      typeof targetDatabaseMigration === "number" &&
      knownMaxMigration !== undefined &&
      targetDatabaseMigration < knownMaxMigration
    ) {
      return m(
        msg(
          "This {channel} build supports database schema {target}, which is older than this machine's database ({current}).",
        ),
        {
          channel: trackLabel(args.channel),
          target: String(targetDatabaseMigration),
          current: String(knownMaxMigration),
        },
      );
    }

    if (typeof targetDatabaseMigration === "number") {
      if (localDatabase.status === "absent" || localDatabase.status === "ok") return null;
      if (isDowngrade) {
        return m(
          msg(
            "Could not verify this machine's local database schema before downgrading to {channel} ({reason}).",
          ),
          {
            channel: trackLabel(args.channel),
            reason: localDatabase.message,
          },
        );
      }
      return null;
    }

    if (!isDowngrade) return null;
    if (localDatabase.status === "absent") return null;
    if (localDatabase.status === "ok") {
      if (localDatabase.maxMigration === 0) return null;
      return m(
        msg(
          "This {channel} build does not declare its database schema version and cannot downgrade from this machine's database ({current}).",
        ),
        {
          channel: trackLabel(args.channel),
          current: String(localDatabase.maxMigration),
        },
      );
    }
    return m(
      msg(
        "Could not verify this machine's local database schema before downgrading to {channel} ({reason}).",
      ),
      {
        channel: trackLabel(args.channel),
        reason: localDatabase.message,
      },
    );
  };

  const checkDatabaseCompatibilityForVersion = Effect.fn(
    "desktop.updates.checkDatabaseCompatibilityForVersion",
  )(function* (args: {
    readonly channel: DesktopUpdateChannel;
    readonly targetVersion: string;
    readonly targetDatabaseMigration: unknown;
  }) {
    const resolvedTargetMigration =
      parseOptionalDatabaseMigration(args.targetDatabaseMigration) ??
      (isJsonChannel(args.channel)
        ? undefined
        : resolveStableReleaseDatabaseMigration(args.targetVersion));
    const isDowngrade = compareSemverVersions(args.targetVersion, environment.appVersion) < 0;
    if (!isDowngrade && resolvedTargetMigration === undefined) {
      return null;
    }
    const localDatabase = yield* inspectManagedDatabases;
    return evaluateDatabaseMigrationCompatibility({
      channel: args.channel,
      targetVersion: args.targetVersion,
      targetDatabaseMigration: resolvedTargetMigration,
      localDatabase,
    });
  });
  const packagedBuildInfo = yield* DesktopAppSettings.readPackagedBuildInfo(
    environment,
    fileSystem,
  );
  const buildTrack = Option.match(packagedBuildInfo, {
    onNone: () => environment.defaultDesktopSettings.updateChannel,
    onSome: (info) => info.channel ?? environment.defaultDesktopSettings.updateChannel,
  });
  const packagedBuildRepository = Option.match(packagedBuildInfo, {
    onNone: () => undefined,
    onSome: (info) => info.repository,
  });
  const buildChannel = normalizeDesktopUpdateChannel(buildTrack);
  const mockUpdates = config.mockUpdates;

  const isTokenEncryptionAvailable = Option.match(maybeSafeStorage, {
    onNone: () =>
      Effect.sync(() =>
        ElectronSafeStorage.isInternalTokenEncryptionAvailable(environment.platform),
      ),
    onSome: (safeStorage) =>
      safeStorage.isEncryptionAvailable.pipe(
        Effect.flatMap((available) => {
          if (!available) return Effect.succeed(false);
          if (environment.platform !== "linux") return Effect.succeed(true);
          return safeStorage.selectedStorageBackend.pipe(
            Effect.map((backend) => Option.getOrUndefined(backend) !== "basic_text"),
          );
        }),
        Effect.orElseSucceed(() => false),
      ),
  });

  const encryptInternalToken = Effect.fn("desktop.updates.encryptInternalToken")(function* (
    plaintext: string,
  ) {
    const validated = yield* Effect.try({
      try: () => ElectronSafeStorage.validatePlaintextInternalDeviceToken(plaintext),
      catch: (cause) =>
        new DesktopInternalDeviceRegistrationError({
          message: cause instanceof Error ? cause.message : "Invalid Internal device token.",
        }),
    });
    if (!(yield* isTokenEncryptionAvailable)) {
      return yield* new DesktopInternalDeviceRegistrationError({
        message:
          "OS keychain encryption is unavailable on this machine; cannot store Internal device credentials safely.",
      });
    }
    return yield* Option.match(maybeSafeStorage, {
      onNone: () =>
        Effect.try({
          try: () =>
            ElectronSafeStorage.encryptInternalDeviceToken(validated, environment.platform),
          catch: (cause) =>
            new DesktopInternalDeviceRegistrationError({
              message:
                cause instanceof Error
                  ? cause.message
                  : "Failed to encrypt the Internal device token.",
            }),
        }),
      onSome: (safeStorage) =>
        safeStorage.encryptString(validated).pipe(
          Effect.map(ElectronSafeStorage.encodeInternalDeviceTokenCiphertext),
          Effect.mapError(
            () =>
              new DesktopInternalDeviceRegistrationError({
                message: "Failed to encrypt the Internal device token.",
              }),
          ),
        ),
    });
  });

  const decryptInternalToken = Effect.fn("desktop.updates.decryptInternalToken")(function* (
    ciphertext: ElectronSafeStorage.InternalDeviceTokenCiphertext,
  ) {
    if (!(yield* isTokenEncryptionAvailable)) {
      return undefined;
    }
    return yield* Option.match(maybeSafeStorage, {
      onNone: () =>
        Effect.sync(() =>
          ElectronSafeStorage.decryptInternalDeviceToken(ciphertext, environment.platform),
        ),
      onSome: (safeStorage) =>
        safeStorage
          .decryptString(ElectronSafeStorage.decodeInternalDeviceTokenPayload(ciphertext))
          .pipe(
            Effect.map((plaintext) => {
              try {
                return ElectronSafeStorage.validatePlaintextInternalDeviceToken(plaintext);
              } catch {
                return undefined;
              }
            }),
            Effect.orElseSucceed(() => undefined),
          ),
    });
  });

  const appUpdateYmlConfigRef = yield* Ref.make<Option.Option<AppUpdateYmlConfig>>(Option.none());
  type ActiveUpdateActionEntry = {
    readonly action: UpdateAction;
    readonly token: symbol;
  };
  const activeUpdateActionRef = yield* Ref.make<Option.Option<ActiveUpdateActionEntry>>(
    Option.none(),
  );
  const installRunningBackendsRef = yield* Ref.make<
    ReadonlyArray<DesktopBackendPool.DesktopBackendInstance>
  >([]);
  const finishedUpdateActions = yield* PubSub.unbounded<UpdateAction>();
  const updaterConfiguredRef = yield* Ref.make(false);
  const appliedChannelRef = yield* Ref.make<DesktopUpdateChannel | null>(null);
  const stateChanges = yield* PubSub.sliding<DesktopUpdateState>(16);
  // Serialize writes, epoch bumps, and publishes against subscription so snapshots cannot overlap.
  const stateMutex = yield* Semaphore.make(1);
  // Serialize channel transitions (performSetChannel enter/commit/rollback, clearInternalDeviceRegistration,
  // and registerInternalDevice local updates) so rollback and deregistration cannot interleave.
  const channelTransitionSemaphore = yield* Semaphore.make(1);
  let channelEpoch = 0;
  const bumpChannelEpoch = stateMutex.withPermits(1)(
    Effect.sync(() => {
      channelEpoch += 1;
      return channelEpoch;
    }),
  );
  const inFlightOperationEpochs = new Map<symbol, number>();
  const hasStaleInFlightOperation = () => {
    for (const epoch of inFlightOperationEpochs.values()) {
      if (epoch !== channelEpoch) return true;
    }
    return false;
  };
  const inFlightUpdaterEvents = new Map<Promise<void>, number>();
  interface InFlightNativeOperation {
    readonly epoch: number;
    readonly settled: Deferred.Deferred<void>;
  }
  let inFlightNativeCheck: InFlightNativeOperation | null = null;
  let inFlightNativeDownload: InFlightNativeOperation | null = null;
  const resolveNativeEventEpoch = (kind: "check" | "download" | "error"): number => {
    if (kind === "check") {
      return inFlightNativeCheck?.epoch ?? channelEpoch;
    }
    if (kind === "download") {
      return inFlightNativeDownload?.epoch ?? channelEpoch;
    }
    if (inFlightNativeCheck !== null && inFlightNativeCheck.epoch !== channelEpoch) {
      return inFlightNativeCheck.epoch;
    }
    if (inFlightNativeDownload !== null && inFlightNativeDownload.epoch !== channelEpoch) {
      return inFlightNativeDownload.epoch;
    }
    return channelEpoch;
  };
  const drainInFlightUpdaterEventsForEpoch = Effect.fn(
    "desktop.updates.drainInFlightUpdaterEvents",
  )(function* (epoch: number) {
    while (true) {
      const pending: Array<Promise<void>> = [];
      for (const [promise, eventEpoch] of inFlightUpdaterEvents) {
        if (eventEpoch === epoch) {
          pending.push(promise);
        }
      }
      if (pending.length === 0) return;
      yield* Effect.promise(() => Promise.all(pending));
    }
  });
  const waitInFlightNativeOperations = Effect.fn("desktop.updates.waitInFlightNativeOperations")(
    function* (operationEpoch: number) {
      let waitedForPrior = false;
      while (true) {
        const prior =
          inFlightNativeDownload !== null && inFlightNativeDownload.epoch !== operationEpoch
            ? inFlightNativeDownload
            : inFlightNativeCheck !== null && inFlightNativeCheck.epoch !== operationEpoch
              ? inFlightNativeCheck
              : null;
        if (prior === null) {
          break;
        }
        waitedForPrior = true;
        yield* Deferred.await(prior.settled);
        // Yield a microtask turn so any listeners queued when the prior native promise settled
        // run before this epoch starts its next native call.
        yield* Effect.promise(() => Promise.resolve());
        if (channelEpoch !== operationEpoch) {
          return { waitedForPrior, stillCurrent: false } as const;
        }
      }
      return { waitedForPrior, stillCurrent: channelEpoch === operationEpoch } as const;
    },
  );
  const lastLoggedDownloadMilestoneRef = yield* Ref.make(-1);
  const notAppliedVersionRef = yield* Ref.make(Option.none<string>());
  const downloadedFileRef = yield* Ref.make(Option.none<string>());
  // The release a track switch's database check cleared. A build crosses to another track only
  // through such a switch, and never below that release: version order alone cannot tell whether
  // a Stable knows a Nightly's migrations.
  const releaseFloorRef = yield* Ref.make(Option.none<string>());
  const isVersionOfferable = (
    version: string,
    state: DesktopUpdateState,
    floor: Option.Option<string>,
  ) => {
    const channel = normalizeDesktopUpdateChannel(state.channel);
    return (
      (isJsonChannel(channel) ||
        normalizeDesktopUpdateChannel(desktopUpdateChannelOf(version)) === channel) &&
      (Option.isSome(floor)
        ? compareSemverVersions(version, floor.value) >= 0
        : buildChannel === channel && compareSemverVersions(version, environment.appVersion) >= 0)
    );
  };
  const offerable = (version: string, state: DesktopUpdateState) =>
    Ref.get(releaseFloorRef).pipe(Effect.map((floor) => isVersionOfferable(version, state, floor)));
  const updateStateRef = yield* Ref.make<DesktopUpdateState>(
    createInitialDesktopUpdateState(environment.appVersion, environment.runtimeInfo, buildChannel),
  );

  const emitState = Ref.get(updateStateRef).pipe(
    Effect.flatMap((state) => electronWindow.sendAll(IpcChannels.UPDATE_STATE_CHANNEL, state)),
  );

  const setState = (state: DesktopUpdateState): Effect.Effect<void> =>
    stateMutex
      .withPermits(1)(
        Ref.set(updateStateRef, state).pipe(Effect.andThen(PubSub.publish(stateChanges, state))),
      )
      .pipe(Effect.andThen(emitState));

  const setStateIfEpoch = (epoch: number, state: DesktopUpdateState): Effect.Effect<boolean> =>
    stateMutex
      .withPermits(1)(
        Effect.suspend(() => {
          if (channelEpoch !== epoch) return Effect.succeed(false);
          return Ref.set(updateStateRef, state).pipe(
            Effect.andThen(PubSub.publish(stateChanges, state)),
            Effect.as(true),
          );
        }),
      )
      .pipe(Effect.tap((applied) => (applied ? emitState : Effect.void)));

  const updateState = (
    f: (state: DesktopUpdateState) => DesktopUpdateState,
  ): Effect.Effect<DesktopUpdateState> =>
    Ref.get(updateStateRef).pipe(
      Effect.flatMap((state) => {
        const nextState = f(state);
        return setState(nextState).pipe(Effect.as(nextState));
      }),
    );

  const updateStateIfEpoch = (
    epoch: number,
    f: (state: DesktopUpdateState) => DesktopUpdateState,
  ): Effect.Effect<boolean> =>
    stateMutex
      .withPermits(1)(
        Effect.suspend(() => {
          if (channelEpoch !== epoch) return Effect.succeed(false);
          return Ref.get(updateStateRef).pipe(
            Effect.flatMap((state) => {
              const nextState = f(state);
              return Ref.set(updateStateRef, nextState).pipe(
                Effect.andThen(PubSub.publish(stateChanges, nextState)),
                Effect.as(true),
              );
            }),
          );
        }),
      )
      .pipe(Effect.tap((applied) => (applied ? emitState : Effect.void)));

  const readAppUpdateYml = fileSystem.readFileString(environment.appUpdateYmlPath, "utf-8").pipe(
    Effect.option,
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(Option.none<AppUpdateYmlConfig>()),
        onSome: parseAppUpdateYml,
      }),
    ),
  );

  // electron-updater uses this marker to install .deb updates with dpkg.
  const isDebPackage =
    environment.platform === "linux" && environment.isPackaged
      ? yield* fileSystem
          .readFileString(environment.path.join(environment.resourcesPath, "package-type"))
          .pipe(
            Effect.map((packageType) => packageType.trim() === "deb"),
            Effect.orElseSucceed(() => false),
          )
      : false;

  const hasUpdateFeedConfig = Ref.get(appUpdateYmlConfigRef).pipe(
    Effect.map((appUpdateYmlConfig) => Option.isSome(appUpdateYmlConfig) || mockUpdates),
  );

  const resolveDisabledReason = Effect.gen(function* () {
    const hasFeedConfig = yield* hasUpdateFeedConfig;
    return Option.fromNullishOr(
      getAutoUpdateDisabledReason({
        isDevelopment: environment.isDevelopment,
        isPackaged: environment.isPackaged,
        platform: environment.platform,
        appImage: Option.getOrUndefined(config.appImagePath),
        isDebPackage,
        disabledByEnv: config.disableAutoUpdate,
        hasUpdateFeedConfig: hasFeedConfig,
      }),
    );
  });

  // Without a release floor, a build on another track than its saved one never offers anything.
  const noOfferState = (state: DesktopUpdateState, checkedAt: string) =>
    Effect.map(Ref.get(releaseFloorRef), (floor) => {
      if (Option.isSome(floor) || buildChannel === normalizeDesktopUpdateChannel(state.channel)) {
        return reduceDesktopUpdateStateOnNoUpdate(state, checkedAt);
      }
      return reduceDesktopUpdateStateOnCheckFailure(
        state,
        trackMismatchMessage(buildChannel, state.channel),
        checkedAt,
        { buildChannel: buildTrack },
      );
    });

  const failTerminally = (
    message: string,
    errorContext: "check" | "download",
    expectedEpoch?: number,
  ) => {
    const reduce = (state: DesktopUpdateState): DesktopUpdateState => ({
      ...createBaseUpdateState(state.channel, Option.none(), environment),
      status: "error",
      checkedAt: state.checkedAt,
      message,
      errorContext,
      unrecoverable: true,
      ...(state.notAppliedVersion === undefined
        ? {}
        : { notAppliedVersion: state.notAppliedVersion }),
    });
    return expectedEpoch === undefined
      ? updateState(reduce).pipe(Effect.asVoid)
      : updateStateIfEpoch(expectedEpoch, reduce).pipe(Effect.asVoid);
  };

  const activeUpdateAction = Ref.get(activeUpdateActionRef).pipe(
    Effect.map(Option.map((entry) => entry.action)),
  );

  const tryStartUpdateAction = (action: UpdateAction, token: symbol): Effect.Effect<boolean> =>
    Ref.modify(activeUpdateActionRef, (activeAction) =>
      Option.isSome(activeAction)
        ? [false, activeAction]
        : [true, Option.some<ActiveUpdateActionEntry>({ action, token })],
    );

  const tryStartChannelChange = (token: symbol) =>
    Ref.modify(activeUpdateActionRef, (activeAction) =>
      Option.isSome(activeAction)
        ? [Option.some(activeAction.value.action), activeAction]
        : [
            Option.none<UpdateAction>(),
            Option.some<ActiveUpdateActionEntry>({ action: "channel", token }),
          ],
    );

  const finishUpdateAction = (action: UpdateAction, token?: symbol): Effect.Effect<void> =>
    Ref.modify(activeUpdateActionRef, (activeAction) => {
      const finished =
        Option.isSome(activeAction) &&
        activeAction.value.action === action &&
        (token === undefined || activeAction.value.token === token);
      return [finished, finished ? Option.none() : activeAction] as const;
    }).pipe(
      Effect.flatMap((finished) =>
        finished ? PubSub.publish(finishedUpdateActions, action).pipe(Effect.asVoid) : Effect.void,
      ),
    );

  const releaseStaleInFlightAction: Effect.Effect<void> = Ref.modify(
    activeUpdateActionRef,
    (activeAction) => {
      if (
        Option.isSome(activeAction) &&
        (activeAction.value.action === "check" || activeAction.value.action === "download")
      ) {
        return [Option.some(activeAction.value.action), Option.none()] as const;
      }
      return [Option.none<UpdateAction>(), activeAction] as const;
    },
  ).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
        onSome: (released) => PubSub.publish(finishedUpdateActions, released).pipe(Effect.asVoid),
      }),
    ),
  );

  // Re-runs admit after each finished action, so a caller waiting on a check decides on its result.
  const admitAfterCheck = Effect.fn("desktop.updates.admitAfterCheck")(function* (
    admit: Effect.Effect<"admitted" | "refused" | "wait-for-check">,
  ) {
    const actionCompletions = yield* PubSub.subscribe(finishedUpdateActions);
    let admission = yield* stateMutex.withPermits(1)(admit);
    while (admission === "wait-for-check") {
      const finishedAction = yield* PubSub.take(actionCompletions).pipe(
        Effect.timeoutOption(UPDATE_CHECK_WAIT),
      );
      admission = Option.isNone(finishedAction)
        ? "refused"
        : yield* stateMutex.withPermits(1)(admit);
    }
    return admission;
  });

  const applyAutoUpdaterChannel = Effect.fn("desktop.updates.applyAutoUpdaterChannel")(function* (
    channel: DesktopUpdateChannel,
    restoreConfiguredFeed = false,
    options?: {
      readonly bumpEpoch?: boolean | undefined;
      readonly expectedEpoch?: number | undefined;
    },
  ) {
    yield* Effect.annotateCurrentSpan({ channel });
    const allowsPrerelease = normalizeDesktopUpdateChannel(channel) !== "stable";
    if (isJsonChannel(channel)) {
      const settings = yield* desktopSettings.get;
      if (options?.expectedEpoch !== undefined && channelEpoch !== options.expectedEpoch) {
        return channelEpoch;
      }
      if (channel === "internal" && settings.internalDeviceToken === undefined) {
        return yield* new DesktopUpdateChannelSwitchError({
          channel,
          message: m(msg("Register this device again to access Internal updates.")),
        });
      }
      const appUpdateYml = Option.getOrUndefined(yield* Ref.get(appUpdateYmlConfigRef));
      const allowLoopbackHttp = allowLoopbackInternalRelay();
      const parsedPackagedRepo = ElectronUpdater.parseGitHubRepository(packagedBuildRepository);
      const url = ElectronUpdater.resolveChannelFeedUrl(appUpdateYml, channel, {
        fallbackBetaRepository:
          parsedPackagedRepo !== undefined
            ? `${parsedPackagedRepo.owner}/${parsedPackagedRepo.repo}`
            : COBYTE_GITHUB_REPOSITORY,
        registeredRelayOrigin:
          channel === "internal" ? settings.internalDeviceRegistration?.relayOrigin : undefined,
        allowLoopbackHttp,
      });
      if (!url) {
        return yield* new DesktopUpdateChannelSwitchError({
          channel,
          message: m(msg("The {channel} update feed has no valid HTTPS endpoint."), {
            channel: trackLabel(channel),
          }),
        });
      }
      if (
        channel === "internal" &&
        settings.internalDeviceRegistration?.relayOrigin !== undefined &&
        settings.internalDeviceRegistration.relayOrigin !== url.origin
      ) {
        return yield* new DesktopUpdateChannelSwitchError({
          channel,
          message: m(msg("Register this device again to access Internal updates.")),
        });
      }
      yield* refreshManagedDatabaseTargets;
      if (options?.expectedEpoch !== undefined && channelEpoch !== options.expectedEpoch) {
        return channelEpoch;
      }
      yield* electronUpdater.setFeedURL({
        provider: "cobyte-json",
        url,
        channel,
        platform: environment.platform,
        deviceToken: settings.internalDeviceToken ?? null,
        parse: (raw) => {
          const manifest = Option.getOrUndefined(decodeChannelManifest(raw));
          const visibility = channel === "internal" ? "protected" : "public";
          const badManifest = () =>
            new ElectronUpdater.ElectronUpdateFeedError({
              reason: "manifest",
              message: m(msg("The {channel} update manifest is invalid."), {
                channel: trackLabel(channel),
              }),
            });
          if (
            !manifest ||
            manifest.channel !== channel ||
            manifest.channelVisibility !== visibility ||
            !manifest.sourceBranch.trim() ||
            !Number.isFinite(Date.parse(manifest.buildTimestamp)) ||
            !desktopReleaseVersion.test(manifest.version)
          ) {
            throw badManifest();
          }
          const isSemverDowngrade =
            compareSemverVersions(manifest.version, environment.appVersion) < 0;
          if (typeof manifest.databaseMigration === "number" || isSemverDowngrade) {
            const localDatabase = inspectManagedDatabaseTargetsSync(latestManagedDatabaseTargets);
            const incompatibilityMessage = evaluateDatabaseMigrationCompatibility({
              channel,
              targetVersion: manifest.version,
              targetDatabaseMigration: manifest.databaseMigration,
              localDatabase,
            });
            if (incompatibilityMessage !== null) {
              throw new ElectronUpdater.ElectronUpdateFeedError({
                reason: "manifest",
                message: incompatibilityMessage,
              });
            }
          }
          const extension =
            environment.platform === "win32"
              ? ".exe"
              : environment.platform === "darwin"
                ? ".zip"
                : isDebPackage
                  ? ".deb"
                  : ".appimage";
          const arch = isArm64HostRunningIntelBuild(environment.runtimeInfo)
            ? "arm64"
            : environment.processArch;
          const files = manifest.artifacts.flatMap((artifact) => {
            if (artifact.platform !== environment.platform || artifact.arch !== arch) return [];
            const artifactUrl = ElectronUpdater.parseSafeUpdateFeedUrl(artifact.url, {
              base: url,
              allowSearch: channel !== "internal",
              allowLoopbackHttp: channel === "internal" && allowLoopbackHttp,
            });
            if (!artifactUrl || !artifactUrl.pathname.toLowerCase().endsWith(extension)) return [];
            if (
              channel === "internal" &&
              (artifactUrl.origin !== url.origin || artifactUrl.search)
            ) {
              throw badManifest();
            }
            return [
              {
                url: artifactUrl.href,
                sha2: artifact.sha256.toLowerCase(),
                sha512: artifact.sha512,
                ...(artifact.size === undefined ? {} : { size: artifact.size }),
              },
            ];
          });
          const [file] = files;
          if (file === undefined || files.length !== 1) throw badManifest();
          const trimmedReleaseNotes = manifest.releaseNotes?.trim();
          return {
            version: manifest.version,
            files: [file],
            path: file.url,
            sha512: file.sha512,
            releaseDate: manifest.buildTimestamp,
            ...(trimmedReleaseNotes ? { releaseNotes: trimmedReleaseNotes } : {}),
            ...(typeof manifest.databaseMigration === "number"
              ? { databaseMigration: manifest.databaseMigration }
              : {}),
          };
        },
      });
    } else if (mockUpdates) {
      if (restoreConfiguredFeed) {
        yield* electronUpdater.setFeedURL({
          provider: "generic",
          url: `http://localhost:${config.mockUpdateServerPort}`,
        });
      }
    } else {
      const appUpdateYml = Option.getOrUndefined(yield* Ref.get(appUpdateYmlConfigRef));
      if (appUpdateYml?.provider === "github") {
        if (restoreConfiguredFeed) {
          yield* electronUpdater.setFeedURL({
            provider: "configured",
            path: environment.appUpdateYmlPath,
          });
        }
      } else {
        const stableFeed = ElectronUpdater.resolveStableGitHubFeed(appUpdateYml, {
          fallbackRepository: packagedBuildRepository,
        });
        if (stableFeed === undefined) {
          return yield* new DesktopUpdateChannelSwitchError({
            channel,
            message: m(msg("The Stable update feed has no configured GitHub repository.")),
          });
        }
        yield* electronUpdater.setFeedURL(stableFeed);
      }
    }
    if (options?.expectedEpoch !== undefined && channelEpoch !== options.expectedEpoch) {
      return channelEpoch;
    }
    const appliedEpoch = options?.bumpEpoch === false ? channelEpoch : yield* bumpChannelEpoch;
    yield* electronUpdater.setChannel(desktopUpdaterChannel(channel));
    yield* electronUpdater.setAllowPrerelease(allowsPrerelease);
    // An older build can lack migrations this one ran. Only a guarded track switch's own check
    // may offer one.
    yield* electronUpdater.setAllowDowngrade(false);
    yield* electronUpdater.setFullChangelog(allowsPrerelease);
    yield* Ref.set(appliedChannelRef, channel);
    if (options?.bumpEpoch !== false) {
      yield* logUpdaterInfo("using update channel", {
        channel,
        allowPrerelease: allowsPrerelease,
        fullChangelog: allowsPrerelease,
      });
    }
    return appliedEpoch;
  });

  // The flag is shared updater state, so callers flip it only while holding a reservation.
  const runUpdaterCheck = Effect.fn("desktop.updates.runUpdaterCheck")(function* (
    allowDowngrade: boolean,
    operationEpoch: number,
  ) {
    // Wait for BOTH prior-epoch native checks AND downloads (plus their queued events) to settle
    // before applying the active channel's feed and starting a fresh native check.
    const { waitedForPrior, stillCurrent } = yield* waitInFlightNativeOperations(operationEpoch);
    if (!stillCurrent) return false;
    const currentChannel = normalizeDesktopUpdateChannel((yield* Ref.get(updateStateRef)).channel);
    if (waitedForPrior) {
      const feedReapplied = yield* applyAutoUpdaterChannel(
        currentChannel,
        !isJsonChannel(currentChannel),
        { bumpEpoch: false, expectedEpoch: operationEpoch },
      ).pipe(
        Effect.as(true),
        Effect.catchTags({
          DesktopUpdateChannelSwitchError: () => Effect.succeed(false),
        }),
      );
      if (!feedReapplied || channelEpoch !== operationEpoch) return false;
    }
    const restoreDowngrade = yield* electronUpdater.allowDowngrade;
    const floor = yield* Ref.get(releaseFloorRef);
    if (isJsonChannel(currentChannel)) {
      yield* refreshManagedDatabaseTargets;
    }
    if (channelEpoch !== operationEpoch) return false;
    const floorAllowsDowngrade =
      Option.isSome(floor) && compareSemverVersions(floor.value, environment.appVersion) < 0;
    yield* electronUpdater.setAllowDowngrade(
      Option.isSome(floor) &&
        (allowDowngrade || (currentChannel !== buildChannel && floorAllowsDowngrade)),
    );
    const settled = yield* Deferred.make<void>();
    const entry: InFlightNativeOperation = { epoch: operationEpoch, settled };
    inFlightNativeCheck = entry;
    return yield* electronUpdater.checkForUpdates.pipe(
      Effect.tap(() =>
        channelEpoch === operationEpoch
          ? drainInFlightUpdaterEventsForEpoch(operationEpoch)
          : Effect.void,
      ),
      Effect.map(() => channelEpoch === operationEpoch),
      Effect.ensuring(
        Effect.gen(function* () {
          yield* drainInFlightUpdaterEventsForEpoch(operationEpoch);
          if (channelEpoch === operationEpoch) {
            yield* electronUpdater.setAllowDowngrade(restoreDowngrade).pipe(Effect.ignore);
          }
          if (inFlightNativeCheck === entry) {
            inFlightNativeCheck = null;
          }
          yield* Deferred.succeed(settled, undefined).pipe(Effect.ignore);
        }),
      ),
    );
  });

  const checkForUpdates = Effect.fn("desktop.updates.checkForUpdates")(function* (
    reason: string,
    actionReservation: "acquire" | "held" = "acquire",
    allowDowngrade = false,
  ) {
    yield* Effect.annotateCurrentSpan({ reason });
    if (!(yield* desktopSettings.get).updateCenter.checkingEnabled) return false;
    if (yield* Ref.get(desktopState.quitting)) return false;
    if (!(yield* Ref.get(updaterConfiguredRef))) return false;

    const state = yield* Ref.get(updateStateRef);
    if (state.status === "disabled") return false;
    if (state.unrecoverable && (reason === "startup" || reason === "poll")) return false;
    if (state.status === "downloading") {
      yield* logUpdaterInfo("skipping update check while update is active", {
        reason,
        status: state.status,
      });
      return false;
    }

    const actionToken = Symbol("check");
    if (actionReservation === "acquire" && !(yield* tryStartUpdateAction("check", actionToken))) {
      return false;
    }

    let operationEpoch = channelEpoch;
    const operationToken = Symbol("check-op");
    inFlightOperationEpochs.set(operationToken, operationEpoch);

    const check = Effect.gen(function* () {
      if ((yield* Ref.get(appliedChannelRef)) !== state.channel) {
        const appliedEpoch = yield* applyAutoUpdaterChannel(
          state.channel,
          !isJsonChannel(state.channel),
        ).pipe(
          Effect.asSome,
          Effect.catchTags({
            DesktopUpdateChannelSwitchError: (error) =>
              Effect.suspend(() =>
                channelEpoch === operationEpoch
                  ? failTerminally(error.message, "check", operationEpoch).pipe(
                      Effect.as(Option.none<number>()),
                    )
                  : Effect.succeed(Option.none<number>()),
              ),
          }),
        );
        if (Option.isNone(appliedEpoch)) return channelEpoch === operationEpoch;
        if (channelEpoch !== appliedEpoch.value) return false;
        operationEpoch = appliedEpoch.value;
        inFlightOperationEpochs.set(operationToken, operationEpoch);
      }

      if (channelEpoch !== operationEpoch) return false;

      // An offer stays on screen while re-checking, so finding it again changes nothing.
      if (!isOffered(state)) {
        const { unrecoverable: _unrecoverable, ...prior } = state;
        const started = yield* setStateIfEpoch(
          operationEpoch,
          reduceDesktopUpdateStateOnCheckStart(prior, yield* currentIsoTimestamp),
        );
        if (!started) return false;
      }
      if (channelEpoch !== operationEpoch) return false;
      yield* logUpdaterInfo("checking for updates", { reason });

      return yield* runUpdaterCheck(allowDowngrade, operationEpoch).pipe(
        Effect.catchTags({
          ElectronUpdaterCheckForUpdatesError: Effect.fn(
            "desktop.updates.handleCheckForUpdatesFailure",
          )(function* (error) {
            if (channelEpoch !== operationEpoch) {
              yield* logUpdaterInfo("discarding stale update check failure after channel change", {
                errorTag: error._tag,
                channel: error.channel,
              });
              return false;
            }
            const failedAt = yield* currentIsoTimestamp;
            if (channelEpoch !== operationEpoch) return false;
            const feedFailure = updateFeedFailure(error.cause);
            if (feedFailure?.reason === "manifest" || feedFailure?.reason === "registration") {
              yield* failTerminally(feedFailure.message, "check", operationEpoch);
            } else if (isJsonChannel(state.channel)) {
              yield* updateStateIfEpoch(
                operationEpoch,
                ({ unrecoverable: _unrecoverable, ...current }) =>
                  reduceDesktopUpdateStateOnCheckFailure(
                    current,
                    feedFailure?.message ?? error.message,
                    failedAt,
                  ),
              );
            } else {
              yield* updateStateIfEpoch(operationEpoch, (current) =>
                reduceDesktopUpdateStateOnCheckFailure(current, error.message, failedAt),
              );
            }
            yield* logUpdaterError(error.message, {
              errorTag: error._tag,
              cause: describeUpdateErrorCause(error.cause),
              channel: error.channel,
            });
            return true;
          }),
        }),
      );
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          inFlightOperationEpochs.delete(operationToken);
        }),
      ),
    );

    return yield* actionReservation === "held"
      ? check
      : check.pipe(
          Effect.onInterrupt(() => setStateIfEpoch(operationEpoch, state).pipe(Effect.asVoid)),
          Effect.ensuring(finishUpdateAction("check", actionToken)),
        );
  });

  // Install refreshes before downloading, and a second check could pick a stale, older release.
  const downloadAvailableUpdate = Effect.fn("desktop.updates.downloadAvailableUpdate")(function* (
    refresh: boolean,
  ) {
    const actionToken = Symbol("download");
    const admission = yield* Effect.scoped(
      admitAfterCheck(
        Effect.gen(function* () {
          const state = yield* Ref.get(updateStateRef);
          if (!(yield* Ref.get(updaterConfiguredRef)) || state.status !== "available") {
            return "refused" as const;
          }
          const activeAction = yield* activeUpdateAction;
          if (Option.isSome(activeAction)) {
            return activeAction.value === "check"
              ? ("wait-for-check" as const)
              : ("refused" as const);
          }
          return (yield* tryStartUpdateAction("download", actionToken))
            ? ("admitted" as const)
            : ("refused" as const);
        }),
      ),
    );
    if (admission === "refused") {
      return { accepted: false, completed: false };
    }

    const operationEpoch = channelEpoch;
    const operationToken = Symbol("download-op");
    inFlightOperationEpochs.set(operationToken, operationEpoch);
    const offered = yield* Ref.get(updateStateRef);
    let state = offered;
    return yield* Effect.gen(function* () {
      if (refresh) {
        // electron-updater downloads what its last check found, which can be hours old.
        yield* logUpdaterInfo("checking for updates", { reason: "download" });
        const offeredIsDowngrade =
          offered.availableVersion !== null &&
          compareSemverVersions(offered.availableVersion, environment.appVersion) < 0;
        const refreshFailed = yield* runUpdaterCheck(offeredIsDowngrade, operationEpoch).pipe(
          Effect.map((sameEpoch) => !sameEpoch),
          // A failed check keeps electron-updater's earlier result, so the known offer still downloads.
          Effect.catchTags({
            ElectronUpdaterCheckForUpdatesError: Effect.fn(function* (error) {
              if (channelEpoch !== operationEpoch) {
                yield* logUpdaterInfo(
                  "discarding stale pre-download refresh failure after channel change",
                  {
                    errorTag: error._tag,
                    channel: error.channel,
                  },
                );
                return true;
              }
              const feedFailure = updateFeedFailure(error.cause);
              if (isJsonChannel(offered.channel)) {
                if (feedFailure?.reason === "manifest" || feedFailure?.reason === "registration") {
                  yield* failTerminally(feedFailure.message, "check", operationEpoch);
                } else {
                  yield* updateStateIfEpoch(
                    operationEpoch,
                    ({ unrecoverable: _unrecoverable, ...current }) =>
                      reduceDesktopUpdateStateOnDownloadFailure(
                        current,
                        feedFailure?.message ?? error.message,
                      ),
                  );
                  yield* logUpdaterWarning(error.message, {
                    errorTag: error._tag,
                    cause: describeUpdateErrorCause(error.cause),
                  });
                }
                return true;
              }
              yield* logUpdaterWarning(error.message, {
                errorTag: error._tag,
                cause: describeUpdateErrorCause(error.cause),
              });
              return false;
            }),
          }),
        );
        if (refreshFailed || channelEpoch !== operationEpoch) {
          return { accepted: true, completed: false };
        }
      }
      state = yield* Ref.get(updateStateRef);
      if (
        channelEpoch !== operationEpoch ||
        state.status !== "available" ||
        state.availableVersion === null
      ) {
        return { accepted: true, completed: false };
      }
      const recordedMigration = (yield* Ref.get(versionDatabaseMigrationsRef)).get(
        state.availableVersion,
      );
      const downloadIncompatibility = yield* checkDatabaseCompatibilityForVersion({
        channel: state.channel,
        targetVersion: state.availableVersion,
        targetDatabaseMigration: recordedMigration,
      });
      if (channelEpoch !== operationEpoch) {
        return { accepted: true, completed: false };
      }
      if (downloadIncompatibility !== null) {
        const checkedAt = yield* currentIsoTimestamp;
        if (channelEpoch !== operationEpoch) {
          return { accepted: true, completed: false };
        }
        yield* logUpdaterWarning(
          "blocking desktop update download due to local database schema compatibility",
          {
            version: state.availableVersion,
            channel: state.channel,
            reason: downloadIncompatibility,
          },
        );
        yield* setStateIfEpoch(
          operationEpoch,
          reduceDesktopUpdateStateOnCheckFailure(
            { ...state, availableVersion: null },
            downloadIncompatibility,
            checkedAt,
          ),
        );
        return { accepted: true, completed: false };
      }
      const { stillCurrent } = yield* waitInFlightNativeOperations(operationEpoch);
      if (!stillCurrent) {
        return { accepted: true, completed: false };
      }
      // Do not redundantly re-call setFeedURL when the active channel's feed was already applied
      // before checkForUpdates() produced this offer, preserving checkedJsonArtifact SHA-256.
      if ((yield* Ref.get(appliedChannelRef)) !== state.channel) {
        const feedReapplied = yield* applyAutoUpdaterChannel(
          state.channel,
          !isJsonChannel(state.channel),
          { bumpEpoch: false, expectedEpoch: operationEpoch },
        ).pipe(
          Effect.as(true),
          Effect.catchTags({
            DesktopUpdateChannelSwitchError: () => Effect.succeed(false),
          }),
        );
        if (!feedReapplied || channelEpoch !== operationEpoch) {
          return { accepted: true, completed: false };
        }
      }
      const started = yield* setStateIfEpoch(
        operationEpoch,
        reduceDesktopUpdateStateOnDownloadStart(state),
      );
      if (!started) {
        return { accepted: true, completed: false };
      }
      yield* electronUpdater.setDisableDifferentialDownload(
        isJsonChannel(state.channel) || isArm64HostRunningIntelBuild(environment.runtimeInfo),
      );
      yield* logUpdaterInfo("downloading update");
      const downloadSettled = yield* Deferred.make<void>();
      const downloadEntry: InFlightNativeOperation = {
        epoch: operationEpoch,
        settled: downloadSettled,
      };
      inFlightNativeDownload = downloadEntry;
      yield* electronUpdater.downloadUpdate.pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            yield* drainInFlightUpdaterEventsForEpoch(operationEpoch);
            if (inFlightNativeDownload === downloadEntry) {
              inFlightNativeDownload = null;
            }
            yield* Deferred.succeed(downloadSettled, undefined).pipe(Effect.ignore);
          }),
        ),
      );
      if (channelEpoch !== operationEpoch) {
        return { accepted: true, completed: false };
      }
      yield* drainInFlightUpdaterEventsForEpoch(operationEpoch);
      if (channelEpoch !== operationEpoch) {
        return { accepted: true, completed: false };
      }
      const finalState = yield* Ref.get(updateStateRef);
      return { accepted: true, completed: finalState.status === "downloaded" };
    }).pipe(
      Effect.catchTags({
        ElectronUpdaterDownloadUpdateError: Effect.fn("desktop.updates.handleDownloadFailure")(
          function* (error) {
            if (channelEpoch !== operationEpoch) {
              yield* logUpdaterInfo(
                "discarding stale update download failure after channel change",
                {
                  errorTag: error._tag,
                  channel: error.channel,
                },
              );
              return { accepted: true, completed: false };
            }
            const feedFailure = updateFeedFailure(error.cause);
            const cause = describeUpdateErrorCause(error.cause);
            if (isJsonChannel(state.channel)) {
              if (
                feedFailure?.reason === "manifest" ||
                feedFailure?.reason === "registration" ||
                isChecksumMismatchCause(error.cause)
              ) {
                yield* failTerminally(
                  feedFailure?.message ??
                    "The desktop update package failed checksum verification.",
                  "download",
                  operationEpoch,
                );
              } else {
                yield* updateStateIfEpoch(
                  operationEpoch,
                  ({ unrecoverable: _unrecoverable, ...current }) =>
                    reduceDesktopUpdateStateOnDownloadFailure(
                      current,
                      feedFailure?.message ?? error.message,
                    ),
                );
              }
              yield* logUpdaterError(error.message, {
                errorTag: error._tag,
                cause,
                channel: error.channel,
              });
              return { accepted: true, completed: false };
            }
            yield* updateStateIfEpoch(operationEpoch, (current) =>
              reduceDesktopUpdateStateOnDownloadFailure(current, `${error.message} ${cause}`),
            );
            yield* logUpdaterError(error.message, {
              errorTag: error._tag,
              cause,
              channel: error.channel,
            });
            return { accepted: true, completed: false };
          },
        ),
      }),
      Effect.onInterrupt(() =>
        updateStateIfEpoch(operationEpoch, (current) =>
          current.status === "downloading" ? state : current,
        ).pipe(Effect.asVoid),
      ),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.failCause(cause);
        }
        if (channelEpoch !== operationEpoch) {
          return Effect.succeed({ accepted: true, completed: false });
        }
        const error = new DesktopUpdateUnexpectedActionError({ action: "download", cause });
        return Effect.gen(function* () {
          yield* updateStateIfEpoch(operationEpoch, (current) =>
            reduceDesktopUpdateStateOnDownloadFailure(current, error.message),
          );
          yield* logUpdaterError(error.message, {
            errorTag: error._tag,
            cause: describeUpdateErrorCause(error.cause),
            action: error.action,
          });
          return { accepted: true, completed: false };
        });
      }),
      Effect.ensuring(
        Effect.sync(() => {
          inFlightOperationEpochs.delete(operationToken);
        }).pipe(Effect.andThen(finishUpdateAction("download", actionToken))),
      ),
    );
  });

  const updateRestartMarkerDir = environment.path.join(environment.baseDir, "runtime");
  const updateRestartMarkerPath = environment.path.join(
    updateRestartMarkerDir,
    DESKTOP_UPDATE_RESTART_MARKER_FILE,
  );
  const writeUpdateRestartMarker = fileSystem
    .makeDirectory(updateRestartMarkerDir, { recursive: true })
    .pipe(
      Effect.andThen(fileSystem.writeFileString(updateRestartMarkerPath, "")),
      Effect.catch((error) =>
        logUpdaterWarning("Could not write the update restart marker.", { errorTag: error._tag }),
      ),
    );

  const updateInProgressMarkerPath = environment.path.join(
    updateRestartMarkerDir,
    DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE,
  );
  const encodeUpdateMarker = Schema.encodeEffect(
    Schema.fromJsonString(Schema.Struct({ startedAt: Schema.Number, expiresAt: Schema.Number })),
  );
  const updateInProgressTempPath = `${updateInProgressMarkerPath}.tmp`;
  const writeUpdateInProgressMarker = Effect.gen(function* () {
    const startedAt = DateTime.toEpochMillis(yield* DateTime.now);
    const contents = yield* encodeUpdateMarker({
      startedAt,
      expiresAt: startedAt + DESKTOP_UPDATE_IN_PROGRESS_TTL_MS,
    });
    yield* fileSystem.writeFileString(updateInProgressTempPath, contents);
    yield* fileSystem.rename(updateInProgressTempPath, updateInProgressMarkerPath);
  }).pipe(
    Effect.ensuring(
      fileSystem.remove(updateInProgressTempPath, { force: true }).pipe(Effect.ignore),
    ),
    Effect.catch((error) =>
      logUpdaterWarning("Could not write the update-in-progress marker.", { errorTag: error._tag }),
    ),
  );
  const removeUpdateInProgressMarker = fileSystem
    .remove(updateInProgressMarkerPath, { force: true })
    .pipe(Effect.ignore);

  // Failed or interrupted installs leave no replacement backend; later quits must release the tunnel.
  const removeUpdateRestartMarker = fileSystem
    .remove(updateRestartMarkerPath, { force: true })
    .pipe(Effect.ignore);

  const installRecordPath = environment.path.join(
    updateRestartMarkerDir,
    DESKTOP_UPDATE_INSTALL_RECORD_FILE,
  );
  const writeInstallRecord = (targetVersion: string) =>
    encodeInstallRecord({ fromVersion: environment.appVersion, targetVersion }).pipe(
      Effect.flatMap((text) => fileSystem.writeFileString(installRecordPath, text)),
      Effect.catch((error) =>
        logUpdaterWarning("Could not record the update install.", { errorTag: error._tag }),
      ),
    );
  const removeInstallRecord = fileSystem
    .remove(installRecordPath, { force: true })
    .pipe(Effect.ignore);

  const readNotAppliedInstallVersion = fileSystem.readFileString(installRecordPath).pipe(
    Effect.flatMap(decodeInstallRecord),
    Effect.option,
    Effect.map((record) =>
      Option.flatMap(record, (value) =>
        Option.fromNullishOr(resolveNotAppliedInstallVersion(value, environment.appVersion)),
      ),
    ),
    Effect.tap((notAppliedVersion) =>
      Option.isNone(notAppliedVersion) ? removeInstallRecord : Effect.void,
    ),
  );

  const baseUpdateState = (channel: DesktopUpdateChannel, disabledReason: Option.Option<string>) =>
    Ref.get(notAppliedVersionRef).pipe(
      Effect.map((notAppliedVersion) => ({
        ...createBaseUpdateState(channel, disabledReason, environment),
        ...Option.match(notAppliedVersion, {
          onNone: () => ({}),
          onSome: (version) => ({ notAppliedVersion: version }),
        }),
      })),
    );

  const resetInstallAction = Effect.all(
    [
      finishUpdateAction("install"),
      Ref.set(desktopState.quitting, false),
      Ref.set(installRunningBackendsRef, []),
      removeUpdateRestartMarker,
      removeUpdateInProgressMarker,
      removeInstallRecord,
    ],
    { discard: true },
  );

  const recoverFailedInstall = Effect.fn("desktop.updates.recoverFailedInstall")(function* (
    message: string,
  ) {
    const recoveryToken = Symbol("install-recovery");
    const ownsRecovery = yield* Ref.modify(activeUpdateActionRef, (activeAction) =>
      Option.isSome(activeAction) && activeAction.value.action === "install"
        ? ([
            true,
            Option.some<ActiveUpdateActionEntry>({
              action: "install-recovery",
              token: recoveryToken,
            }),
          ] as const)
        : ([false, activeAction] as const),
    );
    if (!ownsRecovery) return;

    yield* Ref.set(desktopState.quitting, false);
    yield* removeUpdateRestartMarker;
    yield* removeUpdateInProgressMarker;
    yield* removeInstallRecord;
    yield* Effect.gen(function* () {
      const runningInstances = yield* Ref.getAndSet(installRunningBackendsRef, []);
      const instances = (yield* pool.list).filter((instance) =>
        runningInstances.includes(instance),
      );
      const restartExit = yield* Effect.forEach(instances, (instance) => instance.start, {
        concurrency: "unbounded",
        discard: true,
      }).pipe(Effect.exit);
      yield* updateState((current) => reduceDesktopUpdateStateOnInstallFailure(current, message));
      if (Exit.isFailure(restartExit)) {
        yield* logUpdaterError("Desktop update install recovery could not restart every backend.");
      }
    }).pipe(
      Effect.catchCause(() =>
        logUpdaterError("Desktop update install recovery failed unexpectedly."),
      ),
      Effect.ensuring(finishUpdateAction("install-recovery", recoveryToken)),
    );
  });

  const installDownloadedUpdate = (expectedVersion?: string) =>
    Effect.scoped(
      Effect.gen(function* () {
        const installToken = Symbol("install");
        const admission = yield* admitAfterCheck(
          Effect.gen(function* () {
            const state = yield* Ref.get(updateStateRef);
            const activeAction = yield* activeUpdateAction;
            const hasExpectedDownload =
              state.downloadedVersion !== null &&
              (expectedVersion === undefined || state.downloadedVersion === expectedVersion);
            if (
              (yield* Ref.get(desktopState.quitting)) ||
              !(yield* Ref.get(updaterConfiguredRef)) ||
              !hasExpectedDownload
            ) {
              return "refused" as const;
            }
            if (Option.isSome(activeAction)) {
              return activeAction.value === "check"
                ? ("wait-for-check" as const)
                : ("refused" as const);
            }
            const hasInstallableDownload =
              state.status === "downloaded" ||
              (state.status === "error" &&
                (state.errorContext === null || state.errorContext === "install"));
            if (!hasInstallableDownload) return "refused" as const;
            return (yield* tryStartUpdateAction("install", installToken))
              ? ("admitted" as const)
              : ("refused" as const);
          }),
        );
        if (admission === "refused") {
          return { accepted: false, completed: false, failed: false };
        }

        yield* Ref.set(desktopState.quitting, true);
        yield* Ref.set(installRunningBackendsRef, []);

        return yield* Effect.gen(function* () {
          yield* writeUpdateRestartMarker;
          yield* writeUpdateInProgressMarker;
          const { downloadedVersion } = yield* Ref.get(updateStateRef);
          if (downloadedVersion !== null) yield* writeInstallRecord(downloadedVersion);
          // Stop pooled backends and SSH tunnels before quitAndInstall can outrun their scope finalizers.
          const instances = yield* pool.list;
          // stop clears desiredRunning, so retain the recovery set beforehand.
          const runningInstances = yield* Effect.filter(instances, (instance) =>
            instance.snapshot.pipe(Effect.map((snapshot) => snapshot.desiredRunning)),
          );
          yield* Ref.set(installRunningBackendsRef, runningInstances);
          yield* Effect.all(
            [
              Effect.forEach(
                instances,
                (instance) =>
                  instance.stop({ timeout: DesktopBackendManager.BACKEND_QUIT_STOP_TIMEOUT }),
                { concurrency: "unbounded" },
              ),
              sshEnvironment.closeAllTunnels,
            ],
            { concurrency: "unbounded" },
          );
          yield* electronUpdater.quitAndInstall({
            isSilent: true,
            isForceRunAfter: true,
          });
          return { accepted: true, completed: false, failed: false };
        }).pipe(
          Effect.catchTags({
            ElectronUpdaterQuitAndInstallError: Effect.fn("desktop.updates.handleInstallFailure")(
              function* (error) {
                yield* recoverFailedInstall(error.message);
                yield* logUpdaterError(error.message, {
                  errorTag: error._tag,
                  cause: describeUpdateErrorCause(error.cause),
                  channel: error.channel,
                  isSilent: error.isSilent,
                  isForceRunAfter: error.isForceRunAfter,
                });
                return { accepted: true, completed: false, failed: true };
              },
            ),
          }),
          Effect.onInterrupt(() => resetInstallAction),
          Effect.catchCause((cause) =>
            Effect.gen(function* () {
              if (Cause.hasInterruptsOnly(cause)) {
                return yield* Effect.failCause(cause);
              }
              const error = new DesktopUpdateUnexpectedActionError({ action: "install", cause });
              yield* recoverFailedInstall(error.message);
              yield* logUpdaterError(error.message, {
                errorTag: error._tag,
                cause: describeUpdateErrorCause(error.cause),
                action: error.action,
              });
              return { accepted: true, completed: false, failed: true };
            }),
          ),
        );
      }),
    ).pipe(Effect.withSpan("desktop.updates.installDownloadedUpdate"));

  const downloadedFileMissing = Ref.get(downloadedFileRef).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(false),
        onSome: (path) =>
          fileSystem.exists(path).pipe(
            Effect.map((exists) => !exists),
            Effect.orElseSucceed(() => false),
          ),
      }),
    ),
  );

  const installWithExpectedVersion = Effect.fn("desktop.updates.install")(function* (
    expectedVersion?: string,
  ) {
    if (yield* Ref.get(desktopState.quitting)) {
      return {
        accepted: false,
        completed: false,
        failed: false,
        state: yield* Ref.get(updateStateRef),
      };
    }
    let installVersion = expectedVersion;
    const retained = yield* Ref.get(updateStateRef);
    const retainedVersion = retained.downloadedVersion;
    const retainsExpectedDownload =
      retainedVersion !== null &&
      (expectedVersion === undefined || retainedVersion === expectedVersion);
    // A cache cleaner can delete the archive; Squirrel.Mac would then fail every install attempt.
    if (retainsExpectedDownload && (yield* downloadedFileMissing)) {
      yield* logUpdaterWarning("the downloaded update file is gone; downloading it again", {
        version: retainedVersion,
      });
      yield* updateState(reduceDesktopUpdateStateOnDownloadLost);
      const download = yield* downloadAvailableUpdate(true);
      if (!download.completed) {
        return {
          accepted: download.accepted,
          completed: false,
          failed: download.accepted,
          state: yield* Ref.get(updateStateRef),
        };
      }
      if (expectedVersion !== undefined) {
        installVersion = (yield* Ref.get(updateStateRef)).downloadedVersion ?? expectedVersion;
      }
    } else if (
      // A download can be hours old: a release published since replaces it before restarting.
      retainsExpectedDownload &&
      (yield* checkForUpdates(
        "install",
        "acquire",
        compareSemverVersions(retainedVersion, environment.appVersion) < 0,
      )) &&
      (yield* Ref.get(updateStateRef)).status === "available"
    ) {
      const refreshed = yield* Ref.get(updateStateRef);
      // electron-updater compares a stale feed with the running build, not the retained download.
      if (
        refreshed.availableVersion === null ||
        compareSemverVersions(refreshed.availableVersion, retainedVersion) <= 0
      ) {
        yield* setState(retained);
      } else {
        const download = yield* downloadAvailableUpdate(false);
        if (!download.completed) {
          return {
            accepted: download.accepted,
            completed: false,
            failed: download.accepted,
            state: yield* Ref.get(updateStateRef),
          };
        }
        if (expectedVersion !== undefined) {
          installVersion = (yield* Ref.get(updateStateRef)).downloadedVersion ?? expectedVersion;
        }
      }
    }
    const readyState = yield* Ref.get(updateStateRef);
    if (readyState.downloadedVersion !== null) {
      const recordedMigration = (yield* Ref.get(versionDatabaseMigrationsRef)).get(
        readyState.downloadedVersion,
      );
      const installIncompatibility = yield* checkDatabaseCompatibilityForVersion({
        channel: readyState.channel,
        targetVersion: readyState.downloadedVersion,
        targetDatabaseMigration: recordedMigration,
      });
      if (installIncompatibility !== null) {
        const checkedAt = yield* currentIsoTimestamp;
        yield* logUpdaterWarning(
          "blocking desktop update install due to local database schema compatibility",
          {
            version: readyState.downloadedVersion,
            channel: readyState.channel,
            reason: installIncompatibility,
          },
        );
        yield* Ref.set(downloadedFileRef, Option.none());
        const blockedState = reduceDesktopUpdateStateOnCheckFailure(
          { ...readyState, availableVersion: null, downloadedVersion: null },
          installIncompatibility,
          checkedAt,
        );
        yield* setState(blockedState);
        return {
          accepted: false,
          completed: false,
          failed: true,
          state: blockedState,
        };
      }
    }
    const result = yield* installDownloadedUpdate(installVersion);
    return {
      accepted: result.accepted,
      completed: result.completed,
      failed: result.failed,
      state: yield* Ref.get(updateStateRef),
    };
  });

  const startUpdatePollers: Effect.Effect<void, never, Scope.Scope> = Effect.gen(function* () {
    yield* Effect.sleep(AUTO_UPDATE_STARTUP_DELAY).pipe(
      Effect.andThen(checkForUpdates("startup")),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.void;
        }
        const error = new DesktopUpdatePollerError({ poller: "startup", cause });
        return logUpdaterError(error.message, {
          errorTag: error._tag,
          cause: describeUpdateErrorCause(error.cause),
          poller: error.poller,
        });
      }),
      Effect.forkScoped,
    );
    yield* Effect.sleep(AUTO_UPDATE_POLL_INTERVAL).pipe(
      Effect.andThen(checkForUpdates("poll")),
      Effect.forever,
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.void;
        }
        const error = new DesktopUpdatePollerError({ poller: "poll", cause });
        return logUpdaterError(error.message, {
          errorTag: error._tag,
          cause: describeUpdateErrorCause(error.cause),
          poller: error.poller,
        });
      }),
      Effect.forkScoped,
    );
  }).pipe(Effect.withSpan("desktop.updates.startPollers"));

  const handleUpdateAvailable = Effect.fn("desktop.updates.handleUpdateAvailable")(function* (
    raw: unknown,
    eventEpoch: number,
  ) {
    yield* decodeUpdateInfo(raw).pipe(
      Effect.flatMap(
        Effect.fn("desktop.updates.applyUpdateAvailable")(function* (info) {
          if (channelEpoch !== eventEpoch) return;
          if (hasStaleInFlightOperation() && Option.isNone(yield* activeUpdateAction)) return;
          const state = yield* Ref.get(updateStateRef);
          const expectedChannel = state.channel;
          if (!(yield* offerable(info.version, state))) {
            yield* logUpdaterInfo("ignoring update outside the selected channel or its floor", {
              version: info.version,
              channel: state.channel,
            });
            const checkedAt = yield* currentIsoTimestamp;
            if (channelEpoch !== eventEpoch) return;
            const latestState = yield* Ref.get(updateStateRef);
            if (latestState.channel !== expectedChannel) return;
            const applied = yield* setStateIfEpoch(
              eventEpoch,
              yield* noOfferState(latestState, checkedAt),
            );
            if (applied) {
              yield* Ref.set(lastLoggedDownloadMilestoneRef, -1);
            }
            return;
          }
          const compatibilityError = yield* checkDatabaseCompatibilityForVersion({
            channel: state.channel,
            targetVersion: info.version,
            targetDatabaseMigration: info.databaseMigration,
          });
          if (channelEpoch !== eventEpoch) {
            yield* logUpdaterInfo("discarding stale update-available event after channel change", {
              version: info.version,
              channel: expectedChannel,
            });
            return;
          }
          const latestState = yield* Ref.get(updateStateRef);
          if (latestState.channel !== expectedChannel) {
            return;
          }
          if (compatibilityError !== null) {
            const checkedAt = yield* currentIsoTimestamp;
            yield* logUpdaterWarning(
              "blocking desktop update due to local database schema compatibility",
              {
                version: info.version,
                channel: latestState.channel,
                reason: compatibilityError,
              },
            );
            const applied = yield* setStateIfEpoch(
              eventEpoch,
              reduceDesktopUpdateStateOnCheckFailure(
                { ...latestState, availableVersion: null },
                compatibilityError,
                checkedAt,
              ),
            );
            if (applied) {
              yield* Ref.set(lastLoggedDownloadMilestoneRef, -1);
            }
            return;
          }
          yield* recordVersionDatabaseMigration(
            info.version,
            parseOptionalDatabaseMigration(info.databaseMigration),
          );
          if (isOffered(latestState) && latestState.availableVersion === info.version) return;

          const checkedAt = yield* currentIsoTimestamp;
          const { releaseNotes, omittedReleaseCount } = normalizeDesktopUpdateReleaseNotes(
            releaseNotesOfOfferedVersion(info),
            info.version,
            desktopUpdaterChannel(latestState.channel),
            info.releaseDate,
          );
          const applied = yield* setStateIfEpoch(
            eventEpoch,
            reduceDesktopUpdateStateOnUpdateAvailable(
              latestState,
              info.version,
              checkedAt,
              releaseNotes,
              omittedReleaseCount,
            ),
          );
          if (!applied) return;
          yield* Ref.set(lastLoggedDownloadMilestoneRef, -1);
          yield* logUpdaterInfo("update available", {
            version: info.version,
            releaseNoteGroups: releaseNotes.length,
            omittedReleaseCount,
          });
        }),
      ),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.void;
        }
        const error = new DesktopUpdateEventHandlingError({ event: "update-available", cause });
        return logUpdaterWarning(error.message, {
          errorTag: error._tag,
          cause: describeUpdateErrorCause(error.cause),
          event: error.event,
        });
      }),
    );
  });

  const handleUpdateNotAvailable = Effect.fn("desktop.updates.handleUpdateNotAvailable")(function* (
    eventEpoch: number,
  ) {
    if (channelEpoch !== eventEpoch) return;
    if (hasStaleInFlightOperation() && Option.isNone(yield* activeUpdateAction)) return;
    const checkedAt = yield* currentIsoTimestamp;
    const state = yield* Ref.get(updateStateRef);
    if (channelEpoch !== eventEpoch) return;
    const applied = yield* setStateIfEpoch(eventEpoch, yield* noOfferState(state, checkedAt));
    if (!applied) return;
    yield* Ref.set(lastLoggedDownloadMilestoneRef, -1);
    yield* logUpdaterInfo("no updates available");
  });

  const handleUpdaterError = Effect.fn("desktop.updates.handleUpdaterError")(function* (
    cause: unknown,
    eventEpoch: number,
  ) {
    if (channelEpoch !== eventEpoch) return;
    const activeAction = yield* activeUpdateAction;
    if (Option.isNone(activeAction) && hasStaleInFlightOperation()) {
      yield* logUpdaterInfo("discarding stale updater error after channel change");
      return;
    }
    const feedFailure = updateFeedFailure(cause);
    if (
      Option.isNone(activeAction) &&
      feedFailure?.reason === "registration" &&
      normalizeDesktopUpdateChannel((yield* Ref.get(updateStateRef)).channel) !== "internal"
    ) {
      yield* logUpdaterInfo("discarding Internal registration error outside Internal channel");
      return;
    }
    const error = new DesktopUpdaterReportedError({
      operation: Option.match(activeAction, {
        onNone: () => "background" as const,
        onSome: (action) => (action === "install-recovery" ? "install" : action),
      }),
      cause,
    });
    if (Option.isSome(activeAction) && activeAction.value === "install") {
      yield* recoverFailedInstall(error.message);
      yield* logUpdaterError(error.message, {
        errorTag: error._tag,
        cause: describeUpdateErrorCause(error.cause),
        operation: error.operation,
      });
      return;
    }

    if (Option.isNone(activeAction)) {
      const checkedAt = yield* currentIsoTimestamp;
      if (channelEpoch !== eventEpoch) return;
      yield* updateStateIfEpoch(eventEpoch, ({ trackMismatch: _trackMismatch, ...current }) => ({
        ...current,
        status: "error",
        message: error.message,
        checkedAt,
        downloadPercent: null,
        errorContext: current.errorContext,
        canRetry: getCanRetryFromState(current),
      }));
    }

    yield* logUpdaterError(error.message, {
      errorTag: error._tag,
      cause: describeUpdateErrorCause(error.cause),
      operation: error.operation,
    });
  });

  const handleDownloadProgress = Effect.fn("desktop.updates.handleDownloadProgress")(function* (
    raw: unknown,
    eventEpoch: number,
  ) {
    yield* decodeDownloadProgressInfo(raw).pipe(
      Effect.flatMap(
        Effect.fn("desktop.updates.applyDownloadProgress")(function* (progress) {
          if (channelEpoch !== eventEpoch) return;
          if (hasStaleInFlightOperation() && Option.isNone(yield* activeUpdateAction)) return;
          const state = yield* Ref.get(updateStateRef);
          const percent = Math.floor(progress.percent);
          if (shouldBroadcastDownloadProgress(state, progress.percent) || state.message !== null) {
            const applied = yield* setStateIfEpoch(
              eventEpoch,
              reduceDesktopUpdateStateOnDownloadProgress(state, progress.percent),
            );
            if (!applied) return;
          }
          const milestone = percent - (percent % 10);
          const lastLoggedMilestone = yield* Ref.get(lastLoggedDownloadMilestoneRef);
          if (milestone > lastLoggedMilestone) {
            yield* Ref.set(lastLoggedDownloadMilestoneRef, milestone);
            yield* logUpdaterInfo("download progress", { percent });
          }
        }),
      ),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.void;
        }
        const error = new DesktopUpdateEventHandlingError({ event: "download-progress", cause });
        return logUpdaterWarning(error.message, {
          errorTag: error._tag,
          cause: describeUpdateErrorCause(error.cause),
          event: error.event,
        });
      }),
    );
  });

  const handleUpdateDownloaded = Effect.fn("desktop.updates.handleUpdateDownloaded")(function* (
    raw: unknown,
    eventEpoch: number,
  ) {
    yield* decodeUpdateInfo(raw).pipe(
      Effect.flatMap(
        Effect.fn("desktop.updates.applyUpdateDownloaded")(function* (info) {
          if (channelEpoch !== eventEpoch) return;
          if (hasStaleInFlightOperation() && Option.isNone(yield* activeUpdateAction)) return;
          const state = yield* Ref.get(updateStateRef);
          const expectedChannel = state.channel;
          // A download can finish after its track switch moved on; never offer that build.
          if (!(yield* offerable(info.version, state))) {
            yield* logUpdaterInfo("ignoring download outside the selected channel or its floor", {
              version: info.version,
              channel: state.channel,
            });
            // Its progress events left the updater "downloading", which would block every check.
            if (state.status === "downloading") {
              if (channelEpoch !== eventEpoch) return;
              const latestState = yield* Ref.get(updateStateRef);
              if (latestState.channel !== expectedChannel) return;
              yield* setStateIfEpoch(
                eventEpoch,
                reduceDesktopUpdateStateOnNoUpdate(latestState, yield* currentIsoTimestamp),
              );
            }
            return;
          }
          const recordedMigration = (yield* Ref.get(versionDatabaseMigrationsRef)).get(
            info.version,
          );
          const resolvedMigration =
            parseOptionalDatabaseMigration(info.databaseMigration) ?? recordedMigration;
          const compatibilityError = yield* checkDatabaseCompatibilityForVersion({
            channel: state.channel,
            targetVersion: info.version,
            targetDatabaseMigration: resolvedMigration,
          });
          if (channelEpoch !== eventEpoch) {
            yield* logUpdaterInfo("discarding stale update-downloaded event after channel change", {
              version: info.version,
              channel: expectedChannel,
            });
            return;
          }
          const latestState = yield* Ref.get(updateStateRef);
          if (latestState.channel !== expectedChannel) {
            return;
          }
          if (compatibilityError !== null) {
            const checkedAt = yield* currentIsoTimestamp;
            yield* logUpdaterWarning(
              "blocking downloaded desktop update due to local database schema compatibility",
              {
                version: info.version,
                channel: latestState.channel,
                reason: compatibilityError,
              },
            );
            const applied = yield* setStateIfEpoch(
              eventEpoch,
              reduceDesktopUpdateStateOnCheckFailure(
                { ...latestState, availableVersion: null, downloadedVersion: null },
                compatibilityError,
                checkedAt,
              ),
            );
            if (applied) {
              yield* Ref.set(downloadedFileRef, Option.none());
            }
            return;
          }
          yield* recordVersionDatabaseMigration(info.version, resolvedMigration);
          const applied = yield* setStateIfEpoch(
            eventEpoch,
            reduceDesktopUpdateStateOnDownloadComplete(latestState, info.version),
          );
          if (!applied) return;
          yield* Ref.set(downloadedFileRef, Option.fromNullishOr(info.downloadedFile));
          yield* logUpdaterInfo("update downloaded", { version: info.version });
        }),
      ),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.void;
        }
        const error = new DesktopUpdateEventHandlingError({ event: "update-downloaded", cause });
        return logUpdaterWarning(error.message, {
          errorTag: error._tag,
          cause: describeUpdateErrorCause(error.cause),
          event: error.event,
        });
      }),
    );
  });

  const performSetChannel = Effect.fn("desktop.updates.setChannel")(function* (
    requestedChannel: DesktopUpdateChannel,
    options?: { readonly minimumVersion?: string | undefined },
  ) {
    const nextChannel = requestedChannel;
    const channelToken = Symbol("channel");
    yield* Effect.annotateCurrentSpan({ channel: nextChannel });
    // A background check holds the updater only briefly, so wait it out instead of refusing.
    const activeAction = yield* tryStartChannelChange(channelToken).pipe(
      Effect.repeat({
        while: (active) => Option.isSome(active) && active.value === "check",
        schedule: Schedule.spaced(CHANNEL_CHANGE_RETRY_DELAY),
        times: CHANNEL_CHANGE_RETRIES,
      }),
    );
    if (Option.isSome(activeAction)) {
      return yield* new DesktopUpdateActionInProgressError({
        action: activeAction.value === "install-recovery" ? "install" : activeAction.value,
        requestedChannel: nextChannel,
      });
    }

    return yield* Effect.gen(function* () {
      const initialEpoch = channelEpoch;
      const crossing = normalizeDesktopUpdateChannel(nextChannel) !== buildChannel;
      const minimumVersion = options?.minimumVersion;
      const switchError = (message: string) =>
        new DesktopUpdateChannelSwitchError({ channel: nextChannel, message });
      const assertInternalCredentialsIfNeeded = Effect.gen(function* () {
        if (normalizeDesktopUpdateChannel(nextChannel) !== "internal") {
          return;
        }
        const latestSettings = yield* desktopSettings.get;
        const decryptedToken =
          latestSettings.internalDeviceToken !== undefined &&
          latestSettings.internalDeviceRegistration !== undefined
            ? yield* decryptInternalToken(latestSettings.internalDeviceToken)
            : undefined;
        if (decryptedToken === undefined) {
          return yield* switchError(
            m(msg("Register this device again to access Internal updates.")),
          );
        }
      });

      let previousState: DesktopUpdateState | null = null;
      let previousFloor: Option.Option<string> = Option.none();
      let activeDisabledReason: Option.Option<string> = Option.none();
      let feedApplied = false;
      let switchEpoch: number | null = null;

      return yield* Effect.gen(function* () {
        const decision = yield* channelTransitionSemaphore.withPermits(1)(
          Effect.gen(function* () {
            if (channelEpoch !== initialEpoch) {
              return yield* switchError(
                "Channel switch was superseded by another update channel change.",
              );
            }
            const state = yield* Ref.get(updateStateRef);
            if (
              crossing &&
              (minimumVersion === undefined ||
                !desktopReleaseVersion.test(minimumVersion) ||
                (!isJsonChannel(nextChannel) && minimumVersion === "0.0.0"))
            ) {
              return yield* switchError(
                m(
                  msg(
                    "Review and confirm a compatible release before changing the update channel.",
                  ),
                ),
              );
            }
            yield* assertInternalCredentialsIfNeeded;

            const nextFloor = Option.fromNullishOr(minimumVersion);
            const retained = state.downloadedVersion ?? state.availableVersion;
            const persistChannel = desktopSettings
              .setUpdateChannel(nextChannel, {
                releaseFloor: crossing ? Option.getOrNull(nextFloor) : null,
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new DesktopUpdateChannelPersistenceError({ channel: nextChannel, cause }),
                ),
              );

            // A build from another track re-checks, so retrying a track switch finds an older release.
            // So does a retained offer below the new floor, which must not install.
            if (
              nextChannel === state.channel &&
              !crossing &&
              !state.unrecoverable &&
              (retained === null || isVersionOfferable(retained, state, nextFloor))
            ) {
              yield* persistChannel;
              yield* Ref.set(releaseFloorRef, nextFloor);
              return {
                kind: "done" as const,
                state: yield* Ref.get(updateStateRef),
              };
            }

            const disabledReason = yield* resolveDisabledReason;
            if (Option.isSome(disabledReason) || !(yield* Ref.get(updaterConfiguredRef))) {
              if (crossing) {
                return yield* switchError(
                  m(msg("Automatic update checking must be available to verify a channel switch.")),
                );
              }
              const updatedState = yield* Effect.uninterruptible(
                persistChannel.pipe(
                  Effect.andThen(bumpChannelEpoch),
                  Effect.andThen(Ref.set(releaseFloorRef, nextFloor)),
                  Effect.andThen(baseUpdateState(nextChannel, disabledReason)),
                  Effect.tap(setState),
                  Effect.andThen(Ref.get(updateStateRef)),
                ),
              );
              return {
                kind: "done" as const,
                state: updatedState,
              };
            }

            previousState = state;
            previousFloor = yield* Ref.get(releaseFloorRef);
            activeDisabledReason = disabledReason;
            const nextEpoch = yield* applyAutoUpdaterChannel(
              nextChannel,
              isJsonChannel(state.channel),
            );
            switchEpoch = nextEpoch;
            feedApplied = true;
            if (channelEpoch !== nextEpoch) {
              return yield* switchError(
                "Channel switch was superseded by another update channel change.",
              );
            }
            yield* Ref.set(releaseFloorRef, nextFloor);
            const stateApplied = yield* setStateIfEpoch(
              nextEpoch,
              yield* baseUpdateState(nextChannel, disabledReason),
            );
            if (!stateApplied) {
              return yield* switchError(
                "Channel switch was superseded by another update channel change.",
              );
            }
            return {
              kind: "check" as const,
              appliedEpoch: nextEpoch,
              persistChannel,
            };
          }),
        );

        if (decision.kind === "done") {
          return decision.state;
        }

        const { appliedEpoch, persistChannel } = decision;
        const checked = yield* checkForUpdates("channel-change", "held", crossing);
        if (channelEpoch !== appliedEpoch) {
          return yield* switchError(
            "Channel switch was superseded by another update channel change.",
          );
        }
        const next = yield* Ref.get(updateStateRef);
        if (next.status === "error" || (crossing && (!checked || !isOffered(next)))) {
          return yield* switchError(
            next.message ??
              m(msg("No compatible {channel} update was found."), {
                channel: trackLabel(nextChannel),
              }),
          );
        }
        return yield* channelTransitionSemaphore.withPermits(1)(
          Effect.uninterruptible(
            Effect.gen(function* () {
              if (channelEpoch !== appliedEpoch) {
                return yield* switchError(
                  "Channel switch was superseded by another update channel change.",
                );
              }
              yield* assertInternalCredentialsIfNeeded;
              yield* persistChannel;
              if (channelEpoch !== appliedEpoch) {
                return yield* switchError(
                  "Channel switch was superseded by another update channel change.",
                );
              }
              return next;
            }),
          ),
        );
      }).pipe(
        Effect.onExit((exit) => {
          if (
            Exit.isSuccess(exit) ||
            !feedApplied ||
            switchEpoch === null ||
            previousState === null
          ) {
            return Effect.void;
          }
          const rollbackState = previousState;
          const expectedEpoch = switchEpoch;
          // Serialize full rollback with clearInternalDeviceRegistration / registerInternalDevice
          // via channelTransitionSemaphore so a late rollback can never overwrite a Stable fallback.
          return channelTransitionSemaphore.withPermits(1)(
            Effect.gen(function* () {
              const previousChannel = normalizeDesktopUpdateChannel(rollbackState.channel);
              if (previousChannel === "internal") {
                const latestSettings = yield* desktopSettings.get;
                if (latestSettings.internalDeviceToken === undefined) {
                  return;
                }
              }
              const rollbackEpoch = yield* stateMutex.withPermits(1)(
                Effect.sync(() => {
                  if (channelEpoch !== expectedEpoch) {
                    return null;
                  }
                  channelEpoch += 1;
                  return channelEpoch;
                }),
              );
              if (rollbackEpoch === null) {
                return;
              }
              // The previous channel stays selected, but its old Electron offer is no longer valid.
              const feedRestored = yield* applyAutoUpdaterChannel(
                rollbackState.channel,
                isJsonChannel(nextChannel),
                { bumpEpoch: false, expectedEpoch: rollbackEpoch },
              ).pipe(
                Effect.as(true),
                Effect.orElseSucceed(() => false),
              );
              if (channelEpoch !== rollbackEpoch) {
                return;
              }
              if (previousChannel === "internal") {
                const latestSettings = yield* desktopSettings.get;
                if (!feedRestored || latestSettings.internalDeviceToken === undefined) {
                  return;
                }
              }
              yield* Ref.set(releaseFloorRef, previousFloor);
              yield* setStateIfEpoch(
                rollbackEpoch,
                yield* baseUpdateState(rollbackState.channel, activeDisabledReason),
              );
            }),
          );
        }),
      );
    }).pipe(Effect.ensuring(finishUpdateAction("channel", channelToken)));
  });

  const getInternalDeviceRegistrationState = Effect.gen(function* () {
    const settings = yield* desktopSettings.get;
    const appUpdateYml = Option.getOrUndefined(yield* Ref.get(appUpdateYmlConfigRef));
    const configuredFeed = ElectronUpdater.resolveChannelFeedUrl(appUpdateYml, "internal", {
      allowLoopbackHttp: allowLoopbackInternalRelay(),
    });
    const configuredFeedUrl = configuredFeed?.href ?? null;
    const defaultRelayOrigin =
      configuredFeed?.origin ?? settings.internalDeviceRegistration?.relayOrigin ?? null;
    const encryptionAvailable = yield* isTokenEncryptionAvailable;
    const registered =
      settings.internalDeviceToken !== undefined &&
      settings.internalDeviceRegistration !== undefined;
    return {
      configuredFeedUrl,
      defaultRelayOrigin,
      encryptionAvailable,
      registered,
      registration: registered ? (settings.internalDeviceRegistration ?? null) : null,
    } satisfies InternalDeviceRegistrationState;
  });

  const registerInternalDevice = Effect.fn("desktop.updates.registerInternalDevice")(function* (
    input: InternalDeviceEnrollmentInput,
  ) {
    const enrollmentToken = input.enrollmentToken.trim();
    if (enrollmentToken.length === 0) {
      return yield* new DesktopInternalDeviceRegistrationError({
        message: "Enrollment token is required.",
      });
    }
    if (!(yield* isTokenEncryptionAvailable)) {
      return yield* new DesktopInternalDeviceRegistrationError({
        message:
          "OS keychain encryption is unavailable on this machine; cannot store Internal device credentials safely.",
      });
    }
    const allowLoopbackHttp = allowLoopbackInternalRelay();
    const appUpdateYml = Option.getOrUndefined(yield* Ref.get(appUpdateYmlConfigRef));
    const configuredFeed = ElectronUpdater.resolveChannelFeedUrl(appUpdateYml, "internal", {
      allowLoopbackHttp,
    });
    const rawRelayUrl = input.relayUrl?.trim();
    let relayOrigin: string | undefined;
    if (rawRelayUrl && rawRelayUrl.length > 0) {
      relayOrigin = ElectronUpdater.parseInternalRelayOrigin(rawRelayUrl, { allowLoopbackHttp });
      if (relayOrigin === undefined) {
        return yield* new DesktopInternalDeviceRegistrationError({
          message:
            "Internal Release Relay URL must be a valid HTTPS origin without credentials, path, query, or hash.",
        });
      }
    } else if (configuredFeed !== undefined) {
      relayOrigin = configuredFeed.origin;
    } else {
      return yield* new DesktopInternalDeviceRegistrationError({
        message: "Internal Release Relay HTTPS URL is required.",
      });
    }

    const platform =
      environment.platform === "darwin" ||
      environment.platform === "linux" ||
      environment.platform === "win32"
        ? environment.platform
        : undefined;
    const resolvedArch = isArm64HostRunningIntelBuild(environment.runtimeInfo)
      ? "arm64"
      : environment.processArch;
    const arch = resolvedArch === "arm64" || resolvedArch === "x64" ? resolvedArch : undefined;
    if (platform === undefined || arch === undefined) {
      return yield* new DesktopInternalDeviceRegistrationError({
        message: "Internal device registration is not supported on this platform architecture.",
      });
    }

    const deviceId = yield* desktopSettings.getOrCreateInternalDeviceId.pipe(
      Effect.mapError(
        () =>
          new DesktopInternalDeviceRegistrationError({
            message: "Failed to persist the Internal device identifier.",
          }),
      ),
    );
    const deviceName = input.deviceName?.trim() || NodeOS.hostname().trim() || "CoByte Desktop";
    const requestBody = yield* encodeInternalRegistrationRequestJson({
      deviceId,
      deviceName,
      platform,
      arch,
      appVersion: environment.appVersion,
    }).pipe(
      Effect.mapError(
        () =>
          new DesktopInternalDeviceRegistrationError({
            message: "Failed to encode the Internal device registration request.",
          }),
      ),
    );

    const response = yield* Effect.tryPromise({
      try: () =>
        relayFetch(`${relayOrigin}/v1/devices/register`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${enrollmentToken}`,
            "Content-Type": "application/json",
            "X-CoByte-Update-Channel": "internal",
          },
          credentials: "omit",
          redirect: "error",
          signal: AbortSignal.timeout(INTERNAL_REGISTER_TIMEOUT_MS),
          body: requestBody,
        }),
      catch: () =>
        new DesktopInternalDeviceRegistrationError({
          message: "Could not reach the Internal Release Relay.",
        }),
    });

    if (response.status === 401 || response.status === 403) {
      return yield* new DesktopInternalDeviceRegistrationError({
        message: "Enrollment token was rejected by the Internal Release Relay.",
      });
    }
    if (!response.ok) {
      return yield* new DesktopInternalDeviceRegistrationError({
        message: `Internal Release Relay rejected device registration (HTTP ${response.status}).`,
      });
    }

    const rawJson = yield* Effect.tryPromise({
      try: () => response.json() as Promise<unknown>,
      catch: () =>
        new DesktopInternalDeviceRegistrationError({
          message: "Internal Release Relay returned invalid JSON.",
        }),
    });
    const decoded = Option.getOrUndefined(decodeInternalRegistrationResponse(rawJson));
    if (decoded === undefined) {
      return yield* new DesktopInternalDeviceRegistrationError({
        message: "Internal Release Relay returned an invalid registration response.",
      });
    }
    const normalizedResponseOrigin = ElectronUpdater.parseInternalRelayOrigin(decoded.relayOrigin, {
      allowLoopbackHttp,
    });
    if (normalizedResponseOrigin !== relayOrigin) {
      return yield* new DesktopInternalDeviceRegistrationError({
        message: "Internal Release Relay returned a mismatched relay origin.",
      });
    }

    const encryptedToken = yield* encryptInternalToken(decoded.deviceToken);
    yield* channelTransitionSemaphore.withPermits(1)(
      Effect.gen(function* () {
        yield* desktopSettings
          .setInternalDeviceRegistration({
            token: encryptedToken,
            metadata: {
              deviceId: decoded.deviceId,
              registeredAt: decoded.registeredAt,
              ...(decoded.expiresAt ? { expiresAt: decoded.expiresAt } : {}),
              relayOrigin,
            },
          })
          .pipe(
            Effect.mapError(
              () =>
                new DesktopInternalDeviceRegistrationError({
                  message: "Failed to save encrypted Internal device credentials.",
                }),
            ),
          );

        const currentState = yield* Ref.get(updateStateRef);
        const isConfigured = yield* Ref.get(updaterConfiguredRef);
        if (isConfigured && currentState.status !== "disabled") {
          if (
            currentState.unrecoverable ||
            normalizeDesktopUpdateChannel(currentState.channel) === "internal"
          ) {
            yield* setState(yield* baseUpdateState(currentState.channel, Option.none()));
          }
          if (normalizeDesktopUpdateChannel(currentState.channel) === "internal") {
            yield* applyAutoUpdaterChannel("internal").pipe(
              Effect.catchTags({
                DesktopUpdateChannelSwitchError: (error) => failTerminally(error.message, "check"),
              }),
            );
          }
        }
      }),
    );

    return yield* getInternalDeviceRegistrationState;
  });

  const clearInternalDeviceRegistration = Effect.fn(
    "desktop.updates.clearInternalDeviceRegistration",
  )(function* (options?: { readonly revokeRemote?: boolean | undefined }) {
    const settings = yield* desktopSettings.get;
    if (
      options?.revokeRemote !== false &&
      settings.internalDeviceToken !== undefined &&
      settings.internalDeviceRegistration?.relayOrigin !== undefined
    ) {
      const relayOrigin = ElectronUpdater.parseInternalRelayOrigin(
        settings.internalDeviceRegistration.relayOrigin,
        { allowLoopbackHttp: allowLoopbackInternalRelay() },
      );
      const token = yield* decryptInternalToken(settings.internalDeviceToken);
      if (relayOrigin !== undefined && token !== undefined) {
        const revokeBody = yield* encodeInternalRevokeRequestJson({
          deviceId: settings.internalDeviceRegistration.deviceId,
        }).pipe(Effect.option);
        if (Option.isSome(revokeBody)) {
          yield* Effect.tryPromise({
            try: () =>
              relayFetch(`${relayOrigin}/v1/devices/revoke`, {
                method: "POST",
                headers: {
                  Authorization: `Bearer ${token}`,
                  "Content-Type": "application/json",
                  "X-CoByte-Update-Channel": "internal",
                },
                credentials: "omit",
                redirect: "error",
                signal: AbortSignal.timeout(INTERNAL_REVOKE_TIMEOUT_MS),
                body: revokeBody.value,
              }),
            catch: () => undefined,
          }).pipe(Effect.ignore);
        }
      }
    }

    yield* channelTransitionSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const latestSettings = yield* desktopSettings.get;
        const currentState = yield* Ref.get(updateStateRef);
        const wasInternal =
          normalizeDesktopUpdateChannel(currentState.channel) === "internal" ||
          normalizeDesktopUpdateChannel(latestSettings.updateChannel) === "internal";
        const fallbackFloor =
          wasInternal && buildChannel !== "stable" ? environment.appVersion : null;

        yield* desktopSettings
          .clearInternalDeviceRegistration(
            wasInternal
              ? {
                  nextChannel: "stable",
                  nextReleaseFloor: fallbackFloor,
                }
              : undefined,
          )
          .pipe(
            Effect.mapError(
              () =>
                new DesktopInternalDeviceRegistrationError({
                  message: wasInternal
                    ? "Failed to clear stored Internal device credentials and switch to the Stable update channel."
                    : "Failed to clear stored Internal device credentials.",
                }),
            ),
          );

        if (wasInternal) {
          yield* bumpChannelEpoch;
          yield* releaseStaleInFlightAction;
          const disabledReason = yield* resolveDisabledReason;
          yield* Ref.set(releaseFloorRef, Option.fromNullishOr(fallbackFloor));
          yield* Ref.set(downloadedFileRef, Option.none());
          yield* Ref.set(lastLoggedDownloadMilestoneRef, -1);
          if (yield* Ref.get(updaterConfiguredRef)) {
            yield* applyAutoUpdaterChannel("stable", true).pipe(
              Effect.catch(() => Ref.set(appliedChannelRef, null)),
            );
          } else {
            yield* Ref.set(appliedChannelRef, null);
          }
          yield* setState(yield* baseUpdateState("stable", disabledReason));
        }
      }),
    );

    return yield* getInternalDeviceRegistrationState;
  });

  return DesktopUpdates.of({
    getState: Ref.get(updateStateRef),
    isActionActive: activeUpdateAction.pipe(Effect.map(Option.isSome)),
    isInstallActive: activeUpdateAction.pipe(
      Effect.map((action) => Option.isSome(action) && action.value === "install"),
    ),
    subscribe: stateMutex.withPermits(1)(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(stateChanges);
        const latest = yield* Ref.get(updateStateRef);
        return { latest, changes: Stream.fromSubscription(subscription) };
      }),
    ),
    emitState,
    disabledReason: resolveDisabledReason,
    configure: Effect.gen(function* () {
      const context = yield* Effect.context<never>();
      // Track each event handler under its captured channel epoch so checks/downloads wait for
      // async DB probes while stale-epoch probes never block or overwrite a new channel.
      const runTrackedEffect = (eventEpoch: number, effect: Effect.Effect<void>) => {
        let tracked!: Promise<void>;
        tracked = Effect.runPromiseWith(context)(effect)
          .then(
            () => undefined,
            () => undefined,
          )
          .finally(() => {
            inFlightUpdaterEvents.delete(tracked);
          });
        inFlightUpdaterEvents.set(tracked, eventEpoch);
      };

      const appUpdateYmlConfig = yield* readAppUpdateYml;
      yield* Ref.set(appUpdateYmlConfigRef, appUpdateYmlConfig);

      const notAppliedVersion = yield* readNotAppliedInstallVersion;
      yield* Ref.set(notAppliedVersionRef, notAppliedVersion);
      if (Option.isSome(notAppliedVersion)) {
        yield* logUpdaterWarning("the last update install did not apply", {
          version: environment.appVersion,
          targetVersion: notAppliedVersion.value,
        });
      }

      if (mockUpdates) {
        yield* electronUpdater.setFeedURL({
          provider: "generic",
          url: `http://localhost:${config.mockUpdateServerPort}`,
        } as ElectronUpdater.ElectronUpdaterFeedUrl);
      }

      const settings = yield* desktopSettings.get;
      const savedChannel = normalizeDesktopUpdateChannel(settings.updateChannel);
      const isLegacyUnverifiedStableFloor =
        savedChannel === "stable" && settings.updateReleaseFloor === "0.0.0";
      if (savedChannel === buildChannel || isLegacyUnverifiedStableFloor) {
        if (settings.updateReleaseFloor !== undefined) {
          yield* desktopSettings.setUpdateReleaseFloor(null).pipe(Effect.ignore);
        }
      } else if (
        settings.updateReleaseFloor !== undefined &&
        desktopReleaseVersion.test(settings.updateReleaseFloor)
      ) {
        yield* Ref.set(releaseFloorRef, Option.some(settings.updateReleaseFloor));
      }
      const disabledReason = yield* resolveDisabledReason;
      yield* Ref.set(desktopState.canInstallUpdates, Option.isNone(disabledReason));
      yield* setState(yield* baseUpdateState(settings.updateChannel, disabledReason));
      if (Option.isSome(disabledReason)) {
        return;
      }
      yield* Ref.set(updaterConfiguredRef, true);

      yield* electronUpdater.setAutoDownload(false);
      yield* electronUpdater.setAutoInstallOnAppQuit(false);
      yield* applyAutoUpdaterChannel(settings.updateChannel).pipe(
        Effect.catchTags({
          DesktopUpdateChannelSwitchError: (error) => failTerminally(error.message, "check"),
        }),
      );
      yield* electronUpdater.setDisableDifferentialDownload(
        isArm64HostRunningIntelBuild(environment.runtimeInfo),
      );

      if (isArm64HostRunningIntelBuild(environment.runtimeInfo)) {
        yield* logUpdaterInfo(
          "Apple Silicon host detected while running Intel build; updates will switch to arm64 packages",
        );
      }

      yield* electronUpdater.on("checking-for-update", () => {
        const eventEpoch = resolveNativeEventEpoch("check");
        runTrackedEffect(
          eventEpoch,
          Effect.suspend(() =>
            channelEpoch === eventEpoch
              ? logUpdaterInfo("looking for updates").pipe(
                  Effect.withSpan("desktop.updates.handleCheckingForUpdate"),
                )
              : Effect.void,
          ),
        );
      });
      yield* electronUpdater.on("update-available", (info: unknown) => {
        const eventEpoch = resolveNativeEventEpoch("check");
        runTrackedEffect(eventEpoch, handleUpdateAvailable(info, eventEpoch));
      });
      yield* electronUpdater.on("update-not-available", () => {
        const eventEpoch = resolveNativeEventEpoch("check");
        runTrackedEffect(eventEpoch, handleUpdateNotAvailable(eventEpoch));
      });
      yield* electronUpdater.on("error", (error: unknown) => {
        const eventEpoch = resolveNativeEventEpoch("error");
        runTrackedEffect(eventEpoch, handleUpdaterError(error, eventEpoch));
      });
      yield* electronUpdater.on("download-progress", (progress: unknown) => {
        const eventEpoch = resolveNativeEventEpoch("download");
        runTrackedEffect(eventEpoch, handleDownloadProgress(progress, eventEpoch));
      });
      yield* electronUpdater.on("update-downloaded", (info: unknown) => {
        const eventEpoch = resolveNativeEventEpoch("download");
        runTrackedEffect(eventEpoch, handleUpdateDownloaded(info, eventEpoch));
      });

      yield* startUpdatePollers;
    }).pipe(Effect.withSpan("desktop.updates.configure")),
    setChannel: performSetChannel,
    check: Effect.fn("desktop.updates.check")(function* (
      reason: string,
      options?: { readonly allowDowngrade?: boolean },
    ) {
      yield* Effect.annotateCurrentSpan({ reason });
      if (!(yield* Ref.get(updaterConfiguredRef))) {
        return {
          checked: false,
          state: yield* Ref.get(updateStateRef),
        };
      }
      const checked = yield* checkForUpdates(reason, "acquire", options?.allowDowngrade === true);
      return {
        checked,
        state: yield* Ref.get(updateStateRef),
      };
    }),
    download: Effect.gen(function* () {
      const result = yield* downloadAvailableUpdate(true);
      return {
        accepted: result.accepted,
        completed: result.completed,
        state: yield* Ref.get(updateStateRef),
      };
    }).pipe(Effect.withSpan("desktop.updates.download")),
    install: installWithExpectedVersion().pipe(
      Effect.map(({ accepted, completed, state }) => ({ accepted, completed, state })),
    ),
    installPrepared: Effect.fn("DesktopUpdates.installPrepared")(function (expectedVersion) {
      return installWithExpectedVersion(expectedVersion);
    }),
    getInternalDeviceRegistration: getInternalDeviceRegistrationState,
    registerInternalDevice,
    clearInternalDeviceRegistration,
  });
});

export const layer = Layer.effect(DesktopUpdates, make);
