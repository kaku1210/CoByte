// @effect-diagnostics nodeBuiltinImport:off - PluginInstaller manages verified on-disk tarballs and pending cleanup queues.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { decodePluginManifest, type CoBytePluginManifest } from "@cobyte/plugin-sdk/manifest";
import {
  decodePluginRegistryDocument,
  decodeSignedPluginRegistryEnvelope,
  isApiVersionCompatible,
  selectRegistryAssetForPlatform,
  type PluginHostPlatform,
  type PluginRegistryAsset,
  type PluginRegistryDocument,
  type PluginRegistryEntry,
  type SignedPluginRegistryEnvelope,
} from "@cobyte/plugin-sdk/registry";
import type {
  PluginConfigServiceHandle,
  StaleConfigWriteError,
  ConfigWriteIoError,
} from "./configService.ts";
import { archiveTreeDigest, installedTreeDigest } from "./pluginIntegrity.ts";
import { evaluateHostPolicy, type EgressGuardController } from "./egressGuard.ts";
import {
  readSafeTarGzEntries,
  writeSafeTarEntriesToDir,
  UnsafeTarArchiveError,
} from "./tarExtract.ts";

const decodeJsonUnknown = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

export const DEFAULT_PLUGIN_API_VERSION = "1.0.0";
export const PENDING_PLUGIN_CLEANUP_FILE = "pending-plugin-cleanup.json";

export const DEFAULT_ALLOWED_PLUGIN_DOWNLOAD_ORIGINS: ReadonlyArray<string> = [
  "https://github.com",
  "https://objects.githubusercontent.com",
  "https://release-assets.githubusercontent.com",
];

/**
 * Default pinned CoByte official Ed25519 public key registry (keyId -> PEM).
 * Production releases ship the pinned release public key; tests inject ephemeral keys.
 */
export const OFFICIAL_REGISTRY_PUBLIC_KEYS: Readonly<Record<string, string>> = {};

