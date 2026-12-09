// @effect-diagnostics nodeBuiltinImport:off -- Verify the installer as a stream at the Electron boundary.
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

import * as Electron from "electron";
import { AppImageUpdater, autoUpdater, Provider, type UpdateInfo } from "electron-updater";
import type { ProviderRuntimeOptions } from "electron-updater/out/providers/Provider.js";
import { msg } from "gt-i18n";
import { m } from "../i18n/messages.ts";
import {
  decryptInternalDeviceToken,
  type InternalDeviceTokenCiphertext,
} from "./ElectronSafeStorage.ts";

type AutoUpdater = typeof autoUpdater;
type SpawnLog = (cmd: string, args?: Array<string>, ...rest: Array<unknown>) => Promise<boolean>;

// Electron holds the AppImage runtime's keepalive pipe and some files without O_CLOEXEC; a
// relaunched AppImage inherits them, so old runtimes and FUSE mounts never exit. bash (AppRun
// already needs it; dash cannot close multi-digit fds) closes them before exec'ing the AppImage.
// -p skips BASH_ENV and exported functions in the helper only; the AppImage still receives both.
const CLOSE_INHERITED_FDS_THEN_EXEC =
  'for fd in /proc/self/fd/*; do fd=${fd##*/}; case $fd in *[!0-9]*|[012]) ;; *) eval "exec $fd>&-" ;; esac; done; exec "$@"';

const relaunchWithoutInheritedDescriptors = (updater: AppImageUpdater) => {
  const spawnLog = (AppImageUpdater.prototype as unknown as { spawnLog: SpawnLog }).spawnLog;
  (updater as unknown as { spawnLog: SpawnLog }).spawnLog = function (cmd, args = [], ...rest) {
    return spawnLog.call(
      this,
      "bash",
      ["-p", "-c", CLOSE_INHERITED_FDS_THEN_EXEC, cmd, cmd, ...args],
      ...rest,
    );
  };
};

type JsonFeed = {
  readonly provider: "cobyte-json";
  readonly url: URL;
  readonly channel: "beta" | "internal";
  readonly platform: NodeJS.Platform;
  readonly deviceToken: InternalDeviceTokenCiphertext | null;
  readonly parse: (raw: unknown) => UpdateInfo;
};

export type AppUpdateYmlConfig = Readonly<Record<string, string>>;

export type ElectronUpdaterFeedUrl =
  | Parameters<AutoUpdater["setFeedURL"]>[0]
  | JsonFeed
  | { readonly provider: "configured"; readonly path: string };

const STRIPPED_PROTECTED_REQUEST_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "x-cobyte-update-channel",
]);

const STRIPPED_PROTECTED_RESPONSE_HEADERS = new Set(["set-cookie", "location"]);

const GITHUB_REPOSITORY_SLUG = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/;

export function parseGitHubRepository(
  value: string | undefined,
): { readonly owner: string; readonly repo: string } | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  const match = GITHUB_REPOSITORY_SLUG.exec(trimmed);
  if (!match?.[1] || !match[2]) return undefined;
  if (match[1] === "." || match[1] === ".." || match[2] === "." || match[2] === "..") {
    return undefined;
  }
  return { owner: match[1], repo: match[2] };
}

export function resolveStableGitHubFeed(
  config: AppUpdateYmlConfig | undefined,
  options?: { readonly fallbackRepository?: string | undefined },
):
  | {
      readonly provider: "github";
      readonly owner: string;
      readonly repo: string;
      readonly channel: "latest";
    }
  | undefined {
  const repository =
    parseGitHubRepository(config?.stableUpdateRepository) ??
    parseGitHubRepository(options?.fallbackRepository);
  if (repository === undefined) return undefined;
  return {
    provider: "github",
    owner: repository.owner,
    repo: repository.repo,
    channel: "latest",
  };
}

