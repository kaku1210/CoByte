/* oxlint-disable cobyte/no-untranslated-copy -- read-only live turn summary fallback labels for M1 preview */
import { scopeThreadRef } from "@cobyte/client-runtime/environment";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@cobyte/client-runtime/state/models";
import type { OrchestrationV2ProjectedTurnItem } from "@cobyte/contracts";

import { useEnvironments } from "~/state/environments";
import { useProjects, useThreadVisibleTurnItems, useVisibleThreadShells } from "~/state/entities";
import type { V2DataMode } from "../state/appearanceStore";
import {
  V2_SHOWCASE_PROJECTS,
  V2_SHOWCASE_THREADS,
  type V2ShowcaseMessageItem,
  type V2ShowcaseProject,
  type V2ShowcaseThread,
  type V2ThreadDotStatus,
} from "./showcaseData";

function mapShellStatus(thread: EnvironmentThreadShell): V2ThreadDotStatus {
  if (thread.hasPendingApprovals || thread.hasPendingUserInput) return "waiting";
  if (thread.runtime?.status === "failed") return "error";
  if (thread.runtime?.status === "running") return "running";
  if (thread.runtime?.status === "starting" || thread.runtime?.status === "waiting") {
    return "thinking";
  }
  return "idle";
}

function projectThreadToV2(
  thread: EnvironmentThreadShell,
  titleByScopedId: ReadonlyMap<string, string>,
): V2ShowcaseThread {
  const parentId = thread.lineage?.parentThreadId
    ? `${thread.environmentId}:${thread.lineage.parentThreadId}`
    : undefined;
  const childKind: V2ShowcaseThread["childKind"] =
    thread.lineage?.sideChat === true
      ? "side-chat"
      : thread.lineage?.relationshipToParent === "subagent"
        ? "subagent"
        : thread.lineage?.relationshipToParent === "subtask"
          ? "subtask"
          : undefined;
  const parentTitle = parentId ? titleByScopedId.get(parentId) : undefined;

  return {
    id: `${thread.environmentId}:${thread.id}`,
    projectId: `${thread.environmentId}:${thread.sidebarProjectId ?? thread.projectId}`,
    title: thread.title || "Untitled session",
    status: mapShellStatus(thread),
    branch: thread.branch ?? "develop",
    worktree: thread.worktreePath !== null,
    dirtyFiles: 0,
    dirtyAdded: 0,
    dirtyRemoved: 0,
    ...(parentId ? { parentId } : {}),
    ...(childKind ? { childKind } : {}),
    ...(parentTitle ? { parentTitle } : {}),
    isSideChat: thread.lineage?.sideChat === true,
    isRunning: thread.runtime?.status === "running",
    items: [],
  };
}

function projectProjectToV2(project: EnvironmentProject): V2ShowcaseProject {
  return {
    id: `${project.environmentId}:${project.id}`,
    name: project.title,
    path: project.workspaceRoot,
  };
}

