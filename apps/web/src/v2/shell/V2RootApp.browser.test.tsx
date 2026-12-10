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
  it("renders optical materials, 3-tier glass switch, effort pill, child hierarchy, edit rows, and floating Arc orb", async () => {
    await using screen = await render(<V2RootApp />);

    const root = screen.container.querySelector('[data-v2-root="true"]');
    expect(root).not.toBeNull();
    expect(root?.getAttribute("data-material")).toBe("obsidian-aurora");
    expect(root?.getAttribute("data-glass-tier")).toBe("t2");

    // Material & 3-tier glass switch
    await userEvent.click(screen.getByRole("button", { name: "Appearance" }));
    await userEvent.click(screen.getByRole("button", { name: /Daylight Ice/ }));
    expect(root?.getAttribute("data-material")).toBe("daylight-ice");

    await userEvent.click(screen.getByRole("button", { name: "T0" }));
    expect(root?.getAttribute("data-glass-tier")).toBe("t0");
    await userEvent.click(screen.getByRole("button", { name: "T2" }));
    expect(root?.getAttribute("data-glass-tier")).toBe("t2");

    // Composer model button displays active reasoning effort directly and updates live
    const modelButton = screen.getByRole("button", { name: /Gemini 4 Neon/ });
    expect(screen.container.querySelector(".v2-model-effort")?.textContent).toBe("High");
    await userEvent.click(modelButton);
    await expect.element(screen.getByText("All models")).toBeVisible();
    await expect.element(screen.getByText("Permissions")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Max" }));
    expect(screen.container.querySelector(".v2-model-effort")?.textContent).toBe("Max");

    // Parent -> child thread hierarchy expansion + single-line Edit row omitting +0 -0
    expect(screen.container.querySelector('[data-v2-child-list="true"]')).toBeNull();
    const childToggle = screen.container.querySelector(".v2-child-toggle");
    expect(childToggle).not.toBeNull();
    await userEvent.click(childToggle as Element);
    expect(screen.container.querySelector('[data-v2-child-list="true"]')).not.toBeNull();

    await userEvent.click(screen.getByRole("button", { name: /审计 Windows WCO 与安全区/ }));
    const editRow = screen.container.querySelector(".v2-edit-row");
    expect(editRow?.textContent).toContain("v2.css");
    expect(editRow?.textContent).not.toContain("+0");
    expect(editRow?.textContent).not.toContain("-0");

    // Collapsing directory reveals floating Arc orb; clicking restores docked directory
    await userEvent.click(screen.getByRole("button", { name: "Collapse sidebar" }));
    const orb = screen.container.querySelector(".v2-arc-orb");
    expect(orb).not.toBeNull();
    await userEvent.click(orb as Element);
    expect(screen.container.querySelector(".v2-arc-orb")).toBeNull();
  });
});