function unquoteYamlScalar(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function parseAppUpdateYmlConfig(raw: string): AppUpdateYmlConfig | undefined {
  const entries: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const match = line.match(/^(\w+):\s*(.+)$/);
    if (match?.[1] && match[2]) {
      const value = unquoteYamlScalar(match[2]);
      if (value.length > 0) {
        entries[match[1]] = value;
      }
    }
  }
  return entries.provider ? entries : undefined;
}

export function isLoopbackInternalRelayAllowed(override?: boolean): boolean {
  if (override !== undefined) return override;
  return process.env.COBYTE_ALLOW_LOOPBACK_INTERNAL_RELAY === "1";
}

function isAllowedLoopbackHttpUrl(url: URL, allowLoopbackHttp: boolean): boolean {
  return (
    allowLoopbackHttp &&
    url.protocol === "http:" &&
    (url.hostname === "127.0.0.1" || url.hostname === "localhost") &&
    url.port.length > 0
  );
}

export function parseSafeUpdateFeedUrl(
  value: string | undefined,
  options?: {
    readonly base?: URL;
    readonly allowSearch?: boolean;
    readonly allowLoopbackHttp?: boolean;
  },
): URL | undefined {
  const url = value === undefined ? null : URL.parse(value, options?.base);
  const allowLoopback = options?.allowLoopbackHttp ?? false;
  if (
    url === null ||
    (url.protocol !== "https:" && !isAllowedLoopbackHttpUrl(url, allowLoopback)) ||
    url.username ||
    url.password ||
    url.hash ||
    (options?.allowSearch !== true && url.search)
  ) {
    return undefined;
  }
  return url;
}

/** Validates an Internal Release Relay origin (HTTPS only unless loopback override is active). */
export function parseInternalRelayOrigin(
  value: string | undefined,
  options?: { readonly allowLoopbackHttp?: boolean },
): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  const allowLoopbackHttp = options?.allowLoopbackHttp ?? isLoopbackInternalRelayAllowed();
  const url = parseSafeUpdateFeedUrl(trimmed, {
    allowSearch: false,
    allowLoopbackHttp,
  });
  if (url === undefined || (url.pathname !== "/" && url.pathname !== "")) {
    return undefined;
  }
  return url.origin;
}

export function resolveChannelFeedUrl(
  config: AppUpdateYmlConfig | undefined,
  channel: "beta" | "internal",
  options?: {
    readonly fallbackBetaRepository?: string;
    readonly registeredRelayOrigin?: string | undefined;
    readonly allowLoopbackHttp?: boolean;
  },
): URL | undefined {
  if (channel === "beta") {
    const configured = parseSafeUpdateFeedUrl(config?.betaUpdateFeedUrl, { allowSearch: true });
    if (configured !== undefined) return configured;
    const stableRepo = parseGitHubRepository(config?.stableUpdateRepository);
    const repository =
      config?.provider === "github" && config.owner && config.repo
        ? `${config.owner}/${config.repo}`
        : stableRepo !== undefined
          ? `${stableRepo.owner}/${stableRepo.repo}`
          : options?.fallbackBetaRepository;
    return repository
      ? parseSafeUpdateFeedUrl(
          `https://github.com/${repository}/releases/download/update-feed/beta.json`,
          { allowSearch: true },
        )
      : undefined;
  }

  const allowLoopbackHttp = options?.allowLoopbackHttp ?? isLoopbackInternalRelayAllowed();
  const explicit = parseSafeUpdateFeedUrl(config?.internalUpdateFeedUrl, {
    allowSearch: false,
    allowLoopbackHttp,
  });
  if (explicit !== undefined) return explicit;
  if (config?.provider === "generic" && config.channel === "internal") {
    const base = parseSafeUpdateFeedUrl(config.url, {
      allowSearch: false,
      allowLoopbackHttp,
    });
    if (base !== undefined) {
      return base.pathname.toLowerCase().endsWith(".json")
        ? base
        : new URL(`${base.href.replace(/\/+$/, "")}/internal.json`);
    }
  }
  const registeredOrigin = parseInternalRelayOrigin(options?.registeredRelayOrigin, {
    allowLoopbackHttp,
  });
  if (registeredOrigin !== undefined) {
    return new URL(`${registeredOrigin}/internal.json`);
  }
  // Never fall back to a public GitHub release feed for Internal updates.
  return undefined;
}