export class PluginInstallerError extends Schema.TaggedError<PluginInstallerError>()(
  "PluginInstallerError",
  {
    code: Schema.Literals([
      "unknown_key_id",
      "invalid_signature",
      "invalid_registry",
      "incompatible_api",
      "platform_asset_missing",
      "origin_not_allowed",
      "egress_blocked",
      "redirect_limit_exceeded",
      "download_failed",
      "sha256_mismatch",
      "unsafe_archive",
      "manifest_mismatch",
      "permission_escalation",
      "approval_required",
      "cas_conflict",
      "rollback_unavailable",
      "io_error",
    ]),
    pluginId: Schema.optionalKey(Schema.String),
    message: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}

export interface PendingPluginCleanupEntry {
  readonly pluginId: string;
  readonly version: string;
  readonly targetPath: string;
  readonly targetDigest: string;
  readonly queuedAt: string;
}

export interface HostCompatibleRegistryItem {
  readonly entry: PluginRegistryEntry;
  readonly asset: PluginRegistryAsset;
}

export interface PluginDownloadFetchResponse {
  readonly status: number;
  readonly location?: string | null | undefined;
  readonly bytes: Uint8Array;
}

export type PluginDownloadFetcher = (url: string) => Promise<PluginDownloadFetchResponse>;

export interface InstallPluginResult {
  readonly status: "installed" | "restart_required";
  readonly pluginId: string;
  readonly version: string;
  readonly previousVersion?: string | undefined;
  readonly installedDir: string;
  readonly manifest: CoBytePluginManifest;
  readonly sha256: string;
  readonly mtimeMs: number;
}

export interface UninstallPluginResult {
  readonly status: "uninstalled" | "restart_required";
  readonly pluginId: string;
  readonly version: string;
  readonly purgedData: boolean;
  readonly pendingCleanup: boolean;
  readonly mtimeMs: number;
}

export interface PendingCleanupApplyResult {
  readonly removed: ReadonlyArray<PendingPluginCleanupEntry>;
  readonly skippedActive: ReadonlyArray<PendingPluginCleanupEntry>;
  readonly remaining: ReadonlyArray<PendingPluginCleanupEntry>;
}

const isPluginInstallerError = Schema.is(PluginInstallerError);
const isUnsafeTarArchiveError = Schema.is(UnsafeTarArchiveError);

const SAFE_ID_SEGMENT_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/i;

function assertSafePathSegment(label: string, value: string): void {
  if (!SAFE_ID_SEGMENT_PATTERN.test(value) || value.includes("..")) {
    throw new PluginInstallerError({
      code: "manifest_mismatch",
      message: `Unsafe ${label} segment "${value}".`,
    });
  }
}

function sha256Hex(bytes: Uint8Array): string {
  return NodeCrypto.createHash("sha256").update(bytes).digest("hex");
}

function normalizeStringList(items: ReadonlyArray<string> | undefined): ReadonlyArray<string> {
  return [...new Set(items ?? [])].toSorted();
}

function permissionsSignature(permissions: CoBytePluginManifest["permissions"]): string {
  return JSON.stringify({
    rpcScopes: normalizeStringList(permissions.rpcScopes),
    networkHosts: normalizeStringList(permissions.networkHosts),
    secretNamespaces: normalizeStringList(permissions.secretNamespaces),
    storage: permissions.storage ?? "none",
    hooks: [...(permissions.hooks ?? [])]
      .map((hook) => ({
        name: hook.name,
        onError: hook.onError,
        timeoutMs: hook.timeoutMs ?? null,
      }))
      .toSorted((left, right) => left.name.localeCompare(right.name)),
  });
}

/**
 * Verifies the detached Ed25519 signature over the exact UTF-8 `registryRaw` bytes before
 * parsing or trusting any plugin catalog metadata.
 */
export const verifySignedPluginRegistry = Effect.fn("pluginKernel.verifySignedPluginRegistry")(
  function* (
    envelope: SignedPluginRegistryEnvelope,
    trustedPublicKeys: Readonly<Record<string, string>> = OFFICIAL_REGISTRY_PUBLIC_KEYS,
  ) {
    const publicKeyPem = trustedPublicKeys[envelope.keyId];
    if (!publicKeyPem) {
      return yield* new PluginInstallerError({
        code: "unknown_key_id",
        message: `Untrusted plugin registry signing keyId "${envelope.keyId}".`,
      });
    }

    const verified = yield* Effect.try({
      try: () =>
        NodeCrypto.verify(
          null,
          Buffer.from(envelope.registryRaw, "utf8"),
          publicKeyPem,
          Buffer.from(envelope.signatureBase64, "base64"),
        ),
      catch: (cause) =>
        new PluginInstallerError({
          code: "invalid_signature",
          message: "Failed to verify Ed25519 plugin registry signature.",
          cause,
        }),
    });

    if (!verified) {
      return yield* new PluginInstallerError({
        code: "invalid_signature",
        message: "Ed25519 signature verification failed for plugin registry.",
      });
    }

    const parsedJson = yield* decodeJsonUnknown(envelope.registryRaw).pipe(
      Effect.mapError(
        (cause) =>
          new PluginInstallerError({
            code: "invalid_registry",
            message: "Signed plugin registry is not valid JSON.",
            cause,
          }),
      ),
    );

    const document = yield* decodePluginRegistryDocument(parsedJson).pipe(
      Effect.mapError(
        (cause) =>
          new PluginInstallerError({
            code: "invalid_registry",
            message: "Signed plugin registry failed schema validation.",
            cause,
          }),
      ),
    );

    if (document.keyId !== envelope.keyId) {
      return yield* new PluginInstallerError({
        code: "invalid_signature",
        message: `Signed registry keyId "${document.keyId}" does not match envelope keyId "${envelope.keyId}".`,
      });
    }

    return document;
  },
);

/** The immutable desktop resources supply the catalog and its pinned public key together. */
export const readOfficialCatalog = Effect.fn("pluginKernel.readOfficialCatalog")(function* (
  directory: string,
  options?: {
    readonly trustedPublicKeys?: Readonly<Record<string, string>>;
    readonly allowLocalTestKey?: boolean;
  },
) {
  const readResource = (name: string) =>
    Effect.try({
      try: () => NodeFS.readFileSync(NodePath.join(directory, name), "utf8"),
      catch: (cause) =>
        new PluginInstallerError({
          code: "io_error",
          message: "Cannot read registry resource " + name,
          cause,
        }),
    });
  const raw = yield* readResource("registry.json");
  const signed = yield* decodeSignedPluginRegistryEnvelope(yield* decodeJsonUnknown(raw));
  if (options?.allowLocalTestKey === false && signed.keyId === "local-test") {
    return yield* new PluginInstallerError({
      code: "invalid_signature",
      message: "Disposable local-test plugin catalog is not permitted for production packages.",
    });
  }
  const trustedKeys = options?.trustedPublicKeys ?? {
    [signed.keyId]: yield* readResource("registry-public.pem"),
  };
  return yield* verifySignedPluginRegistry(signed, trustedKeys);
});

export function filterRegistryEntriesForHost(
  document: PluginRegistryDocument,
  input: {
    readonly hostPlatform: PluginHostPlatform;
    readonly hostApiVersion?: string | undefined;
  },
): ReadonlyArray<HostCompatibleRegistryItem> {
  const hostApiVersion = input.hostApiVersion ?? DEFAULT_PLUGIN_API_VERSION;
  const results: HostCompatibleRegistryItem[] = [];
  for (const entry of document.plugins) {
    if (!isApiVersionCompatible(hostApiVersion, entry.minApiVersion)) continue;
    const asset = selectRegistryAssetForPlatform(entry, input.hostPlatform);
    if (!asset) continue;
    results.push({ entry, asset });
  }
  return results;
}

export function validateDownloadUrlOrigin(
  rawUrl: string,
  allowedOrigins: ReadonlyArray<string> = DEFAULT_ALLOWED_PLUGIN_DOWNLOAD_ORIGINS,
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch (cause) {
    throw new PluginInstallerError({
      code: "origin_not_allowed",
      message: `Invalid plugin download URL "${rawUrl}".`,
      cause,
    });
  }

  if (parsed.protocol !== "https:") {
    throw new PluginInstallerError({
      code: "origin_not_allowed",
      message: `Plugin downloads require HTTPS; refused "${parsed.protocol}" URL.`,
    });
  }

  const normalizedAllowed = new Set(allowedOrigins.map((origin) => new URL(origin).origin));
  if (!normalizedAllowed.has(parsed.origin)) {
    throw new PluginInstallerError({
      code: "origin_not_allowed",
      message: `Download origin "${parsed.origin}" is not in the explicit plugin download allowlist.`,
    });
  }

  return parsed;
}

async function defaultNodeFetcher(url: string): Promise<PluginDownloadFetchResponse> {
  // @effect-diagnostics-next-line globalFetch:off -- Installer performs bounded manual-redirect fetches after explicit origin + EgressGuard checks.
  const response = await fetch(url, { redirect: "manual" });
  const location = response.headers.get("location");
  const bytes = new Uint8Array(await response.arrayBuffer());
  return { status: response.status, location, bytes };
}

/**
 * Downloads a prebuilt plugin tarball with manual redirect handling, verifying BOTH the explicit
 * HTTPS origin allowlist AND EgressGuard on the initial request and every redirect target, then
 * validating the exact SHA-256 digest before returning bytes.
 */
export const downloadVerifiedPluginTarball = Effect.fn(
  "pluginKernel.downloadVerifiedPluginTarball",
)(function* (input: {
  readonly pluginId: string;
  readonly url: string;
  readonly expectedSha256: string;
  readonly allowedOrigins?: ReadonlyArray<string> | undefined;
  readonly egressGuard?: EgressGuardController | undefined;
  readonly fetcher?: PluginDownloadFetcher | undefined;
  readonly maxRedirects?: number | undefined;
}) {
  const allowedOrigins = input.allowedOrigins ?? DEFAULT_ALLOWED_PLUGIN_DOWNLOAD_ORIGINS;
  const fetcher = input.fetcher ?? defaultNodeFetcher;
  const maxRedirects = input.maxRedirects ?? 5;

  let currentUrl = input.url;
  let downloadedBytes: Uint8Array | undefined;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const parsed = yield* Effect.try({
      try: () => validateDownloadUrlOrigin(currentUrl, allowedOrigins),
      catch: (cause) =>
        isPluginInstallerError(cause)
          ? cause
          : new PluginInstallerError({
              code: "origin_not_allowed",
              pluginId: input.pluginId,
              message: String(cause),
              cause,
            }),
    });

    if (input.egressGuard) {
      const decision = evaluateHostPolicy(parsed.hostname, input.egressGuard.getPolicy());
      if (!decision.allowed) {
        return yield* new PluginInstallerError({
          code: "egress_blocked",
          pluginId: input.pluginId,
          message: `EgressGuard blocked plugin download host "${parsed.hostname}": ${decision.reason}`,
        });
      }
    }

    const response = yield* Effect.tryPromise({
      try: () => fetcher(parsed.href),
      catch: (cause) =>
        new PluginInstallerError({
          code: "download_failed",
          pluginId: input.pluginId,
          message: `Failed to fetch plugin tarball from "${parsed.origin}".`,
          cause,
        }),
    });

    if (
      response.status >= 300 &&
      response.status < 400 &&
      response.location &&
      response.location.trim().length > 0
    ) {
      if (hop === maxRedirects) {
        return yield* new PluginInstallerError({
          code: "redirect_limit_exceeded",
          pluginId: input.pluginId,
          message: `Exceeded maximum redirect hops (${maxRedirects}) downloading "${input.pluginId}".`,
        });
      }
      currentUrl = new URL(response.location, parsed).href;
      continue;
    }

    if (response.status < 200 || response.status >= 300) {
      return yield* new PluginInstallerError({
        code: "download_failed",
        pluginId: input.pluginId,
        message: `Plugin tarball download returned HTTP ${response.status}.`,
      });
    }

    downloadedBytes = response.bytes;
    break;
  }

  if (!downloadedBytes) {
    return yield* new PluginInstallerError({
      code: "download_failed",
      pluginId: input.pluginId,
      message: "Plugin download completed without payload bytes.",
    });
  }

  const actualSha256 = sha256Hex(downloadedBytes);
  const expected = input.expectedSha256.trim().toLowerCase();
  if (actualSha256 !== expected) {
    return yield* new PluginInstallerError({
      code: "sha256_mismatch",
      pluginId: input.pluginId,
      message: `Plugin tarball SHA-256 mismatch for "${input.pluginId}": expected ${expected}, got ${actualSha256}.`,
    });
  }

  return { bytes: downloadedBytes, sha256: actualSha256 } as const;
});

