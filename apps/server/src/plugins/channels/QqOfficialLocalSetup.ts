// @effect-diagnostics nodeBuiltinImport:off -- Local QQ setup reads bounded, contained credential bundles selected by the host.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import {
  BotChannelError,
  parseJsonSafe,
  type BotChannelRouterHandle,
} from "../BotChannelRouter.ts";
import { QQ_OFFICIAL_PLUGIN_ID } from "./BotTransportPlugins.ts";
import type { OfficialChannelBaseDeps } from "./OfficialChannelCommon.ts";
import type { QqOfficialChannelService } from "./QqOfficialChannelService.ts";

export const QQ_OPEN_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const QQ_APP_ID_RE = /^[1-9]\d{4,20}$/;
const MAX_LOCAL_FILE_BYTES = 64 * 1024;
const FORBIDDEN_SCAN_SEGMENTS = new Set([
  ".cobyte",
  ".bytedock",
  ".t3",
  ".t3-plus",
  ".claude",
  ".codex",
  ".ssh",
  ".aws",
]);

function hasForbiddenPathSegment(realPath: string): boolean {
  const normalized = NodePath.resolve(realPath).toLowerCase();
  const tmpRoot = NodePath.resolve(NodeOS.tmpdir()).toLowerCase();
  const relativeInspect =
    normalized === tmpRoot || normalized.startsWith(`${tmpRoot}${NodePath.sep}`)
      ? normalized.slice(tmpRoot.length)
      : normalized;
  const parts = relativeInspect.split(/[\\/]+/).filter((segment) => segment.length > 0);
  if (parts.some((segment) => FORBIDDEN_SCAN_SEGMENTS.has(segment))) {
    return true;
  }
  return false;
}

function readSafeContainedJsonFile(
  rootRealDir: string,
  relativePath: string,
): { readonly ok: true; readonly data: unknown } | { readonly ok: false; readonly reason: string } {
  try {
    const target = NodePath.resolve(rootRealDir, relativePath);
    if (target !== rootRealDir && !target.startsWith(`${rootRealDir}${NodePath.sep}`)) {
      return { ok: false, reason: "path-escaped-root" };
    }
    const relSegments = relativePath.split(/[\\/]+/).filter((seg) => seg.length > 0);
    let cursor = rootRealDir;
    for (let i = 0; i < relSegments.length; i += 1) {
      cursor = NodePath.join(cursor, relSegments[i]!);
      if (!NodeFS.existsSync(cursor)) {
        return { ok: false, reason: "missing" };
      }
      const segStat = NodeFS.lstatSync(cursor);
      if (segStat.isSymbolicLink()) {
        return { ok: false, reason: "symlink-or-non-file" };
      }
      if (i < relSegments.length - 1) {
        if (!segStat.isDirectory()) {
          return { ok: false, reason: "symlink-or-non-file" };
        }
      } else {
        if (!segStat.isFile()) {
          return { ok: false, reason: "symlink-or-non-file" };
        }
        if (segStat.size <= 0 || segStat.size > MAX_LOCAL_FILE_BYTES) {
          return { ok: false, reason: "file-size-out-of-bounds" };
        }
      }
    }
    const realFile = NodeFS.realpathSync(target);
    if (realFile !== rootRealDir && !realFile.startsWith(`${rootRealDir}${NodePath.sep}`)) {
      return { ok: false, reason: "realpath-escaped-root" };
    }
    if (hasForbiddenPathSegment(realFile)) {
      return { ok: false, reason: "forbidden-path" };
    }
    const text = NodeFS.readFileSync(realFile, "utf8").replace(/^\uFEFF/, "");
    const parsed = parseJsonSafe(text);
    if (!parsed.ok) {
      return { ok: false, reason: "invalid-json" };
    }
    return { ok: true, data: parsed.value };
  } catch {
    return { ok: false, reason: "io-error" };
  }
}

interface ParsedLocalQqBundle {
  readonly sourcePath: string;
  readonly appId: string;
  readonly clientSecret: string;
  readonly allowedUserIds: ReadonlyArray<string>;
  readonly allowedGroupIds: ReadonlyArray<string>;
}