export class ElectronUpdateFeedError extends Schema.TaggedError<ElectronUpdateFeedError>()(
  "ElectronUpdateFeedError",
  {
    reason: Schema.Literals(["registration", "manifest", "network", "download"]),
    message: Schema.String,
  },
) {}

const isElectronUpdateFeedError = Schema.is(ElectronUpdateFeedError);

const registrationRequired = () =>
  new ElectronUpdateFeedError({
    reason: "registration",
    message: m(msg("Register this device again to access Internal updates.")),
  });

const readDeviceToken = (
  token: InternalDeviceTokenCiphertext | null,
  platform: NodeJS.Platform,
) => {
  const value = token === null ? undefined : decryptInternalDeviceToken(token, platform);
  if (value === undefined) throw registrationRequired();
  return value;
};

export function buildJsonFeedRequestHeaders(
  feed: Pick<JsonFeed, "channel" | "deviceToken" | "platform">,
): Record<string, string> {
  const headers: Record<string, string> = { "X-CoByte-Update-Channel": feed.channel };
  if (feed.channel === "internal") {
    headers.Authorization = `Bearer ${readDeviceToken(feed.deviceToken, feed.platform)}`;
  }
  return headers;
}

export function authorizeProtectedDownloadRequest(
  request: {
    readonly url: string;
    readonly method?: string;
    readonly requestHeaders: Record<string, string>;
  },
  targetUrl: URL,
  feedOrigin: string,
  authorization: string,
  options?: { readonly allowLoopbackHttp?: boolean },
): { readonly cancel: true } | { readonly requestHeaders: Record<string, string> } {
  const method = request.method?.toUpperCase() ?? "GET";
  if (
    (method !== "GET" && method !== "HEAD") ||
    parseSafeUpdateFeedUrl(targetUrl.href, {
      allowSearch: false,
      allowLoopbackHttp: options?.allowLoopbackHttp ?? isLoopbackInternalRelayAllowed(),
    }) === undefined ||
    targetUrl.origin !== feedOrigin ||
    request.url !== targetUrl.href
  ) {
    return { cancel: true };
  }
  const sanitizedHeaders: Record<string, string> = {};
  for (const [key, value] of Object.entries(request.requestHeaders)) {
    if (!STRIPPED_PROTECTED_REQUEST_HEADERS.has(key.toLowerCase())) {
      sanitizedHeaders[key] = value;
    }
  }
  sanitizedHeaders["X-CoByte-Update-Channel"] = "internal";
  sanitizedHeaders.Authorization = authorization;
  return { requestHeaders: sanitizedHeaders };
}

export function filterProtectedDownloadResponse(
  statusCode: number,
  responseHeaders?: Record<string, Array<string>>,
):
  | { readonly cancel: true }
  | { readonly cancel: false; readonly responseHeaders?: Record<string, Array<string>> } {
  if (statusCode >= 300) {
    return { cancel: true };
  }
  if (responseHeaders === undefined) {
    return { cancel: false };
  }
  const sanitized: Record<string, Array<string>> = {};
  for (const [key, value] of Object.entries(responseHeaders)) {
    if (!STRIPPED_PROTECTED_RESPONSE_HEADERS.has(key.toLowerCase())) {
      sanitized[key] = value;
    }
  }
  return { cancel: false, responseHeaders: sanitized };
}

interface CheckedJsonArtifact {
  readonly generation: number;
  readonly expectedSha256: string | null;
  readonly protectedDownload: URL | null;
}

