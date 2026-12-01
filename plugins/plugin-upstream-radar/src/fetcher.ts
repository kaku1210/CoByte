// @effect-diagnostics nodeBuiltinImport:off -- Reads offline fixture files and constructs GitHub API URLs via Node builtins.
// @effect-diagnostics globalFetch:off -- Uses global fetch as the default HTTP transport when no mock transport is injected.
// @effect-diagnostics globalDate:off -- Converts GitHub rate-limit epoch seconds into ISO strings.
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";

import * as Schema from "effect/Schema";

import {
  DEFAULT_DENIED_TELEMETRY_POLICY,
  intersectAllowedHosts,
  scanActiveCodeForClassDViolations,
  validateRadarNetworkUrl,
  type ClassDViolation,
  type DeniedTelemetryPolicy,
  type UpstreamChangeInput,
  type UpstreamFileStat,
} from "./policy.ts";
import { normalizePrSha } from "./ledger.ts";

export const DEFAULT_UPSTREAM_REPO = "pingdotgg/t3code";
export const DEFAULT_UPSTREAM_BASE_BRANCH = "main";
export const DEFAULT_GITHUB_API_BASE_URL = "https://api.github.com";
export const DEFAULT_RADAR_ALLOWED_HOSTS: ReadonlyArray<string> = ["api.github.com"];
const DEFAULT_MAX_DIFF_BYTES = 65_536;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const MAX_PR_LIST_PAGES = 10;
const MAX_PR_FILE_PAGES = 30;
const MAX_COMMIT_FILE_PAGES = 10;

export class UpstreamFetchError extends Schema.TaggedError<
  UpstreamFetchError,
  { readonly brand: unique symbol }
>()("UpstreamFetchError", {
  operation: Schema.String,
  endpoint: Schema.String,
  status: Schema.optional(Schema.Number),
  detail: Schema.String,
}) {
  override get message(): string {
    const statusSuffix = this.status !== undefined ? ` (HTTP ${this.status})` : "";
    return `Upstream radar fetch failed during "${this.operation}" for ${this.endpoint}${statusSuffix}: ${this.detail}`;
  }
}

const isUpstreamFetchError = Schema.is(UpstreamFetchError);

export type FetchLike = (
  input: string,
  init?: {
    readonly method?: string | undefined;
    readonly headers?: Readonly<Record<string, string>> | undefined;
    readonly redirect?: "manual" | "error" | "follow" | undefined;
    readonly signal?: AbortSignal | undefined;
  },
) => Promise<{
  readonly ok: boolean;
  readonly status: number;
  readonly headers?: { readonly get: (name: string) => string | null } | undefined;
  readonly json: () => Promise<unknown>;
  readonly text?: () => Promise<string>;
}>;

export interface UpstreamFetchQuery {
  readonly upstreamRepo: string;
  readonly baseBranch: string;
  readonly sinceIso?: string | undefined;
  readonly maxPullRequests: number;
  readonly maxCommits: number;
  readonly includeDirectCommits: boolean;
  readonly knownPrShas: ReadonlySet<string>;
  readonly abortSignal?: AbortSignal | undefined;
}

export interface UpstreamFetchResult {
  readonly changes: ReadonlyArray<UpstreamChangeInput>;
  readonly skippedKnownShas: ReadonlyArray<string>;
  readonly rateLimitRemaining?: number | undefined;
  readonly rateLimitResetAt?: string | undefined;
  readonly completeWindow?: boolean | undefined;
  readonly warnings: ReadonlyArray<string>;
}

export interface UpstreamChangeSource {
  readonly kind: "github-rest" | "fixture";
  readonly fetchChanges: (query: UpstreamFetchQuery) => Promise<UpstreamFetchResult>;
}

export interface GitHubUpstreamSourceOptions {
  readonly apiBaseUrl?: string | undefined;
  readonly allowedHosts?: ReadonlyArray<string> | undefined;
  readonly manifestAllowedHosts?: ReadonlyArray<string> | undefined;
  readonly telemetryPolicy?: DeniedTelemetryPolicy | undefined;
  readonly fetchImpl?: FetchLike | undefined;
  /** Transient token resolver (e.g. SecretResolver or CLI env). Never stored in config or logs. */
  readonly resolveAuthToken?: (() => Promise<string | undefined> | string | undefined) | undefined;
  readonly userAgent?: string | undefined;
  readonly maxDiffBytes?: number | undefined;
  readonly requestTimeoutMs?: number | undefined;
}

