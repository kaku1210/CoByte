// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off globalFetch:off cryptoRandomUUID:off -- Host bridge executes bounded local git/fs/pty/loopback operations behind full-access remote E2EE checks.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import {
  ChatAttachmentId,
  ProjectId,
  ServerSettings as ServerSettingsSchema,
  ThreadId,
  type ChatAttachment,
  type OrchestrationProjectShell,
  type ServerProvider,
  type ServerSettings,
} from "@cobyte/contracts";
import * as PluginKernel from "@cobyte/plugin-kernel";
import { RemoteError } from "@cobyte/plugin-remote-gateway";
import * as HostProcess from "@cobyte/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { resolveAttachmentRelativePath } from "../attachmentPaths.ts";
import {
  attachmentFileExtension,
  createPendingAttachmentId,
  planAttachmentClaim,
  resolveAttachmentPathById,
} from "../attachmentStore.ts";
import { inferImageExtension } from "../imageMime.ts";
import type { OrchestratorV2Shape } from "../orchestration-v2/Orchestrator.ts";
import {
  THREAD_HISTORY_PAGE_POLICY,
  THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
} from "../orchestration-v2/threadHistoryPaging.ts";
import type { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettingsModule from "../serverSettings.ts";
import type { PluginControlPlaneService } from "./PluginControlPlane.ts";

const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const MAX_UPLOAD_CHUNKS = 1024;
const MAX_PARTIAL_UPLOADS = 32;
const PARTIAL_UPLOAD_TTL_MS = 10 * 60 * 1000;
const COMPLETED_UPLOAD_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_IMAGE_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_FS_READ_BYTES = 512 * 1024;
const MAX_FS_SEARCH_FILES = 5000;
const MAX_FS_SEARCH_FILE_BYTES = 256 * 1024;
const MAX_GIT_DIFF_CHARS = 1024 * 1024;
const MAX_RPC_HTTP_REQ_BYTES = 4 * 1024 * 1024;
const MAX_RPC_HTTP_RESP_BYTES = 8 * 1024 * 1024;
const MAX_TERMINAL_SESSIONS = 16;
const MAX_TERMINAL_BUFFER_CHARS = 512 * 1024;
const TERMINAL_IDLE_TTL_MS = 30 * 60 * 1000;
const SEARCH_SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  "target",
  ".turbo",
]);
const SAFE_GIT_REF_PATTERN =
  /^(?!-)(?!.*(?:\.\.|@\{|\/\/|\s|[\x00-\x1f\x7f~^:?*[\]\\]))[^\x00-\x1f\x7f]{1,200}$/u;
const SAFE_UPLOAD_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;
const SAFE_MIME_PATTERN = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/iu;
const encodeServerSettings = Schema.encodeSync(ServerSettingsSchema);

function asRecord(input: unknown): Record<string, unknown> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new RemoteError(400, "Invalid parameters.");
  }
  return input as Record<string, unknown>;
}

function requiredString(input: unknown, max = 256, label = "field"): string {
  if (typeof input !== "string" || input.trim().length === 0 || input.length > max) {
    throw new RemoteError(400, `Invalid ${label}.`);
  }
  return input;
}

function normalizePathForCompare(p: string): string {
  const resolved = NodePath.resolve(p);
  return Effect.runSync(HostProcess.Platform) === "win32" ? resolved.toLowerCase() : resolved;
}

function isSubPath(parentPath: string, childPath: string): boolean {
  const parent = normalizePathForCompare(parentPath);
  const child = normalizePathForCompare(childPath);
  if (parent === child) return true;
  const rel = NodePath.relative(parent, child);
  return rel.length > 0 && !rel.startsWith("..") && !NodePath.isAbsolute(rel);
}

async function canonicalPath(target: string): Promise<string> {
  return NodeFSP.realpath(target).catch(() => NodePath.resolve(target));
}

function execGit(
  cwd: string,
  args: ReadonlyArray<string>,
  timeoutMs = 30_000,
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    NodeChildProcess.execFile(
      "git",
      [...args],
      {
        cwd,
        maxBuffer: 8 * 1024 * 1024,
        timeout: timeoutMs,
        windowsHide: true,
        encoding: "utf8",
      },
      (error, stdout, stderr) => {
        if (error) {
          const detail = (stderr || stdout || error.message || "Git command failed.").trim();
          reject(new RemoteError(400, detail.slice(0, 500)));
          return;
        }
        resolve({ stdout: stdout ?? "", stderr: stderr ?? "" });
      },
    );
  });
}

function parsePorcelainWorktrees(
  output: string,
  mainWorkspaceRoot: string,
): Array<{ readonly path: string; readonly branch: string | null; readonly isMain: boolean }> {
  const normalizedMain = normalizePathForCompare(mainWorkspaceRoot);
  const blocks = output.split(/\r?\n\r?\n/u).filter((b) => b.trim().length > 0);
  const worktrees: Array<{
    readonly path: string;
    readonly branch: string | null;
    readonly isMain: boolean;
  }> = [];
  for (const block of blocks) {
    let wtPath: string | null = null;
    let branch: string | null = null;
    for (const line of block.split(/\r?\n/u)) {
      if (line.startsWith("worktree ")) {
        wtPath = line.slice("worktree ".length).trim();
      } else if (line.startsWith("branch refs/heads/")) {
        branch = line.slice("branch refs/heads/".length).trim();
      } else if (line.startsWith("branch ")) {
        branch = line.slice("branch ".length).trim();
      }
    }
    if (wtPath) {
      const resolved = NodePath.resolve(wtPath);
      worktrees.push({
        path: resolved,
        branch,
        isMain: normalizePathForCompare(resolved) === normalizedMain,
      });
    }
  }
  return worktrees;
}

export async function listGitProjectDetails(workspaceRoot: string): Promise<{
  readonly currentBranch: string | null;
  readonly branches: string[];
  readonly worktrees: Array<{
    readonly path: string;
    readonly branch: string | null;
    readonly isMain: boolean;
  }>;
}> {
  const rootReal = await canonicalPath(workspaceRoot);
  try {
    const [headRes, branchesRes, wtRes] = await Promise.all([
      execGit(rootReal, ["rev-parse", "--abbrev-ref", "HEAD"], 10_000).catch(() => ({
        stdout: "",
        stderr: "",
      })),
      execGit(rootReal, ["for-each-ref", "--format=%(refname:short)", "refs/heads"], 10_000).catch(
        () => ({ stdout: "", stderr: "" }),
      ),
      execGit(rootReal, ["worktree", "list", "--porcelain"], 10_000).catch(() => ({
        stdout: "",
        stderr: "",
      })),
    ]);
    const headRaw = headRes.stdout.trim();
    const currentBranch = headRaw && headRaw !== "HEAD" ? headRaw : null;
    const branches = branchesRes.stdout
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const parsedWorktrees = parsePorcelainWorktrees(wtRes.stdout, rootReal);
    const worktrees =
      parsedWorktrees.length > 0
        ? parsedWorktrees
        : [{ path: rootReal, branch: currentBranch, isMain: true }];
    return { currentBranch, branches, worktrees };
  } catch {
    return {
      currentBranch: null,
      branches: [],
      worktrees: [{ path: rootReal, branch: null, isMain: true }],
    };
  }
}

async function resolveProjectWorkspace(input: {
  readonly projects: ProjectStoreV2["Service"];
  readonly projectId: string;
  readonly worktreePath?: string | undefined;
  readonly worktreesDir?: string | undefined;
  readonly run: <A, E>(task: Effect.Effect<A, E>) => Promise<A>;
}): Promise<{ readonly project: OrchestrationProjectShell; readonly cwd: string }> {
  const projectOpt = await input.run(input.projects.getShell(ProjectId.make(input.projectId)));
  if (Option.isNone(projectOpt)) {
    throw new RemoteError(404, "Unknown project.");
  }
  const project = projectOpt.value;
  const rootReal = await canonicalPath(project.workspaceRoot);
  if (!input.worktreePath) {
    return { project, cwd: rootReal };
  }
  const requested = input.worktreePath.trim();
  if (!requested || requested.includes("\0") || !NodePath.isAbsolute(requested)) {
    throw new RemoteError(403, "Invalid worktree path.");
  }
  let candidateReal: string;
  try {
    candidateReal = await NodeFSP.realpath(NodePath.resolve(requested));
  } catch {
    throw new RemoteError(403, "Worktree path unavailable.");
  }
  if (isSubPath(rootReal, candidateReal)) {
    return { project, cwd: candidateReal };
  }
  if (input.worktreesDir) {
    const managedReal = await canonicalPath(input.worktreesDir);
    if (isSubPath(managedReal, candidateReal)) {
      return { project, cwd: candidateReal };
    }
  }
  const gitDetails = await listGitProjectDetails(rootReal);
  for (const wt of gitDetails.worktrees) {
    const wtReal = await canonicalPath(wt.path);
    if (normalizePathForCompare(wtReal) === normalizePathForCompare(candidateReal)) {
      return { project, cwd: candidateReal };
    }
  }
  throw new RemoteError(403, "Worktree path is outside project scope.");
}