interface InFlightNativeCheck {
  readonly generation: number;
  readonly settled: Promise<void>;
}

interface InFlightNativeDownload {
  readonly generation: number;
  readonly settled: Promise<void>;
  readonly pendingListeners: Array<() => void>;
}

let feedGeneration = 0;
let activeProtectedDownloadId = 0;
let activeJsonFeed: JsonFeed | null = null;
let lastFeedOptions: ElectronUpdaterFeedUrl | null = null;
let checkedJsonArtifact: CheckedJsonArtifact | null = null;
let activeNativeCheck: InFlightNativeCheck | null = null;
let activeNativeDownload: InFlightNativeDownload | null = null;

function applyFeedUrlToAutoUpdater(options: ElectronUpdaterFeedUrl): void {
  if (typeof options === "object" && options.provider === "cobyte-json") {
    const feed = options;
    autoUpdater.setFeedURL({
      provider: "custom",
      updateProvider: class extends Provider<UpdateInfo> {
        constructor(_options: unknown, _updater: AutoUpdater, runtime: ProviderRuntimeOptions) {
          super({ ...runtime, isUseMultipleRangeRequest: false });
        }

        override async getLatestVersion() {
          return loadJsonFeed(feed);
        }

        override resolveFiles(info: UpdateInfo) {
          return info.files.map((file) => ({ url: new URL(file.url), info: file }));
        }
      },
    });
  } else if (typeof options === "object" && options.provider === "configured") {
    autoUpdater.updateConfigPath = options.path;
  } else {
    autoUpdater.setFeedURL(options);
  }
}

export async function loadJsonFeed(feed: JsonFeed): Promise<UpdateInfo> {
  const allowLoopbackHttp = feed.channel === "internal" && isLoopbackInternalRelayAllowed();
  const safeUrl = parseSafeUpdateFeedUrl(feed.url.href, {
    allowSearch: feed.channel !== "internal",
    allowLoopbackHttp,
  });
  if (safeUrl === undefined) {
    throw new ElectronUpdateFeedError({
      reason: "manifest",
      message: "The desktop update feed endpoint is not a valid HTTPS URL.",
    });
  }
  const headers = buildJsonFeedRequestHeaders(feed);
  const response = await Electron.net
    .fetch(safeUrl.href, {
      headers,
      credentials: "omit",
      redirect: feed.channel === "internal" ? "error" : "follow",
      signal: AbortSignal.timeout(20_000),
    })
    .catch(() => {
      throw new ElectronUpdateFeedError({
        reason: "network",
        message: "Could not reach the desktop update feed.",
      });
    });
  if (feed.channel === "internal" && (response.status === 401 || response.status === 403)) {
    throw registrationRequired();
  }
  if (!response.ok) {
    throw new ElectronUpdateFeedError({
      reason: "network",
      message: `The desktop update feed returned HTTP ${response.status}.`,
    });
  }
  let rawBody: string;
  try {
    rawBody = await response.text();
  } catch {
    throw new ElectronUpdateFeedError({
      reason: "network",
      message: "Could not read the desktop update feed response.",
    });
  }
  let raw: unknown;
  try {
    raw = JSON.parse(rawBody);
  } catch {
    throw new ElectronUpdateFeedError({
      reason: "manifest",
      message: "The desktop update feed returned invalid JSON.",
    });
  }
  return feed.parse(raw);
}

