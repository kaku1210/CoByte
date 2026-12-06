import { createRef } from "react";
import { EnvironmentId, ProjectId } from "@cobyte/contracts";
import { expect, it, vi } from "vite-plus/test";
import { act, render } from "../../../test/render";
import { PullRequestReviewForm } from "./PullRequestReviewForm";
import { pullRequestReviewKey, usePullRequestReviewStore } from "./pullRequestReviewStore";

const mocks = vi.hoisted(() => ({
  submit: vi.fn(),
}));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => mocks.submit }));
vi.mock(import("~/state/pullRequests"), async (original) => ({
  ...(await original()),
  pullRequestEnvironment: { submitReview: {} } as never,
}));

it("submits current draft comments pinned to the head and preserves edits added while pending", async () => {
  let resolveSubmit!: (result: { readonly _tag: "Success" }) => void;
  mocks.submit.mockReset().mockImplementation(
    () =>
      new Promise<{ readonly _tag: "Success" }>((resolve) => {
        resolveSubmit = resolve;
      }),
  );
  const reference = { projectId: ProjectId.make("test"), repository: "test/repo", number: 1 };
  const key = pullRequestReviewKey(reference);
  const store = usePullRequestReviewStore.getState();
  store.clear(key);
  const initialComment = {
    id: "initial",
    body: "Please tighten this check",
    path: "a.ts",
    position: { kind: "added" as const, newLine: 1 },
  };
  store.addComment(key, initialComment);
  store.setSummary(key, "Initial summary");
  const onSubmitted = vi.fn();
  await using screen = await render(
    <PullRequestReviewForm
      active
      environmentId={EnvironmentId.make("test")}
      reference={reference}
      headSha="reviewed-head"
      completionScope={null}
      term="pr"
      verdicts={["comment"]}
      requestChangesSummaryRequired={false}
      textareaRef={createRef()}
      pending={false}
      onPendingChange={vi.fn()}
      onSubmitted={onSubmitted}
      onRefused={vi.fn()}
    />,
  );
  await screen.getByRole("button", { name: "Submit review" }).click();
  expect(mocks.submit).toHaveBeenCalledWith(
    expect.objectContaining({
      input: expect.objectContaining({
        body: "Initial summary",
        comments: [initialComment],
        expectedHeadSha: "reviewed-head",
      }),
    }),
  );

  const addedDuringSubmit = {
    id: "later",
    body: "Follow-up note",
    path: "b.ts",
    position: { kind: "added" as const, newLine: 2 },
  };
  await act(() => {
    usePullRequestReviewStore.getState().addComment(key, addedDuringSubmit);
    resolveSubmit({ _tag: "Success" });
  });

  expect(usePullRequestReviewStore.getState().drafts[key]).toEqual([addedDuringSubmit]);
  expect(usePullRequestReviewStore.getState().summaries[key]).toBeUndefined();
  expect(onSubmitted).toHaveBeenCalledOnce();
});