async function resolveWorkspacePath(
  rootReal: string,
  rawPath: string | undefined,
  options: { readonly allowRoot: boolean; readonly mustExist?: boolean },
): Promise<{ readonly absPath: string; readonly relPath: string }> {
  const trimmed = rawPath?.trim() ?? "";
  if (trimmed.includes("\0")) {
    throw new RemoteError(403, "Invalid file path.");
  }
  if (!trimmed || trimmed === "." || trimmed === "./") {
    if (!options.allowRoot) throw new RemoteError(400, "File path required.");
    return { absPath: rootReal, relPath: "" };
  }
  if (NodePath.isAbsolute(trimmed)) {
    throw new RemoteError(403, "Path must be relative to the workspace.");
  }
  const resolved = NodePath.resolve(rootReal, trimmed);
  if (!isSubPath(rootReal, resolved)) {
    throw new RemoteError(403, "Path traversal denied.");
  }
  if (options.mustExist !== false) {
    let realTarget: string;
    try {
      realTarget = await NodeFSP.realpath(resolved);
    } catch {
      throw new RemoteError(404, "Path not found.");
    }
    if (!isSubPath(rootReal, realTarget)) {
      throw new RemoteError(403, "Symlink escapes workspace boundary.");
    }
    const rel = NodePath.relative(rootReal, realTarget).replaceAll("\\", "/");
    return { absPath: realTarget, relPath: rel };
  }
  const rel = NodePath.relative(rootReal, resolved).replaceAll("\\", "/");
  return { absPath: resolved, relPath: rel };
}

interface PartialUploadState {
  readonly deviceId: string;
  readonly fileName: string;
  readonly mimeType: string;
  readonly totalBytes: number;
  readonly totalChunks: number;
  readonly chunks: Map<number, Buffer>;
  receivedBytes: number;
  updatedAtMs: number;
}

interface CompletedUploadMeta {
  readonly attachmentId: string;
  readonly type: "image" | "file";
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly createdAtMs: number;
}

export class RemoteMediaUploadStore {
  private readonly attachmentsDir: string;
  private readonly maxFileBytes: number;
  private readonly staleTtlMs: number;
  private readonly partials = new Map<string, PartialUploadState>();
  private readonly completed = new Map<string, CompletedUploadMeta>();

  constructor(options: {
    readonly attachmentsDir: string;
    readonly maxFileBytes?: number | undefined;
    readonly staleTtlMs?: number | undefined;
  }) {
    this.attachmentsDir = options.attachmentsDir;
    this.maxFileBytes = options.maxFileBytes ?? MAX_UPLOAD_BYTES;
    this.staleTtlMs = options.staleTtlMs ?? PARTIAL_UPLOAD_TTL_MS;
  }

  sweep(nowMs = Date.now()) {
    for (const [key, entry] of this.partials) {
      if (nowMs - entry.updatedAtMs > this.staleTtlMs) {
        this.partials.delete(key);
      }
    }
    for (const [id, meta] of this.completed) {
      if (nowMs - meta.createdAtMs > COMPLETED_UPLOAD_TTL_MS) {
        this.completed.delete(id);
      }
    }
  }

  async handleUpload(
    rawParams: unknown,
    deviceId: string,
  ): Promise<{
    readonly attachmentId: string;
    readonly completed: boolean;
    readonly name: string;
    readonly mimeType: string;
    readonly sizeBytes: number;
  }> {
    const nowMs = Date.now();
    this.sweep(nowMs);
    const params = asRecord(rawParams);
    const uploadId = requiredString(params.uploadId, 128, "uploadId").trim();
    if (!SAFE_UPLOAD_ID_PATTERN.test(uploadId)) {
      throw new RemoteError(400, "Invalid uploadId.");
    }
    const rawFileName = requiredString(params.fileName, 255, "fileName").trim();
    const fileName = NodePath.basename(rawFileName.replaceAll("\\", "/"))
      .replace(/[\x00-\x1f\x7f]/gu, "")
      .trim();
    if (!fileName || fileName === "." || fileName === "..") {
      throw new RemoteError(400, "Invalid fileName.");
    }
    const mimeType = requiredString(params.mimeType, 100, "mimeType").trim().toLowerCase();
    if (!SAFE_MIME_PATTERN.test(mimeType)) {
      throw new RemoteError(400, "Invalid mimeType.");
    }
    const totalBytes = params.totalBytes;
    const chunkIndex = params.chunkIndex;
    const totalChunks = params.totalChunks;
    if (
      typeof totalBytes !== "number" ||
      !Number.isSafeInteger(totalBytes) ||
      totalBytes < 1 ||
      totalBytes > this.maxFileBytes
    ) {
      throw new RemoteError(413, "Upload exceeds maximum file size.");
    }
    if (
      typeof totalChunks !== "number" ||
      !Number.isSafeInteger(totalChunks) ||
      totalChunks < 1 ||
      totalChunks > MAX_UPLOAD_CHUNKS
    ) {
      throw new RemoteError(400, "Invalid totalChunks.");
    }
    if (
      typeof chunkIndex !== "number" ||
      !Number.isSafeInteger(chunkIndex) ||
      chunkIndex < 0 ||
      chunkIndex >= totalChunks
    ) {
      throw new RemoteError(400, "Invalid chunkIndex.");
    }
    if (typeof params.dataBase64 !== "string" || params.dataBase64.length > 6 * 1024 * 1024) {
      throw new RemoteError(400, "Invalid dataBase64.");
    }
    const normalizedBase64 = params.dataBase64.replaceAll("-", "+").replaceAll("_", "/").trim();
    if (normalizedBase64.length > 0 && !/^[A-Za-z0-9+/]*={0,2}$/u.test(normalizedBase64)) {
      throw new RemoteError(400, "Malformed base64 chunk.");
    }
    const chunkBytes = Buffer.from(normalizedBase64, "base64");
    const key = `${deviceId}:${uploadId}`;
    let state = this.partials.get(key);
    if (!state) {
      if (this.partials.size >= MAX_PARTIAL_UPLOADS) {
        throw new RemoteError(429, "Too many concurrent uploads.");
      }
      state = {
        deviceId,
        fileName,
        mimeType,
        totalBytes,
        totalChunks,
        chunks: new Map(),
        receivedBytes: 0,
        updatedAtMs: nowMs,
      };
      this.partials.set(key, state);
    } else if (
      state.fileName !== fileName ||
      state.mimeType !== mimeType ||
      state.totalBytes !== totalBytes ||
      state.totalChunks !== totalChunks
    ) {
      throw new RemoteError(409, "Upload metadata mismatch.");
    }

    const previous = state.chunks.get(chunkIndex);
    const nextReceived = state.receivedBytes - (previous?.byteLength ?? 0) + chunkBytes.byteLength;
    if (nextReceived > state.totalBytes) {
      this.partials.delete(key);
      throw new RemoteError(400, "Uploaded bytes exceed declared totalBytes.");
    }
    state.chunks.set(chunkIndex, chunkBytes);
    state.receivedBytes = nextReceived;
    state.updatedAtMs = nowMs;

    if (state.chunks.size < state.totalChunks) {
      return {
        attachmentId: "",
        completed: false,
        name: state.fileName,
        mimeType: state.mimeType,
        sizeBytes: state.receivedBytes,
      };
    }

    const ordered: Buffer[] = [];
    for (let i = 0; i < state.totalChunks; i += 1) {
      const part = state.chunks.get(i);
      if (!part) {
        throw new RemoteError(400, `Missing upload chunk ${i}.`);
      }
      ordered.push(part);
    }
    const assembled = Buffer.concat(ordered);
    this.partials.delete(key);
    if (assembled.byteLength !== state.totalBytes) {
      throw new RemoteError(400, "Assembled upload size does not match totalBytes.");
    }

    const isImage =
      /^image\/(?:png|jpeg|jpg|webp|gif)$/iu.test(state.mimeType) &&
      state.totalBytes <= MAX_IMAGE_ATTACHMENT_BYTES;
    const attachmentType: "image" | "file" = isImage ? "image" : "file";
    const extension =
      attachmentType === "file"
        ? attachmentFileExtension(state.fileName)
        : inferImageExtension({ mimeType: state.mimeType, fileName: state.fileName });
    const attachmentId = createPendingAttachmentId(
      attachmentType === "file" ? extension : undefined,
    );
    const relativePath = `${attachmentId}${extension}`;
    const finalPath = resolveAttachmentRelativePath({
      attachmentsDir: this.attachmentsDir,
      relativePath,
    });
    const partPath = resolveAttachmentRelativePath({
      attachmentsDir: this.attachmentsDir,
      relativePath: `${relativePath}.${NodeCrypto.randomUUID()}.part`,
    });
    if (!finalPath || !partPath) {
      throw new RemoteError(500, "Failed to resolve attachment storage path.");
    }
    await NodeFSP.mkdir(NodePath.dirname(finalPath), { recursive: true });
    await NodeFSP.writeFile(partPath, assembled);
    try {
      await NodeFSP.rename(partPath, finalPath);
    } catch {
      await NodeFSP.copyFile(partPath, finalPath);
      await NodeFSP.unlink(partPath).catch(() => undefined);
    }

    this.completed.set(attachmentId, {
      attachmentId,
      type: attachmentType,
      name: state.fileName,
      mimeType: state.mimeType,
      sizeBytes: state.totalBytes,
      createdAtMs: nowMs,
    });
    return {
      attachmentId,
      completed: true,
      name: state.fileName,
      mimeType: state.mimeType,
      sizeBytes: state.totalBytes,
    };
  }