function mapProjectedTurnItems(
  rawItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
): ReadonlyArray<V2ShowcaseMessageItem> {
  const result: V2ShowcaseMessageItem[] = [];
  let workBuffer: string[] = [];

  const flushWorkBuffer = (suffixId: string) => {
    if (workBuffer.length === 0) return;
    result.push({
      id: `work-${suffixId}`,
      kind: "work-summary",
      summary: `Completed ${workBuffer.length} step${workBuffer.length > 1 ? "s" : ""}`,
      steps: [...workBuffer],
    });
    workBuffer = [];
  };

  for (const entry of rawItems) {
    const item = entry.item;
    if (item.type === "user_message") {
      flushWorkBuffer(item.id);
      if (item.text.trim()) {
        result.push({ id: item.id, kind: "user", text: item.text });
      }
      continue;
    }
    if (item.type === "assistant_message") {
      flushWorkBuffer(item.id);
      if (item.text.trim()) {
        result.push({ id: item.id, kind: "assistant", text: item.text });
      }
      continue;
    }
    if (item.type === "file_change") {
      flushWorkBuffer(item.id);
      const diffPreview = item.diffStr?.split(/\r?\n/).slice(0, 8).join("\n");
      result.push({
        id: item.id,
        kind: "edit-file",
        filePath: item.fileName,
        added: item.additions ?? 0,
        removed: item.deletions ?? 0,
        ...(diffPreview ? { diffPreview } : {}),
      });
      continue;
    }
    if (item.type === "proposed_plan") {
      flushWorkBuffer(item.id);
      const lines = item.markdown
        .split(/\r?\n/)
        .map((line) => line.replace(/^[-*#\d.\s]+/, "").trim())
        .filter(Boolean)
        .slice(0, 5);
      result.push({
        id: item.id,
        kind: "plan",
        planTitle: "Proposed Plan",
        planSteps: lines,
      });
      continue;
    }
    if (item.type === "reasoning") {
      const snippet = item.text.trim().split(/\r?\n/)[0]?.slice(0, 96);
      workBuffer.push(snippet ? `Reasoning: ${snippet}` : "Reasoning step");
      continue;
    }
    if (item.type === "command_execution") {
      workBuffer.push(`Command: ${item.input.slice(0, 96)}`);
      continue;
    }
    if (item.type === "file_search") {
      workBuffer.push(`Search files: ${item.pattern ?? "*"}`);
      continue;
    }
    if (item.type === "web_search") {
      workBuffer.push(`Web search: ${item.patterns?.join(", ") ?? "query"}`);
      continue;
    }
  }

  flushWorkBuffer("tail");
  return result;
}

export interface V2WorkspaceSnapshot {
  readonly activeSource: "live" | "showcase";
  readonly hasLiveData: boolean;
  readonly connectedEnvironmentCount: number;
  readonly projects: ReadonlyArray<V2ShowcaseProject>;
  readonly threads: ReadonlyArray<V2ShowcaseThread>;
  readonly selectedThread: V2ShowcaseThread;
  readonly selectedItems: ReadonlyArray<V2ShowcaseMessageItem>;
}

export function useV2WorkspaceData(
  dataMode: V2DataMode,
  selectedThreadId: string | null,
): V2WorkspaceSnapshot {
  const { environments } = useEnvironments();
  const liveProjects = useProjects();
  const liveThreads = useVisibleThreadShells(true);

  const connectedEnvironmentCount = environments.filter(
    (env) => env.connection.phase === "available",
  ).length;
  const hasLiveData = liveThreads.length > 0 || liveProjects.length > 0;
  const activeSource: "live" | "showcase" =
    dataMode === "showcase" ? "showcase" : dataMode === "live" || hasLiveData ? "live" : "showcase";

  const projects: ReadonlyArray<V2ShowcaseProject> =
    activeSource === "live" ? liveProjects.map(projectProjectToV2) : V2_SHOWCASE_PROJECTS;
  const titleByScopedId = new Map(
    liveThreads.map((thread) => [
      `${thread.environmentId}:${thread.id}`,
      thread.title || "Untitled session",
    ]),
  );
  const threads: ReadonlyArray<V2ShowcaseThread> =
    activeSource === "live"
      ? liveThreads.map((thread) => projectThreadToV2(thread, titleByScopedId))
      : V2_SHOWCASE_THREADS;

  const fallbackThread = threads[0] ?? V2_SHOWCASE_THREADS[0]!;
  const selectedThread =
    (selectedThreadId ? threads.find((t) => t.id === selectedThreadId) : undefined) ??
    fallbackThread;

  const selectedLiveShell =
    activeSource === "live"
      ? (liveThreads.find((t) => `${t.environmentId}:${t.id}` === selectedThread.id) ?? null)
      : null;

  const liveRef = selectedLiveShell
    ? scopeThreadRef(selectedLiveShell.environmentId, selectedLiveShell.id)
    : null;
  const rawTurnItems = useThreadVisibleTurnItems(liveRef);

  const selectedItems =
    activeSource === "live" && liveRef !== null
      ? mapProjectedTurnItems(rawTurnItems)
      : selectedThread.items;

  return {
    activeSource,
    hasLiveData,
    connectedEnvironmentCount,
    projects,
    threads,
    selectedThread,
    selectedItems,
  };
}