function normalizeLocalConfigInput(raw?: string | undefined): string | undefined {
  if (!raw) return undefined;
  let trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (trimmed.length === 0) return undefined;
  if (trimmed === "~") {
    return NodeOS.homedir();
  }
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return NodePath.join(NodeOS.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

type CandidateDirReadResult =
  | { readonly kind: "found"; readonly bundle: ParsedLocalQqBundle }
  | { readonly kind: "missing" }
  | { readonly kind: "error"; readonly error: string };

function tryReadQqBundleFromDir(
  dirPath: string,
  isCustom: boolean,
  seenRealDirs: Set<string>,
): CandidateDirReadResult {
  if (!NodeFS.existsSync(dirPath)) return { kind: "missing" };
  let realDir: string;
  try {
    const stat = NodeFS.lstatSync(dirPath);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      if (isCustom && stat.isSymbolicLink()) {
        return { kind: "error", error: "Refusing to scan symlinked directory." };
      }
      return { kind: "missing" };
    }
    realDir = NodeFS.realpathSync(dirPath);
  } catch {
    return { kind: "missing" };
  }
  const dedupKey = NodePath.sep === "\\" ? realDir.toLowerCase() : realDir;
  if (seenRealDirs.has(dedupKey)) return { kind: "missing" };
  seenRealDirs.add(dedupKey);

  if (hasForbiddenPathSegment(realDir)) {
    if (isCustom) {
      return {
        kind: "error",
        error: "Scanning sensitive CLI or legacy directories is forbidden.",
      };
    }
    return { kind: "missing" };
  }

  const credRead = readSafeContainedJsonFile(realDir, "qq-official.credentials.json");
  if (!credRead.ok) {
    if (isCustom && credRead.reason === "symlink-or-non-file") {
      return {
        kind: "error",
        error: "Refusing to read symlinked or non-regular credential file.",
      };
    }
    if (isCustom && credRead.reason === "file-size-out-of-bounds") {
      return { kind: "error", error: "Credential file exceeds maximum allowed 64 KiB limit." };
    }
    return { kind: "missing" };
  }
  if (!credRead.data || typeof credRead.data !== "object" || Array.isArray(credRead.data)) {
    return { kind: "missing" };
  }
  const creds = credRead.data as Record<string, unknown>;
  const appId = typeof creds.appId === "string" ? creds.appId.trim() : "";
  const clientSecret = typeof creds.clientSecret === "string" ? creds.clientSecret.trim() : "";
  if (!QQ_APP_ID_RE.test(appId) || clientSecret.length === 0) {
    return { kind: "missing" };
  }

  const allowedUserIds: Array<string> = [];
  const allowedGroupIds: Array<string> = [];
  const accessRead = readSafeContainedJsonFile(
    realDir,
    NodePath.join("qq-official", "access.json"),
  );
  if (
    accessRead.ok &&
    accessRead.data &&
    typeof accessRead.data === "object" &&
    !Array.isArray(accessRead.data)
  ) {
    const access = accessRead.data as Record<string, unknown>;
    if (access.appId === appId) {
      if (typeof access.privateAdmin === "string" && QQ_OPEN_ID_RE.test(access.privateAdmin)) {
        allowedUserIds.push(access.privateAdmin);
      }
      if (access.groups && typeof access.groups === "object" && !Array.isArray(access.groups)) {
        for (const [groupOpenId, admins] of Object.entries(
          access.groups as Record<string, unknown>,
        )) {
          if (QQ_OPEN_ID_RE.test(groupOpenId) && !allowedGroupIds.includes(groupOpenId)) {
            allowedGroupIds.push(groupOpenId);
          }
          if (Array.isArray(admins)) {
            for (const adminId of admins) {
              if (
                typeof adminId === "string" &&
                QQ_OPEN_ID_RE.test(adminId) &&
                !allowedUserIds.includes(adminId)
              ) {
                allowedUserIds.push(adminId);
              }
            }
          }
        }
      }
    }
  }

  return {
    kind: "found",
    bundle: {
      sourcePath: realDir,
      appId,
      clientSecret,
      allowedUserIds,
      allowedGroupIds,
    },
  };
}

function scanLocalQqOfficialDirectory(
  customDir?: string | undefined,
  workspaceRoots?: ReadonlyArray<string> | undefined,
):
  | { readonly found: true; readonly bundle: ParsedLocalQqBundle }
  | { readonly found: false; readonly error?: string | undefined } {
  const normalizedCustom = normalizeLocalConfigInput(customDir);
  const isCustom = normalizedCustom !== undefined;
  const candidates: Array<string> = [];

  if (normalizedCustom !== undefined) {
    const resolved = NodePath.resolve(normalizedCustom);
    if (!NodeFS.existsSync(resolved)) {
      return { found: false };
    }
    let stat: NodeFS.Stats;
    try {
      stat = NodeFS.lstatSync(resolved);
    } catch {
      return { found: false };
    }
    if (stat.isSymbolicLink()) {
      return {
        found: false,
        error: "Custom path must be a real directory or qq-official.credentials.json file.",
      };
    }
    if (stat.isFile()) {
      const baseName = NodePath.basename(resolved).toLowerCase();
      const parentDir = NodePath.dirname(resolved);
      if (baseName === "qq-official.credentials.json") {
        candidates.push(parentDir);
      } else if (
        baseName === "access.json" &&
        NodePath.basename(parentDir).toLowerCase() === "qq-official"
      ) {
        candidates.push(NodePath.dirname(parentDir));
      } else {
        return {
          found: false,
          error:
            'Custom path must be a directory, "qq-official.credentials.json", or "qq-official/access.json".',
        };
      }
    } else if (stat.isDirectory()) {
      candidates.push(resolved);
    } else {
      return {
        found: false,
        error: "Custom path must be a real directory or qq-official.credentials.json file.",
      };
    }
  } else {
    const envDir = normalizeLocalConfigInput(process.env.COBYTE_QQ_LOCAL_CONFIG_DIR);
    if (envDir) {
      candidates.push(NodePath.resolve(envDir));
    }
    const legacyEnvDir = normalizeLocalConfigInput(process.env.BYTEDOCK_QQ_LOCAL_CONFIG_DIR);
    if (legacyEnvDir) {
      candidates.push(NodePath.resolve(legacyEnvDir));
    }
    const cwd = process.cwd();
    candidates.push(NodePath.resolve(cwd, "DeskCourier", ".local"));
    candidates.push(NodePath.resolve(cwd, "..", "DeskCourier", ".local"));
    candidates.push(NodePath.resolve(cwd, "..", "..", "DeskCourier", ".local"));

    for (const rawRoot of workspaceRoots ?? []) {
      const root = normalizeLocalConfigInput(rawRoot);
      if (!root) continue;
      candidates.push(NodePath.resolve(root, ".local"));
      candidates.push(NodePath.resolve(root, "DeskCourier", ".local"));
      candidates.push(NodePath.resolve(root, "..", "DeskCourier", ".local"));
    }
  }

  const seenCandidates = new Set<string>();
  const seenRealDirs = new Set<string>();
  const isCaseInsensitivePath = NodePath.sep === "\\";
  for (const dir of candidates) {
    const candidateKey = isCaseInsensitivePath ? dir.toLowerCase() : dir;
    if (seenCandidates.has(candidateKey)) continue;
    seenCandidates.add(candidateKey);
    if (!NodeFS.existsSync(dir)) continue;

    let realDir: string;
    try {
      const stat = NodeFS.lstatSync(dir);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        if (isCustom) {
          return { found: false, error: "Custom directory must be a real directory." };
        }
        continue;
      }
      realDir = NodeFS.realpathSync(dir);
    } catch {
      continue;
    }
    if (hasForbiddenPathSegment(realDir)) {
      if (isCustom) {
        return {
          found: false,
          error: "Scanning sensitive CLI or legacy directories is forbidden.",
        };
      }
      continue;
    }

    const direct = tryReadQqBundleFromDir(realDir, isCustom, seenRealDirs);
    if (direct.kind === "found") return { found: true, bundle: direct.bundle };
    if (direct.kind === "error") return { found: false, error: direct.error };

    const nestedLocal = tryReadQqBundleFromDir(
      NodePath.join(realDir, ".local"),
      isCustom,
      seenRealDirs,
    );
    if (nestedLocal.kind === "found") return { found: true, bundle: nestedLocal.bundle };
    if (nestedLocal.kind === "error") return { found: false, error: nestedLocal.error };
  }
  return { found: false };
}