  async claimForThread(
    threadId: string,
    attachmentIds: ReadonlyArray<string>,
  ): Promise<ChatAttachment[]> {
    if (attachmentIds.length === 0) return [];
    if (attachmentIds.length > 20) {
      throw new RemoteError(400, "Too many attachments per message.");
    }
    this.sweep();
    const claimed: ChatAttachment[] = [];
    for (const rawId of attachmentIds) {
      const attachmentId = requiredString(rawId, 128, "attachmentId").trim();
      const plan = planAttachmentClaim({
        attachmentsDir: this.attachmentsDir,
        threadId,
        attachmentId,
      });
      if (!plan.ok) {
        throw new RemoteError(400, `Cannot attach '${attachmentId}': ${plan.reason}.`);
      }
      const meta = this.completed.get(attachmentId);
      const stat = await NodeFSP.stat(plan.currentPath).catch(() => null);
      if (!stat || !stat.isFile()) {
        throw new RemoteError(404, `Attachment '${attachmentId}' not found.`);
      }
      await NodeFSP.mkdir(NodePath.dirname(plan.finalPath), { recursive: true });
      try {
        await NodeFSP.rename(plan.currentPath, plan.finalPath);
      } catch {
        await NodeFSP.copyFile(plan.currentPath, plan.finalPath);
        await NodeFSP.unlink(plan.currentPath).catch(() => undefined);
      }
      this.completed.delete(attachmentId);
      const sizeBytes = meta?.sizeBytes ?? stat.size;
      const mimeType = meta?.mimeType ?? "application/octet-stream";
      const name = meta?.name ?? NodePath.basename(plan.finalPath);
      const type =
        meta?.type ??
        (/^image\/(?:png|jpeg|jpg|webp|gif)$/iu.test(mimeType) &&
        sizeBytes <= MAX_IMAGE_ATTACHMENT_BYTES
          ? "image"
          : "file");
      if (type === "image") {
        claimed.push({
          type: "image",
          id: ChatAttachmentId.make(plan.finalId),
          name,
          mimeType,
          sizeBytes,
        });
      } else {
        claimed.push({
          type: "file",
          id: ChatAttachmentId.make(plan.finalId),
          name,
          mimeType,
          sizeBytes: Math.max(1, sizeBytes),
        });
      }
    }
    return claimed;
  }

  /** Test helper to check pending upload path resolution without leaking implementation details. */
  resolveUploadedPath(attachmentId: string): string | null {
    return resolveAttachmentPathById({ attachmentsDir: this.attachmentsDir, attachmentId });
  }
}

function parseNumstatMap(output: string): Map<string, { additions: number; deletions: number }> {
  const map = new Map<string, { additions: number; deletions: number }>();
  for (const line of output.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const additions = parts[0] === "-" ? 0 : Number.parseInt(parts[0]!, 10) || 0;
    const deletions = parts[1] === "-" ? 0 : Number.parseInt(parts[1]!, 10) || 0;
    const filePath = parts.slice(2).join("\t");
    map.set(filePath, { additions, deletions });
  }
  return map;
}

function gitStatusLabel(code: string): string {
  switch (code) {
    case "M":
      return "modified";
    case "A":
      return "added";
    case "D":
      return "deleted";
    case "R":
      return "renamed";
    case "C":
      return "copied";
    case "U":
      return "conflicted";
    case "?":
      return "untracked";
    default:
      return "modified";
  }
}

async function readGitStatusSummary(cwd: string): Promise<{
  readonly branch: string;
  readonly ahead: number;
  readonly behind: number;
  readonly files: Array<{
    readonly path: string;
    readonly status: string;
    readonly staged: boolean;
    readonly additions: number;
    readonly deletions: number;
  }>;
}> {
  const [statusRes, unstagedStatRes, stagedStatRes] = await Promise.all([
    execGit(cwd, ["status", "--porcelain=v2", "--branch", "-uall"]),
    execGit(cwd, ["diff", "--numstat"]).catch(() => ({ stdout: "", stderr: "" })),
    execGit(cwd, ["diff", "--cached", "--numstat"]).catch(() => ({ stdout: "", stderr: "" })),
  ]);
  const unstagedStats = parseNumstatMap(unstagedStatRes.stdout);
  const stagedStats = parseNumstatMap(stagedStatRes.stdout);

  let branch = "HEAD";
  let ahead = 0;
  let behind = 0;
  const files: Array<{
    readonly path: string;
    readonly status: string;
    readonly staged: boolean;
    readonly additions: number;
    readonly deletions: number;
  }> = [];

  for (const line of statusRes.stdout.split(/\r?\n/u)) {
    if (!line) continue;
    if (line.startsWith("# branch.head ")) {
      branch = line.slice("# branch.head ".length).trim() || "HEAD";
    } else if (line.startsWith("# branch.ab ")) {
      const match = /\+(\d+)\s+-(\d+)/u.exec(line);
      if (match) {
        ahead = Number.parseInt(match[1]!, 10) || 0;
        behind = Number.parseInt(match[2]!, 10) || 0;
      }
    } else if (line.startsWith("1 ") || line.startsWith("2 ") || line.startsWith("u ")) {
      const xy = line.slice(2, 4);
      const x = xy[0] ?? ".";
      const y = xy[1] ?? ".";
      let filePath = "";
      if (line.startsWith("1 ")) {
        filePath = line.split(" ").slice(8).join(" ");
      } else if (line.startsWith("2 ")) {
        const afterScore = line.split(" ").slice(9).join(" ");
        filePath = afterScore.split("\t")[0] ?? afterScore;
      } else {
        filePath = line.split(" ").slice(10).join(" ");
      }
      if (!filePath) continue;
      if (x !== ".") {
        const st = stagedStats.get(filePath);
        files.push({
          path: filePath,
          status: gitStatusLabel(x),
          staged: true,
          additions: st?.additions ?? 0,
          deletions: st?.deletions ?? 0,
        });
      }
      if (y !== ".") {
        const st = unstagedStats.get(filePath);
        files.push({
          path: filePath,
          status: gitStatusLabel(y),
          staged: false,
          additions: st?.additions ?? 0,
          deletions: st?.deletions ?? 0,
        });
      }
    } else if (line.startsWith("? ")) {
      const filePath = line.slice(2);
      if (filePath) {
        files.push({
          path: filePath,
          status: "untracked",
          staged: false,
          additions: 0,
          deletions: 0,
        });
      }
    }
  }
  return { branch, ahead, behind, files };
}

function validateGitRef(raw: unknown, label = "branch"): string {
  const ref = requiredString(raw, 200, label).trim();
  if (!SAFE_GIT_REF_PATTERN.test(ref)) {
    throw new RemoteError(400, `Invalid git ${label}.`);
  }
  return ref;
}

async function validateGitRelativePaths(
  cwd: string,
  rawPaths: ReadonlyArray<unknown>,
): Promise<string[]> {
  if (rawPaths.length > 200) {
    throw new RemoteError(400, "Too many paths.");
  }
  const out: string[] = [];
  for (const item of rawPaths) {
    const raw = requiredString(item, 1024, "path").trim();
    if (raw.startsWith("-")) {
      throw new RemoteError(400, "Invalid path.");
    }
    const { relPath } = await resolveWorkspacePath(cwd, raw, {
      allowRoot: false,
      mustExist: false,
    });
    if (!relPath) throw new RemoteError(400, "Invalid path.");
    out.push(relPath);
  }
  return out;
}