async function downloadInternalUpdate(feed: JsonFeed, url: URL | null) {
  const allowLoopbackHttp = isLoopbackInternalRelayAllowed();
  if (
    url === null ||
    parseSafeUpdateFeedUrl(url.href, { allowSearch: false, allowLoopbackHttp }) === undefined ||
    url.origin !== feed.url.origin
  ) {
    throw new ElectronUpdateFeedError({
      reason: "download",
      message: "Check the Internal feed again before downloading.",
    });
  }
  const authorization = `Bearer ${readDeviceToken(feed.deviceToken, feed.platform)}`;
  const { webRequest } = Electron.session.fromPartition("electron-updater", { cache: false });
  const downloadId = ++activeProtectedDownloadId;
  let authRejected = false;
  // The updater session follows redirects. Authenticate only the validated same-origin artifact request.
  webRequest.onBeforeSendHeaders((request, callback) =>
    callback(
      authorizeProtectedDownloadRequest(request, url, feed.url.origin, authorization, {
        allowLoopbackHttp,
      }),
    ),
  );
  webRequest.onHeadersReceived((request, callback) => {
    authRejected ||= request.statusCode === 401 || request.statusCode === 403;
    // Stop redirects and error bodies before they reach electron-updater's logger, and strip cookies.
    callback(filterProtectedDownloadResponse(request.statusCode, request.responseHeaders));
  });
  try {
    return await autoUpdater.downloadUpdate();
  } catch (cause) {
    if (authRejected) throw registrationRequired();
    if (cause instanceof Error && "code" in cause && cause.code === "ERR_CHECKSUM_MISMATCH") {
      throw new ElectronUpdateFeedError({
        reason: "manifest",
        message: "The Internal update package failed checksum verification.",
      });
    }
    throw new ElectronUpdateFeedError({
      reason: "download",
      message: "The Internal update could not be downloaded.",
    });
  } finally {
    if (activeProtectedDownloadId === downloadId) {
      webRequest.onBeforeSendHeaders(null);
      webRequest.onHeadersReceived(null);
    }
  }
}

async function downloadJsonUpdate(
  feed: JsonFeed,
  downloadGeneration: number,
  expectedSha256: string | null,
  downloadUrl: URL | null,
  pendingListeners: Array<() => void>,
) {
  try {
    const [path] =
      feed.channel === "internal"
        ? await downloadInternalUpdate(feed, downloadUrl)
        : await autoUpdater.downloadUpdate().catch((cause) => {
            if (
              cause instanceof Error &&
              "code" in cause &&
              cause.code === "ERR_CHECKSUM_MISMATCH"
            ) {
              throw new ElectronUpdateFeedError({
                reason: "manifest",
                message: "The Beta update package failed checksum verification.",
              });
            }
            throw cause;
          });
    if (feedGeneration !== downloadGeneration) {
      return;
    }
    if (path === undefined || expectedSha256 === null) {
      throw new ElectronUpdateFeedError({
        reason: "download",
        message: "The downloaded update could not be verified.",
      });
    }
    const digest = NodeCrypto.createHash("sha256");
    for await (const chunk of NodeFS.createReadStream(path)) digest.update(chunk);
    if (feedGeneration !== downloadGeneration) {
      return;
    }
    if (digest.digest("hex") !== expectedSha256) {
      throw new ElectronUpdateFeedError({
        reason: "manifest",
        message: "The desktop update package failed SHA-256 verification.",
      });
    }
    // Electron can emit this while preparing its native installer. Publish only after both digests pass.
    for (const publish of pendingListeners) publish();
  } finally {
    pendingListeners.length = 0;
  }
}