interface GitHubPullSummary {
  readonly number: number;
  readonly title: string;
  readonly body?: string | null | undefined;
  readonly html_url?: string | undefined;
  readonly updated_at?: string | null | undefined;
  readonly merged_at?: string | null | undefined;
  readonly merge_commit_sha?: string | null | undefined;
  readonly head?: { readonly sha?: string | undefined } | null | undefined;
  readonly user?: { readonly login?: string | undefined } | null | undefined;
  readonly labels?: ReadonlyArray<{ readonly name?: string | undefined }> | undefined;
  readonly base?: { readonly ref?: string | undefined } | undefined;
}

interface GitHubPullFile {
  readonly filename: string;
  readonly status?: string | undefined;
  readonly additions?: number | undefined;
  readonly deletions?: number | undefined;
  readonly patch?: string | undefined;
}

interface GitHubCommitSummary {
  readonly sha: string;
  readonly html_url?: string | undefined;
  readonly parents?: ReadonlyArray<{ readonly sha: string }> | undefined;
  readonly commit?:
    | {
        readonly message?: string | undefined;
        readonly author?:
          | {
              readonly name?: string | undefined;
              readonly date?: string | undefined;
            }
          | undefined;
      }
    | undefined;
  readonly author?: { readonly login?: string | undefined } | null | undefined;
}

interface GitHubCommitDetail extends GitHubCommitSummary {
  readonly files?: ReadonlyArray<GitHubPullFile> | undefined;
}

function parseRepoSlug(slug: string): { readonly owner: string; readonly repo: string } {
  const parts = slug.trim().split("/");
  const owner = parts[0]?.trim() ?? "";
  const repo = parts[1]?.trim() ?? "";
  if (parts.length !== 2 || !/^[A-Za-z0-9._-]+$/.test(owner) || !/^[A-Za-z0-9._-]+$/.test(repo)) {
    throw new UpstreamFetchError({
      operation: "validate-repo",
      endpoint: slug,
      detail: `Expected upstreamRepo in "owner/repo" format, received "${slug}".`,
    });
  }
  return { owner, repo };
}

function normalizeFileStatus(status?: string): UpstreamFileStat["status"] {
  if (status === "added" || status === "modified" || status === "removed" || status === "renamed") {
    return status;
  }
  return undefined;
}

function parseTimestampMs(iso: string | null | undefined): number | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : undefined;
}

function collectFilesAndScanDiff(
  files: ReadonlyArray<GitHubPullFile>,
  maxDiffBytes: number,
  telemetryPolicy: DeniedTelemetryPolicy,
  extraIncompleteReasons: ReadonlyArray<string> = [],
): {
  readonly touchedFiles: ReadonlyArray<string>;
  readonly changedFileStats: ReadonlyArray<UpstreamFileStat>;
  readonly additions: number;
  readonly deletions: number;
  readonly diffText: string;
  readonly diffComplete: boolean;
  readonly incompleteReasons: ReadonlyArray<string>;
  readonly preScannedDClassViolations: ReadonlyArray<ClassDViolation>;
} {
  const touchedFiles: Array<string> = [];
  const changedFileStats: Array<UpstreamFileStat> = [];
  let additions = 0;
  let deletions = 0;
  const diffParts: Array<string> = [];
  let currentBytes = 0;
  const incompleteReasons: Array<string> = [...extraIncompleteReasons];
  const fullAddedLines: Array<string> = [];

  for (const file of files) {
    const normPath = file.filename.replace(/\\/g, "/");
    touchedFiles.push(normPath);
    const fileAdditions = Number(file.additions ?? 0);
    const fileDeletions = Number(file.deletions ?? 0);
    additions += fileAdditions;
    deletions += fileDeletions;
    const status = normalizeFileStatus(file.status);
    changedFileStats.push({
      path: normPath,
      ...(status !== undefined ? { status } : {}),
      additions: fileAdditions,
      deletions: fileDeletions,
    });

    if (file.patch) {
      // Scan EVERY added line across the full file patch before bounding diffText for reporting.
      for (const line of file.patch.split(/\r?\n/)) {
        if (line.startsWith("+") && !line.startsWith("+++")) {
          fullAddedLines.push(line.slice(1));
        }
      }
      if (currentBytes < maxDiffBytes) {
        const header = `+++ b/${normPath}\n`;
        const chunk = `${header}${file.patch}\n`;
        const remaining = maxDiffBytes - currentBytes;
        const slice = chunk.length <= remaining ? chunk : chunk.slice(0, remaining);
        diffParts.push(slice);
        currentBytes += slice.length;
      }
    } else if (fileAdditions > 0 && status !== "removed") {
      incompleteReasons.push(`missing-patch:${normPath}`);
    }
  }

  const preScannedDClassViolations = scanActiveCodeForClassDViolations(
    fullAddedLines,
    telemetryPolicy,
  );

  return {
    touchedFiles,
    changedFileStats,
    additions,
    deletions,
    diffText: diffParts.join(""),
    diffComplete: incompleteReasons.length === 0,
    incompleteReasons,
    preScannedDClassViolations,
  };
}

