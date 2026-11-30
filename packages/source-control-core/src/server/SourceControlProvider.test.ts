import { assert, it } from "@effect/vitest";

import {
  repositoryPathFromRemoteUrl,
  transportSafeSourceControlErrorValue,
} from "./SourceControlProvider.ts";

it("removes URL credentials, query parameters, and fragments from error transport values", () => {
  assert.strictEqual(
    transportSafeSourceControlErrorValue(
      "https://user:secret@example.test/org/repo/pull/42?token=secret#discussion",
    ),
    "https://example.test/org/repo/pull/42",
  );
});

it.each([
  ["git@github.com:CoByteTools/cobyte.git", "CoByteTools/cobyte"],
  ["github.com:CoByteTools/cobyte.git", "CoByteTools/cobyte"],
  ["gitlab.com:CoByteTools/platform/cobyte", "CoByteTools/platform/cobyte"],
  ["https://github.com/CoByteTools/cobyte.git", "CoByteTools/cobyte"],
  ["https://github.com/CoByteTools/cobyte.git?view=compact", "CoByteTools/cobyte"],
  ["https://github.com/CoByteTools/cobyte.git#section", "CoByteTools/cobyte"],
  ["C:/repos/cobyte", null],
])("reads the repository path of %s", (remoteUrl, expected) => {
  assert.strictEqual(repositoryPathFromRemoteUrl(remoteUrl), expected);
});
