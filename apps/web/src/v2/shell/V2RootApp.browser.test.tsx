import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

vi.mock("../data/useV2WorkspaceData", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../data/useV2WorkspaceData")>();
  const showcase = await import("../data/showcaseData");
  return {
    ...actual,
    useV2WorkspaceData: (_mode: unknown, selectedThreadId: string | null) => {
      const selectedThread =
        showcase.V2_SHOWCASE_THREADS.find((t) => t.id === selectedThreadId) ??
        showcase.V2_SHOWCASE_THREADS[0]!;
      return {
        activeSource: "showcase" as const,
        hasLiveData: false,
        connectedEnvironmentCount: 0,
        projects: showcase.V2_SHOWCASE_PROJECTS,
        threads: showcase.V2_SHOWCASE_THREADS,
        selectedThread,
        selectedItems: selectedThread.items,
      };
    },
  };
});

import { render } from "../../../test/render";
import { V2RootApp } from "./V2RootApp";

describe("V2RootApp (M1 clean-slate UI)", () => {
  it("renders optical materials, switches to Daylight Ice, and opens the 4-in-1 composer popover", async () => {
    await using screen = await render(<V2RootApp />);

    const root = screen.container.querySelector('[data-v2-root="true"]');
    expect(root).not.toBeNull();
    expect(root?.getAttribute("data-material")).toBe("obsidian-aurora");

    await userEvent.click(screen.getByRole("button", { name: "Appearance" }));
    await userEvent.click(screen.getByRole("button", { name: /Daylight Ice/ }));
    expect(root?.getAttribute("data-material")).toBe("daylight-ice");

    await userEvent.click(screen.getByRole("button", { name: /Gemini 4 Neon/ }));
    await expect.element(screen.getByText("All models")).toBeVisible();
    await expect.element(screen.getByText("Permissions")).toBeVisible();
  });
});