async function prepareManagedWorktreeTarget(
  managedRoot: string,
  relativeSegments: ReadonlyArray<string>,
): Promise<string> {
  await NodeFSP.mkdir(managedRoot, { recursive: true });
  const realManagedRoot = await NodeFSP.realpath(managedRoot);
  if (relativeSegments.length < 2) {
    throw new RemoteError(403, "Invalid worktree path.");
  }
  for (const segment of relativeSegments) {
    if (
      !segment ||
      segment === "." ||
      segment === ".." ||
      segment.includes("/") ||
      segment.includes("\\") ||
      segment.includes("\0")
    ) {
      throw new RemoteError(403, "Invalid worktree path segment.");
    }
  }
  const lexicalTarget = NodePath.resolve(realManagedRoot, ...relativeSegments);
  if (
    !isSubPath(realManagedRoot, lexicalTarget) ||
    normalizePathForCompare(lexicalTarget) === normalizePathForCompare(realManagedRoot)
  ) {
    throw new RemoteError(403, "Worktree path escapes managed worktrees root.");
  }
  const relParts = NodePath.relative(realManagedRoot, lexicalTarget)
    .split(/[\\/]+/u)
    .filter((part) => part.length > 0);
  if (relParts.length === 0 || relParts.some((part) => part === "." || part === "..")) {
    throw new RemoteError(403, "Worktree path contains unsafe segments.");
  }

  // Walk up from lexicalTarget to verify the deepest existing ancestor stays inside realManagedRoot.
  let probe = lexicalTarget;
  let deepestExisting: string | null = null;
  while (true) {
    const exists = await NodeFSP.lstat(probe)
      .then(() => true)
      .catch(() => false);
    if (exists) {
      deepestExisting = probe;
      break;
    }
    const parent = NodePath.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (!deepestExisting) {
    throw new RemoteError(403, "Managed worktrees root is unavailable.");
  }
  let realAncestor: string;
  try {
    realAncestor = await NodeFSP.realpath(deepestExisting);
  } catch {
    throw new RemoteError(403, "Worktree ancestor path cannot be resolved.");
  }
  if (!isSubPath(realManagedRoot, realAncestor)) {
    throw new RemoteError(403, "Worktree path escapes managed worktrees root via symlink.");
  }

  // Create parent directory and re-verify its realpath strictly inside realManagedRoot before git runs.
  const parentDir = NodePath.dirname(lexicalTarget);
  await NodeFSP.mkdir(parentDir, { recursive: true });
  let realParent: string;
  try {
    realParent = await NodeFSP.realpath(parentDir);
  } catch {
    throw new RemoteError(403, "Worktree parent directory cannot be resolved.");
  }
  if (
    !isSubPath(realManagedRoot, realParent) ||
    normalizePathForCompare(realParent) === normalizePathForCompare(realManagedRoot)
  ) {
    throw new RemoteError(403, "Worktree parent directory escaped managed worktrees root.");
  }
  const finalTarget = NodePath.join(realParent, NodePath.basename(lexicalTarget));
  const existingTarget = await NodeFSP.lstat(finalTarget).catch(() => null);
  if (existingTarget) {
    throw new RemoteError(409, "Worktree target path already exists.");
  }
  return finalTarget;
}

export async function handleGitOps(input: {
  readonly params: Record<string, unknown>;
  readonly projects: ProjectStoreV2["Service"];
  readonly worktreesDir?: string | undefined;
  readonly run: <A, E>(task: Effect.Effect<A, E>) => Promise<A>;
}) {
  const { params } = input;
  const projectId = requiredString(params.projectId, 256, "projectId");
  const worktreePath =
    typeof params.worktreePath === "string" && params.worktreePath.trim().length > 0
      ? params.worktreePath.trim()
      : undefined;
  const action = requiredString(params.action, 64, "action");
  const { project, cwd } = await resolveProjectWorkspace({
    projects: input.projects,
    projectId,
    worktreePath,
    worktreesDir: input.worktreesDir,
    run: input.run,
  });

  if (action === "status") {
    const summary = await readGitStatusSummary(cwd);
    return { ...summary, ok: true };
  }
  if (action === "diff") {
    const staged = params.staged === true;
    const args = staged ? ["diff", "--cached"] : ["diff"];
    const [summary, diffRes] = await Promise.all([readGitStatusSummary(cwd), execGit(cwd, args)]);
    return {
      ...summary,
      diff: diffRes.stdout.slice(0, MAX_GIT_DIFF_CHARS),
      ok: true,
    };
  }
  if (action === "fileDiff") {
    const staged = params.staged === true;
    const [relPath] = await validateGitRelativePaths(cwd, [params.path]);
    const args = staged ? ["diff", "--cached", "--", relPath!] : ["diff", "--", relPath!];
    const [summary, diffRes] = await Promise.all([readGitStatusSummary(cwd), execGit(cwd, args)]);
    let diff = diffRes.stdout;
    if (!diff && !staged) {
      const isUntracked = summary.files.some((f) => f.path === relPath && f.status === "untracked");
      if (isUntracked) {
        const resolved = await resolveWorkspacePath(cwd, relPath, { allowRoot: false });
        const raw = await NodeFSP.readFile(resolved.absPath, "utf8").catch(() => "");
        const lines = raw.slice(0, 128 * 1024).split(/\r?\n/u);
        diff = [
          `--- /dev/null`,
          `+++ b/${relPath}`,
          `@@ -0,0 +1,${lines.length} @@`,
          ...lines.map((line) => `+${line}`),
        ].join("\n");
      }
    }
    return {
      ...summary,
      diff: diff.slice(0, MAX_GIT_DIFF_CHARS),
      ok: true,
    };
  }
  if (action === "stage") {
    const rawList = Array.isArray(params.paths)
      ? params.paths
      : typeof params.path === "string" && params.path.trim().length > 0
        ? [params.path]
        : [];
    if (rawList.length > 0) {
      const validated = await validateGitRelativePaths(cwd, rawList);
      await execGit(cwd, ["add", "--", ...validated]);
    } else {
      await execGit(cwd, ["add", "-A"]);
    }
    const summary = await readGitStatusSummary(cwd);
    return { ...summary, ok: true };
  }
  if (action === "unstage") {
    const rawList = Array.isArray(params.paths)
      ? params.paths
      : typeof params.path === "string" && params.path.trim().length > 0
        ? [params.path]
        : [];
    if (rawList.length > 0) {
      const validated = await validateGitRelativePaths(cwd, rawList);
      await execGit(cwd, ["reset", "HEAD", "--", ...validated]);
    } else {
      await execGit(cwd, ["reset", "HEAD"]);
    }
    const summary = await readGitStatusSummary(cwd);
    return { ...summary, ok: true };
  }
  if (action === "commit") {
    const message = requiredString(params.message, 8192, "message").trim();
    const res = await execGit(cwd, ["commit", "-m", message]);
    const summary = await readGitStatusSummary(cwd);
    return { ...summary, ok: true, output: (res.stdout || res.stderr).trim() };
  }
  if (action === "push") {
    const args =
      typeof params.branch === "string" && params.branch.trim().length > 0
        ? ["push", "origin", validateGitRef(params.branch, "branch")]
        : ["push"];
    const res = await execGit(cwd, args, 60_000);
    const summary = await readGitStatusSummary(cwd);
    return { ...summary, ok: true, output: (res.stdout || res.stderr).trim() };
  }
  if (action === "pull") {
    const res = await execGit(cwd, ["pull"], 60_000);
    const summary = await readGitStatusSummary(cwd);
    return { ...summary, ok: true, output: (res.stdout || res.stderr).trim() };
  }
  if (action === "checkout") {
    const branch = validateGitRef(params.branch, "branch");
    const res = await execGit(cwd, ["checkout", branch]);
    const summary = await readGitStatusSummary(cwd);
    return { ...summary, ok: true, output: (res.stdout || res.stderr).trim() };
  }
  if (action === "createWorktree") {
    const branch = validateGitRef(params.branch, "branch");
    const baseRef =
      typeof params.baseRef === "string" && params.baseRef.trim().length > 0
        ? validateGitRef(params.baseRef, "baseRef")
        : undefined;
    const rawRepoSlug = NodePath.basename(project.workspaceRoot)
      .replace(/[^A-Za-z0-9._-]+/gu, "-")
      .replace(/^-+|-+$/gu, "");
    const repoSlug =
      rawRepoSlug && rawRepoSlug !== "." && rawRepoSlug !== ".." ? rawRepoSlug : "repo";
    const rawBranchSlug = branch.replace(/[^A-Za-z0-9._-]+/gu, "-").replace(/^-+|-+$/gu, "");
    const branchSlug = `${rawBranchSlug && rawBranchSlug !== "." && rawBranchSlug !== ".." ? rawBranchSlug : "wt"}-${NodeCrypto.randomBytes(4).toString("hex")}`;
    const baseDir = input.worktreesDir ?? NodePath.join(NodePath.dirname(cwd), ".cobyte-worktrees");
    const targetDir = await prepareManagedWorktreeTarget(baseDir, [repoSlug, branchSlug]);
    const branchExists = await execGit(cwd, [
      "show-ref",
      "--verify",
      "--quiet",
      `refs/heads/${branch}`,
    ])
      .then(() => true)
      .catch(() => false);
    const args = branchExists
      ? ["worktree", "add", targetDir, branch]
      : ["worktree", "add", "-b", branch, targetDir, ...(baseRef ? [baseRef] : [])];
    const res = await execGit(cwd, args, 60_000);
    const summary = await readGitStatusSummary(targetDir);
    return {
      ...summary,
      worktreePath: targetDir,
      ok: true,
      output: (res.stdout || res.stderr).trim(),
    };
  }
  throw new RemoteError(400, `Unsupported git action: ${action}`);
}

export async function handleFsOps(input: {
  readonly params: Record<string, unknown>;
  readonly projects: ProjectStoreV2["Service"];
  readonly worktreesDir?: string | undefined;
  readonly run: <A, E>(task: Effect.Effect<A, E>) => Promise<A>;
}) {
  const { params } = input;
  const projectId = requiredString(params.projectId, 256, "projectId");
  const worktreePath =
    typeof params.worktreePath === "string" && params.worktreePath.trim().length > 0
      ? params.worktreePath.trim()
      : undefined;
  const action = requiredString(params.action, 32, "action");
  const { cwd } = await resolveProjectWorkspace({
    projects: input.projects,
    projectId,
    worktreePath,
    worktreesDir: input.worktreesDir,
    run: input.run,
  });

  if (action === "list") {
    const rawLimit = typeof params.limit === "number" ? params.limit : 500;
    const limit = Math.min(2000, Math.max(1, Math.trunc(rawLimit)));
    const { absPath, relPath } = await resolveWorkspacePath(
      cwd,
      typeof params.path === "string" ? params.path : "",
      { allowRoot: true },
    );
    const dirents = await NodeFSP.readdir(absPath, { withFileTypes: true }).catch(() => {
      throw new RemoteError(400, "Target path is not a readable directory.");
    });
    const entries: Array<{
      readonly name: string;
      readonly path: string;
      readonly kind: "file" | "directory" | "symlink";
      readonly sizeBytes: number;
      readonly mtimeMs: number;
    }> = [];
    for (const dirent of dirents) {
      const childAbs = NodePath.join(absPath, dirent.name);
      const childRel = relPath ? `${relPath}/${dirent.name}` : dirent.name;
      const stat = await NodeFSP.lstat(childAbs).catch(() => null);
      if (!stat) continue;
      const kind = dirent.isDirectory()
        ? "directory"
        : dirent.isSymbolicLink()
          ? "symlink"
          : "file";
      entries.push({
        name: dirent.name,
        path: childRel,
        kind,
        sizeBytes: stat.isFile() ? stat.size : 0,
        mtimeMs: Math.trunc(stat.mtimeMs),
      });
    }
    entries.sort((a, b) => {
      if (a.kind === "directory" && b.kind !== "directory") return -1;
      if (a.kind !== "directory" && b.kind === "directory") return 1;
      return a.name.localeCompare(b.name);
    });
    return {
      path: relPath,
      entries: entries.slice(0, limit),
      truncated: entries.length > limit,
    };
  }

  if (action === "read") {
    const { absPath, relPath } = await resolveWorkspacePath(
      cwd,
      typeof params.path === "string" ? params.path : undefined,
      { allowRoot: false },
    );
    const stat = await NodeFSP.stat(absPath).catch(() => {
      throw new RemoteError(404, "File not found.");
    });
    if (!stat.isFile()) {
      throw new RemoteError(400, "Target path is not a regular file.");
    }
    const bytesToRead = Math.min(stat.size, MAX_FS_READ_BYTES);
    const buf = Buffer.allocUnsafe(bytesToRead);
    const fh = await NodeFSP.open(absPath, "r");
    try {
      let offset = 0;
      while (offset < bytesToRead) {
        const { bytesRead } = await fh.read(buf, offset, bytesToRead - offset, offset);
        if (bytesRead <= 0) break;
        offset += bytesRead;
      }
      const slice = buf.subarray(0, offset);
      const sample = slice.subarray(0, Math.min(8192, slice.byteLength));
      let binary = sample.includes(0);
      let content = "";
      if (!binary) {
        try {
          content = new TextDecoder("utf-8", { fatal: true }).decode(slice);
        } catch {
          binary = true;
        }
      }
      return {
        path: relPath,
        sizeBytes: stat.size,
        truncated: stat.size > MAX_FS_READ_BYTES,
        encoding: binary ? ("base64" as const) : ("utf8" as const),
        content: binary ? slice.toString("base64") : content,
      };
    } finally {
      await fh.close().catch(() => undefined);
    }
  }

  if (action === "search") {
    const query = requiredString(params.query, 256, "query").trim();
    const queryLower = query.toLowerCase();
    const rawLimit = typeof params.limit === "number" ? params.limit : 50;
    const limit = Math.min(200, Math.max(1, Math.trunc(rawLimit)));
    const { absPath: startDir } = await resolveWorkspacePath(
      cwd,
      typeof params.path === "string" ? params.path : "",
      { allowRoot: true },
    );
    const results: Array<{
      readonly path: string;
      readonly kind: "file" | "content";
      readonly line?: number;
      readonly preview?: string;
    }> = [];
    let visitedFiles = 0;
    let truncated = false;
    const queue: string[] = [startDir];

    while (queue.length > 0 && results.length < limit) {
      const dir = queue.shift()!;
      const dirents = await NodeFSP.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const dirent of dirents) {
        if (results.length >= limit) {
          truncated = true;
          break;
        }
        if (dirent.isSymbolicLink()) continue;
        if (dirent.isDirectory()) {
          if (!SEARCH_SKIP_DIRS.has(dirent.name)) {
            queue.push(NodePath.join(dir, dirent.name));
          }
          continue;
        }
        if (!dirent.isFile()) continue;
        visitedFiles += 1;
        if (visitedFiles > MAX_FS_SEARCH_FILES) {
          truncated = true;
          break;
        }
        const fileAbs = NodePath.join(dir, dirent.name);
        const rel = NodePath.relative(cwd, fileAbs).replaceAll("\\", "/");
        if (rel.toLowerCase().includes(queryLower)) {
          results.push({ path: rel, kind: "file" });
          if (results.length >= limit) {
            truncated = true;
            break;
          }
        }
        const stat = await NodeFSP.stat(fileAbs).catch(() => null);
        if (!stat || stat.size === 0 || stat.size > MAX_FS_SEARCH_FILE_BYTES) continue;
        const buf = await NodeFSP.readFile(fileAbs).catch(() => null);
        if (!buf || buf.subarray(0, Math.min(4096, buf.byteLength)).includes(0)) continue;
        const text = buf.toString("utf8");
        const lines = text.split(/\r?\n/u);
        for (let idx = 0; idx < lines.length && results.length < limit; idx += 1) {
          const line = lines[idx]!;
          if (line.toLowerCase().includes(queryLower)) {
            results.push({
              path: rel,
              kind: "content",
              line: idx + 1,
              preview: line.trim().slice(0, 240),
            });
          }
        }
      }
      if (truncated) break;
    }

    return { query, results, truncated };
  }

  throw new RemoteError(400, `Unsupported fs action: ${action}`);
}