function readPendingCleanupsSync(filePath: string): ReadonlyArray<PendingPluginCleanupEntry> {
  if (!NodeFS.existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(NodeFS.readFileSync(filePath, "utf8")) as unknown;
    return Array.isArray(parsed) ? (parsed as ReadonlyArray<PendingPluginCleanupEntry>) : [];
  } catch {
    return [];
  }
}

function writePendingCleanupsSync(
  filePath: string,
  entries: ReadonlyArray<PendingPluginCleanupEntry>,
): void {
  NodeFS.mkdirSync(NodePath.dirname(filePath), { recursive: true });
  if (entries.length === 0) {
    if (NodeFS.existsSync(filePath)) NodeFS.unlinkSync(filePath);
    return;
  }
  NodeFS.writeFileSync(filePath, `${JSON.stringify(entries, null, 2)}\n`, "utf8");
}

function mapConfigUpdateError(
  pluginId: string,
  err: StaleConfigWriteError | ConfigWriteIoError,
): PluginInstallerError {
  if (err._tag === "StaleConfigWriteError") {
    return new PluginInstallerError({
      code: "cas_conflict",
      pluginId,
      message: `plugins.yml changed concurrently (expected mtime ${err.expectedMtimeMs}, actual ${err.actualMtimeMs}).`,
      cause: err,
    });
  }
  return new PluginInstallerError({
    code: "io_error",
    pluginId,
    message: `Failed to persist plugins.yml update for "${pluginId}".`,
    cause: err,
  });
}