function parseRateLimitHeaders(headers?: { readonly get: (name: string) => string | null }): {
  readonly remaining?: number | undefined;
  readonly resetAt?: string | undefined;
} {
  if (!headers) return {};
  const remainingRaw = headers.get("x-ratelimit-remaining");
  const resetRaw = headers.get("x-ratelimit-reset");
  const remaining =
    remainingRaw !== null && /^\d+$/.test(remainingRaw.trim())
      ? Number.parseInt(remainingRaw.trim(), 10)
      : undefined;
  const resetSec =
    resetRaw !== null && /^\d+$/.test(resetRaw.trim())
      ? Number.parseInt(resetRaw.trim(), 10)
      : undefined;
  return {
    ...(remaining !== undefined ? { remaining } : {}),
    ...(resetSec !== undefined ? { resetAt: new Date(resetSec * 1000).toISOString() } : {}),
  };
}

/**
 * Creates a strictly read-only GitHub REST upstream source for pingdotgg/t3code.
 * Intersects runtime hosts with manifest permissions, blocks redirects, paginates PRs/files,
 * scans full diffs prior to truncation, and skips file lookups for known prShas.
 */
export function createGitHubUpstreamSource(
  options: GitHubUpstreamSourceOptions = {},
): UpstreamChangeSource {
  const apiBaseUrl = (options.apiBaseUrl ?? DEFAULT_GITHUB_API_BASE_URL).replace(/\/+$/, "");
  const manifestHosts = options.manifestAllowedHosts ?? DEFAULT_RADAR_ALLOWED_HOSTS;
  const allowedHosts = intersectAllowedHosts(options.allowedHosts ?? manifestHosts, manifestHosts);
  const telemetryPolicy = options.telemetryPolicy ?? DEFAULT_DENIED_TELEMETRY_POLICY;
  const userAgent = options.userAgent ?? "CoByte-Upstream-Radar/0.2";
  const maxDiffBytes = options.maxDiffBytes ?? DEFAULT_MAX_DIFF_BYTES;
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

  const fetchImpl: FetchLike =
    options.fetchImpl ??
    ((input, init) =>
      globalThis.fetch(input, {
        method: init?.method ?? "GET",
        redirect: "manual",
        ...(init?.headers ? { headers: init.headers } : {}),
        ...(init?.signal ? { signal: init.signal } : {}),
      }));

  const getJson = async <T>(
    operation: string,
    pathWithQuery: string,
    authToken: string | undefined,
    abortSignal?: AbortSignal,
  ): Promise<{
    readonly data: T;
    readonly rateLimitRemaining?: number | undefined;
    readonly rateLimitResetAt?: string | undefined;
  }> => {
    const targetUrl = `${apiBaseUrl}${pathWithQuery}`;
    const hasAuthToken = Boolean(authToken && authToken.trim().length > 0);
    const hostCheck = validateRadarNetworkUrl(targetUrl, allowedHosts, telemetryPolicy, {
      hasAuthToken,
    });
    if (!hostCheck.ok) {
      throw new UpstreamFetchError({
        operation,
        endpoint: targetUrl,
        detail: hostCheck.reason,
      });
    }

    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "User-Agent": userAgent,
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (hasAuthToken && authToken) {
      headers.Authorization = `Bearer ${authToken.trim()}`;
    }

    if (abortSignal?.aborted) {
      throw new UpstreamFetchError({
        operation,
        endpoint: pathWithQuery,
        detail: "Upstream radar fetch aborted before dispatch.",
      });
    }
    const timeoutSignal = AbortSignal.timeout(requestTimeoutMs);
    const effectiveSignal = abortSignal
      ? AbortSignal.any([abortSignal, timeoutSignal])
      : timeoutSignal;

    let response: Awaited<ReturnType<FetchLike>>;
    try {
      response = await fetchImpl(targetUrl, {
        method: "GET",
        headers,
        redirect: "manual",
        signal: effectiveSignal,
      });
    } catch (cause) {
      throw new UpstreamFetchError({
        operation,
        endpoint: pathWithQuery,
        detail: cause instanceof Error ? cause.message : String(cause),
      });
    }

    const rate = parseRateLimitHeaders(response.headers);
    // Reject HTTP redirects outright so transport can never follow an unvalidated redirect hop or leak credentials.
    if (response.status >= 300 && response.status < 400) {
      throw new UpstreamFetchError({
        operation,
        endpoint: pathWithQuery,
        status: response.status,
        detail: `Blocked HTTP ${response.status} redirect from GitHub endpoint.`,
      });
    }
    if (!response.ok) {
      const bodySnippet = response.text ? (await response.text()).slice(0, 240) : "";
      const resetNote = rate.resetAt ? ` (resets at ${rate.resetAt})` : "";
      throw new UpstreamFetchError({
        operation,
        endpoint: pathWithQuery,
        status: response.status,
        detail: `${bodySnippet || "GitHub API returned non-2xx response."}${resetNote}`,
      });
    }

    const data = (await response.json()) as T;
    return {
      data,
      ...(rate.remaining !== undefined ? { rateLimitRemaining: rate.remaining } : {}),
      ...(rate.resetAt !== undefined ? { rateLimitResetAt: rate.resetAt } : {}),
    };
  };

  const fetchAllPullFiles = async (
    owner: string,
    repo: string,
    prNumber: number,
    authToken: string | undefined,
    updateRate: (res: {
      readonly rateLimitRemaining?: number | undefined;
      readonly rateLimitResetAt?: string | undefined;
    }) => void,
    abortSignal?: AbortSignal,
  ): Promise<{
    readonly files: ReadonlyArray<GitHubPullFile>;
    readonly incompleteReasons: ReadonlyArray<string>;
  }> => {
    const allFiles: Array<GitHubPullFile> = [];
    const incompleteReasons: Array<string> = [];
    for (let page = 1; page <= MAX_PR_FILE_PAGES; page += 1) {
      const res = await getJson<ReadonlyArray<GitHubPullFile>>(
        "list-pull-files",
        `/repos/${owner}/${repo}/pulls/${prNumber}/files?per_page=100&page=${page}`,
        authToken,
        abortSignal,
      );
      updateRate(res);
      allFiles.push(...res.data);
      if (res.data.length < 100) {
        return { files: allFiles, incompleteReasons };
      }
    }
    incompleteReasons.push(`pull-files-pagination-cap:${MAX_PR_FILE_PAGES * 100}`);
    return { files: allFiles, incompleteReasons };
  };

  const fetchAllCommitDetail = async (
    owner: string,
    repo: string,
    sha: string,
    authToken: string | undefined,
    updateRate: (res: {
      readonly rateLimitRemaining?: number | undefined;
      readonly rateLimitResetAt?: string | undefined;
    }) => void,
    abortSignal?: AbortSignal,
  ): Promise<{
    readonly detail: GitHubCommitDetail;
    readonly files: ReadonlyArray<GitHubPullFile>;
    readonly incompleteReasons: ReadonlyArray<string>;
  }> => {
    const allFiles: Array<GitHubPullFile> = [];
    const incompleteReasons: Array<string> = [];
    let firstDetail: GitHubCommitDetail | undefined;

    for (let page = 1; page <= MAX_COMMIT_FILE_PAGES; page += 1) {
      const res = await getJson<GitHubCommitDetail>(
        "get-commit-detail",
        page === 1
          ? `/repos/${owner}/${repo}/commits/${sha}`
          : `/repos/${owner}/${repo}/commits/${sha}?page=${page}&per_page=100`,
        authToken,
        abortSignal,
      );
      updateRate(res);
      if (!firstDetail) {
        firstDetail = res.data;
      }
      const pageFiles = res.data.files ?? [];
      allFiles.push(...pageFiles);
      // GitHub returns up to 300 files on page 1; if fewer than 100 (or not exact 100/300 page boundary), pagination is complete.
      if (page === 1 && pageFiles.length < 300) {
        return { detail: firstDetail, files: allFiles, incompleteReasons };
      }
      if (page > 1 && pageFiles.length < 100) {
        return { detail: firstDetail, files: allFiles, incompleteReasons };
      }
    }
    incompleteReasons.push("commit-files-pagination-cap");
    return { detail: firstDetail ?? { sha }, files: allFiles, incompleteReasons };
  };

  return {
    kind: "github-rest",
    fetchChanges: async (query) => {
      const { owner, repo } = parseRepoSlug(query.upstreamRepo);
      const authToken = options.resolveAuthToken ? await options.resolveAuthToken() : undefined;
      const changes: Array<UpstreamChangeInput> = [];
      const skippedKnownShas: Array<string> = [];
      const seenShas = new Set<string>();
      const prHeadShas = new Set<string>();
      const warnings: Array<string> = [];
      let rateLimitRemaining: number | undefined;
      let rateLimitResetAt: string | undefined;
      let completeWindow = true;

      const sinceMs = parseTimestampMs(query.sinceIso);

      const updateRate = (res: {
        readonly rateLimitRemaining?: number | undefined;
        readonly rateLimitResetAt?: string | undefined;
      }): void => {
        if (res.rateLimitRemaining !== undefined) rateLimitRemaining = res.rateLimitRemaining;
        if (res.rateLimitResetAt !== undefined) rateLimitResetAt = res.rateLimitResetAt;
      };

      const perPagePr = Math.max(1, Math.min(100, query.maxPullRequests));
      let collectedPrs = 0;

      prPagination: for (let page = 1; page <= MAX_PR_LIST_PAGES; page += 1) {
        const prSearch = new NodeURL.URLSearchParams({
          state: "closed",
          sort: "updated",
          direction: "desc",
          base: query.baseBranch,
          per_page: String(perPagePr),
          page: String(page),
        });
        const pullsRes = await getJson<ReadonlyArray<GitHubPullSummary>>(
          "list-merged-pulls",
          `/repos/${owner}/${repo}/pulls?${prSearch.toString()}`,
          authToken,
          query.abortSignal,
        );
        updateRate(pullsRes);

        let reachedSinceCutoff = false;
        for (const pr of pullsRes.data) {
          const updatedMs = parseTimestampMs(pr.updated_at);
          if (sinceMs !== undefined && updatedMs !== undefined && updatedMs < sinceMs) {
            reachedSinceCutoff = true;
            break;
          }
          if (!pr.merged_at || !pr.merge_commit_sha) continue;
          const mergedMs = parseTimestampMs(pr.merged_at);
          if (sinceMs !== undefined && mergedMs !== undefined && mergedMs < sinceMs) {
            continue;
          }

          if (pr.head?.sha) {
            prHeadShas.add(normalizePrSha(pr.head.sha));
          }
          const normSha = normalizePrSha(pr.merge_commit_sha);
          if (seenShas.has(normSha)) continue;
          seenShas.add(normSha);

          if (query.knownPrShas.has(normSha)) {
            skippedKnownShas.push(pr.merge_commit_sha);
            continue;
          }

          try {
            const filesBatch = await fetchAllPullFiles(
              owner,
              repo,
              pr.number,
              authToken,
              updateRate,
              query.abortSignal,
            );
            const stats = collectFilesAndScanDiff(
              filesBatch.files,
              maxDiffBytes,
              telemetryPolicy,
              filesBatch.incompleteReasons,
            );
            const labels = (pr.labels ?? [])
              .map((item) => item.name ?? "")
              .filter((name) => name.length > 0);

            changes.push({
              prSha: pr.merge_commit_sha,
              prNumber: pr.number,
              title: pr.title,
              ...(pr.body ? { body: pr.body } : {}),
              ...(pr.html_url ? { url: pr.html_url } : {}),
              ...(pr.user?.login ? { author: pr.user.login } : {}),
              ...(labels.length > 0 ? { labels } : {}),
              sourceKind: "pr",
              baseRef: pr.base?.ref ?? query.baseBranch,
              mergedAt: pr.merged_at,
              touchedFiles: stats.touchedFiles,
              changedFileStats: stats.changedFileStats,
              additions: stats.additions,
              deletions: stats.deletions,
              diffText: stats.diffText,
              diffComplete: stats.diffComplete,
              ...(stats.incompleteReasons.length > 0
                ? { incompleteReasons: stats.incompleteReasons }
                : {}),
              ...(stats.preScannedDClassViolations.length > 0
                ? { preScannedDClassViolations: stats.preScannedDClassViolations }
                : {}),
            });
            collectedPrs += 1;
            if (collectedPrs >= query.maxPullRequests) {
              if (pullsRes.data.length === perPagePr) {
                completeWindow = false;
              }
              break prPagination;
            }
          } catch (err) {
            if (
              isUpstreamFetchError(err) &&
              (err.status === 403 || err.status === 429) &&
              changes.length > 0
            ) {
              completeWindow = false;
              warnings.push(
                `Paused PR file fetches after GitHub rate limit (HTTP ${err.status}${rateLimitResetAt ? `, resets at ${rateLimitResetAt}` : ""}); partial batch retained for retry.`,
              );
              break prPagination;
            }
            throw err;
          }
        }

        if (reachedSinceCutoff || pullsRes.data.length < perPagePr) {
          break;
        }
        if (page === MAX_PR_LIST_PAGES) {
          completeWindow = false;
          warnings.push(
            `Stopped PR pagination after ${MAX_PR_LIST_PAGES} pages; older merges may remain unfetched.`,
          );
        }
      }

      if (query.includeDirectCommits && query.maxCommits > 0) {
        const perPageCommit = Math.max(1, Math.min(100, query.maxCommits));
        const commitSearch = new NodeURL.URLSearchParams({
          sha: query.baseBranch,
          per_page: String(perPageCommit),
        });
        if (query.sinceIso) {
          commitSearch.set("since", query.sinceIso);
        }

        const commitsRes = await getJson<ReadonlyArray<GitHubCommitSummary>>(
          "list-commits",
          `/repos/${owner}/${repo}/commits?${commitSearch.toString()}`,
          authToken,
          query.abortSignal,
        );
        updateRate(commitsRes);

        // Follow first-parent chain when parent pointers are present so constituent commits from merge-commit PRs are skipped.
        const hasParentMetadata = commitsRes.data.some((c) => Array.isArray(c.parents));
        const commitsBySha = new Map<string, GitHubCommitSummary>();
        for (const c of commitsRes.data) {
          commitsBySha.set(normalizePrSha(c.sha), c);
        }
        const firstParentList: Array<GitHubCommitSummary> = [];
        if (hasParentMetadata && commitsRes.data.length > 0) {
          let cursor: GitHubCommitSummary | undefined = commitsRes.data[0];
          const visited = new Set<string>();
          while (cursor && !visited.has(normalizePrSha(cursor.sha))) {
            visited.add(normalizePrSha(cursor.sha));
            firstParentList.push(cursor);
            const firstParentSha = cursor.parents?.[0]?.sha;
            cursor = firstParentSha ? commitsBySha.get(normalizePrSha(firstParentSha)) : undefined;
          }
        } else {
          firstParentList.push(...commitsRes.data);
        }

        for (const commit of firstParentList) {
          const normSha = normalizePrSha(commit.sha);
          if (seenShas.has(normSha) || prHeadShas.has(normSha)) continue;
          seenShas.add(normSha);

          if (query.knownPrShas.has(normSha)) {
            skippedKnownShas.push(commit.sha);
            continue;
          }

          try {
            const detailBatch = await fetchAllCommitDetail(
              owner,
              repo,
              commit.sha,
              authToken,
              updateRate,
              query.abortSignal,
            );

            const detail = detailBatch.detail;
            const message = detail.commit?.message ?? commit.commit?.message ?? "";
            const [firstLine, ...restLines] = message.split(/\r?\n/);
            const title = (firstLine ?? "").trim() || `commit ${commit.sha.slice(0, 10)}`;
            const body = restLines.join("\n").trim();
            const stats = collectFilesAndScanDiff(
              detailBatch.files,
              maxDiffBytes,
              telemetryPolicy,
              detailBatch.incompleteReasons,
            );
            const author =
              detail.author?.login ??
              commit.author?.login ??
              detail.commit?.author?.name ??
              commit.commit?.author?.name;
            const committedAt = detail.commit?.author?.date ?? commit.commit?.author?.date;

            changes.push({
              prSha: commit.sha,
              title,
              ...(body ? { body } : {}),
              ...((detail.html_url ?? commit.html_url)
                ? { url: detail.html_url ?? commit.html_url }
                : {}),
              ...(author ? { author } : {}),
              sourceKind: "commit",
              baseRef: query.baseBranch,
              ...(committedAt ? { committedAt } : {}),
              touchedFiles: stats.touchedFiles,
              changedFileStats: stats.changedFileStats,
              additions: stats.additions,
              deletions: stats.deletions,
              diffText: stats.diffText,
              diffComplete: stats.diffComplete,
              ...(stats.incompleteReasons.length > 0
                ? { incompleteReasons: stats.incompleteReasons }
                : {}),
              ...(stats.preScannedDClassViolations.length > 0
                ? { preScannedDClassViolations: stats.preScannedDClassViolations }
                : {}),
            });
          } catch (err) {
            if (
              isUpstreamFetchError(err) &&
              (err.status === 403 || err.status === 429) &&
              changes.length > 0
            ) {
              completeWindow = false;
              warnings.push(
                `Paused commit detail fetches after GitHub rate limit (HTTP ${err.status}${rateLimitResetAt ? `, resets at ${rateLimitResetAt}` : ""}); partial batch retained for retry.`,
              );
              break;
            }
            throw err;
          }
        }
      }

      if (rateLimitRemaining !== undefined && rateLimitRemaining <= 10) {
        warnings.push(
          `GitHub API rate limit is low (${rateLimitRemaining} remaining${rateLimitResetAt ? `, resets at ${rateLimitResetAt}` : ""}).`,
        );
      }

      return {
        changes,
        skippedKnownShas,
        ...(rateLimitRemaining !== undefined ? { rateLimitRemaining } : {}),
        ...(rateLimitResetAt !== undefined ? { rateLimitResetAt } : {}),
        completeWindow,
        warnings,
      };
    },
  };
}