const TERMINAL_ENV_BLOCKLIST = new Set([
  "PORT",
  "ELECTRON_RENDERER_PORT",
  "ELECTRON_RUN_AS_NODE",
  "TMUX",
  "TMUX_PANE",
  "STY",
  "WINDOW",
  "ZELLIJ",
  "ZELLIJ_SESSION_NAME",
  "ZELLIJ_PANE_ID",
]);

// node-pty's native addon stays external; resolve via createRequire like NodePtyAdapter.
const requireForNodePty = NodeModule.createRequire(import.meta.url);
let cachedNodePty: typeof import("node-pty") | null | undefined;
let didEnsureNodePtySpawnHelper = false;

function loadNodePtyModule(): typeof import("node-pty") | null {
  if (cachedNodePty !== undefined) return cachedNodePty;
  try {
    cachedNodePty = requireForNodePty("node-pty") as typeof import("node-pty");
  } catch {
    cachedNodePty = null;
  }
  return cachedNodePty;
}

async function ensureNodePtySpawnHelperExecutable(
  platform: NodeJS.Platform,
  architecture: string,
): Promise<void> {
  if (platform === "win32" || didEnsureNodePtySpawnHelper) return;
  didEnsureNodePtySpawnHelper = true;
  try {
    const packageJsonPath = requireForNodePty.resolve("node-pty/package.json");
    const packageDir = NodePath.dirname(packageJsonPath);
    const candidates = [
      NodePath.join(packageDir, "build", "Release", "spawn-helper"),
      NodePath.join(packageDir, "build", "Debug", "spawn-helper"),
      NodePath.join(packageDir, "prebuilds", `${platform}-${architecture}`, "spawn-helper"),
    ];
    for (const candidate of candidates) {
      const exists = await NodeFSP.stat(candidate)
        .then(() => true)
        .catch(() => false);
      if (exists) {
        await NodeFSP.chmod(candidate, 0o755).catch(() => undefined);
        return;
      }
    }
  } catch {
    // Ignore when spawn-helper is not present on this platform.
  }
}

function buildTerminalEnv(cols: number, rows: number): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || TERMINAL_ENV_BLOCKLIST.has(key)) continue;
    env[key] = value;
  }
  env.TERM = "xterm-256color";
  env.COLUMNS = String(cols);
  env.LINES = String(rows);
  return env;
}