/**
 * Installs a verified prebuilt `.tgz` archive into `<pluginsDir>/<pluginId>/<version>/` and
 * atomically switches `activeVersion` in `plugins.yml` via CAS. Never invokes npm/pnpm/postinstall.
 */
export const installPluginFromTarball = Effect.fn("pluginKernel.installPluginFromTarball")(
  function* (input: {
    readonly pluginsDir: string;
    readonly configService: PluginConfigServiceHandle;
    readonly tarballBytes: Uint8Array;
    readonly expectedSha256?: string | undefined;
    readonly expectedRegistryEntry?: PluginRegistryEntry | undefined;
    readonly localTrustApproved?: boolean | undefined;
    readonly expectedMtimeMs: number;
    readonly hostApiVersion?: string | undefined;
    readonly enableAfterInstall?: boolean | undefined;
  }) {
    const actualSha256 = sha256Hex(input.tarballBytes);
    if (input.expectedSha256 && actualSha256 !== input.expectedSha256.trim().toLowerCase()) {
      return yield* new PluginInstallerError({
        code: "sha256_mismatch",
        ...(input.expectedRegistryEntry ? { pluginId: input.expectedRegistryEntry.id } : {}),
        message: `Tarball SHA-256 mismatch: expected ${input.expectedSha256}, got ${actualSha256}.`,
      });
    }

    // Offline local .tgz import without a signed registry entry requires explicit local trust approval.
    if (!input.expectedRegistryEntry && input.localTrustApproved !== true) {
      return yield* new PluginInstallerError({
        code: "approval_required",
        message: "Offline local plugin tarball import requires explicit human trust approval.",
      });
    }

    const entries = yield* Effect.try({
      try: () =>
        readSafeTarGzEntries(
          input.tarballBytes,
          input.expectedRegistryEntry?.trust === "official" && input.expectedSha256
            ? {
                maxFileBytes: 96 * 1024 * 1024,
                maxTotalBytes: 256 * 1024 * 1024,
              }
            : undefined,
        ),
      catch: (cause) =>
        new PluginInstallerError({
          code: "unsafe_archive",
          ...(input.expectedRegistryEntry ? { pluginId: input.expectedRegistryEntry.id } : {}),
          message: isUnsafeTarArchiveError(cause)
            ? cause.message
            : `Failed to unpack plugin tarball: ${String(cause)}`,
          cause,
        }),
    });

    const manifestEntry = entries.find((entry) => entry.path === "cobyte-plugin.json");
    if (!manifestEntry) {
      return yield* new PluginInstallerError({
        code: "manifest_mismatch",
        message: "Plugin tarball is missing cobyte-plugin.json at archive root.",
      });
    }

    const rawManifest = yield* decodeJsonUnknown(
      Buffer.from(manifestEntry.bytes).toString("utf8"),
    ).pipe(
      Effect.mapError(
        (cause) =>
          new PluginInstallerError({
            code: "manifest_mismatch",
            message: "cobyte-plugin.json inside plugin tarball is not valid JSON.",
            cause,
          }),
      ),
    );

    const manifest = yield* decodePluginManifest(rawManifest).pipe(
      Effect.mapError(
        (cause) =>
          new PluginInstallerError({
            code: "manifest_mismatch",
            message: "cobyte-plugin.json inside plugin tarball failed schema validation.",
            cause,
          }),
      ),
    );

    yield* Effect.try({
      try: () => {
        assertSafePathSegment("pluginId", manifest.id);
        assertSafePathSegment("version", manifest.version);
      },
      catch: (cause) =>
        isPluginInstallerError(cause)
          ? cause
          : new PluginInstallerError({
              code: "manifest_mismatch",
              pluginId: manifest.id,
              message: String(cause),
            }),
    });

    const hostApiVersion = input.hostApiVersion ?? DEFAULT_PLUGIN_API_VERSION;
    const minApi = manifest.minApiVersion ?? manifest.apiVersion;
    if (!isApiVersionCompatible(hostApiVersion, minApi)) {
      return yield* new PluginInstallerError({
        code: "incompatible_api",
        pluginId: manifest.id,
        message: `Plugin "${manifest.id}" requires API >= ${minApi}, incompatible with host ${hostApiVersion}.`,
      });
    }

    if (input.expectedRegistryEntry) {
      const reg = input.expectedRegistryEntry;
      if (manifest.id !== reg.id || manifest.version !== reg.version) {
        return yield* new PluginInstallerError({
          code: "manifest_mismatch",
          pluginId: reg.id,
          message: `Tarball manifest (${manifest.id}@${manifest.version}) does not match signed registry entry (${reg.id}@${reg.version}).`,
        });
      }
      if (permissionsSignature(manifest.permissions) !== permissionsSignature(reg.permissions)) {
        return yield* new PluginInstallerError({
          code: "permission_escalation",
          pluginId: reg.id,
          message: `Tarball manifest permissions for "${reg.id}@${reg.version}" diverge from signed registry declaration.`,
        });
      }
    }

    const nowMs = yield* Clock.currentTimeMillis;
    const stagingDir = NodePath.join(
      input.pluginsDir,
      ".staging",
      `${manifest.id}-${manifest.version}-${nowMs}-${NodeCrypto.randomBytes(4).toString("hex")}`,
    );
    const installedDir = NodePath.join(input.pluginsDir, manifest.id, manifest.version);

    const prevSnapshot = yield* input.configService.read();
    const prevActive = prevSnapshot.document.plugins[manifest.id]?.activeVersion;
    const previousVersion = prevActive && prevActive !== manifest.version ? prevActive : undefined;

    yield* Effect.try({
      try: () => {
        const container = NodePath.dirname(installedDir);
        const stagingParent = NodePath.dirname(stagingDir);
        for (const dir of [container, stagingParent]) {
          NodeFS.mkdirSync(dir, { recursive: true });
          if (!NodeFS.lstatSync(dir).isDirectory())
            throw new Error("Invalid plugin installation directory.");
        }
        if (NodeFS.existsSync(installedDir)) {
          if (installedTreeDigest(installedDir) !== archiveTreeDigest(entries)) {
            throw new Error(
              "Installed version has different contents. Uninstall it before replacing it.",
            );
          }
        } else {
          writeSafeTarEntriesToDir(entries, stagingDir);
          NodeFS.renameSync(stagingDir, installedDir);
        }
      },
      catch: (cause) => {
        try {
          if (NodeFS.existsSync(stagingDir)) {
            NodeFS.rmSync(stagingDir, { recursive: true, force: true });
          }
        } catch {
          // Best-effort staging cleanup.
        }
        return new PluginInstallerError({
          code: "io_error",
          pluginId: manifest.id,
          message: `Failed to stage plugin "${manifest.id}@${manifest.version}" on disk.`,
          cause,
        });
      },
    });

    const updated = yield* input.configService
      .updatePluginConfig({
        pluginId: manifest.id,
        expectedMtimeMs: input.expectedMtimeMs,
        enabled: input.enableAfterInstall ?? true,
        activeVersion: manifest.version,
        ...(previousVersion ? { previousVersion } : {}),
      })
      .pipe(Effect.mapError((err) => mapConfigUpdateError(manifest.id, err)));

    const requiresRestart = manifest.runtimeKind === "desktop-main";
    return {
      status: requiresRestart ? "restart_required" : "installed",
      pluginId: manifest.id,
      version: manifest.version,
      previousVersion,
      installedDir,
      manifest,
      sha256: actualSha256,
      mtimeMs: updated.mtimeMs,
    } satisfies InstallPluginResult;
  },
);

