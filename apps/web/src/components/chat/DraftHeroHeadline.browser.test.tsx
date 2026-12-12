import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef } from "@cobyte/client-runtime/environment";
import { ProjectId } from "@cobyte/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@cobyte/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The draft route loads ChatView lazily; importing it here keeps its first transform out of the test's timeout.
import "~/components/ChatView";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { useUiStateStore } from "~/uiStateStore";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";

// The socket is the only fake layer; see test/appScenarios.renders.tsx.
vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

it("keeps two empty folders and limits both new-thread pickers until All projects is chosen", async () => {
  await page.viewport(1400, 900);
  const other = threadWithHistory("outside", 1);
  using _environment = installFakeEnvironment([other], {
    extraProjects: [
      { id: ProjectId.make("project-alpha"), title: "alpha" },
      { id: ProjectId.make("project-beta"), title: "beta" },
    ],
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  using _scope = {
    [Symbol.dispose]: () => useUiStateStore.getState().setSidebarProjectScopeKeys([]),
  };
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${other.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });

  const outside = page.getByTestId("sidebar-row-folder").filter({ hasText: other.title });
  await expect.element(outside).toBeVisible();
  const projects = page.getByRole("combobox", { name: /^Projects/ });
  await expect.element(projects).toBeVisible();
  await userEvent.click(projects);
  for (const name of ["alpha", "beta"]) {
    await userEvent.click(page.getByRole("option", { name }));
  }
  await userEvent.keyboard("{Escape}");
  await expect.element(outside).not.toBeInTheDocument();
  for (const name of ["alpha", "beta"]) {
    await expect
      .element(page.getByTestId("sidebar-project-folder").filter({ hasText: name }))
      .toBeVisible();
  }

  const expectFilteredOptions = async () => {
    await expect.element(page.getByRole("option", { name: /alpha/ })).toBeVisible();
    await expect.element(page.getByRole("option", { name: /beta/ })).toBeVisible();
    expect(page.getByRole("option").elements()).toHaveLength(2);
  };
  await userEvent.click(page.getByLabelText("New thread", { exact: true }));
  await expectFilteredOptions();
  await userEvent.keyboard("{Escape}");
  await userEvent.click(
    page
      .getByRole("region", { name: "Pinned quick commands" })
      .getByRole("button", { name: "New thread", exact: true }),
  );
  await expectFilteredOptions();
  await userEvent.click(page.getByRole("option", { name: /beta/ }));
  await vi.waitFor(() =>
    expect(document.querySelector("[data-draft-project-trigger]")?.textContent).toContain("beta"),
  );
  await userEvent.click(
    page.elementLocator(document.querySelector<HTMLElement>("[data-draft-project-trigger]")!),
  );
  await expectFilteredOptions();
  await userEvent.keyboard("{Escape}");

  // A link is still accessible, but it must not reset the filter or seed the next home draft.
  await router.navigate({ href: `/${ENVIRONMENT_ID}/${other.id}` });
  await vi.waitFor(() => expect(document.querySelector("[data-draft-project-trigger]")).toBeNull());
  await expect.element(outside).not.toBeInTheDocument();
  await router.navigate({ to: "/" });
  await vi.waitFor(() =>
    expect(document.querySelector("[data-draft-project-trigger]")?.textContent).toMatch(
      /^(alpha|beta)$/,
    ),
  );
  await userEvent.click(projects);
  await userEvent.click(page.getByRole("option", { name: "All projects" }));
  await expect.element(outside).toBeVisible();
});

it("the new-thread project picker follows the manual sidebar project order", async () => {
  using _environment = installFakeEnvironment([], {
    extraProjects: [
      { id: ProjectId.make("project-alpha"), title: "alpha" },
      { id: ProjectId.make("project-beta"), title: "beta" },
    ],
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    sidebarProjectSortOrder: "manual",
  });
  useUiStateStore.setState({
    projectOrder: [
      `${ENVIRONMENT_ID}:/workspace/beta`,
      `${ENVIRONMENT_ID}:/workspace/render`,
      `${ENVIRONMENT_ID}:/workspace/alpha`,
    ],
  });
  using _order = { [Symbol.dispose]: () => useUiStateStore.setState({ projectOrder: [] }) };
  const draftId = DraftId.make("draft-manual-order");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId);

  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  // The shell snapshot has arrived once the sidebar lists the project.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  const trigger = document.querySelector<HTMLElement>("[data-draft-project-trigger]");
  if (!trigger) throw new Error("The draft project picker did not render.");
  await userEvent.click(page.elementLocator(trigger));
  await expect.element(page.getByRole("option", { name: "beta" })).toBeVisible();

  // The draft's own project leads; the rest keep the sidebar's order.
  await vi.waitFor(() => {
    expect(
      page
        .getByRole("option")
        .elements()
        .map((option) => option.textContent),
    ).toEqual([
      expect.stringMatching(/render$/),
      expect.stringMatching(/beta$/),
      expect.stringMatching(/alpha$/),
      "Add project",
    ]);
  });
});