function readWindowsPtyAgentExitCode(nativePty: import("node-pty").IPty): number | undefined {
  if (
    "_agent" in nativePty &&
    typeof nativePty._agent === "object" &&
    nativePty._agent !== null &&
    "exitCode" in nativePty._agent &&
    typeof nativePty._agent.exitCode === "number"
  ) {
    return nativePty._agent.exitCode;
  }
  return undefined;
}

function killStartingWindowsPty(nativePty: import("node-pty").IPty): void {
  if (readWindowsPtyAgentExitCode(nativePty) !== undefined) {
    return;
  }
  try {
    if (
      "_agent" in nativePty &&
      typeof nativePty._agent === "object" &&
      nativePty._agent !== null &&
      "kill" in nativePty._agent &&
      typeof nativePty._agent.kill === "function"
    ) {
      nativePty._agent.kill();
    } else {
      nativePty.kill();
    }
  } catch {
    // Ignore cancellation race during Windows ConPTY startup.
  }
}

function waitForWindowsPtyPid(
  nativePty: import("node-pty").IPty,
  timeoutMs = 5_000,
): Promise<void> {
  const hasPid = () => Number.isInteger(nativePty.pid) && nativePty.pid > 0;
  if (hasPid()) return Promise.resolve();
  const initialExitCode = readWindowsPtyAgentExitCode(nativePty);
  if (initialExitCode !== undefined) {
    return Promise.reject(
      new Error(`Windows PTY exited before its PID was available (exit code ${initialExitCode}).`),
    );
  }
  if (!("_socket" in nativePty) || !(nativePty._socket instanceof NodeNet.Socket)) {
    return Promise.reject(new Error("Windows PTY readiness socket is unavailable."));
  }
  const socket = nativePty._socket;
  if (socket.destroyed) {
    return Promise.reject(new Error("Windows PTY closed before its PID was available."));
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let exitDisp: import("node-pty").IDisposable | undefined;
    let exitDisposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      socket.off("ready_datapipe", onReady);
      socket.off("error", onError);
      socket.off("close", onClose);
      if (exitDisp && !exitDisposed) {
        exitDisposed = true;
        exitDisp.dispose();
      }
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const succeed = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onReady = () => {
      if (hasPid()) succeed();
      else fail(new Error("Windows PTY became ready without a valid PID."));
    };
    const onError = (err: Error) => fail(err);
    const onClose = () => fail(new Error("Windows PTY closed before its PID was available."));
    socket.once("ready_datapipe", onReady);
    socket.once("error", onError);
    socket.once("close", onClose);
    exitDisp = nativePty.onExit(({ exitCode }) => {
      fail(new Error(`Windows PTY exited before its PID was available (exit code ${exitCode}).`));
    });
    if (settled) {
      cleanup();
      return;
    }
    timer = setTimeout(() => {
      fail(new Error("Timed out waiting for Windows PTY startup."));
    }, timeoutMs);
  });
}

interface RemoteTerminalBackend {
  readonly isPty: boolean;
  readonly canWrite: () => boolean;
  readonly write: (data: string) => void;
  readonly resize: (cols: number, rows: number) => void;
  readonly signal: (sig: "SIGINT" | "SIGTERM" | "SIGKILL") => void;
  readonly dispose: () => void;
}

interface TerminalSessionState {
  readonly sessionId: string;
  readonly cwd: string;
  readonly backend: RemoteTerminalBackend;
  buffer: string;
  baseCursor: number;
  totalChars: number;
  running: boolean;
  exitCode: number | null;
  cols: number;
  rows: number;
  lastActivityMs: number;
}

export class RemoteTerminalManager {
  private readonly sessions = new Map<string, TerminalSessionState>();
  private readonly loadNodePty: () => typeof import("node-pty") | null;

  constructor(options?: {
    readonly loadNodePty?: (() => typeof import("node-pty") | null) | undefined;
  }) {
    this.loadNodePty = options?.loadNodePty ?? loadNodePtyModule;
  }

  get activeSessionCount(): number {
    return this.sessions.size;
  }

  private appendOutput(session: TerminalSessionState, chunk: string) {
    if (!chunk) return;
    session.buffer += chunk;
    session.totalChars += chunk.length;
    if (session.buffer.length > MAX_TERMINAL_BUFFER_CHARS) {
      const drop = session.buffer.length - MAX_TERMINAL_BUFFER_CHARS;
      session.buffer = session.buffer.slice(drop);
      session.baseCursor += drop;
    }
    session.lastActivityMs = Date.now();
  }

  private snapshot(session: TerminalSessionState, cursor?: number) {
    const requested =
      typeof cursor === "number" && Number.isSafeInteger(cursor) && cursor >= 0
        ? cursor
        : session.baseCursor;
    const effective = Math.max(session.baseCursor, Math.min(requested, session.totalChars));
    const outputChunk = session.buffer.slice(effective - session.baseCursor);
    return {
      sessionId: session.sessionId,
      outputChunk,
      nextCursor: session.totalChars,
      running: session.running,
      exitCode: session.exitCode,
      cwd: session.cwd,
      cols: session.cols,
      rows: session.rows,
      isPty: session.backend.isPty,
    };
  }

  private async spawnBackend(input: {
    readonly platform: NodeJS.Platform;
    readonly architecture: string;
    readonly shellBin: string;
    readonly shellArgs: ReadonlyArray<string>;
    readonly cwd: string;
    readonly cols: number;
    readonly rows: number;
    readonly onData: (chunk: string) => void;
    readonly onExit: (code: number) => void;
  }): Promise<RemoteTerminalBackend> {
    const env = buildTerminalEnv(input.cols, input.rows);
    const isWin32 = input.platform === "win32";
    let nodePty: typeof import("node-pty") | null = null;
    try {
      nodePty = this.loadNodePty();
    } catch {
      nodePty = null;
    }
    if (!nodePty) {
      throw new RemoteError(503, "Interactive PTY runtime (node-pty) is unavailable on this host.");
    }

    await ensureNodePtySpawnHelperExecutable(input.platform, input.architecture);
    let nativePty: import("node-pty").IPty;
    try {
      nativePty = nodePty.spawn(input.shellBin, [...input.shellArgs], {
        cwd: input.cwd,
        cols: input.cols,
        rows: input.rows,
        env,
        name: "xterm-256color",
      });
    } catch (error) {
      throw new RemoteError(
        503,
        error instanceof Error && error.message
          ? `Failed to start PTY session: ${error.message}`
          : "Failed to start PTY session.",
      );
    }

    let exited = false;
    let subscriptionsDisposed = false;
    let exitDisp: import("node-pty").IDisposable | undefined;
    const dataDisp = nativePty.onData((chunk) => input.onData(chunk));
    const disposeSubscriptionsOnce = () => {
      if (subscriptionsDisposed || !exitDisp) return;
      subscriptionsDisposed = true;
      dataDisp.dispose();
      exitDisp.dispose();
    };
    exitDisp = nativePty.onExit((event) => {
      if (exited) return;
      exited = true;
      disposeSubscriptionsOnce();
      input.onExit(event.exitCode ?? 0);
    });
    if (exited) {
      disposeSubscriptionsOnce();
    }

    if (isWin32) {
      try {
        await waitForWindowsPtyPid(nativePty);
      } catch (error) {
        const alreadyTerminatedByPty =
          exited || readWindowsPtyAgentExitCode(nativePty) !== undefined;
        exited = true;
        disposeSubscriptionsOnce();
        if (!alreadyTerminatedByPty) {
          killStartingWindowsPty(nativePty);
        }
        throw new RemoteError(
          503,
          error instanceof Error && error.message
            ? error.message
            : "Failed to initialize Windows PTY session.",
        );
      }
    }

    const killNativePty = (sig?: NodeJS.Signals) => {
      if (exited) return;
      try {
        // node-pty terminates the Windows ConPTY process tree without a POSIX signal.
        nativePty.kill(isWin32 ? undefined : sig);
      } catch {
        // Ignore already-exited PTY race.
      }
    };

    return {
      isPty: true,
      canWrite: () => !exited,
      write: (data) => {
        if (!exited) nativePty.write(data);
      },
      resize: (cols, rows) => {
        if (exited) return;
        try {
          nativePty.resize(cols, rows);
        } catch {
          // Ignore resize race if PTY exited concurrently.
        }
      },
      signal: (sig) => {
        if (exited) return;
        if (sig === "SIGINT") {
          nativePty.write("\x03");
        } else {
          killNativePty(sig);
        }
      },
      dispose: () => {
        const wasExited = exited;
        exited = true;
        disposeSubscriptionsOnce();
        if (!wasExited) {
          try {
            nativePty.kill(isWin32 ? undefined : "SIGTERM");
          } catch {
            // Ignore already-exited PTY race.
          }
        }
      },
    };
  }

