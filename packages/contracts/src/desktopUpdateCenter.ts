import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DesktopUpdateReleaseNoteSchema } from "./ipc.ts";

/** Immutable source information recorded when a Plus artifact is built. */
export const DesktopBuildInfo = Schema.Struct({
  artifactVersion: Schema.String,
  upstreamVersion: Schema.NullOr(Schema.String),
  repository: Schema.String,
  sourceBranch: Schema.NullOr(Schema.String),
  sourceRevision: Schema.NullOr(Schema.String),
  sourceDirty: Schema.Boolean,
  builtAt: Schema.NullOr(Schema.String),
  platform: Schema.String,
  arch: Schema.String,
});
export type DesktopBuildInfo = typeof DesktopBuildInfo.Type;

/** `main` builds are what other machines install; every other branch is a development build. */
export function isReleaseBuild(build: Pick<DesktopBuildInfo, "sourceBranch">): boolean {
  return build.sourceBranch === "main";
}

/** Name of the file a Windows installer build writes beside its NSIS installer in `release/`. */
export const LOCAL_PACKAGE_INFO_FILE = "local-package.json";
/** Name of the unpacked directory a local Windows build publishes beside the NSIS installer for fast swaps. */
export const LOCAL_UNPACKED_DIR_NAME = "local-unpacked";
/** Touching this file in `release/` asks a client watching the checkout to compare it again. */
export const LOCAL_UPDATE_REFRESH_FILE = ".refresh-local-update";
/** Desktop publishes its local Quick Update state here so the host server can inspect it safely. */
export const QUICK_LOCAL_UPDATE_BRIDGE_STATUS_FILE = "quick-local-update-status.json";
/** Host server writes authorized remote Quick Local Update requests here for the desktop process. */
export const QUICK_LOCAL_UPDATE_BRIDGE_REQUEST_FILE = "quick-local-update-request.json";

/** Describes the newest installer in a checkout's `release/` directory for quick local updates. */
export const DesktopLocalPackageInfo = Schema.Struct({
  version: Schema.String,
  /** Installer file name inside the same `release/` directory. */
  installer: Schema.String,
  /** Optional unpacked directory name inside the same `release/` directory for pre-staged swaps. */
  unpackedDir: Schema.optionalKey(Schema.String),
  buildInfo: DesktopBuildInfo,
});
export type DesktopLocalPackageInfo = typeof DesktopLocalPackageInfo.Type;

export const DesktopUpdateCenterPreferences = Schema.Struct({
  checkingEnabled: Schema.Boolean,
  quickUpdateEnabled: Schema.Boolean,
  /** Automatically install newly detected local packages without a blocking confirmation dialog. */
  autoInstallQuickUpdate: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** Allow authorized remote sessions/AI to trigger unattended Quick Local Update on this host. */
  allowRemoteQuickUpdate: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** Local CoByte checkout whose `release/` directory holds the installer to apply. */
  sourcePath: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
});
export type DesktopUpdateCenterPreferences = typeof DesktopUpdateCenterPreferences.Type;

export const DEFAULT_UPDATE_CENTER_PREFERENCES: DesktopUpdateCenterPreferences = {
  checkingEnabled: true,
  quickUpdateEnabled: false,
  autoInstallQuickUpdate: false,
  allowRemoteQuickUpdate: false,
  sourcePath: null,
};

/** A GitHub commit returned for the checked branch or update range. */
export const DesktopUpdateCommit = Schema.Struct({
  sha: Schema.String,
  message: Schema.String,
  url: Schema.String,
});
export type DesktopUpdateCommit = typeof DesktopUpdateCommit.Type;

export const DesktopUpdateSource = Schema.Struct({
  status: Schema.Literals([
    "idle",
    "checking",
    "current",
    "available",
    "needs-build",
    "ahead",
    "diverged",
    "error",
    "unsupported",
  ]),
  current: Schema.NullOr(Schema.String),
  latest: Schema.NullOr(Schema.String),
  message: Schema.NullOr(Schema.String),
  url: Schema.NullOr(Schema.String),
  checkedAt: Schema.NullOr(Schema.String),
  packageUpdatedAt: Schema.optionalKey(Schema.String),
  majorUpdate: Schema.Boolean,
  releaseNotes: Schema.optionalKey(DesktopUpdateReleaseNoteSchema),
  commits: Schema.optionalKey(Schema.Array(DesktopUpdateCommit)),
  commitCount: Schema.optionalKey(Schema.Number),
});
export type DesktopUpdateSource = typeof DesktopUpdateSource.Type;

