import { describe, expect, it } from "vite-plus/test";

import {
  COBYTE_MCP_TOOL_NAMES,
  resolveCoByteMcpSummaryAction,
  resolveCoByteMcpToolDefinition,
  resolveCoByteMcpToolPresentation,
} from "./cobyteMcpToolPresentation.ts";

describe("resolveCoByteMcpToolPresentation", () => {
  it("recognizes every CoByte tool across provider prefixes and completion suffixes", () => {
    for (const tool of COBYTE_MCP_TOOL_NAMES) {
      const presentation = resolveCoByteMcpToolPresentation(tool);
      for (const prefix of [
        "mcp__cobyte__",
        "CoByte.",
        "cobyte.",
        "cobyte-direct.",
        "mcp__cobyte_direct__",
        "cobyte/",
        "cobyte:",
        "mcp_cobyte_",
        "CoByte ",
        "cobyte · ",
      ]) {
        expect(resolveCoByteMcpToolPresentation(`${prefix}${tool} completed`), tool).toEqual(
          presentation,
        );
      }
      expect(resolveCoByteMcpToolPresentation(`mcp__another-server__${tool}`), tool).toBeNull();
    }
  });

  it("matches OpenCode 2's per-thread server names, whose thread ids hold underscores", () => {
    expect(
      resolveCoByteMcpToolPresentation("cobyte-thread_opencode2-adapter_delegate_task")
        ?.displayName,
    ).toBe("Delegate a child task");
    expect(
      resolveCoByteMcpToolPresentation("cobyte-thread_opencode2-adapter_not_a_tool"),
    ).toBeNull();
  });
});

describe("resolveCoByteMcpToolDefinition", () => {
  it("labels an action tool call as the action it ran", () => {
    expect(
      resolveCoByteMcpToolDefinition("mcp__cobyte__preview_act", { action: "type" })?.labels,
    ).toEqual(resolveCoByteMcpToolDefinition("preview_type")?.labels);
    expect(
      resolveCoByteMcpToolDefinition("cobyte_thread_transfer", { action: "fork" })?.displayName,
    ).toBe(resolveCoByteMcpToolDefinition("cobyte_thread_fork")?.displayName);
    expect(resolveCoByteMcpToolDefinition("cobyte_task_list", { action: "add" })?.displayName).toBe(
      resolveCoByteMcpToolDefinition("cobyte_task_list_add")?.displayName,
    );
    expect(resolveCoByteMcpToolDefinition("cobyte_task_list", { action: "read" })?.labels).toEqual(
      resolveCoByteMcpToolDefinition("cobyte_task_list_read")?.labels,
    );
    expect(resolveCoByteMcpToolDefinition("preview_act", { action: "unknown" })?.labels[2]).toBe(
      "Used",
    );
    expect(resolveCoByteMcpToolDefinition("cobyte_thread_configure", {})?.displayName).toBe(
      "Read thread configuration",
    );
    expect(
      resolveCoByteMcpToolDefinition("cobyte_thread_configure", {
        coordinator: { enabled: true },
      })?.displayName,
    ).toBe("Update thread configuration");
    expect(
      resolveCoByteMcpToolDefinition("cobyte_thread_configure", {
        modelSelection: { model: "gpt-5" },
      })?.displayName,
    ).toBe("Update thread configuration");
  });
});

describe("resolveCoByteMcpSummaryAction", () => {
  it("summarizes an action tool by the action each call ran", () => {
    expect(resolveCoByteMcpSummaryAction("mcp__cobyte__cobyte_queue", { action: "list" })).toBe(
      "queue-list",
    );
    expect(resolveCoByteMcpSummaryAction("cobyte_queue", { action: "edit" })).toBe("queue-edit");
    expect(resolveCoByteMcpSummaryAction("cobyte_task_list", { action: "read" })).toBe(
      "task-list-read",
    );
    expect(resolveCoByteMcpSummaryAction("cobyte_task_list", { action: "add" })).toBe(
      "task-list-update",
    );
    expect(resolveCoByteMcpSummaryAction("cobyte_task_list", { action: "update" })).toBe(
      "task-list-update",
    );
    expect(resolveCoByteMcpSummaryAction("cobyte_task_list", { action: "clear" })).toBe(
      "task-list-update",
    );
    expect(resolveCoByteMcpSummaryAction("cobyte_thread_transfer", { action: "status" })).toBe(
      "thread-transfers",
    );
    expect(resolveCoByteMcpSummaryAction("cobyte_thread_configure", {})).toBe(
      "thread-configuration",
    );
    expect(
      resolveCoByteMcpSummaryAction("cobyte_thread_configure", {
        coordinator: { enabled: true },
      }),
    ).toBe("thread-configure");
    expect(
      resolveCoByteMcpSummaryAction("cobyte_thread_configure", {
        modelSelection: { model: "gpt-5" },
      }),
    ).toBe("thread-configure");
    expect(resolveCoByteMcpSummaryAction("schedule_task", { scheduledTaskId: "task-1" })).toBe(
      "schedule-update",
    );
    expect(resolveCoByteMcpSummaryAction("delegate_task", { task: "x" })).toBe("delegate");
  });
});
