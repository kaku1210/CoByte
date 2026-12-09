import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { describe, expect, it } from "vite-plus/test";

import { act, render } from "../../test/render";
import {
  getAppModalReturnThreadTarget,
  startMainAppLocationTracking,
} from "../components/sidebar/mainAppLocation";
import { useShownThreadRouteTarget } from "./useShownThreadRouteTarget";

function ShownThread() {
  const { shownTarget } = useShownThreadRouteTarget();
  const label =
    shownTarget === null
      ? "none"
      : shownTarget.kind === "server"
        ? shownTarget.threadRef.threadId
        : shownTarget.draftId;
  return (
    <>
      <output>{label}</output>
      <Outlet />
    </>
  );
}

function createAppRouter(initialPath: string) {
  const rootRoute = createRootRoute({ component: ShownThread });
  const threadRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "$environmentId/$threadId",
  });
  const settingsRoute = createRoute({ getParentRoute: () => rootRoute, path: "settings" });
  const settingsCatchAllRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: "$",
  });
  const newRoute = createRoute({ getParentRoute: () => rootRoute, path: "new" });
  return createRouter({
    routeTree: rootRoute.addChildren([
      threadRoute,
      settingsRoute.addChildren([settingsCatchAllRoute]),
      newRoute,
    ]),
    history: createMemoryHistory({ initialEntries: [initialPath] }),
  });
}

describe("useShownThreadRouteTarget", () => {
  it("yields the workspace slot to in-place Block 7 Settings while preserving return thread target", async () => {
    const router = createAppRouter("/env-1/thread-a");
    await router.load();
    using _tracking = { [Symbol.dispose]: startMainAppLocationTracking(router) };
    await using screen = await render(<RouterProvider router={router} />, { router: false });
    const shown = screen.getByRole("status");
    await expect.element(shown).toHaveTextContent("thread-a");

    await act(() => router.navigate({ to: "/settings/$", params: { _splat: "general" } }));
    await expect.element(shown).toHaveTextContent("none");
    expect(getAppModalReturnThreadTarget()).toMatchObject({
      kind: "server",
      threadRef: { threadId: "thread-a" },
    });

    await act(() => router.navigate({ href: "/env-1/thread-b" }));
    await expect.element(shown).toHaveTextContent("thread-b");

    await act(() => router.navigate({ to: "/new" }));
    await expect.element(shown).toHaveTextContent("none");
  });
});