const CONFLICT_ADVICE =
  "Do not run DeskCourier --qq-official and CoByte QQ Official simultaneously on the same AppID (Tencent single-shard Gateway disconnects duplicate sessions).";

/** Reads the same local setup bundle with or without the optional QQ network transport. */
export function makeQqLocalSetup(
  deps: Pick<OfficialChannelBaseDeps, "getWorkspaceRoots" | "applyImportedConfig">,
  persistSecret: (value: string) => Effect.Effect<unknown, BotChannelError>,
  recordActivity?: BotChannelRouterHandle["recordActivity"],
) {
  const detectLocalConfig: QqOfficialChannelService["detectLocalConfig"] = Effect.fn(
    "QqOfficialChannelService.detectLocalConfig",
  )(function* (input) {
    const hasCustomDir = normalizeLocalConfigInput(input?.customDir) !== undefined;
    const workspaceRoots =
      !hasCustomDir && deps.getWorkspaceRoots
        ? yield* deps
            .getWorkspaceRoots()
            .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>))
        : [];
    const scan = yield* Effect.sync(() =>
      scanLocalQqOfficialDirectory(input?.customDir, workspaceRoots),
    );
    if (!scan.found) {
      if (scan.error) {
        return yield* new BotChannelError({ message: scan.error });
      }
      return {
        found: false,
        hasClientSecret: false,
        boundUserCount: 0,
        boundGroupCount: 0,
      };
    }
    return {
      found: true,
      sourcePath: scan.bundle.sourcePath,
      appId: scan.bundle.appId,
      hasClientSecret: true,
      boundUserCount: scan.bundle.allowedUserIds.length,
      boundGroupCount: scan.bundle.allowedGroupIds.length,
      conflictAdvice: CONFLICT_ADVICE,
    };
  });

  const importLocalConfig: QqOfficialChannelService["importLocalConfig"] = Effect.fn(
    "QqOfficialChannelService.importLocalConfig",
  )(function* (input) {
    const hasCustomDir = normalizeLocalConfigInput(input?.customDir) !== undefined;
    const workspaceRoots =
      !hasCustomDir && deps.getWorkspaceRoots
        ? yield* deps
            .getWorkspaceRoots()
            .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>))
        : [];
    const scan = yield* Effect.sync(() =>
      scanLocalQqOfficialDirectory(input?.customDir, workspaceRoots),
    );
    if (!scan.found) {
      return yield* new BotChannelError({
        message:
          scan.error ??
          "No valid local qq-official.credentials.json found in DeskCourier/.local or the specified directory.",
      });
    }
    yield* persistSecret(scan.bundle.clientSecret);

    if (deps.applyImportedConfig) {
      yield* deps.applyImportedConfig({
        pluginId: QQ_OFFICIAL_PLUGIN_ID,
        patch: {
          appId: scan.bundle.appId,
          transportMode: "websocket",
          allowedUserIds: [...scan.bundle.allowedUserIds],
          allowedGroupIds: [...scan.bundle.allowedGroupIds],
        },
      });
    }

    if (recordActivity) {
      yield* recordActivity({
        direction: "diagnostic",
        kind: "local-config-imported",
        summary: `Imported local QQ Official Bot AppID ${scan.bundle.appId} (${scan.bundle.allowedUserIds.length} user, ${scan.bundle.allowedGroupIds.length} group)`,
        ok: true,
      });
    }

    return {
      imported: true as const,
      sourcePath: scan.bundle.sourcePath,
      appId: scan.bundle.appId,
      secretConfigured: true as const,
      importedUserCount: scan.bundle.allowedUserIds.length,
      importedGroupCount: scan.bundle.allowedGroupIds.length,
      conflictAdvice: CONFLICT_ADVICE,
    };
  });

  return { detectLocalConfig, importLocalConfig };
}
