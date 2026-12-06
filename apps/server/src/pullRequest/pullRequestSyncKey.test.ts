import { ProjectId, SourceControlProviderKind } from "@cobyte/contracts";
import { describe, expect, it } from "vite-plus/test";

import { pullRequestSyncKey } from "./pullRequestSyncKey.ts";

describe("pullRequestSyncKey", () => {
  const reference = { projectId: ProjectId.make("project"), repository: "acme/web", number: 7 };

  it("derives the host from a matching checkout identity when the reference omits host", () => {
    const identity = {
      canonicalKey: "gitlab.example.test/acme/team/web",
      provider: SourceControlProviderKind.make("gitlab"),
      name: "web",
      displayName: "acme/team/web",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://gitlab.example.test/acme/team/web.git",
      },
    };
    expect(
      pullRequestSyncKey(
        { projectId: ProjectId.make("project"), repository: "Acme/Team/Web", number: 7 },
        identity,
      ),
    ).toEqual({
      host: "gitlab.example.test",
      repository: "acme/team/web",
      number: 7,
    });
  });

  it("normalizes explicit hosts without requiring a checkout and returns null without a host", () => {
    expect(
      pullRequestSyncKey({ ...reference, host: "GitHub.com", repository: "Acme/Web" }),
    ).toEqual({ host: "github.com", repository: "acme/web", number: 7 });
    expect(
      pullRequestSyncKey({
        ...reference,
        host: "GitLab.Example.Test",
        repository: "Acme/Team/Web",
      }),
    ).toEqual({ host: "gitlab.example.test", repository: "acme/team/web", number: 7 });
    expect(pullRequestSyncKey(reference)).toBeNull();
  });
});
