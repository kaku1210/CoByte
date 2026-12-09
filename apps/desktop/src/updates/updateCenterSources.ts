import {
  isReleaseBuild,
  type DesktopBuildInfo,
  type DesktopLocalPackageInfo,
  type DesktopUpdateCommit,
  type DesktopUpdateSource,
} from "@cobyte/contracts";
import { compareSemverVersions, parseSemver } from "@cobyte/shared/semver";

export function updateSource(current: string | null): DesktopUpdateSource {
  return {
    status: "idle",
    current,
    latest: null,
    message: null,
    url: null,
    checkedAt: null,
    majorUpdate: false,
  };
}

export function supportsLocalUpdate(build: DesktopBuildInfo, packaged: boolean): boolean {
  return packaged && build.platform === "win32" && !isReleaseBuild(build);
}

export function compareUpstream(build: DesktopBuildInfo, version: string): DesktopUpdateSource {
  const source = updateSource(build.upstreamVersion);
  const current = build.upstreamVersion && parseSemver(build.upstreamVersion);
  const latest = parseSemver(version);
  if (!current || !latest)
    return {
      ...source,
      status: "unsupported",
      message: "Cannot compare upstream version: build info or published version is invalid.",
    };
  const comparison = compareSemverVersions(version, build.upstreamVersion!);
  return {
    ...source,
    latest: version,
    status: comparison > 0 ? "available" : comparison < 0 ? "ahead" : "current",
    majorUpdate: latest.major > current.major,
  };
}

/** The published release against the installed package; both carry the full version. */
export function compareRelease(build: DesktopBuildInfo, version: string): DesktopUpdateSource {
  const source = updateSource(build.artifactVersion);
  const current = parseSemver(build.artifactVersion);
  const latest = parseSemver(version);
  if (!current || !latest)
    return {
      ...source,
      latest: version,
      status: "unsupported",
      message: "Cannot compare release version: installed or published version is invalid.",
    };
  const comparison = compareSemverVersions(version, build.artifactVersion);
  return {
    ...source,
    latest: version,
    status: comparison > 0 ? "available" : comparison < 0 ? "ahead" : "current",
    majorUpdate: latest.major > current.major,
  };
}

const LOCAL_BUILD_VERSION =
  /^(\d+\.\d+\.\d+)-(plus\.\d{8}\.\d+|preview\.(?:\d{8}\.\d+|\d+)|beta\.(?:\d{8}\.\d+|\d+(?:\.\d+)?)|internal\.(?:\d{8}\.\d+|\d+(?:\.\d+)?))$/;

type LocalBuildTrack = "plus" | "preview" | "beta" | "internal";

function parseLocalBuildVersion(version: string): {
  readonly core: string;
  readonly track: LocalBuildTrack;
} | null {
  const match = LOCAL_BUILD_VERSION.exec(version);
  if (!match?.[1] || !match[2]) return null;
  const suffix = match[2];
  const track: LocalBuildTrack = suffix.startsWith("plus.")
    ? "plus"
    : suffix.startsWith("preview.")
      ? "preview"
      : suffix.startsWith("beta.")
        ? "beta"
        : "internal";
  return {
    core: match[1],
    track,
  };
}

function isCrossTrackSameCore(installedVersion: string, localVersion: string): boolean {
  const installed = parseLocalBuildVersion(installedVersion);
  const local = parseLocalBuildVersion(localVersion);
  return (
    installed !== null &&
    local !== null &&
    installed.core === local.core &&
    installed.track !== local.track
  );
}

