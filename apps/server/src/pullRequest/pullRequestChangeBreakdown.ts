import type { PullRequestChangeBreakdown } from "@cobyte/contracts";
import { summarizeChangedFiles } from "@cobyte/shared/changedFileKind";
import type { ProviderFileStats } from "@cobyte/source-control-core/server/PullRequestProvider";

export function toChangeBreakdown(stats: ProviderFileStats): PullRequestChangeBreakdown {
  if (stats.truncated) return null;
  return summarizeChangedFiles(stats.files);
}