  sweep(nowMs = Date.now()) {
    for (const [id, session] of this.sessions) {
      if (nowMs - session.lastActivityMs > TERMINAL_IDLE_TTL_MS) {
        session.backend.dispose();
        this.sessions.delete(id);
      }
    }
  }

  dispose() {
    for (const session of this.sessions.values()) {
      session.backend.dispose();
    }
    this.sessions.clear();
  }

  readonly handleEffect = Effect.fn("RemoteTerminalManager.handleEffect")(
    (input: {
      readonly params: Record<string, unknown>;
      readonly projects: ProjectStoreV2["Service"];
      readonly orchestrator: OrchestratorV2Shape;
      readonly worktreesDir?: string | undefined;
    }) =>
      Effect.flatMap(Effect.context<never>(), (ctx) =>
        Effect.tryPromise({
          try: () =>
            this.handle({
              ...input,
              run: Effect.runPromiseWith(ctx),
            }),
          catch: (error): RemoteError =>
            error instanceof RemoteError
              ? error
              : new RemoteError(
                  500,
                  error instanceof Error && error.message
                    ? error.message
                    : "Remote terminal operation failed.",
                ),
        }),
      ),
  );

  async handle(input: {
    readonly params: Record<string, unknown>;
    readonly projects: ProjectStoreV2["Service"];
    readonly orchestrator: OrchestratorV2Shape;
    readonly worktreesDir?: string | undefined;
    readonly run: <A, E>(task: Effect.Effect<A, E>) => Promise<A>;
  }) {
    this.sweep();
    const { params } = input;
    const action = requiredString(params.action, 32, "action");

    if (action === "open") {
      if (this.sessions.size >= MAX_TERMINAL_SESSIONS) {
        throw new RemoteError(429, "Maximum active remote terminal sessions reached.");
      }
      let projectId =
        typeof params.projectId === "string" && params.projectId.trim().length > 0
          ? params.projectId.trim()
          : undefined;
      let requestedCwd =
        typeof params.cwd === "string" && params.cwd.trim().length > 0
          ? params.cwd.trim()
          : undefined;

      if (!projectId && typeof params.threadId === "string" && params.threadId.trim().length > 0) {
        const shell = await input.run(
          input.orchestrator.getThreadShell(ThreadId.make(params.threadId.trim())),
        );
        if (shell) {
          projectId = shell.projectId;
          if (!requestedCwd && shell.worktreePath) {
            requestedCwd = shell.worktreePath;
          }
        }
      }
      if (!projectId) {
        throw new RemoteError(400, "projectId or valid threadId is required to open a terminal.");
      }

      const { cwd } = await resolveProjectWorkspace({
        projects: input.projects,
        projectId,
        worktreePath: requestedCwd,
        worktreesDir: input.worktreesDir,
        run: input.run,
      });

      const cols =
        typeof params.cols === "number" && Number.isFinite(params.cols)
          ? Math.min(400, Math.max(20, Math.trunc(params.cols)))
          : 120;
      const rows =
        typeof params.rows === "number" && Number.isFinite(params.rows)
          ? Math.min(200, Math.max(5, Math.trunc(params.rows)))
          : 32;
      const platform = await input.run(HostProcess.Platform);
      const architecture = await input.run(HostProcess.Architecture);
      const isWin32 = platform === "win32";
      const shellBin = isWin32 ? process.env.ComSpec || "cmd.exe" : process.env.SHELL || "/bin/sh";
      const shellArgs = isWin32 ? ["/Q"] : [];
      const sessionId = NodeCrypto.randomUUID();

      let stateRef: TerminalSessionState | null = null;
      const earlyChunks: string[] = [];
      let earlyExitCode: number | null = null;
      const backend = await this.spawnBackend({
        platform,
        architecture,
        shellBin,
        shellArgs,
        cwd,
        cols,
        rows,
        onData: (chunk) => {
          if (stateRef) this.appendOutput(stateRef, chunk);
          else earlyChunks.push(chunk);
        },
        onExit: (code) => {
          if (stateRef) {
            stateRef.running = false;
            stateRef.exitCode = code;
            stateRef.lastActivityMs = Date.now();
          } else {
            earlyExitCode = code;
          }
        },
      });

      const state: TerminalSessionState = {
        sessionId,
        cwd,
        backend,
        buffer: "",
        baseCursor: 0,
        totalChars: 0,
        running: earlyExitCode === null,
        exitCode: earlyExitCode,
        cols,
        rows,
        lastActivityMs: Date.now(),
      };
      stateRef = state;
      for (const chunk of earlyChunks) {
        this.appendOutput(state, chunk);
      }
      this.sessions.set(sessionId, state);

      if (typeof params.command === "string" && params.command.length > 0) {
        if (params.command.length > 8192) throw new RemoteError(400, "Command too large.");
        backend.write(
          `${params.command}${params.command.endsWith("\r") || params.command.endsWith("\n") ? "" : "\r"}`,
        );
      }
      return this.snapshot(state, 0);
    }

    const sessionId = requiredString(params.sessionId, 128, "sessionId").trim();
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new RemoteError(404, "Terminal session not found.");
    }
    session.lastActivityMs = Date.now();
    const cursor = typeof params.cursor === "number" ? params.cursor : undefined;

    if (action === "poll") {
      return this.snapshot(session, cursor);
    }
    if (action === "write") {
      if (!session.running || !session.backend.canWrite()) {
        throw new RemoteError(409, "Terminal session is not running.");
      }
      const data = typeof params.data === "string" ? params.data : undefined;
      const command = typeof params.command === "string" ? params.command : undefined;
      if (data === undefined && command === undefined) {
        throw new RemoteError(400, "Terminal write requires data or command.");
      }
      const payload =
        command !== undefined
          ? `${command}${command.endsWith("\r") || command.endsWith("\n") ? "" : "\r"}`
          : data!;
      if (payload.length > 65_536) {
        throw new RemoteError(413, "Terminal input chunk too large.");
      }
      session.backend.write(payload);
      return this.snapshot(session, cursor);
    }
    if (action === "resize") {
      if (typeof params.cols === "number" && Number.isFinite(params.cols)) {
        session.cols = Math.min(400, Math.max(20, Math.trunc(params.cols)));
      }
      if (typeof params.rows === "number" && Number.isFinite(params.rows)) {
        session.rows = Math.min(200, Math.max(5, Math.trunc(params.rows)));
      }
      if (session.running) {
        session.backend.resize(session.cols, session.rows);
      }
      return this.snapshot(session, cursor);
    }
    if (action === "signal") {
      const sigName =
        typeof params.signal === "string" && params.signal.trim().length > 0
          ? params.signal.trim().toUpperCase()
          : "SIGINT";
      if (!["SIGINT", "SIGTERM", "SIGKILL"].includes(sigName)) {
        throw new RemoteError(400, "Unsupported terminal signal.");
      }
      if (session.running) {
        session.backend.signal(sigName as "SIGINT" | "SIGTERM" | "SIGKILL");
      }
      return this.snapshot(session, cursor);
    }
    if (action === "close") {
      session.backend.dispose();
      session.running = false;
      const out = this.snapshot(session, cursor);
      this.sessions.delete(sessionId);
      return out;
    }

    throw new RemoteError(400, `Unsupported terminal action: ${action}`);
  }
}

function validateLoopbackApiPath(rawPath: unknown): string {
  const path = requiredString(rawPath, 2048, "path").trim();
  if (!path.startsWith("/api/")) {
    throw new RemoteError(403, "rpc.http only permits internal /api/* paths.");
  }
  if (
    path.startsWith("//") ||
    path.includes("://") ||
    path.includes("\\") ||
    path.includes("\0") ||
    /\s/u.test(path) ||
    /(?:^|\/)\.\.(?:\/|$)/u.test(path) ||
    /%2e/iu.test(path) ||
    /%5c/iu.test(path) ||
    /%00/iu.test(path)
  ) {
    throw new RemoteError(403, "Invalid or unsafe /api/ path.");
  }
  if (path === "/api/remote/control" || path.startsWith("/api/remote/control/")) {
    throw new RemoteError(403, "Local desktop control endpoint is not reachable over rpc.http.");
  }
  return path;
}

export interface TrustedLoopbackTarget {
  readonly hostname: "127.0.0.1" | "[::1]";
  readonly port: number;
  readonly origin: string;
}