/** A package must carry the same immutable source identity; a SHA difference alone is not a release. */
export function compareLocalPackage(
  build: DesktopBuildInfo,
  local: DesktopLocalPackageInfo,
): DesktopUpdateSource {
  const source = { ...updateSource(build.artifactVersion), latest: local.version };
  const target = local.buildInfo;
  if (
    target.repository !== build.repository ||
    target.platform !== build.platform ||
    target.arch !== build.arch
  ) {
    return {
      ...source,
      status: "unsupported",
      message: "Local installer repository, platform, or architecture does not match this client.",
    };
  }
  const installedVersion = parseLocalBuildVersion(build.artifactVersion);
  const localVersion = parseLocalBuildVersion(local.version);
  if (!installedVersion || !localVersion || target.artifactVersion !== local.version) {
    return {
      ...source,
      status: "unsupported",
      message: "Local installer is missing valid build version metadata. Please rebuild.",
    };
  }
  // Semver sorts `-plus.*` lexicographically before `-preview.*` on the same core version,
  // so cross-track transitions compare source identity and build timestamps instead.
  if (
    installedVersion.core === localVersion.core &&
    installedVersion.track !== localVersion.track
  ) {
    if (target.sourceRevision !== null && target.sourceRevision === build.sourceRevision) {
      if (target.sourceDirty === build.sourceDirty) {
        return { ...source, status: "current", message: null };
      }
      return {
        ...source,
        status: target.sourceDirty && !build.sourceDirty ? "available" : "ahead",
        message: null,
      };
    }
    if (
      target.sourceRevision !== build.sourceRevision &&
      target.builtAt !== null &&
      build.builtAt !== null
    ) {
      const localBuiltAt = Date.parse(target.builtAt);
      const installedBuiltAt = Date.parse(build.builtAt);
      if (Number.isFinite(localBuiltAt) && Number.isFinite(installedBuiltAt)) {
        if (localBuiltAt > installedBuiltAt) {
          return { ...source, status: "available", message: null };
        }
        if (localBuiltAt < installedBuiltAt) {
          return { ...source, status: "ahead", message: null };
        }
      }
    }
  }
  const comparison = compareSemverVersions(local.version, build.artifactVersion);
  return {
    ...source,
    status: comparison > 0 ? "available" : comparison < 0 ? "ahead" : "current",
    message:
      comparison === 0 && target.sourceRevision !== build.sourceRevision
        ? "Same version number with a different commit; increment the build sequence."
        : null,
  };
}

/** Source checkout state; a count is null when that revision is not in the checkout's history. */
export interface LocalSourceState {
  readonly dirty: boolean;
  readonly commitsSinceInstalled: number | null;
  readonly commitsSincePackage: number | null;
}

const PACKAGE_COMMAND = "vp run dist:desktop:win";

const changeSummary = (commits: number, dirty: boolean) =>
  [
    commits > 0 ? `${commits} new ${commits === 1 ? "commit" : "commits"}` : null,
    dirty ? "uncommitted changes" : null,
  ]
    .filter(Boolean)
    .join(" and ");

/**
 * Combines the checkout's prepared installer with its Git state. Uncommitted changes count only
 * when the build being compared was clean, since a dirty build may already contain them.
 */
export function compareLocalSource(
  build: DesktopBuildInfo,
  local: DesktopLocalPackageInfo | null,
  source: LocalSourceState,
): DesktopUpdateSource {
  let packaged = local ? compareLocalPackage(build, local) : null;
  if (
    local &&
    packaged &&
    packaged.status !== "unsupported" &&
    isCrossTrackSameCore(build.artifactVersion, local.version) &&
    source.commitsSinceInstalled !== null &&
    source.commitsSincePackage !== null
  ) {
    const target = local.buildInfo;
    if (
      target.sourceRevision !== null &&
      target.sourceRevision === build.sourceRevision &&
      target.sourceDirty === build.sourceDirty
    ) {
      packaged = { ...packaged, status: "current", message: null };
    } else if (
      source.commitsSinceInstalled > source.commitsSincePackage ||
      (source.commitsSinceInstalled === source.commitsSincePackage &&
        target.sourceDirty &&
        !build.sourceDirty)
    ) {
      packaged = { ...packaged, status: "available", message: null };
    } else if (
      source.commitsSinceInstalled < source.commitsSincePackage ||
      (source.commitsSinceInstalled === source.commitsSincePackage &&
        !target.sourceDirty &&
        build.sourceDirty)
    ) {
      packaged = { ...packaged, status: "ahead", message: null };
    }
  }
  if (packaged?.status === "available") {
    const commits = source.commitsSincePackage ?? 0;
    const dirty = source.dirty && !local!.buildInfo.sourceDirty;
    return commits > 0 || dirty
      ? {
          ...packaged,
          message: `Source has ${changeSummary(commits, dirty)} since the package was built. Install this package now or run ${PACKAGE_COMMAND} to rebuild.`,
        }
      : packaged;
  }
  if (packaged?.status === "unsupported") return packaged;
  const base = packaged ?? updateSource(build.artifactVersion);
  if (source.commitsSinceInstalled === null)
    return {
      ...base,
      status: "unsupported",
      message:
        "Installed commit was not found in this source repository. Verify you selected the matching checkout.",
    };
  const dirty = source.dirty && !build.sourceDirty;
  if (source.commitsSinceInstalled > 0 || dirty)
    return {
      ...base,
      status: "needs-build",
      message: `Source is ahead of the installed build by ${changeSummary(source.commitsSinceInstalled, dirty)}. Run ${PACKAGE_COMMAND} to build an update.`,
    };
  return { ...base, status: packaged?.status ?? "current" };
}