export const QuickLocalUpdateLastResult = Schema.Struct({
  requestId: Schema.NullOr(Schema.String),
  source: Schema.Literals(["auto", "remote", "local"]),
  status: Schema.Literals(["launching", "checked", "configured", "rejected", "error"]),
  targetVersion: Schema.NullOr(Schema.String),
  message: Schema.NullOr(Schema.String),
  updatedAt: Schema.String,
});
export type QuickLocalUpdateLastResult = typeof QuickLocalUpdateLastResult.Type;

export const QuickLocalUpdateBridgePreferencesPatch = Schema.Struct({
  checkingEnabled: Schema.optionalKey(Schema.Boolean),
  quickUpdateEnabled: Schema.optionalKey(Schema.Boolean),
  autoInstallQuickUpdate: Schema.optionalKey(Schema.Boolean),
  allowRemoteQuickUpdate: Schema.optionalKey(Schema.Boolean),
  sourcePath: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type QuickLocalUpdateBridgePreferencesPatch =
  typeof QuickLocalUpdateBridgePreferencesPatch.Type;

export const QuickLocalUpdateBridgeStatus = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  pid: Schema.Int,
  supported: Schema.Boolean,
  localAllowed: Schema.Boolean,
  checkingEnabled: Schema.Boolean,
  quickUpdateEnabled: Schema.Boolean,
  autoInstallQuickUpdate: Schema.Boolean,
  allowRemoteQuickUpdate: Schema.Boolean,
  sourcePath: Schema.NullOr(Schema.String),
  installedVersion: Schema.String,
  installing: Schema.Boolean,
  local: DesktopUpdateSource,
  lastResult: Schema.NullOr(QuickLocalUpdateLastResult).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  updatedAt: Schema.String,
});
export type QuickLocalUpdateBridgeStatus = typeof QuickLocalUpdateBridgeStatus.Type;

export const QuickLocalUpdateBridgeRequest = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  requestId: Schema.String,
  action: Schema.Literals(["check", "install", "configure"]),
  triggerOrigin: Schema.Literals(["local-ai", "remote"]).pipe(
    Schema.withDecodingDefault(Effect.succeed("remote" as const)),
  ),
  requestedAt: Schema.String,
  requestedBy: Schema.String,
  targetVersion: Schema.optionalKey(Schema.String),
  preferences: Schema.optionalKey(QuickLocalUpdateBridgePreferencesPatch),
});
export type QuickLocalUpdateBridgeRequest = typeof QuickLocalUpdateBridgeRequest.Type;

export const DesktopUpdateCenterState = Schema.Struct({
  supported: Schema.Boolean,
  localAllowed: Schema.Boolean,
  preferences: DesktopUpdateCenterPreferences,
  build: DesktopBuildInfo,
  upstream: DesktopUpdateSource,
  repository: DesktopUpdateSource,
  /** Latest published CoByte release, which the built-in updater installs. */
  release: DesktopUpdateSource,
  local: DesktopUpdateSource,
  installing: Schema.Boolean,
  autoInstallPending: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        version: Schema.String,
        scheduledAt: Schema.String,
      }),
    ),
  ),
});
export type DesktopUpdateCenterState = typeof DesktopUpdateCenterState.Type;

export const DesktopUpdateCenterChange = Schema.Struct({
  checkingEnabled: Schema.optional(Schema.Boolean),
  quickUpdateEnabled: Schema.optional(Schema.Boolean),
  autoInstallQuickUpdate: Schema.optional(Schema.Boolean),
  allowRemoteQuickUpdate: Schema.optional(Schema.Boolean),
});
export type DesktopUpdateCenterChange = typeof DesktopUpdateCenterChange.Type;

/** Windows-only local operations; remote clients cannot execute an updater command. */
export interface DesktopUpdateCenterBridge {
  getState(): Promise<DesktopUpdateCenterState>;
  configure(change: DesktopUpdateCenterChange): Promise<DesktopUpdateCenterState>;
  chooseSource(): Promise<DesktopUpdateCenterState>;
  check(): Promise<DesktopUpdateCenterState>;
  install(): Promise<boolean>;
  onState(listener: (state: DesktopUpdateCenterState) => void): () => void;
}
