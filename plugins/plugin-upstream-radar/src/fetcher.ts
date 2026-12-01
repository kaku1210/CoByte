// @effect-diagnostics nodeBuiltinImport:off -- Reads offline fixture files and constructs GitHub API URLs via Node builtins.
// @effect-diagnostics globalFetch:off -- Uses global fetch as the default HTTP transport when no mock transport is injected.
// @effect-diagnostics globalDate:off -- Converts GitHub rate-limit epoch seconds into ISO strings.
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";

import * as Schema from "effect/Schema";

import {
  DEFAULT_DENIED_TELEMETRY_POLICY,
  validateRadarNetworkUrl,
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

export type FetchLike = (
  input: string,
  init?: {
    readonly method?: string | undefined;
    readonly headers?: Readonly<Record<string, string>> | undefined;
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
}

export interface UpstreamFetchResult {
  readonly changes: ReadonlyArray<UpstreamChangeInput>;
  readonly skippedKnownShas: ReadonlyArray<string>;
  readonly rateLimitRemaining?: number | undefined;
  readonly rateLimitResetAt?: string | undefined;
  readonly warnings: ReadonlyArray<string>;
}

export interface UpstreamChangeSource {
  readonly kind: "github-rest" | "fixture";
  readonly fetchChanges: (query: UpstreamFetchQuery) => Promise<UpstreamFetchResult>;
}

export interface GitHubUpstreamSourceOptions {
  readonly apiBaseUrl?: string | undefined;
  readonly allowedHosts?: ReadonlyArray<string> | undefined;
  readonly telemetryPolicy?: DeniedTelemetryPolicy | undefined;
  readonly fetchImpl?: FetchLike | undefined;
  /** Transient token resolver (e.g. SecretResolver or CLI env). Never stored in config or logs. */
  readonly resolveAuthToken?: (() => Promise<string | undefined> | string | undefined) | undefined;
  readonly userAgent?: string | undefined;
  readonly maxDiffBytes?: number | undefined;
}

interface GitHubPullSummary {
  readonly number: number;
  readonly title: string;
  readonly body?: string | null | undefined;
  readonly html_url?: string | undefined;
  readonly merged_at?: string | null | undefined;
  readonly merge_commit_sha?: string | null | undefined;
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

function collectFilesAndBoundedDiff(
  files: ReadonlyArray<GitHubPullFile>,
  maxDiffBytes: number,
): {
  readonly touchedFiles: ReadonlyArray<string>;
  readonly changedFileStats: ReadonlyArray<UpstreamFileStat>;
  readonly additions: number;
  readonly deletions: number;
  readonly diffText: string;
} {
  const touchedFiles: Array<string> = [];
  const changedFileStats: Array<UpstreamFileStat> = [];
  let additions = 0;
  let deletions = 0;
  const diffParts: Array<string> = [];
  let currentBytes = 0;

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

    if (file.patch && currentBytes < maxDiffBytes) {
      const header = `+++ b/${normPath}\n`;
      const chunk = `${header}${file.patch}\n`;
      const remaining = maxDiffBytes - currentBytes;
      const slice = chunk.length <= remaining ? chunk : chunk.slice(0, remaining);
      diffParts.push(slice);
      currentBytes += slice.length;
    }
  }

  return {
    touchedFiles,
    changedFileStats,
    additions,
    deletions,
    diffText: diffParts.join(""),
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
 * Enforces declared networkHosts / EgressGuard deny rules and skips file lookups for known prShas.
 */
export function createGitHubUpstreamSource(
  options: GitHubUpstreamSourceOptions = {},
): UpstreamChangeSource {
  const apiBaseUrl = (options.apiBaseUrl ?? DEFAULT_GITHUB_API_BASE_URL).replace(/\/+$/, "");
  const allowedHosts = options.allowedHosts ?? DEFAULT_RADAR_ALLOWED_HOSTS;
  const telemetryPolicy = options.telemetryPolicy ?? DEFAULT_DENIED_TELEMETRY_POLICY;
  const userAgent = options.userAgent ?? "CoByte-Upstream-Radar/0.2";
  const maxDiffBytes = options.maxDiffBytes ?? DEFAULT_MAX_DIFF_BYTES;

  const fetchImpl: FetchLike =
    options.fetchImpl ??
    ((input, init) =>
      globalThis.fetch(input, {
        method: init?.method ?? "GET",
        ...(init?.headers ? { headers: init.headers } : {}),
      }));

  const getJson = async <T>(
    operation: string,
    pathWithQuery: string,
    authToken: string | undefined,
  ): Promise<{
    readonly data: T;
    readonly rateLimitRemaining?: number | undefined;
    readonly rateLimitResetAt?: string | undefined;
  }> => {
    const targetUrl = `${apiBaseUrl}${pathWithQuery}`;
    const hostCheck = validateRadarNetworkUrl(targetUrl, allowedHosts, telemetryPolicy);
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
    if (authToken && authToken.trim().length > 0) {
      headers.Authorization = `Bearer ${authToken.trim()}`;
    }

    const response = await fetchImpl(targetUrl, { method: "GET", headers });
    const rate = parseRateLimitHeaders(response.headers);
    if (!response.ok) {
      const bodySnippet = response.text ? (await response.text()).slice(0, 240) : "";
      throw new UpstreamFetchError({
        operation,
        endpoint: pathWithQuery,
        status: response.status,
        detail: bodySnippet || "GitHub API returned non-2xx response.",
      });
    }

    const data = (await response.json()) as T;
    return {
      data,
      ...(rate.remaining !== undefined ? { rateLimitRemaining: rate.remaining } : {}),
      ...(rate.resetAt !== undefined ? { rateLimitResetAt: rate.resetAt } : {}),
    };
  };

  return {
    kind: "github-rest",
    fetchChanges: async (query) => {
      const { owner, repo } = parseRepoSlug(query.upstreamRepo);
      const authToken = options.resolveAuthToken ? await options.resolveAuthToken() : undefined;
      const changes: Array<UpstreamChangeInput> = [];
      const skippedKnownShas: Array<string> = [];
      const seenShas = new Set<string>();
      const warnings: Array<string> = [];
      let rateLimitRemaining: number | undefined;
      let rateLimitResetAt: string | undefined;

      const updateRate = (res: {
        readonly rateLimitRemaining?: number | undefined;
        readonly rateLimitResetAt?: string | undefined;
      }): void => {
        if (res.rateLimitRemaining !== undefined) rateLimitRemaining = res.rateLimitRemaining;
        if (res.rateLimitResetAt !== undefined) rateLimitResetAt = res.rateLimitResetAt;
      };

      const perPagePr = Math.max(1, Math.min(100, query.maxPullRequests));
      const prSearch = new NodeURL.URLSearchParams({
        state: "closed",
        sort: "updated",
        direction: "desc",
        base: query.baseBranch,
        per_page: String(perPagePr),
      });
      const pullsRes = await getJson<ReadonlyArray<GitHubPullSummary>>(
        "list-merged-pulls",
        `/repos/${owner}/${repo}/pulls?${prSearch.toString()}`,
        authToken,
      );
      updateRate(pullsRes);

      for (const pr of pullsRes.data) {
        if (!pr.merged_at || !pr.merge_commit_sha) continue;
        if (query.sinceIso && pr.merged_at < query.sinceIso) continue;

        const normSha = normalizePrSha(pr.merge_commit_sha);
        if (seenShas.has(normSha)) continue;
        seenShas.add(normSha);

        if (query.knownPrShas.has(normSha)) {
          skippedKnownShas.push(pr.merge_commit_sha);
          continue;
        }

        const filesRes = await getJson<ReadonlyArray<GitHubPullFile>>(
          "list-pull-files",
          `/repos/${owner}/${repo}/pulls/${pr.number}/files?per_page=100`,
          authToken,
        );
        updateRate(filesRes);

        const stats = collectFilesAndBoundedDiff(filesRes.data, maxDiffBytes);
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
        });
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
        );
        updateRate(commitsRes);

        for (const commit of commitsRes.data) {
          const normSha = normalizePrSha(commit.sha);
          if (seenShas.has(normSha)) continue;
          seenShas.add(normSha);

          if (query.knownPrShas.has(normSha)) {
            skippedKnownShas.push(commit.sha);
            continue;
          }

          const detailRes = await getJson<GitHubCommitDetail>(
            "get-commit-detail",
            `/repos/${owner}/${repo}/commits/${commit.sha}`,
            authToken,
          );
          updateRate(detailRes);

          const detail = detailRes.data;
          const message = detail.commit?.message ?? commit.commit?.message ?? "";
          const [firstLine, ...restLines] = message.split(/\r?\n/);
          const title = (firstLine ?? "").trim() || `commit ${commit.sha.slice(0, 10)}`;
          const body = restLines.join("\n").trim();
          const stats = collectFilesAndBoundedDiff(detail.files ?? [], maxDiffBytes);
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
          });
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

      const changes: Array<UpstreamChangeInput> = [];
      const skippedKnownShas: Array<string> = [];
      const seenShas = new Set<string>();

      for (const item of loaded) {
        const timestamp = item.mergedAt ?? item.committedAt;
        if (query.sinceIso && timestamp && timestamp < query.sinceIso) {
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
        warnings: [],
      };
    },
  };
}