export class ElectronUpdaterCheckForUpdatesError extends Schema.TaggedError<ElectronUpdaterCheckForUpdatesError>()(
  "ElectronUpdaterCheckForUpdatesError",
  {
    channel: Schema.NullOr(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Electron updater failed to check for updates on channel ${this.channel ?? "default"}.`;
  }
}

export class ElectronUpdaterDownloadUpdateError extends Schema.TaggedError<ElectronUpdaterDownloadUpdateError>()(
  "ElectronUpdaterDownloadUpdateError",
  {
    channel: Schema.NullOr(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Electron updater failed to download the update on channel ${this.channel ?? "default"}.`;
  }
}

export class ElectronUpdaterQuitAndInstallError extends Schema.TaggedError<ElectronUpdaterQuitAndInstallError>()(
  "ElectronUpdaterQuitAndInstallError",
  {
    channel: Schema.NullOr(Schema.String),
    isSilent: Schema.Boolean,
    isForceRunAfter: Schema.Boolean,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Electron updater failed to quit and install the update on channel ${this.channel ?? "default"} (silent: ${this.isSilent}, force run after: ${this.isForceRunAfter}).`;
  }
}

export const ElectronUpdaterError = Schema.Union([
  ElectronUpdaterCheckForUpdatesError,
  ElectronUpdaterDownloadUpdateError,
  ElectronUpdaterQuitAndInstallError,
]);
export type ElectronUpdaterError = typeof ElectronUpdaterError.Type;

export class ElectronUpdater extends Context.Service<
  ElectronUpdater,
  {
    readonly setFeedURL: (options: ElectronUpdaterFeedUrl) => Effect.Effect<void>;
    readonly setAutoDownload: (value: boolean) => Effect.Effect<void>;
    readonly setAutoInstallOnAppQuit: (value: boolean) => Effect.Effect<void>;
    readonly setChannel: (channel: string) => Effect.Effect<void>;
    readonly setAllowPrerelease: (value: boolean) => Effect.Effect<void>;
    readonly allowDowngrade: Effect.Effect<boolean>;
    readonly setAllowDowngrade: (value: boolean) => Effect.Effect<void>;
    readonly setFullChangelog: (value: boolean) => Effect.Effect<void>;
    readonly setDisableDifferentialDownload: (value: boolean) => Effect.Effect<void>;
    readonly checkForUpdates: Effect.Effect<void, ElectronUpdaterCheckForUpdatesError>;
    readonly downloadUpdate: Effect.Effect<void, ElectronUpdaterDownloadUpdateError>;
    readonly quitAndInstall: (options: {
      readonly isSilent: boolean;
      readonly isForceRunAfter: boolean;
    }) => Effect.Effect<void, ElectronUpdaterQuitAndInstallError>;
    readonly on: <Args extends ReadonlyArray<unknown>>(
      eventName: string,
      listener: (...args: Args) => void,
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("@cobyte/desktop/electron/ElectronUpdater") {}

function isSameJsonFeedTarget(current: JsonFeed | null, next: ElectronUpdaterFeedUrl): boolean {
  return (
    current !== null &&
    typeof next === "object" &&
    next.provider === "cobyte-json" &&
    current.channel === next.channel &&
    current.url.href === next.url.href &&
    current.platform === next.platform &&
    current.deviceToken === next.deviceToken
  );
}

/** @public */
export const make = ElectronUpdater.of({
  setFeedURL: Effect.fn("ElectronUpdater.setFeedURL")(function (options) {
    return Effect.suspend(() => {
      if (!isSameJsonFeedTarget(activeJsonFeed, options)) {
        feedGeneration += 1;
        checkedJsonArtifact = null;
      }
      lastFeedOptions = options;
      activeJsonFeed =
        typeof options === "object" && options.provider === "cobyte-json" ? options : null;
      applyFeedUrlToAutoUpdater(options);
      return Effect.void;
    });
  }),
  setAutoDownload: Effect.fn("ElectronUpdater.setAutoDownload")(function (value) {
    return Effect.suspend(() => {
      autoUpdater.autoDownload = value;
      return Effect.void;
    });
  }),
  setAutoInstallOnAppQuit: Effect.fn("ElectronUpdater.setAutoInstallOnAppQuit")(function (value) {
    return Effect.suspend(() => {
      autoUpdater.autoInstallOnAppQuit = value;
      return Effect.void;
    });
  }),
  setChannel: Effect.fn("ElectronUpdater.setChannel")(function (channel) {
    return Effect.suspend(() => {
      autoUpdater.channel = channel;
      return Effect.void;
    });
  }),
  setAllowPrerelease: Effect.fn("ElectronUpdater.setAllowPrerelease")(function (value) {
    return Effect.suspend(() => {
      autoUpdater.allowPrerelease = value;
      return Effect.void;
    });
  }),
  allowDowngrade: Effect.sync(() => autoUpdater.allowDowngrade),
  setAllowDowngrade: Effect.fn("ElectronUpdater.setAllowDowngrade")(function (value) {
    return Effect.suspend(() => {
      autoUpdater.allowDowngrade = value;
      return Effect.void;
    });
  }),
  setFullChangelog: Effect.fn("ElectronUpdater.setFullChangelog")(function (value) {
    return Effect.suspend(() => {
      autoUpdater.fullChangelog = value;
      return Effect.void;
    });
  }),
  setDisableDifferentialDownload: Effect.fn("ElectronUpdater.setDisableDifferentialDownload")(
    function (value) {
      return Effect.suspend(() => {
        autoUpdater.disableDifferentialDownload = value;
        return Effect.void;
      });
    },
  ),
  checkForUpdates: Effect.suspend(() => {
    const channel = autoUpdater.channel;
    const feed = activeJsonFeed;
    const generation = feedGeneration;
    const check = Effect.tryPromise({
      try: async () => {
        // Wait for any prior-generation native check or download so electron-updater's
        // in-flight slots settle before applying this generation's feed and checking.
        let waitedForPrior = false;
        while (
          (activeNativeDownload !== null && activeNativeDownload.generation !== generation) ||
          (activeNativeCheck !== null && activeNativeCheck.generation !== generation)
        ) {
          waitedForPrior = true;
          const prior =
            activeNativeDownload !== null && activeNativeDownload.generation !== generation
              ? activeNativeDownload.settled
              : activeNativeCheck!.settled;
          await prior;
        }
        if (feedGeneration !== generation) {
          return;
        }
        if (waitedForPrior && lastFeedOptions !== null) {
          applyFeedUrlToAutoUpdater(lastFeedOptions);
        }
        let resolveSettled!: () => void;
        const settled = new Promise<void>((resolve) => {
          resolveSettled = resolve;
        });
        const entry: InFlightNativeCheck = { generation, settled };
        activeNativeCheck = entry;
        try {
          const result = await autoUpdater.checkForUpdates();
          if (feed && feedGeneration === generation) {
            let expectedSha256: string | null = null;
            let downloadUrl: URL | null = null;
            if (result?.isUpdateAvailable) {
              const artifact = result.updateInfo.files[0];
              if (artifact !== undefined) {
                expectedSha256 =
                  "sha2" in artifact && typeof artifact.sha2 === "string" ? artifact.sha2 : null;
                if (feed.channel === "internal") {
                  downloadUrl = new URL(artifact.url);
                }
              }
            }
            checkedJsonArtifact = {
              generation,
              expectedSha256,
              protectedDownload: downloadUrl,
            };
          }
        } finally {
          if (activeNativeCheck === entry) {
            activeNativeCheck = null;
          }
          resolveSettled();
        }
      },
      catch: (cause) => {
        if (
          feedGeneration === generation &&
          checkedJsonArtifact?.generation === generation &&
          isElectronUpdateFeedError(cause) &&
          (cause.reason === "manifest" || cause.reason === "registration")
        ) {
          checkedJsonArtifact = null;
        }
        return new ElectronUpdaterCheckForUpdatesError({ channel, cause });
      },
    });
    // Electron coalesces checks. Keep the channel reservation until the native check settles.
    return feed ? Effect.uninterruptible(check) : check;
  }),
  downloadUpdate: Effect.suspend(() => {
    const channel = autoUpdater.channel;
    const feed = activeJsonFeed;
    const generation = feedGeneration;
    const artifact = checkedJsonArtifact?.generation === generation ? checkedJsonArtifact : null;
    const expectedSha256 = artifact?.expectedSha256 ?? null;
    const downloadUrl = artifact?.protectedDownload ?? null;
    const download = Effect.tryPromise({
      try: async () => {
        let waitedForPrior = false;
        while (
          (activeNativeDownload !== null && activeNativeDownload.generation !== generation) ||
          (activeNativeCheck !== null && activeNativeCheck.generation !== generation)
        ) {
          waitedForPrior = true;
          const prior =
            activeNativeDownload !== null && activeNativeDownload.generation !== generation
              ? activeNativeDownload.settled
              : activeNativeCheck!.settled;
          await prior;
        }
        if (feedGeneration !== generation) {
          return;
        }
        if (waitedForPrior && lastFeedOptions !== null) {
          applyFeedUrlToAutoUpdater(lastFeedOptions);
        }
        let resolveSettled!: () => void;
        const settled = new Promise<void>((resolve) => {
          resolveSettled = resolve;
        });
        const pendingListeners: Array<() => void> = [];
        const entry: InFlightNativeDownload = { generation, settled, pendingListeners };
        activeNativeDownload = entry;
        try {
          if (feed) {
            await downloadJsonUpdate(
              feed,
              generation,
              expectedSha256,
              downloadUrl,
              pendingListeners,
            );
          } else {
            await autoUpdater.downloadUpdate();
          }
        } finally {
          pendingListeners.length = 0;
          if (activeNativeDownload === entry) {
            activeNativeDownload = null;
          }
          resolveSettled();
        }
      },
      catch: (cause) => new ElectronUpdaterDownloadUpdateError({ channel, cause }),
    });
    return feed ? Effect.uninterruptible(download) : download;
  }),
  quitAndInstall: Effect.fn("ElectronUpdater.quitAndInstall")(function ({
    isSilent,
    isForceRunAfter,
  }) {
    return Effect.suspend(() => {
      const channel = autoUpdater.channel;
      if (autoUpdater instanceof AppImageUpdater) relaunchWithoutInheritedDescriptors(autoUpdater);
      return Effect.try({
        try: () => autoUpdater.quitAndInstall(isSilent, isForceRunAfter),
        catch: (cause) =>
          new ElectronUpdaterQuitAndInstallError({
            channel,
            isSilent,
            isForceRunAfter,
            cause,
          }),
      });
    });
  }),
  on: Effect.fn("ElectronUpdater.on")(function (eventName, listener) {
    const eventTarget = autoUpdater as unknown as {
      on: (eventName: string, listener: (...args: Array<unknown>) => void) => void;
      removeListener: (eventName: string, listener: (...args: Array<unknown>) => void) => void;
    };
    const dispatch = listener as unknown as (...args: Array<unknown>) => void;
    const untypedListener = (...args: Array<unknown>) => {
      const eventGeneration =
        eventName === "download-progress" || eventName === "update-downloaded"
          ? (activeNativeDownload?.generation ?? feedGeneration)
          : eventName === "error"
            ? activeNativeCheck !== null && activeNativeCheck.generation !== feedGeneration
              ? activeNativeCheck.generation
              : activeNativeDownload !== null && activeNativeDownload.generation !== feedGeneration
                ? activeNativeDownload.generation
                : feedGeneration
            : (activeNativeCheck?.generation ?? feedGeneration);
      if (eventGeneration !== feedGeneration) {
        return;
      }
      const publish = () => {
        if (feedGeneration === eventGeneration) {
          dispatch(...args);
        }
      };
      if (eventName === "update-downloaded" && activeJsonFeed) {
        if (activeNativeDownload !== null && activeNativeDownload.generation === eventGeneration) {
          activeNativeDownload.pendingListeners.push(publish);
        }
      } else {
        publish();
      }
    };
    return Effect.acquireRelease(
      Effect.sync(() => {
        eventTarget.on(eventName, untypedListener);
      }),
      () =>
        Effect.sync(() => {
          eventTarget.removeListener(eventName, untypedListener);
        }),
    ).pipe(Effect.asVoid);
  }),
});

export const layer = Layer.succeed(ElectronUpdater, make);
