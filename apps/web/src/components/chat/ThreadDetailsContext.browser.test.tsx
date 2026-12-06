import { deriveLatestContextWindowSnapshot } from "@cobyte/client-runtime/state/context-window";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ThreadDetailsContext } from "./ThreadDetailsUsage";

it("distinguishes missing context data and limits from a measured percentage", async () => {
  const usage = deriveLatestContextWindowSnapshot([], {
    usedTokens: 74_240,
    maxTokens: 200_000,
    updatedAt: "2026-11-10T08:00:00.000Z",
  });
  await using screen = await render(
    <ThreadDetailsContext usage={null} />,
    // The context popover does not use navigation.
    { router: false },
  );
  const missing = screen.getByRole("button", { name: "Context: — tokens used", exact: true });
  await expect.element(missing).toBeVisible();
  await missing.click();
  await expect
    .element(
      page.getByText("The provider has not reported context usage. Unknown is not zero.", {
        exact: true,
      }),
    )
    .toBeVisible();
  await userEvent.keyboard("{Escape}");
  await screen.rerender(
    <ThreadDetailsContext
      usage={usage}
      modelDisplayName="Test model"
      onCompact={() => {}}
      compactDisabled
    />,
  );
  const measured = screen.getByRole("button", { name: "Context: 37% used", exact: true });
  await expect.element(measured).toBeVisible();
  await measured.click();
  await expect.element(page.getByText("74,240 / 200,000 tokens", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Test model", { exact: true })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Compact now" })).toBeDisabled();
  await userEvent.keyboard("{Escape}");
  await screen.rerender(
    <ThreadDetailsContext
      usage={usage ? { ...usage, maxTokens: null, usedPercentage: null } : null}
    />,
  );
  const withoutLimit = screen.getByRole("button", {
    name: "Context: 74k tokens used",
    exact: true,
  });
  await expect.element(withoutLimit).toBeVisible();
  await withoutLimit.click();
  await expect.element(page.getByText("74,240 / — tokens", { exact: true })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Compact now" })).not.toBeInTheDocument();
  await expect
    .element(
      page.getByText(
        "The provider has not reported its context limit; a percentage is unavailable.",
        {
          exact: true,
        },
      ),
    )
    .toBeVisible();
});