export async function handleRpcHttp(input: {
  readonly params: Record<string, unknown>;
  readonly getTrustedLoopbackTarget?:
    | (() => Promise<TrustedLoopbackTarget | undefined>)
    | undefined;
  readonly getLoopbackAuthToken?: (() => Promise<string | null>) | undefined;
  readonly signal: AbortSignal;
}): Promise<{
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly bodyBase64: string;
}> {
  const { params } = input;
  const method = requiredString(params.method, 16, "method").toUpperCase();
  if (!["GET", "POST", "PUT", "DELETE"].includes(method)) {
    throw new RemoteError(400, "Unsupported HTTP method.");
  }
  const apiPath = validateLoopbackApiPath(params.path);
  const target = await input.getTrustedLoopbackTarget?.();
  if (
    !target ||
    (target.hostname !== "127.0.0.1" && target.hostname !== "[::1]") ||
    !Number.isInteger(target.port) ||
    target.port < 1 ||
    target.port > 65_535
  ) {
    throw new RemoteError(503, "Trusted loopback HTTP listener is unavailable for rpc.http.");
  }
  const expectedPort = String(target.port);
  let providedOriginUrl: URL;
  try {
    providedOriginUrl = new URL(target.origin);
  } catch {
    throw new RemoteError(503, "Trusted loopback HTTP listener is unavailable for rpc.http.");
  }
  const expectedBaseUrl = new URL(`http://${target.hostname}:${expectedPort}`);
  if (
    providedOriginUrl.protocol !== "http:" ||
    providedOriginUrl.username !== "" ||
    providedOriginUrl.password !== "" ||
    providedOriginUrl.hostname !== target.hostname ||
    (providedOriginUrl.port || "80") !== expectedPort ||
    providedOriginUrl.pathname !== "/" ||
    providedOriginUrl.search !== "" ||
    providedOriginUrl.hash !== "" ||
    providedOriginUrl.origin !== expectedBaseUrl.origin
  ) {
    throw new RemoteError(503, "Trusted loopback HTTP listener is unavailable for rpc.http.");
  }

  const targetUrl = new URL(apiPath, expectedBaseUrl.origin);
  if (params.query !== undefined && params.query !== null) {
    const queryObj = asRecord(params.query);
    for (const [k, v] of Object.entries(queryObj)) {
      if (typeof v === "string") {
        targetUrl.searchParams.set(k, v);
      }
    }
  }
  if (
    targetUrl.protocol !== "http:" ||
    targetUrl.username !== "" ||
    targetUrl.password !== "" ||
    targetUrl.hostname !== target.hostname ||
    (targetUrl.port || "80") !== expectedPort ||
    targetUrl.origin !== expectedBaseUrl.origin ||
    !targetUrl.pathname.startsWith("/api/") ||
    targetUrl.pathname === "/api/remote/control" ||
    targetUrl.pathname.startsWith("/api/remote/control/")
  ) {
    throw new RemoteError(403, "Target URL escaped internal /api/ boundary.");
  }

  const forwardHeaders: Record<string, string> = {};
  if (params.headers !== undefined && params.headers !== null) {
    const rawHeaders = asRecord(params.headers);
    for (const [name, value] of Object.entries(rawHeaders)) {
      if (typeof value !== "string") continue;
      const lower = name.toLowerCase();
      if (
        lower === "authorization" ||
        lower === "host" ||
        lower === "connection" ||
        lower === "content-length" ||
        lower === "transfer-encoding" ||
        lower === "origin" ||
        lower === "cookie" ||
        lower.startsWith("x-forwarded-")
      ) {
        continue;
      }
      forwardHeaders[lower] = value;
    }
  }

  let bodyBytes: Uint8Array<ArrayBuffer> | undefined;
  if (typeof params.bodyBase64 === "string" && params.bodyBase64.length > 0) {
    if (method === "GET") {
      throw new RemoteError(400, "GET requests cannot include a body.");
    }
    const decoded = Buffer.from(params.bodyBase64, "base64");
    if (decoded.byteLength > MAX_RPC_HTTP_REQ_BYTES) {
      throw new RemoteError(413, "Request body exceeds 4 MiB limit.");
    }
    const arrayBuffer = new ArrayBuffer(decoded.byteLength);
    bodyBytes = new Uint8Array(arrayBuffer);
    bodyBytes.set(decoded);
  }

  const authToken = input.getLoopbackAuthToken ? await input.getLoopbackAuthToken() : null;
  if (authToken) {
    forwardHeaders.authorization = `Bearer ${authToken}`;
  }

  const response = await fetch(targetUrl, {
    method,
    headers: forwardHeaders,
    ...(bodyBytes ? { body: bodyBytes } : {}),
    redirect: "manual",
    signal: input.signal,
  });
  const responseBuf = Buffer.from(await response.arrayBuffer());
  if (responseBuf.byteLength > MAX_RPC_HTTP_RESP_BYTES) {
    throw new RemoteError(413, "Loopback HTTP response exceeds size budget.");
  }
  const responseHeaders: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    if (key.toLowerCase() !== "set-cookie") {
      responseHeaders[key] = value;
    }
  });
  return {
    status: response.status,
    headers: responseHeaders,
    bodyBase64: responseBuf.toString("base64"),
  };
}

export interface RemoteRpcBridgeDeps {
  readonly orchestrator: OrchestratorV2Shape;
  readonly projects: ProjectStoreV2["Service"];
  readonly controlPlane?: PluginControlPlaneService | undefined;
  readonly getServerSettings?: (() => Promise<ServerSettings | null>) | undefined;
  readonly updateServerSettings?:
    | ((patch: Readonly<Record<string, unknown>>) => Promise<ServerSettings | null>)
    | undefined;
  readonly getProviders?: (() => Promise<ReadonlyArray<ServerProvider>>) | undefined;
  readonly hostInfo?:
    | (() => Promise<{
        readonly environmentId: string;
        readonly label: string;
        readonly serverVersion?: string;
      }>)
    | undefined;
  readonly invokeRpc?: ((method: string, params: unknown) => Promise<unknown>) | undefined;
  readonly run: <A, E>(task: Effect.Effect<A, E>) => Promise<A>;
}

export async function handleRpcCall(
  rawParams: Record<string, unknown>,
  deps: RemoteRpcBridgeDeps,
): Promise<unknown> {
  const method = requiredString(rawParams.method, 128, "method").trim();
  const rpcParams = rawParams.params;

  if (method === "server.probe") {
    const info = deps.hostInfo
      ? await deps.hostInfo()
      : { environmentId: "local", label: "CoByte Host" };
    return { ok: true, ...info };
  }
  if (method === "server.getSettings") {
    if (!deps.getServerSettings) {
      throw new RemoteError(503, "Server settings service is unavailable.");
    }
    const settings = await deps.getServerSettings();
    if (!settings) {
      throw new RemoteError(503, "Server settings unavailable.");
    }
    const redacted = ServerSettingsModule.redactServerSettingsForClient(settings, {
      secretReferences: true,
      httpUsageLimitSources: true,
    });
    return encodeServerSettings(redacted);
  }
  if (method === "server.updateSettings") {
    if (!deps.updateServerSettings) {
      throw new RemoteError(503, "Server settings updates are unavailable.");
    }
    const patch = asRecord(rpcParams);
    const violation = PluginKernel.findPlaintextSecretViolation(patch, "settings");
    if (violation) {
      throw new RemoteError(
        400,
        `Plaintext secrets are forbidden (${violation}). Use request_secret / secretRef instead.`,
      );
    }
    const updated = await deps.updateServerSettings(patch);
    if (!updated) {
      throw new RemoteError(503, "Server settings unavailable.");
    }
    const redacted = ServerSettingsModule.redactServerSettingsForClient(updated, {
      secretReferences: true,
      httpUsageLimitSources: true,
    });
    return encodeServerSettings(redacted);
  }
  if (method === "server.getConfig") {
    const [info, providers] = await Promise.all([
      deps.hostInfo
        ? deps.hostInfo()
        : Promise.resolve({ environmentId: "local", label: "CoByte Host" }),
      deps.getProviders ? deps.getProviders().catch(() => []) : Promise.resolve([]),
    ]);
    return { host: info, providers };
  }
  if (method === "plugins.list") {
    if (!deps.controlPlane) {
      throw new RemoteError(503, "Plugin control plane is unavailable.");
    }
    return deps.run(deps.controlPlane.getState());
  }
  if (method === "plugins.reload") {
    if (!deps.controlPlane) {
      throw new RemoteError(503, "Plugin control plane is unavailable.");
    }
    return deps.run(deps.controlPlane.reloadFromDisk());
  }
  if (method === "plugins.approvals.list") {
    if (!deps.controlPlane) {
      throw new RemoteError(503, "Plugin control plane is unavailable.");
    }
    return deps.run(deps.controlPlane.approvals.listApprovals());
  }
  if (method === "projects.list") {
    return deps.run(deps.projects.listShells());
  }
  if (method === "orchestration.v2.getShellSnapshot") {
    return deps.run(deps.orchestrator.getShellSnapshot());
  }
  if (method === "orchestration.v2.getThreadSnapshot") {
    const p = asRecord(rpcParams);
    const threadId = ThreadId.make(requiredString(p.threadId, 256, "threadId"));
    return deps.run(
      deps.orchestrator.getThreadSnapshotWindow(threadId, {
        rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
        userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
      }),
    );
  }
  if (deps.invokeRpc) {
    return deps.invokeRpc(method, rpcParams);
  }
  throw new RemoteError(404, `Unsupported RPC method: ${method}`);
}
