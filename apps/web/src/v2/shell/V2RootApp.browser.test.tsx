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

    // Material & 3-tier glass switch + unified single-popover mutual exclusion & outside-click dismissal
    await userEvent.click(screen.getByRole("button", { name: "Appearance" }));
    await userEvent.click(screen.getByRole("button", { name: /Daylight Ice/ }));
    expect(root?.getAttribute("data-material")).toBe("daylight-ice");

    await userEvent.click(screen.getByRole("button", { name: "T0" }));
    expect(root?.getAttribute("data-glass-tier")).toBe("t0");
    await userEvent.click(screen.getByRole("button", { name: "T2" }));
    expect(root?.getAttribute("data-glass-tier")).toBe("t2");

    // Composer model button displays effort energy fill bar and updates live (68% -> 100%); opening it closes Appearance
    const modelButton = screen.getByRole("button", { name: /Gemini 4 Neon/ });
    expect(
      (screen.container.querySelector(".v2-model-effort-fill") as HTMLElement | null)?.style.width,
    ).toBe("68%");
    await userEvent.click(modelButton);
    expect(screen.container.querySelectorAll(".v2-popover").length).toBe(1);
    await expect.element(screen.getByText("All models")).toBeVisible();
    await expect.element(screen.getByText("Permissions")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Max" }));
    expect(
      (screen.container.querySelector(".v2-model-effort-fill") as HTMLElement | null)?.style.width,
    ).toBe("100%");

    // Clicking outside dismisses active popover
    await userEvent.click(
      screen.container.querySelector('[data-v2-message-stream="true"]') as Element,
    );
    expect(screen.container.querySelectorAll(".v2-popover").length).toBe(0);

    // Compact icon-only Mode / Collaboration / Permissions glyphs cycle directly
    const modeGlyphs = screen.container.querySelectorAll(".v2-mode-glyph");
    expect(modeGlyphs.length).toBe(3);
    expect(modeGlyphs[0]?.getAttribute("aria-label")).toContain("Default");
    await userEvent.click(modeGlyphs[0] as Element);
    expect(modeGlyphs[0]?.getAttribute("aria-label")).toContain("Plan");

    // Task progress bar expands checklist and Plan card toggles
    const taskExpandButton = screen.container.querySelector(".v2-task-bar button");
    expect(taskExpandButton).not.toBeNull();
    await userEvent.click(taskExpandButton as Element);
    expect(screen.container.querySelector('[data-v2-task-list="true"]')).not.toBeNull();
    const planToggle = screen.container.querySelector(".v2-plan-toggle");
    expect(planToggle?.getAttribute("aria-expanded")).toBe("true");
    await userEvent.click(planToggle as Element);
    expect(planToggle?.getAttribute("aria-expanded")).toBe("false");

    // Multi-level parent -> L1 -> L2 thread hierarchy expansion + single-line Edit row omitting +0 -0
    expect(screen.container.querySelector('[data-v2-child-list="true"]')).toBeNull();
    const childToggle = screen.container.querySelector(".v2-child-toggle");
    expect(childToggle).not.toBeNull();
    await userEvent.click(childToggle as Element);
    const l2Toggles = screen.container.querySelectorAll(".v2-child-toggle");
    expect(l2Toggles.length).toBeGreaterThanOrEqual(2);
    await userEvent.click(l2Toggles[1] as Element);
    await expect.element(screen.getByText(/二级子任务/)).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: /审计 Windows WCO 与安全区/ }));
    const editRow = screen.container.querySelector(".v2-edit-row");
    expect(editRow?.textContent).toContain("v2.css");
    expect(editRow?.textContent).not.toContain("+0");
    expect(editRow?.textContent).not.toContain("-0");

    // Collapsing directory reveals upper-left orb rail; floating drawer top bar is non-drag and Pin button restores docked directory
    await userEvent.click(screen.getByRole("button", { name: "Collapse sidebar" }));
    const orbRail = screen.container.querySelector(".v2-orb-rail");
    expect(orbRail).not.toBeNull();
    const floatingTopBar = screen.container.querySelector(".v2-arc-drawer .v2-dir-top");
    expect(floatingTopBar?.classList.contains("v2-drag")).toBe(false);
    const pinButton = screen.container.querySelector(".v2-dir-pin-btn");
    expect(pinButton).not.toBeNull();
    await userEvent.click(pinButton as Element);
    expect(screen.container.querySelector(".v2-orb-rail")).toBeNull();
  });
});