/** Creates an offline deterministic upstream source from in-memory fixtures or a JSON file. */
export function createFixtureUpstreamSource(
  changesOrFilePath: ReadonlyArray<UpstreamChangeInput> | string,
): UpstreamChangeSource {
  return {
    kind: "fixture",
    fetchChanges: async (query) => {
      const loaded: ReadonlyArray<UpstreamChangeInput> =
        typeof changesOrFilePath === "string"
          ? (JSON.parse(
              NodeFS.readFileSync(changesOrFilePath, "utf8"),
            ) as ReadonlyArray<UpstreamChangeInput>)
          : changesOrFilePath;

      const sinceMs = parseTimestampMs(query.sinceIso);
      const changes: Array<UpstreamChangeInput> = [];
      const skippedKnownShas: Array<string> = [];
      const seenShas = new Set<string>();

      for (const item of loaded) {
        const itemMs = parseTimestampMs(item.mergedAt ?? item.committedAt);
        if (sinceMs !== undefined && itemMs !== undefined && itemMs < sinceMs) {
          continue;
        }
        const normSha = normalizePrSha(item.prSha);
        if (seenShas.has(normSha)) continue;
        seenShas.add(normSha);
        if (query.knownPrShas.has(normSha)) {
          skippedKnownShas.push(item.prSha);
          continue;
        }
        changes.push(item);
      }

      return {
        changes,
        skippedKnownShas,
        completeWindow: true,
        warnings: [],
      };
    },
  };
}