/**
 * Rolls back a plugin's `activeVersion` to its recorded `previousVersion` via CAS when a new
 * version fails boot probes or health checks.
 */
export const rollbackPluginVersion = Effect.fn("pluginKernel.rollbackPluginVersion")(
  function* (input: {
    readonly pluginId: string;
    readonly pluginsDir: string;
    readonly configService: PluginConfigServiceHandle;
    readonly expectedMtimeMs: number;
  }) {
    const snapshot = yield* input.configService.read();
    const entry = snapshot.document.plugins[input.pluginId];
    const fallbackVersion = entry?.previousVersion;
    if (!fallbackVersion) {
      return yield* new PluginInstallerError({
        code: "rollback_unavailable",
        pluginId: input.pluginId,
        message: `No previousVersion recorded for plugin "${input.pluginId}".`,
      });
    }

    const fallbackDir = NodePath.join(input.pluginsDir, input.pluginId, fallbackVersion);
    if (!NodeFS.existsSync(NodePath.join(fallbackDir, "cobyte-plugin.json"))) {
      return yield* new PluginInstallerError({
        code: "rollback_unavailable",
        pluginId: input.pluginId,
        message: `Previous version directory "${fallbackDir}" is no longer present on disk.`,
      });
    }

    const updated = yield* input.configService
      .updatePluginConfig({
        pluginId: input.pluginId,
        expectedMtimeMs: input.expectedMtimeMs,
        activeVersion: fallbackVersion,
        previousVersion: null,
      })
      .pipe(Effect.mapError((err) => mapConfigUpdateError(input.pluginId, err)));

    return {
      pluginId: input.pluginId,
      restoredVersion: fallbackVersion,
      mtimeMs: updated.mtimeMs,
    } as const;
  },
);