const MAX_UPDATE_COMMITS = 12;

/** Places the build's revision in the branch's recent commits, which the feed lists newest first. */
export function compareBranchCommits(
  build: DesktopBuildInfo,
  commits: readonly DesktopUpdateCommit[],
): DesktopUpdateSource {
  const source = updateSource(build.sourceRevision);
  const latest = commits[0];
  if (!latest)
    return {
      ...source,
      status: "error",
      message: "Could not read commits from the remote branch.",
    };
  const behind = commits.findIndex((commit) => commit.sha === build.sourceRevision);
  if (behind === 0)
    return { ...source, status: "current", latest: latest.sha, commits: [latest], commitCount: 1 };
  if (behind > 0)
    return {
      ...source,
      status: "available",
      latest: latest.sha,
      commits: commits.slice(0, Math.min(behind, MAX_UPDATE_COMMITS)),
      commitCount: behind,
      message: `Remote branch is ahead by ${behind} ${behind === 1 ? "commit" : "commits"}.`,
    };
  return {
    ...source,
    status: "unsupported",
    latest: latest.sha,
    message: `Installed commit was not found in the last ${commits.length} remote commits: remote may be further ahead or this build contains unpushed commits.`,
  };
}

/** Reads `version` from an electron-builder `latest.yml`. */
export function releaseManifestVersion(manifest: string): string | null {
  return /^version:\s*['"]?([^'"\s]+)['"]?\s*$/m.exec(manifest)?.[1] ?? null;
}

const XML_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

function decodeXmlEntities(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/gi, (entity, name: string) => {
    if (name.startsWith("#")) {
      const code =
        name[1] === "x" || name[1] === "X"
          ? Number.parseInt(name.slice(2), 16)
          : Number(name.slice(1));
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : entity;
    }
    return XML_ENTITIES[name.toLowerCase()] ?? entity;
  });
}

interface AtomEntry {
  readonly id: string;
  readonly link: string;
  readonly title: string;
  /** The entry's HTML, with the feed's own XML escaping removed. */
  readonly content: string;
  readonly updated: string | null;
}

const elementText = (body: string, name: string) =>
  new RegExp(String.raw`<${name}\b[^>]*>([\s\S]*?)</${name}>`).exec(body)?.[1] ?? "";

function atomEntries(feed: string): AtomEntry[] {
  return [...feed.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map(([, body = ""]) => ({
    id: decodeXmlEntities(elementText(body, "id")).trim(),
    link: decodeXmlEntities(/<link\b[^>]*\bhref="([^"]*)"/.exec(body)?.[1] ?? ""),
    title: decodeXmlEntities(elementText(body, "title")).trim(),
    content: decodeXmlEntities(elementText(body, "content")).trim(),
    updated: elementText(body, "updated").trim() || null,
  }));
}

/** The `releases.atom` entry for a tag, whose content is the rendered release notes. */
export function releaseFeedEntry(
  feed: string,
  tag: string,
): { readonly notesHtml: string; readonly updated: string | null } | null {
  const entry = atomEntries(feed).find((candidate) =>
    candidate.link.endsWith(`/releases/tag/${tag}`),
  );
  return entry ? { notesHtml: entry.content, updated: entry.updated } : null;
}

/** Commits from a `commits/<branch>.atom` feed, newest first, with their full messages. */
export function branchFeedCommits(feed: string): DesktopUpdateCommit[] {
  return atomEntries(feed).flatMap((entry) => {
    const sha = /Commit\/([0-9a-f]{40})$/i.exec(entry.id)?.[1];
    if (!sha) return [];
    // The message is HTML-escaped inside a <pre>, so it needs a second decode.
    const message = decodeXmlEntities(entry.content.replace(/^<pre\b[^>]*>|<\/pre>$/g, "")).trim();
    return [{ sha, message: message || entry.title, url: entry.link }];
  });
}