function isWindowsLockError(cause: unknown): boolean {
  const code = (cause as NodeJS.ErrnoException | null)?.code;
  return code === "EBUSY" || code === "EPERM";
}

/**
 * Uninstalls an installed plugin version via CAS update and directory deletion.
 * On Windows `EBUSY`/`EPERM`, defers removal to `pending-plugin-cleanup.json` and returns `restart_required`.
 */
export const uninstallPluginVersion = Effect.fn("pluginKernel.uninstallPluginVersion")(
  function* (input: {
    readonly pluginId: string;
    readonly version: string;
    readonly pluginsDir: string;
    readonly stateDir: string;
    readonly pluginDataDir?: string | undefined;
    readonly configService: PluginConfigServiceHandle;
    readonly expectedMtimeMs: number;
    readonly purgeData?: boolean | undefined;
    readonly onBeforeUninstall?: (() => Effect.Effect<void>) | undefined;
    readonly removeDirectory?: ((targetPath: string) => void) | undefined;
  }) {
    yield* Effect.try({
      try: () => {
        assertSafePathSegment("pluginId", input.pluginId);
        assertSafePathSegment("version", input.version);
      },
      catch: (cause) =>
        isPluginInstallerError(cause)
          ? cause
          : new PluginInstallerError({
              code: "manifest_mismatch",
              pluginId: input.pluginId,
              message: String(cause),
            }),
    });

    if (input.onBeforeUninstall) {
      yield* input.onBeforeUninstall();
    }

    const updated = yield* input.configService
      .updatePluginConfig({
        pluginId: input.pluginId,
        expectedMtimeMs: input.expectedMtimeMs,
        enabled: false,
        activeVersion: null,
        previousVersion: null,
      })
      .pipe(Effect.mapError((err) => mapConfigUpdateError(input.pluginId, err)));

    const targetPath = NodePath.resolve(input.pluginsDir, input.pluginId, input.version);
    const removeDir =
      input.removeDirectory ??
      ((dir: string) => {
        if (NodeFS.existsSync(dir)) {
          NodeFS.rmSync(dir, { recursive: true, force: true });
        }
      });

    let pendingCleanup = false;
    const nowMs = yield* Clock.currentTimeMillis;

    const removeOutcome = yield* Effect.try({
      try: () => {
        removeDir(targetPath);
        return "removed" as const;
      },
      catch: (cause) =>
        ({
          locked: isWindowsLockError(cause),
          cause,
        }) as const,
    }).pipe(Effect.result);

    if (removeOutcome._tag === "Failure") {
      if (!removeOutcome.failure.locked) {
        return yield* new PluginInstallerError({
          code: "io_error",
          pluginId: input.pluginId,
          message: `Failed to remove plugin directory "${targetPath}".`,
          cause: removeOutcome.failure.cause,
        });
      }
      pendingCleanup = true;
      const queuePath = NodePath.join(input.stateDir, PENDING_PLUGIN_CLEANUP_FILE);
      const existing = readPendingCleanupsSync(queuePath);
      const entry: PendingPluginCleanupEntry = {
        pluginId: input.pluginId,
        version: input.version,
        targetPath,
        targetDigest: sha256Hex(Buffer.from(`${input.pluginId}@${input.version}:${targetPath}`)),
        queuedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
      };
      const deduped = existing.filter(
        (item) => !(item.pluginId === entry.pluginId && item.targetPath === entry.targetPath),
      );
      writePendingCleanupsSync(queuePath, [...deduped, entry]);
    }

    let purgedData = false;
    if (input.purgeData && input.pluginDataDir) {
      const dbFile = NodePath.join(input.pluginDataDir, `${input.pluginId}.sqlite`);
      for (const candidate of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) {
        if (NodeFS.existsSync(candidate)) {
          yield* Effect.try({
            try: () => NodeFS.rmSync(candidate, { force: true }),
            catch: () => undefined,
          }).pipe(Effect.orElseSucceed(() => undefined));
          purgedData = true;
        }
      }
    }

    return {
      status: pendingCleanup ? "restart_required" : "uninstalled",
      pluginId: input.pluginId,
      version: input.version,
      purgedData,
      pendingCleanup,
      mtimeMs: updated.mtimeMs,
    } satisfies UninstallPluginResult;
  },
);

/**
 * Early-startup safe cleanup for directories deferred on Windows due to `EBUSY`/`EPERM` file locks.
 * Verifies every queued path stays strictly inside `pluginsDir` and is NOT currently active.
 */
export function applyPendingPluginCleanups(input: {
  readonly stateDir: string;
  readonly pluginsDir: string;
  readonly activePluginPaths?: ReadonlySet<string> | undefined;
}): PendingCleanupApplyResult {
  const queuePath = NodePath.join(input.stateDir, PENDING_PLUGIN_CLEANUP_FILE);
  const queued = readPendingCleanupsSync(queuePath);
  if (queued.length === 0) {
    return { removed: [], skippedActive: [], remaining: [] };
  }

  const resolvedRoot = NodePath.resolve(input.pluginsDir);
  const activeNormalized = new Set(
    [...(input.activePluginPaths ?? [])].map((p) => NodePath.resolve(p).toLowerCase()),
  );

  const removed: PendingPluginCleanupEntry[] = [];
  const skippedActive: PendingPluginCleanupEntry[] = [];
  const remaining: PendingPluginCleanupEntry[] = [];

  for (const entry of queued) {
    const resolvedTarget = NodePath.resolve(entry.targetPath);
    const relative = NodePath.relative(resolvedRoot, resolvedTarget);
    const insidePluginsDir =
      relative !== "" && !relative.startsWith("..") && !NodePath.isAbsolute(relative);
    if (!insidePluginsDir) {
      // Drop unsafe path outside pluginsDir without touching disk.
      continue;
    }

    if (activeNormalized.has(resolvedTarget.toLowerCase())) {
      skippedActive.push(entry);
      remaining.push(entry);
      continue;
    }

    try {
      if (NodeFS.existsSync(resolvedTarget)) {
        NodeFS.rmSync(resolvedTarget, { recursive: true, force: true });
      }
      removed.push(entry);
    } catch {
      remaining.push(entry);
    }
  }

  writePendingCleanupsSync(queuePath, remaining);
  return { removed, skippedActive, remaining };
}
